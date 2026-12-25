import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT } from '../paths.ts';
import { controllerEnvironment } from './process.ts';
import { harborPython, InfrastructureError, type ExecutionEnvironment } from './environment.ts';

export interface RuntimeExecResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}
export interface RuntimeSession {
  request<T = Record<string, unknown>>(
    op: string,
    data?: Record<string, unknown>,
    onLine?: (line: string) => void,
  ): Promise<T>;
  close(): Promise<void>;
}
export interface RuntimeEndpoint {
  port: number;
  token: string;
}
const sessions = new Set<HarborSession>();
export async function abortRuntimes() {
  await Promise.allSettled([...sessions].map((session) => session.abort()));
}

export class HarborSession implements RuntimeSession {
  private id = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      onLine?: (line: string) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private input = '';
  private child?: ChildProcessWithoutNullStreams;
  private socket?: Socket;
  private stderr = '';
  private closed = false;
  constructor(private endpoint?: RuntimeEndpoint) {
    sessions.add(this);
    if (endpoint) {
      this.socket = connect(endpoint.port, '127.0.0.1');
      this.socket.setEncoding('utf8');
      this.socket.on('data', (chunk) => this.consume(String(chunk)));
      this.socket.on('error', (error) => this.fail(error));
      this.socket.on('close', () => this.fail(new InfrastructureError('Harbor runtime connection closed')));
    } else {
      this.child = spawn(harborPython(), [join(ROOT, 'agents/harbor_runtime.py')], {
        cwd: ROOT,
        env: controllerEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child.stdout.setEncoding('utf8');
      this.child.stdout.on('data', (chunk) => this.consume(String(chunk)));
      this.child.stderr.on('data', (chunk) => {
        this.stderr = (this.stderr + chunk.toString()).slice(-4000);
      });
      this.child.stdin.on('error', () => {});
      this.child.on('error', (error) => this.fail(error));
      this.child.on('close', () =>
        this.fail(new InfrastructureError(`Harbor runtime exited: ${this.stderr}`)),
      );
    }
  }
  private fail(error: Error) {
    this.closed = true;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
  }
  private consume(chunk: string) {
    this.input += chunk;
    let end: number;
    while ((end = this.input.indexOf('\n')) >= 0) {
      const line = this.input.slice(0, end);
      this.input = this.input.slice(end + 1);
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const item = this.pending.get(record.id);
      if (!item) continue;
      if (record.kind === 'output') item.onLine?.(record.line);
      else {
        clearTimeout(item.timer);
        this.pending.delete(record.id);
        if (record.kind === 'error') item.reject(new InfrastructureError(record.error));
        else item.resolve(record.result);
      }
    }
  }
  request<T>(op: string, data: Record<string, unknown> = {}, onLine?: (line: string) => void): Promise<T> {
    if (this.closed) return Promise.reject(new InfrastructureError('Harbor runtime closed'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timeoutMs = Number(data.timeoutMs ?? data.startupTimeoutMs ?? 60_000) + 30_000;
      const timer = setTimeout(() => {
        this.fail(new InfrastructureError(`Harbor ${op} response timed out`, 'runtime_timeout'));
        void this.abort();
      }, timeoutMs);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, onLine, timer });
      const stream = this.socket ?? this.child!.stdin;
      stream.write(
        JSON.stringify({ id, op, ...data, ...(this.endpoint ? { token: this.endpoint.token } : {}) }) + '\n',
      );
    });
  }
  async close() {
    try {
      if (!this.closed) await this.request('stop');
    } finally {
      this.socket?.end();
      this.child?.stdin.end();
      sessions.delete(this);
    }
  }
  async abort() {
    this.socket?.destroy();
    if (this.child && this.child.exitCode === null) {
      this.child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.child?.kill('SIGKILL');
          resolve();
        }, 20_000);
        this.child!.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.fail(new InfrastructureError('Runtime interrupted', 'cancelled'));
    sessions.delete(this);
  }
}

export async function startRuntime(
  environment: ExecutionEnvironment,
  role: 'agent' | 'claude' | 'validation',
  outputDir: string,
  onLine?: (line: string) => void,
): Promise<RuntimeSession> {
  const session = new HarborSession();
  const settings = environment.settings;
  await mkdir(join(outputDir, 'runtime'), { recursive: true });
  try {
    await session.request(
      'start',
      {
        directory: join(outputDir, 'runtime', role),
        sessionId: `uib-${role}-${crypto.randomUUID().slice(0, 12)}`,
        image:
          role === 'agent'
            ? environment.agentImage!.id
            : role === 'claude'
              ? environment.claudeImage!.id
              : environment.validationImage.id,
        cpus: settings.cpus,
        memoryMb: settings.memoryMb,
        startupTimeoutMs: settings.startupTimeoutMs,
        network: role !== 'validation' ? settings.generationNetwork : settings.validationNetwork,
      },
      onLine,
    );
    return session;
  } catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
}
