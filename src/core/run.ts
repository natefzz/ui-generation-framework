import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { ROOT } from '../paths.ts';
import { ENVIRONMENT_VERSIONS, createMessages, validateTask, type Backend } from './prompt.ts';
import { parseDependencies, validateFiles, writeWorkspace } from '../validation/output.ts';
import type { ModelEntry, TokenUsage } from '../models/types.ts';
import { renderInDocker, VIEWPORTS, type Capture } from '../validation/render.ts';
import { DEFAULT_BUDGET, validateBudget, type GenerationBudget } from './budget.ts';
import { atomicJson } from './records.ts';
import { EventWriter } from './events.ts';
import { createManifest, fileHashes, provenance, sha256, trialFingerprint } from './manifest.ts';
import { getGenerator } from '../generation/index.ts';
import { GenerationError, type Generator, type AgentSummary } from '../generation/types.ts';
import {
  resolveEnvironment,
  InfrastructureError,
  type ExecutionEnvironment,
} from '../runtime/environment.ts';
import { HarborSession, type RuntimeEndpoint, type RuntimeSession } from '../runtime/harbor.ts';

export type RunPhase =
  | 'queued'
  | 'preparing'
  | 'generating'
  | 'collecting'
  | 'validating'
  | 'installing'
  | 'building'
  | 'capturing'
  | 'complete';

export function createRunId(taskId: string, framework: string, modelId: string, backend: Backend): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${taskId}-${framework}-${modelId}-${backend}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface RunResult {
  runId: string;
  taskId: string;
  framework: string;
  backend: Backend;
  model: string;
  provider?: string;
  apiModel?: string;
  environment: { node: string; vite: string; react: string; reactDom: string };
  status: string;
  phase?: RunPhase;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  outputDir: string;
  error?: string;
  files?: string[];
  dependencies?: Record<string, string>;
  exitCode?: number | null;
  discoveredRoutes?: string[];
  captures?: Capture[];
  agent?: AgentSummary;
  usage?: TokenUsage;
  generationStopReason?: string;
  submissionStatus?: 'valid' | 'invalid' | 'not_collected';
  buildStatus?: string;
  infrastructureReason?: string;
  timings?: Record<string, number>;
  batch?: { batchId: string; trialId: string; attempt: number; execution: number };
  harbor?: { jobId?: string; trialId?: string };
  simulated?: boolean;
  simulationMode?: 'docker' | 'local';
}

