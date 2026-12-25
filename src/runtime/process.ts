import { spawn } from 'node:child_process';

// Child controllers inherit connection/tool settings only when explicitly supplied.
export function controllerEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'TMPDIR',
    'TEMP',
    'SYSTEMROOT',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
  ]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, PYTHONUNBUFFERED: '1', HARBOR_TELEMETRY_ENABLED: 'false', ...extra };
}

export async function command(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    input?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    onLine?: (line: string) => void;
  } = {},
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? controllerEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '',
      pending = '',
      timedOut = false;
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-2_000_000);
      pending += chunk.toString();
      let end: number;
      while ((end = pending.indexOf('\n')) >= 0) {
        options.onLine?.(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.timeoutMs ?? 120_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (pending) options.onLine?.(pending);
      resolve({ code, output, timedOut });
    });
    child.stdin.end(options.input);
  });
}
