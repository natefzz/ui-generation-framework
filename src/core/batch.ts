import { mkdir, readFile, writeFile, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from '../paths.ts';
import { loadModels } from '../models/config.ts';
import type { ModelEntry } from '../models/types.ts';
import { ENVIRONMENT_VERSIONS, validateTask } from './prompt.ts';
import { DEFAULT_BUDGET } from './budget.ts';
import { createRunId, type RunResult } from './run.ts';
import { harborPython, type ExecutionEnvironment } from '../runtime/environment.ts';
import { controllerEnvironment } from '../runtime/process.ts';
import { atomicJson } from './records.ts';
import { planBatch, type BatchState, type BatchManifest } from './batchPlan.ts';

export async function refreshBatch(
  root: string,
  manifest: BatchManifest,
  state: BatchState,
): Promise<BatchState> {
  const summary: BatchState['summary'] = {
    planned: manifest.trials.length,
    queued: 0,
    running: 0,
    finished: 0,
    interrupted: 0,
    results: {},
  };
  for (const trial of manifest.trials) {
    const latest = state.trials[trial.trialId]?.at(-1);
    if (!latest) {
      summary.queued++;
      continue;
    }
    if (latest.state !== 'interrupted') {
      try {
        const result = JSON.parse(
          await readFile(join(root, '.runs', latest.runId, 'result.json'), 'utf8'),
        ) as RunResult;
        if (result.status === 'interrupted') {
          latest.state = 'interrupted';
          latest.status = result.status;
        } else if (result.status !== 'pending') {
          latest.state = 'finished';
          latest.status = result.status;
        } else if (latest.state === 'queued' && result.phase !== 'queued') latest.state = 'running';
      } catch {
        /* A queued trial may not yet have a result file. */
      }
    }
    summary[latest.state]++;
    if (latest.status) summary.results[latest.status] = (summary.results[latest.status] ?? 0) + 1;
  }
  state.summary = summary;
  state.updatedAt = new Date().toISOString();
  return state;
}

export async function runBatch(
  config: unknown,
  options: {
    root?: string;
    resume?: boolean;
    signal?: AbortSignal;
    models?: ModelEntry[];
    environment?: ExecutionEnvironment;
    onUpdate?: (state: BatchState) => void;
  } = {},
): Promise<BatchState> {
  const root = options.root ?? ROOT;
  const models = options.models ?? (await loadModels());
  const manifest = await planBatch(config, { root, models, environment: options.environment });
  const directory = join(root, '.batches', manifest.batchId);
  // An OS PID-backed lock prevents simultaneous CLI/Viewer/resume submissions.
  const lockPath = join(directory, 'execution.lock');
  try {
    const lock = await open(lockPath, 'wx');
    await lock.writeFile(String(process.pid));
    await lock.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const pid = Number(await readFile(lockPath, 'utf8'));
    try {
      process.kill(pid, 0);
      throw new Error('This batch is already running and cannot be started twice', { cause: error });
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw probe;
    }
    await unlink(lockPath);
    const lock = await open(lockPath, 'wx');
    await lock.writeFile(String(process.pid));
    await lock.close();
  }
  const state = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) as BatchState;
  try {
    await refreshBatch(root, manifest, state);
    if (Object.keys(state.trials).length && !options.resume)
      throw new Error(
        'This batch already has execution records. Use --resume for incomplete trials or specify a new ID',
      );
    for (const executions of Object.values(state.trials)) {
      const last = executions.at(-1)!;
      if (last.state !== 'finished') last.state = 'interrupted';
    }
    const remaining = manifest.trials.filter(
      (trial) => state.trials[trial.trialId]?.at(-1)?.state !== 'finished',
    );
    if (!remaining.length) {
      state.status = 'finished';
      return state;
    }
    const jobsDir = join(directory, 'harbor');
    const jobName = 'execution-' + crypto.randomUUID();
    const taskDirs: string[] = [];
    const requests = [];
    for (const trial of remaining) {
      const executions = (state.trials[trial.trialId] ??= []);
      const execution = executions.length + 1;
      const runId = createRunId(trial.taskId, trial.framework, trial.modelId, trial.backend);
      executions.push({ execution, runId, state: 'queued' });
      const outputDir = join(root, '.runs', runId);
      await mkdir(outputDir, { recursive: true });
      const task = validateTask(JSON.parse(await readFile(join(root, trial.taskPath), 'utf8')));
      await writeFile(
        join(outputDir, 'prompt.json'),
        JSON.stringify({ task, framework: trial.framework, backend: trial.backend }, null, 2),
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
        environment: { node: process.version, ...ENVIRONMENT_VERSIONS },
        batch: { batchId: manifest.batchId, trialId: trial.trialId, attempt: trial.attempt, execution },
      });
      const taskDir = join(directory, 'harbor-tasks', jobName, runId);
      await mkdir(join(taskDir, 'environment'), { recursive: true });
      await writeFile(join(taskDir, 'instruction.md'), runId);
      const image =
        trial.backend === 'direct'
          ? manifest.environment.validationImage
          : trial.backend === 'claude-code'
            ? manifest.environment.claudeImage!
            : manifest.environment.agentImage!;
      const settings = manifest.environment.settings;
      await writeFile(
        join(taskDir, 'task.toml'),
        `[environment]\ndocker_image = ${JSON.stringify(image.id)}\ncpus = ${settings.cpus}\nmemory_mb = ${settings.memoryMb}\nworkdir = "/opt/bench/workspace"\nnetwork_mode = ${JSON.stringify(trial.backend === 'direct' ? settings.validationNetwork : settings.generationNetwork)}\n[agent]\nuser = "1000:1000"\ntimeout_sec = 1800\n`,
      );
      await writeFile(
        join(taskDir, 'environment/docker-compose.yaml'),
        JSON.stringify({
          services: {
            main: { user: 'root', security_opt: ['no-new-privileges:true'], init: true, pids_limit: 512 },
          },
        }),
      );
      taskDirs.push(taskDir);
      requests.push({
        runId,
        root,
        taskPath: join(root, trial.taskPath),
        framework: trial.framework,
        backend: trial.backend,
        expectedFingerprint: trial.fingerprint,
        modelEntry: models.find((model) => model.id === trial.modelId)!,
        agentOptions: manifest.config.agentOptions,
        environment: manifest.environment,
        nodeExecutable: process.execPath,
        batch: { batchId: manifest.batchId, trialId: trial.trialId, attempt: trial.attempt, execution },
      });
    }
    state.status = 'running';
    state.harborJobs.push({ name: jobName });
    await atomicJson(join(directory, 'state.json'), await refreshBatch(root, manifest, state));
    options.onUpdate?.(state);
    const input = {
      jobName,
      jobsDir,
      taskDirs,
      executions: requests,
      concurrency: manifest.config.concurrency,
      modelConcurrency: manifest.config.modelConcurrency,
      providerConcurrency: manifest.config.providerConcurrency,
      trialTimeoutMs: (manifest.config.agentOptions?.timeoutMs ?? DEFAULT_BUDGET.timeoutMs) + 1_200_000,
    };
    const child = spawn(harborPython(), [join(ROOT, 'agents/harbor_batch.py')], {
      cwd: ROOT,
      env: controllerEnvironment({ HARBOR_PYTHON: harborPython() }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const secrets = models
      .map((model) => model.settings.apiKey)
      .filter((value): value is string => Boolean(value));
    let output = '';
    const append = (chunk: Buffer) => {
      output = (
        output + secrets.reduce((text, key) => text.split(key).join('[REDACTED]'), chunk.toString())
      ).slice(-2_000_000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.stdin.on('error', () => {});
    const abort = () => child.kill('SIGTERM');
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    child.stdin.end(JSON.stringify(input));
    let updating = false;
    const timer = setInterval(() => {
      if (updating) return;
      updating = true;
      void refreshBatch(root, manifest, state)
        .then((value) => atomicJson(join(directory, 'state.json'), value))
        .then(() => options.onUpdate?.(state))
        .finally(() => {
          updating = false;
        });
    }, 1000);
    let code: number | null;
    try {
      code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
    } finally {
      clearInterval(timer);
      options.signal?.removeEventListener('abort', abort);
      while (updating) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await writeFile(join(directory, jobName + '.log'), output);
    for (const line of output.trim().split('\n').reverse()) {
      try {
        const completion = JSON.parse(line);
        if (completion.jobId) {
          state.harborJobs.at(-1)!.id = completion.jobId;
          break;
        }
      } catch {
        continue;
      }
    }
    await refreshBatch(root, manifest, state);
    for (const trial of remaining) {
      const last = state.trials[trial.trialId].at(-1)!;
      if (last.state === 'finished') continue;
      const outputDir = join(root, '.runs', last.runId);
      await mkdir(outputDir, { recursive: true });
      const interrupted = code === 130 || options.signal?.aborted;
      const result = {
        ...JSON.parse(await readFile(join(outputDir, 'result.json'), 'utf8')),
        status: interrupted ? 'interrupted' : 'infrastructure_error',
        infrastructureReason: interrupted ? 'cancelled' : 'harbor_trial_failed',
        error: interrupted
          ? 'Batch execution interrupted; resume creates a new execution'
          : 'Harbor trial incomplete, see batch execution logs',
        finishedAt: new Date().toISOString(),
      };
      await atomicJson(join(outputDir, 'result.json'), result);
      last.state = interrupted ? 'interrupted' : 'finished';
      last.status = result.status;
    }
    state.status = options.signal?.aborted || code === 130 ? 'interrupted' : 'finished';
    return state;
  } finally {
    await atomicJson(join(directory, 'state.json'), await refreshBatch(root, manifest, state));
    await unlink(lockPath);
    options.onUpdate?.(state);
  }
}
