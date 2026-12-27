import { rawAgentEvent } from '../core/eventRecords.ts';
import { writeAgentEvent } from './agentEvents.ts';
import { cp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';

import type { Message } from '../core/prompt.ts';
import { providerExtraBody } from '../models/parameters.ts';
import type { ModelEntry } from '../models/types.ts';
import { validateBudget, type GenerationBudget } from '../core/budget.ts';
import {
  CONTAINER_WORKSPACE,
  resolveEnvironment,
  InfrastructureError,
  type ExecutionEnvironment,
} from '../runtime/environment.ts';
import { startRuntime, type RuntimeSession, type RuntimeExecResult } from '../runtime/harbor.ts';
import { GenerationError, type AgentSummary } from './types.ts';
import { EventWriter } from '../core/events.ts';
import { parse } from 'dotenv';

export function openHandsConnection(entry: ModelEntry): { model: string; baseUrl: string } {
  if (entry.settings.protocol === 'anthropic') {
    // LiteLLM's anthropic/ provider calls {api_base}/v1/messages and keeps cache_control.
    if (!entry.settings.baseUrl)
      throw new Error('OpenHands requires baseUrl without /v1/messages when using the Anthropic protocol');
    return {
      model: entry.agentModel ?? `anthropic/${entry.settings.model}`,
      baseUrl: entry.settings.baseUrl,
    };
  }
  const baseUrl =
    entry.settings.baseUrl ??
    (entry.settings.url.endsWith('/chat/completions')
      ? entry.settings.url.slice(0, -'/chat/completions'.length)
      : undefined);
  if (!baseUrl)
    throw new Error(
      'OpenHands requires OpenAI-compatible baseUrl; custom apiUrl must end with /chat/completions',
    );
  return { model: entry.agentModel ?? `openai/${entry.settings.model}`, baseUrl };
}

export function dependencyHelper(templatePackage: string): string {
  return `import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { parseDependencies } from 'file:///opt/bench/src/validation/output.ts';
const dependencies = parseDependencies(new Map([['benchmark.dependencies.json', await readFile('benchmark.dependencies.json', 'utf8')]]));
const manifest = ${templatePackage.trim()};
if (Object.keys(dependencies).length) manifest.dependencies = { ...manifest.dependencies, ...dependencies };
await writeFile('package.json', JSON.stringify(manifest, null, 2));
const result = spawnSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
`;
}

export async function runAgent({
  outputDir,
  messages,
  modelEntry,
  options,
  environment,
  runtime,
  events,
  backend = 'openhands',
}: {
  outputDir: string;
  framework: string;
  messages: Message[];
  modelEntry: ModelEntry;
  options: GenerationBudget;
  environment?: ExecutionEnvironment;
  runtime?: RuntimeSession;
  events?: EventWriter;
  backend?: 'openhands' | 'claude-code';
}): Promise<{ summary: AgentSummary; workspace: string; helper: string }> {
  validateBudget(options);
  const resolved = environment ?? (await resolveEnvironment([backend]));
  const connection = openHandsConnection(modelEntry);
  const workspace = join(outputDir, 'agent-workspace');
  await cp(join(outputDir, 'input/template'), workspace, { recursive: true });
  const helper = dependencyHelper(await readFile(join(workspace, 'package.json'), 'utf8'));
  await writeFile(join(workspace, '.benchmark-install.mjs'), helper);
  const session =
    runtime ?? (await startRuntime(resolved, backend === 'openhands' ? 'agent' : 'claude', outputDir));
  const secret = modelEntry.settings.apiKey;
  let dotenv: Record<string, string> = {};
  try {
    dotenv = parse(await readFile(new URL('../../.env', import.meta.url), 'utf8'));
  } catch {
    /* Tracing can also be configured through the environment. */
  }
  const tracing = Object.fromEntries(
    Object.entries({ ...dotenv, ...process.env }).filter(
      ([key, value]) => (key.startsWith('LMNR_') || key.startsWith('OTEL_')) && typeof value === 'string',
    ),
  );
  const privateKeys = [
    secret,
    ...Object.entries(tracing)
      .filter(([key]) => /KEY|TOKEN|HEADER/.test(key))
      .map(([, value]) => value),
  ].filter((value): value is string => Boolean(value));
  const redact = (text: string) =>
    privateKeys.reduce((text, key) => text.split(key).join('[REDACTED]'), text);
  const eventWriter = events ?? new EventWriter(outputDir, basename(outputDir), backend, privateKeys);
  const streamedEvents = new Map<string, number>();
  let log = '';
  let rawEvents = Promise.resolve();
  const started = Date.now();
  try {
    await session.request('upload', { source: workspace, target: CONTAINER_WORKSPACE });
    const result = await session.request<RuntimeExecResult>(
      'exec',
      {
        args: [
          'python',
          `/opt/bench/agents/${backend === 'openhands' ? 'run_openhands.py' : 'run_claude.py'}`,
        ],
        timeoutMs: options.timeoutMs + resolved.settings.startupTimeoutMs + 15_000,
        input: JSON.stringify({
          workspace: CONTAINER_WORKSPACE,
          outputDir: '/artifacts',
          instructions: messages[0].content,
          task: messages[1].content,
          llm: {
            ...connection,
            model: backend === 'openhands' ? connection.model : modelEntry.settings.model,
            url: modelEntry.settings.url,
            protocol: modelEntry.settings.protocol ?? 'openai',
            apiKey: secret,
            temperature: modelEntry.settings.temperature,
            maxTokens: modelEntry.settings.maxTokens,
            timeoutMs: modelEntry.settings.timeoutMs,
            transportRetries: modelEntry.settings.transportRetries ?? 0,
            agentStream: modelEntry.settings.agentStream,
            extraBody: providerExtraBody(modelEntry.settings.protocol, modelEntry.settings.extraBody),
          },
          maxIterations: options.maxIterations,
          budget: options,
          startupTimeoutMs: resolved.settings.startupTimeoutMs,
          ...(backend === 'openhands' ? { tracing } : {}),
        }),
      },
      (line) => {
        const sanitized = redact(line);
        log = (log + sanitized).slice(-2_000_000);
        if (line.startsWith('BENCH_EVENT_JSON=')) {
          try {
            const record = rawAgentEvent(JSON.parse(sanitized.slice('BENCH_EVENT_JSON='.length)));
            if (record) {
              const key = JSON.stringify(record);
              streamedEvents.set(key, (streamedEvents.get(key) ?? 0) + 1);
              rawEvents = rawEvents.then(() => writeAgentEvent(eventWriter, record));
            }
          } catch {
            /* Non-event diagnostic output. */
          }
        }
      },
    );
    await rawEvents;
    await writeFile(join(outputDir, 'agent.log'), redact(log));
    if (result.code === 137)
      throw new InfrastructureError(
        'The agent container process was terminated and may have reached its memory limit; see Harbor logs',
        'resource_limit',
      );
    if (!result.timedOut) {
      const artifacts = await session.request<{ files?: Record<string, string>; error?: string }>(
        'agentArtifacts',
      );
      if (artifacts.error) throw new Error(artifacts.error);
      for (const [name, content] of Object.entries(artifacts.files ?? {})) {
        if (name === 'agent-events.jsonl') {
          // Recover runner events that never reached the host output stream.
          for (const line of redact(content).split('\n').filter(Boolean)) {
            const record = rawAgentEvent(JSON.parse(line));
            if (!record) continue;
            const key = JSON.stringify(record);
            const count = streamedEvents.get(key) ?? 0;
            if (count) streamedEvents.set(key, count - 1);
            else await writeAgentEvent(eventWriter, record);
          }
          continue;
        }
        if (
          !['agent-summary.json', 'agent-state-index.json'].includes(name) &&
          !/^agent-state\/[a-zA-Z0-9_./-]+$/.test(name)
        )
          continue;
        if (name.split('/').some((part) => !part || part === '.' || part === '..'))
          throw new InfrastructureError('Invalid Agent artifact path', 'invalid_artifact');
        await mkdir(dirname(join(outputDir, name)), { recursive: true });
        await writeFile(join(outputDir, name), redact(content));
      }
    }
    let summary: AgentSummary;
    try {
      summary = JSON.parse(await readFile(join(outputDir, 'agent-summary.json'), 'utf8'));
    } catch {
      summary = {
        stopReason: 'error',
        elapsedMs: Date.now() - started,
        error: 'Worker did not produce summary, see agent.log',
      };
    }
    if (result.timedOut) {
      summary.stopReason = 'timeout';
      summary.error = `Agent exceeds ${options.timeoutMs}ms`;
    } else if (
      result.code !== 0 &&
      !['timeout', 'iteration_limit', 'tool_call_limit', 'model_call_limit', 'token_limit'].includes(
        summary.stopReason,
      )
    )
      summary.stopReason = 'error';
    summary.elapsedMs = Date.now() - started;
    await writeFile(join(outputDir, 'agent-summary.json'), JSON.stringify(summary, null, 2));
    if (summary.sdkStatus === 'startup_timeout')
      throw new InfrastructureError('Agent worker initialization timed out', 'worker_startup_timeout');
    if (summary.stopReason !== 'timeout') {
      const snapshot = await session.request<{ files?: Record<string, string>; error?: string }>('snapshot');
      if (snapshot.error)
        throw new GenerationError(snapshot.error, 'format_error', summary.stopReason, undefined, summary);
      // This is our newly created run directory; remove only these known template files.
      // Reconstructing the snapshot makes deletion of protected files observable.
      for (const path of [
        'package.json',
        'vite.config.mjs',
        'vite.config.ts',
        'index.html',
        'src/main.jsx',
        '.benchmark-install.mjs',
      ]) {
        await rm(join(workspace, path), { force: true });
      }
      for (const [path, content] of Object.entries(snapshot.files ?? {})) {
        if (
          !/^[a-zA-Z0-9_./-]+$/.test(path) ||
          posix.isAbsolute(path) ||
          path.split('/').some((part) => !part || part === '.' || part === '..')
        )
          throw new GenerationError(
            `File path not allowed: ${path}`,
            'format_error',
            summary.stopReason,
            undefined,
            summary,
          );
        await mkdir(dirname(join(workspace, path)), { recursive: true });
        await writeFile(join(workspace, path), content);
      }
    }
    return { summary, workspace, helper };
  } finally {
    await writeFile(join(outputDir, 'agent.log'), redact(log));
    if (!runtime) await session.close();
  }
}
