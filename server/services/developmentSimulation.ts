import { appendFile, mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { execute, createRunId, type RunResult } from '../../src/core/run.ts';
import {
  validateBatchConfig,
  type BatchConfig,
  type BatchState,
  type PlannedTrial,
} from '../../src/core/batchPlan.ts';
import type { ModelEntry } from '../../src/models/types.ts';
import type { Backend } from '../../src/core/prompt.ts';
import { abortRuntimes } from '../../src/runtime/harbor.ts';
import { resolveEnvironment, type ExecutionEnvironment } from '../../src/runtime/environment.ts';
import type { GenerationContext, Generator } from '../../src/generation/types.ts';
import type { RenderResult } from '../../src/validation/render.ts';

const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Development simulation stopped'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(new Error('Development simulation stopped'));
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
const localEnvironment: ExecutionEnvironment = {
  settings: {
    validationImage: 'mock-run-local',
    agentImage: 'mock-run-local',
    claudeImage: 'mock-run-local',
    cpus: 1,
    memoryMb: 1024,
    startupTimeoutMs: 1000,
    generationNetwork: 'no-network',
    validationNetwork: 'no-network',
  },
  validationImage: {
    reference: 'mock-run-local',
    id: 'mock-run-local',
    platform: `${process.platform}/${process.arch}`,
  },
  agentImage: {
    reference: 'mock-run-local',
    id: 'mock-run-local',
    platform: `${process.platform}/${process.arch}`,
  },
  claudeImage: {
    reference: 'mock-run-local',
    id: 'mock-run-local',
    platform: `${process.platform}/${process.arch}`,
  },
};
function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );
}

function sampleFiles(framework: string, taskId: string, spec: string) {
  const title = JSON.stringify(taskId);
  const description = JSON.stringify(spec);
  if (framework === 'react')
    return new Map([
      [
        'src/App.jsx',
        `import React from 'react';\nimport './styles.css';\nexport default function App() {\n  const [done, setDone] = React.useState(false);\n  return <main><p className="eyebrow">Development simulation</p><h1>${title}</h1><p>${description}</p><button onClick={() => setDone(!done)}>{done ? 'Completed' : 'Complete task'}</button><small>This page was generated locally without a model API.</small></main>;\n}\n`,
      ],
      [
        'src/styles.css',
        `*{box-sizing:border-box}body{margin:0;background:#f4f4f5;color:#18181b;font-family:system-ui,sans-serif}main{max-width:720px;margin:12vh auto;padding:32px;background:white;border:1px solid #e4e4e7;border-radius:16px}h1{font-size:clamp(28px,5vw,44px);margin:8px 0 16px}.eyebrow,small{color:#71717a}button{margin:24px 0 16px;padding:10px 16px;border:0;border-radius:8px;background:#18181b;color:white;cursor:pointer}small{display:block}\n`,
      ],
    ]);
  return new Map([
    [
      'index.html',
      `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(taskId)}</title><link rel="stylesheet" href="/src/styles.css"></head><body><main><p class="eyebrow">Development simulation</p><h1>${escapeHtml(taskId)}</h1><p>${escapeHtml(spec)}</p><button id="complete">Complete task</button><small>This page was generated locally without a model API.</small></main><script type="module" src="/src/app.js"></script></body></html>\n`,
    ],
    [
      'src/app.js',
      `const button = document.querySelector('#complete');\nbutton.addEventListener('click', () => { button.textContent = button.textContent === 'Complete task' ? 'Completed' : 'Complete task'; });\n`,
    ],
    [
      'src/styles.css',
      `*{box-sizing:border-box}body{margin:0;background:#f4f4f5;color:#18181b;font-family:system-ui,sans-serif}main{max-width:720px;margin:12vh auto;padding:32px;background:white;border:1px solid #e4e4e7;border-radius:16px}h1{font-size:clamp(28px,5vw,44px);margin:8px 0 16px}.eyebrow,small{color:#71717a}button{margin:24px 0 16px;padding:10px 16px;border:0;border-radius:8px;background:#18181b;color:white;cursor:pointer}small{display:block}\n`,
    ],
  ]);
}