export async function execute({
  taskPath,
  framework,
  responseFile,
  modelEntry,
  backend = 'direct',
  agentOptions = backend === 'direct'
    ? {
        ...DEFAULT_BUDGET,
        timeoutMs: modelEntry?.settings.timeoutMs ?? DEFAULT_BUDGET.timeoutMs,
      }
    : DEFAULT_BUDGET,
  runId: requestedRunId,
  root = ROOT,
  batch,
  runtimeEndpoint,
  expectedFingerprint,
  environment: suppliedEnvironment,
  signal,
  services = {},
}: {
  taskPath: string;
  framework: string;
  responseFile?: string;
  modelEntry?: ModelEntry;
  backend?: Backend;
  agentOptions?: GenerationBudget;
  runId?: string;
  root?: string;
  batch?: RunResult['batch'];
  runtimeEndpoint?: RuntimeEndpoint;
  expectedFingerprint?: string;
  environment?: ExecutionEnvironment;
  signal?: AbortSignal;
  services?: {
    resolveEnvironment?: typeof resolveEnvironment;
    generator?: Generator;
    render?: typeof renderInDocker;
    runtime?: RuntimeSession;
  };
}): Promise<RunResult> {
  getGenerator(backend);
  if (Boolean(responseFile) === Boolean(modelEntry))
    throw new Error('Provide exactly one of responseFile or modelEntry');
  if (backend !== 'direct' && !modelEntry)
    throw new Error('Agent unsupported --response-file; specify a model');
  validateBudget(agentOptions);
  const task = validateTask(JSON.parse(await readFile(resolve(taskPath), 'utf8')));
  const messages = createMessages(task, framework, backend);
  const modelId = modelEntry?.id ?? 'response-file';
  const runId = requestedRunId ?? createRunId(task.id, framework, modelId, backend);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(runId)) throw new Error('Invalid runId');
  const outputDir = join(root, '.runs', runId);
  const workspace = join(outputDir, 'workspace');
  await mkdir(outputDir, { recursive: true });
  await writeFile(
    join(outputDir, '.execution-claim'),
    JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
    { flag: 'wx' },
  );
  const environment = { node: process.version, ...ENVIRONMENT_VERSIONS };
  await writeFile(
    join(outputDir, 'prompt.json'),
    JSON.stringify(
      {
        task,
        framework,
        backend,
        messages,
        ...(backend !== 'direct' ? { agentOptions, workspaceMode: 'docker' } : {}),
        viewports: VIEWPORTS,
        environment,
      },
      null,
      2,
    ),
  );
  const result: RunResult = {
    runId,
    taskId: task.id,
    framework,
    backend,
    model: modelId,
    ...(modelEntry ? { provider: modelEntry.provider, apiModel: modelEntry.settings.model } : {}),
    environment,
    status: 'pending',
    phase: 'preparing',
    startedAt: new Date().toISOString(),
    outputDir,
    submissionStatus: 'not_collected',
    timings: {},
    ...(batch ? { batch } : {}),
  };
  const saveResult = async () => {
    result.updatedAt = new Date().toISOString();
    if (result.status !== 'pending') result.finishedAt = result.updatedAt;
    if (result.status === 'rendered') result.phase = 'complete';
    await atomicJson(join(outputDir, 'result.json'), result);
  };
  await saveResult();
  const events = new EventWriter(outputDir, runId, backend, [modelEntry?.settings.apiKey ?? '']);
  const totalStart = Date.now();
  let resolved: ExecutionEnvironment | undefined;
  let connected: RuntimeSession | undefined;
  let manifestWritten = false;
  const transition = async (phase: RunPhase) => {
    result.phase = phase;
    await events.emit('run.phase', { phase });
    await saveResult();
  };
  try {
    await events.emit('run.created', { taskId: task.id, framework });
    signal?.throwIfAborted();
    const preparationStart = Date.now();
    resolved = suppliedEnvironment ?? (await (services.resolveEnvironment ?? resolveEnvironment)([backend]));
    if (expectedFingerprint) {
      const actual = trialFingerprint({
        task: sha256(await readFile(taskPath)),
        model: modelEntry!,
        backend,
        framework,
        messages,
        environment: resolved,
        provenance: await provenance(framework),
        budget: agentOptions,
      });
      if (actual !== expectedFingerprint)
        throw new InfrastructureError(
          'Batch inputs changed after planning; no model was called for this trial. Use a new batch ID',
          'input_changed',
        );
    }
    await createManifest({
      runId,
      outputDir,
      taskPath,
      task,
      messages,
      framework,
      backend,
      model: modelEntry,
      responseFile,
      budget: agentOptions,
      environment: resolved,
      batch,
    });
    manifestWritten = true;
    result.timings!.preparing = Date.now() - preparationStart;
    connected = services.runtime ?? (runtimeEndpoint ? new HarborSession(runtimeEndpoint) : undefined);
    await transition('generating');
    await events.emit('generation.started', { backend });
    signal?.throwIfAborted();
    const generationStart = Date.now();
    const generated = await (services.generator ?? getGenerator(backend)).generate({
      runId,
      outputDir,
      framework,
      task,
      messages,
      model: modelEntry,
      responseFile,
      budget: agentOptions,
      environment: resolved,
      runtime: backend !== 'direct' ? connected : undefined,
      events,
      signal,
    });
    signal?.throwIfAborted();
    result.timings!.generating = Date.now() - generationStart;
    result.usage = generated.usage;
    result.agent = generated.agent;
    result.generationStopReason = generated.stopReason;
    await events.emit('generation.finished', { stopReason: generated.stopReason, usage: generated.usage });
    await transition('validating');
    validateFiles(generated.files, framework);
    const dependencies = parseDependencies(generated.files);
    result.submissionStatus = 'valid';
    result.files = [...generated.files.keys()];
    result.dependencies = dependencies;
    await events.emit('submission.validated', { files: result.files, dependencies });
    await writeWorkspace(workspace, framework, generated.files, join(outputDir, 'input/template'));
    const before = await fileHashes(join(outputDir, 'input/template'));
    const after = await fileHashes(workspace);
    await writeFile(
      join(outputDir, 'source-diff.json'),
      JSON.stringify(
        {
          added: Object.keys(after).filter((path) => !before[path]),
          modified: Object.keys(after).filter((path) => before[path] && before[path] !== after[path]),
          deleted: Object.keys(before).filter((path) => !after[path]),
          before,
          after,
        },
        null,
        2,
      ),
    );
    const validationStart = Date.now();
    let validationPhase: 'installing' | 'building' | 'capturing' | undefined;
    let phaseStart = Date.now();
    const eventStage = (phase: string) =>
      phase === 'capturing' ? 'capture' : phase === 'installing' ? 'dependency.install' : 'build';
    Object.assign(
      result,
      await (services.render ?? renderInDocker)(
        workspace,
        outputDir,
        dependencies,
        resolved,
        async (phase) => {
          if (validationPhase) {
            result.timings![validationPhase] = Date.now() - phaseStart;
            await events.emit(`${eventStage(validationPhase)}.finished`, {
              success: true,
              elapsedMs: result.timings![validationPhase],
            });
          }
          validationPhase = phase;
          phaseStart = Date.now();
          await transition(phase);
          await events.emit(`${eventStage(phase)}.started`);
        },
        backend === 'direct' ? connected : undefined,
      ),
    );
    if (validationPhase) {
      result.timings![validationPhase] = Date.now() - phaseStart;
      await events.emit(`${eventStage(validationPhase)}.finished`, {
        success: result.status === 'rendered',
        status: result.status,
        elapsedMs: result.timings![validationPhase],
      });
    }
    result.buildStatus = result.status;
    result.timings!.validation = Date.now() - validationStart;
    await events.emit('validation.finished', { status: result.status, captures: result.captures?.length });
  } catch (error) {
    if (!manifestWritten) {
      await createManifest({
        runId,
        outputDir,
        taskPath,
        task,
        messages,
        framework,
        backend,
        model: modelEntry,
        responseFile,
        budget: agentOptions,
        environment: resolved,
        batch,
      }).catch(() => {});
    }
    if (signal?.aborted) {
      result.status = 'interrupted';
      result.generationStopReason = 'interrupted';
    } else if (error instanceof GenerationError) {
      result.status = error.status;
      result.generationStopReason = error.stopReason;
      result.usage = error.usage;
      result.agent = error.agent;
      if (error.status === 'format_error') {
        result.submissionStatus = 'invalid';
        result.phase = 'validating';
      }
    } else if (error instanceof InfrastructureError) {
      result.status = 'infrastructure_error';
      result.infrastructureReason = error.reason;
    } else {
      result.status = result.phase === 'validating' ? 'format_error' : 'runner_error';
      if (result.status === 'format_error') result.submissionStatus = 'invalid';
    }
    result.error = events.redact(error instanceof Error ? error.message : String(error));
    await events.emit('run.error', {
      status: result.status,
      reason: result.infrastructureReason,
      error: result.error,
    });
  } finally {
    await connected?.close().catch(() => {});
    result.timings!.total = Date.now() - totalStart;
    await saveResult();
    await events.emit('run.finished', {
      status: result.status,
      stopReason: result.generationStopReason,
      timings: result.timings,
    });
    await events.flush();
  }
  return result;
}