function previewHtml(taskId: string, spec: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(taskId)}</title><link rel="stylesheet" href="/style.css"></head><body><main><p class="eyebrow">Mock run</p><h1>${escapeHtml(taskId)}</h1><p>${escapeHtml(spec)}</p><button id="complete">Complete task</button><small>This preview was created by the local mock renderer.</small></main><script>document.querySelector('#complete').addEventListener('click',event=>{event.currentTarget.textContent=event.currentTarget.textContent==='Complete task'?'Completed':'Complete task'})</script></body></html>`;
}

async function simulateGeneration(context: GenerationContext, backend: Backend, signal?: AbortSignal) {
  const { events, outputDir, messages, model } = context;
  const agent = backend !== 'direct';
  const claude = backend === 'claude-code';
  const usage = { prompt_tokens: 420, completion_tokens: 260, total_tokens: 680 };
  const modelName = model?.settings.model ?? 'development-simulation';
  const files = sampleFiles(context.framework, context.task.id, context.task.spec);
  const agentLog = join(outputDir, 'agent-events.jsonl');

  async function emit(eventType: string, data: Record<string, unknown> = {}, lifecycleType?: string) {
    const event = { ...data, timestamp: new Date().toISOString(), simulated: true };
    const record = { eventType, event };
    if (agent) await appendFile(agentLog, JSON.stringify(record) + '\n');
    if (lifecycleType) await events.emit(lifecycleType, event);
    else await events.emit('sdk.event', { record });
  }

  if (agent) {
    await emit('WorkerReadyEvent', { startupMs: 0 });
    if (claude) {
      await emit('ClaudeRawEvent', { type: 'system', subtype: 'init' });
      await emit('ClaudeRawEvent', {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: messages[1]?.content }] },
      });
    }
    await emit('SystemPromptEvent', {
      system_prompt: messages[0]?.content,
      tools: claude ? ['Write'] : ['file_editor'],
    });
    if (!claude) {
      await emit('MessageEvent', {
        source: 'user',
        llm_message: { role: 'user', content: messages[1]?.content },
      });
      await emit('AgentIterationEvent', { iterationNumber: 1 });
    }
  }

  await emit('ModelRequestEvent', { attempt: 1, model: modelName }, 'llm.request.started');
  await delay(900, signal);
  await emit(
    'ModelResponseEvent',
    { attempt: 1, elapsedMs: 900, usage, stopReason: 'completed' },
    'llm.request.finished',
  );

  if (agent) {
    const responseId = 'mock-response-1';
    const writes = [...files].map(([path, content], index) => ({
      type: 'tool_use',
      id: `mock-write-${index + 1}`,
      name: 'Write',
      input: { file_path: path, content },
    }));
    if (claude) {
      await emit('ClaudeRawEvent', {
        type: 'assistant',
        message: { id: responseId, model: modelName, content: writes },
      });
      await emit('AgentIterationEvent', { iterationNumber: 1 });
    }
    for (const { id, input } of writes) {
      await emit('ActionEvent', {
        id,
        tool_name: 'file_editor',
        tool_call_id: id,
        llm_response_id: responseId,
        action: { command: 'create', path: input.file_path, file_text: input.content },
      });
      await delay(100, signal);
      await emit('ObservationEvent', {
        action_id: id,
        tool_name: 'file_editor',
        tool_call_id: id,
        observation: { is_error: false, content: 'Sample file prepared.' },
      });
    }
    if (claude) {
      await emit('ClaudeRawEvent', {
        type: 'user',
        message: {
          role: 'user',
          content: writes.map(({ id }) => ({
            type: 'tool_result',
            tool_use_id: id,
            content: 'Sample file prepared.',
            is_error: false,
          })),
        },
      });
      await emit('ClaudeRawEvent', { type: 'result', subtype: 'success', num_turns: 1, is_error: false });
    }
  }

  return { files, usage, stopReason: 'completed' };
}

function simulatedServices(
  taskId: string,
  spec: string,
  backend: Backend,
  mode: 'docker' | 'local',
  signal?: AbortSignal,
): {
  generator: Generator;
  render?: (
    workspace: string,
    outputDir: string,
    dependencies: Record<string, string>,
    resolved: ExecutionEnvironment,
    onPhase?: (phase: 'installing' | 'building' | 'capturing') => Promise<void>,
  ) => Promise<RenderResult>;
} {
  const generator: Generator = {
    id: 'development-simulation',
    version: '2',
    generate: (context) => simulateGeneration(context, backend, signal ?? context.signal),
  };
  if (mode === 'docker') return { generator };
  const render = async (
    workspace: string,
    outputDir: string,
    _dependencies: Record<string, string>,
    _resolved: ExecutionEnvironment,
    onPhase?: (phase: 'installing' | 'building' | 'capturing') => Promise<void>,
  ): Promise<RenderResult> => {
    await onPhase?.('installing');
    await delay(450, signal);
    await writeFile(
      join(outputDir, 'install.log'),
      'Mock run: local dependency installation phase completed. Docker was unavailable.\n',
    );
    await onPhase?.('building');
    await delay(600, signal);
    await mkdir(join(workspace, 'dist'), { recursive: true });
    await writeFile(join(workspace, 'dist/index.html'), previewHtml(taskId, spec));
    await writeFile(
      join(workspace, 'dist/style.css'),
      'body{margin:0;background:#f4f4f5;color:#18181b;font-family:system-ui,sans-serif}main{max-width:720px;margin:12vh auto;padding:32px;background:white;border:1px solid #e4e4e7;border-radius:16px}h1{font-size:clamp(28px,5vw,44px)}button{padding:10px 16px;border:0;border-radius:8px;background:#18181b;color:white}small{display:block;color:#71717a;margin-top:16px}',
    );
    await writeFile(
      join(outputDir, 'build.log'),
      'Mock run: local build phase completed and a preview artifact was created.\n',
    );
    await onPhase?.('capturing');
    await delay(350, signal);
    await writeFile(
      join(outputDir, 'preview.log'),
      'Mock run: local desktop and mobile capture phases completed.\n',
    );
    const capture = (viewport: string) => ({
      route: '/',
      viewport,
      status: 200,
      navigationError: null,
      pageErrors: [],
      horizontalOverflow: false,
      screenshot: null,
    });
    return {
      status: 'rendered',
      exitCode: 0,
      discoveredRoutes: ['/'],
      captures: [capture('desktop'), capture('mobile')],
    };
  };
  return { generator, render };
}

async function executeSimulatedTrial(
  root: string,
  trial: PlannedTrial,
  runId: string,
  batch: RunResult['batch'] | undefined,
  config: BatchConfig,
  resolved: ExecutionEnvironment,
  mode: 'docker' | 'local',
  signal?: AbortSignal,
) {
  const task = JSON.parse(await readFile(join(root, trial.taskPath), 'utf8')) as { id: string; spec: string };
  const modelEntry: ModelEntry = {
    id: trial.modelId,
    provider: 'development-simulation',
    settings: {
      url: 'http://development-simulation.invalid/chat/completions',
      model: `simulated-${trial.modelId}`,
      timeoutMs: config.agentOptions?.timeoutMs ?? 600000,
    },
  };
  const services = simulatedServices(task.id, task.spec, trial.backend, mode, signal);
  const result = await execute({
    taskPath: join(root, trial.taskPath),
    framework: trial.framework,
    backend: trial.backend as Backend,
    modelEntry,
    agentOptions: config.agentOptions,
    runId,
    root,
    batch,
    environment: resolved,
    services,
  });
  const finalResult = signal?.aborted
    ? {
        ...result,
        status: 'interrupted',
        generationStopReason: 'interrupted',
        error: 'Mock run stopped',
        simulated: true,
        simulationMode: mode,
      }
    : { ...result, simulated: true, simulationMode: mode };
  const output = join(root, '.runs', result.runId, 'result.json');
  await writeFile(output + '.tmp', JSON.stringify(finalResult, null, 2));
  await rename(output + '.tmp', output);
  return finalResult;
}

async function atomicJson(path: string, value: unknown) {
  await writeFile(`${path}.tmp`, JSON.stringify(value, null, 2));
  await rename(`${path}.tmp`, path);
}

export async function startDevelopmentSimulation(
  root: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<{ runId?: string; batchId?: string }> {
  const config = validateBatchConfig(input);
  const taskData = new Map<string, { id: string; spec: string }>();
  for (const path of config.tasks) {
    const task = JSON.parse(await readFile(join(root, path), 'utf8')) as { id: string; spec: string };
    taskData.set(path, task);
  }
  let simulationEnvironment: ExecutionEnvironment;
  let simulationMode: 'docker' | 'local';
  try {
    simulationEnvironment = await resolveEnvironment(['direct']);
    simulationMode = 'docker';
  } catch {
    simulationEnvironment = localEnvironment;
    simulationMode = 'local';
  }
  const trials: PlannedTrial[] = [];
  for (const taskPath of config.tasks)
    for (const modelId of config.models)
      for (const backend of config.backends)
        for (const framework of config.frameworks) {
          const task = taskData.get(taskPath)!;
          for (let attempt = 1; attempt <= (config.nAttempts ?? 1); attempt++)
            trials.push({
              trialId: `dev-${trials.length + 1}`,
              taskPath,
              taskId: task.id,
              taskSha256: 'development-simulation',
              modelId,
              backend,
              framework,
              attempt,
              fingerprint: `development-simulation-${trials.length + 1}`,
            });
        }
  if (trials.length === 1) {
    const trial = trials[0];
    const runId = createRunId(trial.taskId, trial.framework, trial.modelId, trial.backend);
    const outputDir = join(root, '.runs', runId);
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      join(outputDir, 'prompt.json'),
      JSON.stringify(
        { task: taskData.get(trial.taskPath), framework: trial.framework, backend: trial.backend },
        null,
        2,
      ),
    );
    await atomicJson(join(outputDir, 'result.json'), {
      runId,
      taskId: trial.taskId,
      framework: trial.framework,
      backend: trial.backend,
      model: trial.modelId,
      outputDir,
      status: 'pending',
      phase: 'queued',
      startedAt: new Date().toISOString(),
      simulated: true,
      simulationMode,
    });
    void executeSimulatedTrial(
      root,
      trial,
      runId,
      undefined,
      config,
      simulationEnvironment,
      simulationMode,
    ).catch(async (error) => {
      await atomicJson(join(outputDir, 'result.json'), {
        runId,
        taskId: trial.taskId,
        framework: trial.framework,
        backend: trial.backend,
        model: trial.modelId,
        outputDir,
        status: 'runner_error',
        phase: 'complete',
        error: String(error),
        simulated: true,
        simulationMode,
      }).catch(() => {});
    });
    return { runId };
  }

  const batchId = config.id;
  const directory = join(root, '.batches', batchId);
  await mkdir(directory, { recursive: true });
  const createdAt = new Date().toISOString();
  const runs = trials.map((trial) => ({
    trial,
    runId: createRunId(trial.taskId, trial.framework, trial.modelId, trial.backend),
  }));
  const state: BatchState = {
    batchId,
    status: 'running',
    updatedAt: createdAt,
    trials: {},
    harborJobs: [{ name: `development-${batchId}` }],
    summary: {
      planned: trials.length,
      queued: trials.length,
      running: 0,
      finished: 0,
      interrupted: 0,
      results: {},
    },
  };
  for (const { trial, runId } of runs) {
    state.trials[trial.trialId] = [{ execution: 1, runId, state: 'queued' }];
    const outputDir = join(root, '.runs', runId);
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      join(outputDir, 'prompt.json'),
      JSON.stringify(
        { task: taskData.get(trial.taskPath), framework: trial.framework, backend: trial.backend },
        null,
        2,
      ),
    );
    await atomicJson(join(outputDir, 'result.json'), {
      runId,
      taskId: trial.taskId,
      framework: trial.framework,
      backend: trial.backend,
      model: trial.modelId,
      outputDir,
      status: 'pending',
      phase: 'queued',
      startedAt: createdAt,
      simulated: true,
      simulationMode,
      batch: { batchId, trialId: trial.trialId, attempt: trial.attempt, execution: 1 },
    });
  }
  const manifest = {
    schemaVersion: 1,
    batchId,
    createdAt,
    fingerprint: `development-simulation-${batchId}`,
    simulated: true,
    simulationMode,
    config,
    environment: simulationEnvironment,
    trials,
  };
  await atomicJson(join(directory, 'manifest.json'), manifest);
  await atomicJson(join(directory, 'state.json'), state);
  let stateWrite = Promise.resolve();
  const saveState = () => {
    stateWrite = stateWrite.then(() => atomicJson(join(directory, 'state.json'), state));
    return stateWrite;
  };

  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= runs.length) return;
      const { trial, runId } = runs[index];
      const execution = state.trials[trial.trialId]![0];
      if (signal?.aborted) {
        execution.state = 'interrupted';
        execution.status = 'interrupted';
        state.summary.queued--;
        state.summary.interrupted++;
        state.status =
          state.summary.finished + state.summary.interrupted === state.summary.planned
            ? 'interrupted'
            : 'running';
        state.updatedAt = new Date().toISOString();
        await saveState();
        continue;
      }
      execution.state = 'running';
      state.summary.running++;
      state.summary.queued--;
      await saveState();
      let result: RunResult;
      try {
        result = await executeSimulatedTrial(
          root,
          trial,
          runId,
          { batchId, trialId: trial.trialId, attempt: trial.attempt, execution: 1 },
          config,
          simulationEnvironment,
          simulationMode,
          signal,
        );
      } catch (error) {
        result = {
          runId,
          taskId: trial.taskId,
          framework: trial.framework,
          backend: trial.backend,
          model: trial.modelId,
          environment: { node: process.version, vite: '', react: '', reactDom: '' },
          status: 'runner_error',
          outputDir: join(root, '.runs', runId),
          error: String(error),
          simulated: true,
          simulationMode,
        };
        await atomicJson(join(root, '.runs', runId, 'result.json'), result);
      }
      execution.state = result.status === 'interrupted' ? 'interrupted' : 'finished';
      execution.status = result.status;
      state.summary.running--;
      if (execution.state === 'interrupted') state.summary.interrupted++;
      else state.summary.finished++;
      state.summary.results[result.status] = (state.summary.results[result.status] ?? 0) + 1;
      state.updatedAt = new Date().toISOString();
      if (state.summary.finished + state.summary.interrupted === state.summary.planned)
        state.status = signal?.aborted ? 'interrupted' : 'finished';
      await saveState();
    }
  };
  const stopRuntimes = () => {
    void abortRuntimes();
  };
  signal?.addEventListener('abort', stopRuntimes, { once: true });
  void Promise.all(Array.from({ length: Math.min(config.concurrency ?? 1, runs.length) }, worker))
    .catch(async (error) => {
      state.status = 'interrupted';
      state.updatedAt = new Date().toISOString();
      state.summary.results.runner_error = (state.summary.results.runner_error ?? 0) + 1;
      await saveState().catch(() => {});
      console.error('Development simulation failed:', (error as Error).message);
    })
    .finally(() => signal?.removeEventListener('abort', stopRuntimes));
  return { batchId };
}
