import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'dotenv';
import { execute, createRunId, type RunResult } from '../../src/core/run.ts';
import { loadModels } from '../../src/models/config.ts';
import { DEFAULT_BUDGET, validateBudget } from '../../src/core/budget.ts';
import { resolveEnvironment, checkOpenHands } from '../../src/runtime/environment.ts';
import { ENVIRONMENT_VERSIONS, isFramework, validateTask } from '../../src/core/prompt.ts';
import { planBatch, validateBatchConfig } from '../../src/core/batchPlan.ts';
import { runBatch } from '../../src/core/batch.ts';
import { startDevelopmentSimulation } from './developmentSimulation.ts';
import { ROOT } from '../paths.ts';

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

async function taskCatalog(
  root: string,
): Promise<Array<{ path: string; id: string; spec: string; language: string }>> {
  const tasks: Array<{ path: string; id: string; spec: string; language: string }> = [];
  async function visit(directory: string, prefix: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await visit(join(directory, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && entry.name.endsWith('.json')) {
        const task = validateTask(JSON.parse(await readFile(join(directory, entry.name), 'utf8')));
        tasks.push({ path: `${prefix}${entry.name}`, ...task });
      }
    }
  }
  await visit(join(root, 'tasks'), 'tasks/');
  return tasks.sort((a, b) => a.path.localeCompare(b.path));
}

export function createRunController(
  root = ROOT,
  services: {
    loadModels?: typeof loadModels;
    execute?: typeof execute;
    checkAgent?: typeof checkOpenHands;
    runBatch?: typeof runBatch;
    planBatch?: typeof planBatch;
    simulationEnabled?: boolean;
  } = {},
) {
  const registry = services.loadModels ?? loadModels;
  const executeRun = services.execute ?? execute;
  const checkAgent = services.checkAgent ?? checkOpenHands;
  let activeRunId: string | null = null;
  let activeBatch: { id: string; abort: AbortController } | null = null;
  const batchRequests = new Map<string, { batchId: string }>();
  let readiness: { time: number; promise: Promise<{ available: boolean; message: string }> } | undefined;
  let claudeReadiness: typeof readiness;
  const requests = new Map<string, { runId: string }>();
  const simulationRequests = new Map<string, { runId?: string; batchId?: string }>();
  const simulationEnabled = services.simulationEnabled ?? process.env.BENCH_DEV_SIMULATION === '1';
  function agentStatus(refresh = false) {
    if (!readiness || refresh || Date.now() - readiness.time > 30_000) {
      readiness = {
        time: Date.now(),
        promise: checkAgent().then(
          () => ({ available: true, message: 'OpenHands is ready' }),
          () => ({
            available: false,
            message:
              'The OpenHands Docker environment is not ready yet. Run bun run setup:harbor and bun run setup:docker, then check again.',
          }),
        ),
      };
    }
    return readiness.promise;
  }
  function claudeStatus(refresh = false) {
    if (!claudeReadiness || refresh || Date.now() - claudeReadiness.time > 30_000) {
      claudeReadiness = {
        time: Date.now(),
        promise: (services.checkAgent ? services.checkAgent() : resolveEnvironment(['claude-code'])).then(
          () => ({ available: true, message: 'Claude Code Docker is ready' }),
          () => ({ available: false, message: 'Claude Code Docker is not ready, run bun run setup:docker' }),
        ),
      };
    }
    return claudeReadiness.promise;
  }
  return {
    root,
    get activeRunId() {
      return activeRunId;
    },
    get activeBatchId() {
      return activeBatch?.id ?? null;
    },
    async simulate(value: unknown) {
      if (!simulationEnabled)
        throw new ApiError(404, 'Development simulation is available only from the viewer dev server');
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new ApiError(400, 'Request must be a JSON object');
      const input = value as Record<string, unknown>;
      if (Object.keys(input).some((key) => !['requestId', 'config'].includes(key)))
        throw new ApiError(400, 'Unsupported simulation parameters');
      if (typeof input.requestId !== 'string' || !/^[a-z0-9-]{16,80}$/i.test(input.requestId))
        throw new ApiError(400, 'Invalid request identifier');
      const existing = simulationRequests.get(input.requestId);
      if (existing) return existing;
      let config;
      try {
        config = validateBatchConfig(input.config);
      } catch (error) {
        throw new ApiError(400, (error as Error).message);
      }
      if (config.models.some((id) => !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(id)))
        throw new ApiError(400, 'Invalid model identifier');
      const tasks = await taskCatalog(root);
      if (config.tasks.some((path) => !tasks.some((task) => task.path === path)))
        throw new ApiError(400, 'The simulation contains a task that does not exist');
      if (activeRunId || activeBatch) throw new ApiError(409, 'A task or batch is already running');
      const total =
        config.tasks.length *
        config.models.length *
        config.backends.length *
        config.frameworks.length *
        config.nAttempts!;
      if (total > 1) {
        try {
          await readFile(join(root, '.batches', config.id, 'manifest.json'), 'utf8');
          throw new ApiError(409, 'A batch with this ID already exists; choose a new batch name');
        } catch (error) {
          if (error instanceof ApiError) throw error;
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      if (total > 1) activeBatch = { id: config.id, abort: new AbortController() };
      else activeRunId = `development-simulation-${input.requestId}`;
      try {
        const receipt = await startDevelopmentSimulation(
          root,
          config,
          total > 1 ? activeBatch?.abort.signal : undefined,
        );
        if (receipt.runId) activeRunId = receipt.runId;
        simulationRequests.set(input.requestId, receipt);
        return receipt;
      } catch (error) {
        activeRunId = null;
        if (activeBatch?.id === config.id) activeBatch = null;
        throw new ApiError(400, (error as Error).message);
      } finally {
        if (total > 1 && activeBatch?.id === config.id) {
          const batchId = config.id;
          const poll = setInterval(async () => {
            try {
              const state = JSON.parse(
                await readFile(join(root, '.batches', batchId, 'state.json'), 'utf8'),
              ) as { status?: string };
              if (state.status === 'finished' || state.status === 'interrupted') {
                clearInterval(poll);
                if (activeBatch?.id === batchId) activeBatch = null;
              }
            } catch {
              /* The background runner will finish or record its error. */
            }
          }, 1000);
          poll.unref?.();
        } else if (total === 1 && activeRunId) {
          const runId = activeRunId;
          const poll = setInterval(async () => {
            try {
              const result = JSON.parse(
                await readFile(join(root, '.runs', runId, 'result.json'), 'utf8'),
              ) as { status?: string };
              if (result.status && result.status !== 'pending') {
                clearInterval(poll);
                if (activeRunId === runId) activeRunId = null;
              }
            } catch {
              /* The queued record will be created before this interval fires. */
            }
          }, 500);
          poll.unref?.();
        }
      }
    },
    async batches() {
      let names: string[];
      try {
        names = (await readdir(join(root, '.batches'), { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const batches = await Promise.all(
        names.map(async (id) => {
          try {
            let error: string | undefined;
            try {
              error = JSON.parse(
                await readFile(join(root, '.batches', id, 'launch-error.json'), 'utf8'),
              ).error;
            } catch {
              /* A batch may have no launch error record. */
            }
            return {
              manifest: JSON.parse(await readFile(join(root, '.batches', id, 'manifest.json'), 'utf8')),
              state: JSON.parse(await readFile(join(root, '.batches', id, 'state.json'), 'utf8')),
              error,
            };
          } catch {
            return null;
          }
        }),
      );
      return batches
        .filter((value): value is NonNullable<typeof value> => value !== null)
        .sort((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));
    },
    async startBatch(value: unknown) {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new ApiError(400, 'Request must be a JSON object');
      const input = value as Record<string, unknown>;
      if (Object.keys(input).some((key) => !['requestId', 'config', 'resume'].includes(key)))
        throw new ApiError(400, 'Unsupported batch parameters');
      if (typeof input.requestId !== 'string' || !/^[a-z0-9-]{16,80}$/i.test(input.requestId))
        throw new ApiError(400, 'Invalid request identifier');
      const existing = batchRequests.get(input.requestId);
      if (existing) return existing;
      let config;
      try {
        config = validateBatchConfig(input.config);
      } catch (error) {
        throw new ApiError(400, (error as Error).message);
      }
      if (config.agentOptions!.maxIterations > 1000 || config.agentOptions!.timeoutMs > 7_200_000)
        throw new ApiError(400, 'Web batches allow at most 1000 iterations and 120 minutes');
      const [tasks, models] = await Promise.all([taskCatalog(root), registry()]);
      if (config.tasks.some((path) => !tasks.some((task) => task.path === path)))
        throw new ApiError(400, 'The batch contains a task that does not exist');
      if (config.models.some((id) => !models.some((model) => model.id === id)))
        throw new ApiError(400, 'The batch contains a disabled model');
      if (activeRunId || activeBatch) throw new ApiError(409, 'A task or batch is already running');
      if (
        config.tasks.length *
          config.models.length *
          config.backends.length *
          config.frameworks.length *
          config.nAttempts! >
        10000
      )
        throw new ApiError(400, 'A batch supports at most 10000 trials');
      try {
        await (services.planBatch ?? planBatch)(config, { root, models });
      } catch (error) {
        throw new ApiError(409, (error as Error).message);
      }
      const duplicate = batchRequests.get(input.requestId);
      if (duplicate) return duplicate;
      if (activeRunId || activeBatch) throw new ApiError(409, 'A task or batch is already running');
      const abort = new AbortController();
      activeBatch = { id: config.id, abort };
      const receipt = { batchId: config.id };
      batchRequests.set(input.requestId, receipt);
      void (services.runBatch ?? runBatch)(config, {
        root,
        models,
        resume: input.resume === true,
        signal: abort.signal,
      })
        .catch(async (error) => {
          const directory = join(root, '.batches', config.id);
          await mkdir(directory, { recursive: true });
          const keys = models
            .map((model) => model.settings.apiKey)
            .filter((key): key is string => Boolean(key));
          const message = keys.reduce((text, key) => text.split(key).join('[REDACTED]'), String(error));
          await writeFile(
            join(directory, 'launch-error.json'),
            JSON.stringify({ error: message, at: new Date().toISOString() }),
          );
        })
        .catch(() => {})
        .finally(() => {
          activeBatch = null;
        });
      return receipt;
    },
    stopBatch(id: string) {
      if (!activeBatch || activeBatch.id !== id)
        throw new ApiError(409, 'This batch is not managed by the current workbench');
      activeBatch.abort.abort();
      return { batchId: id, stopping: true };
    },
    async catalog(refresh = false) {
      const [tasks, models, agent, claude] = await Promise.allSettled([
        taskCatalog(root),
        registry(),
        agentStatus(refresh),
        claudeStatus(refresh),
      ]);
      let env: Record<string, string> = {};
      try {
        env = parse(await readFile(join(root, '.env'), 'utf8'));
      } catch {
        /* Optional local settings. */
      }
      let traceUrl: string | null = null;
      try {
        const url = new URL(process.env.LAMINAR_PROJECT_URL ?? env.LAMINAR_PROJECT_URL ?? '');
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) traceUrl = url.href;
      } catch {
        /* A trace dashboard link is optional. */
      }
      return {
        tasks: tasks.status === 'fulfilled' ? tasks.value : [],
        models:
          models.status === 'fulfilled'
            ? models.value.map(({ id, provider, settings }) => ({
                id,
                provider,
                model: settings.model,
                configuration: {
                  agentStream: settings.agentStream ?? null,
                  maxTokens: settings.maxTokens ?? null,
                  reasoningEffort:
                    typeof settings.extraBody?.reasoning_effort === 'string'
                      ? settings.extraBody.reasoning_effort
                      : null,
                  transportRetries: settings.transportRetries ?? 0,
                },
              }))
            : [],
        errors: [
          tasks.status === 'rejected' ? 'Unable to read tasks, check tasks/ in JSON.' : null,
          models.status === 'rejected'
            ? 'Unable to read model configuration, check config/models.json.'
            : null,
        ].filter(Boolean),
        openhands:
          agent.status === 'fulfilled'
            ? agent.value
            : { available: false, message: 'Unable to check OpenHands environment' },
        claudeCode:
          claude.status === 'fulfilled'
            ? claude.value
            : { available: false, message: 'Unable to check Claude Code environment' },
        defaults: { framework: 'react', backend: 'direct', ...DEFAULT_BUDGET },
        traceUrl,
        activeRunId,
        activeBatchId: activeBatch?.id ?? null,
        backends: [
          { id: 'direct', label: 'One-shot' },
          { id: 'openhands', label: 'OpenHands' },
          { id: 'claude-code', label: 'Claude Code' },
        ],
      };
    },
    async start(value: unknown) {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new ApiError(400, 'Request must be a JSON object');
      const input = value as Record<string, unknown>;
      const allowed = new Set([
        'task',
        'modelId',
        'framework',
        'backend',
        'maxIterations',
        'timeoutMs',
        'requestId',
      ]);
      if (Object.keys(input).some((key) => !allowed.has(key)))
        throw new ApiError(400, 'Request contains unsupported parameters');
      if (typeof input.requestId !== 'string' || !/^[a-z0-9-]{16,80}$/i.test(input.requestId))
        throw new ApiError(400, 'Missing a valid request identifier, refresh the page and try again');
      const existing = requests.get(input.requestId);
      if (existing) return existing;
      if (typeof input.framework !== 'string' || !isFramework(input.framework))
        throw new ApiError(400, 'Select React or HTML');
      if (!['direct', 'openhands', 'claude-code'].includes(String(input.backend)))
        throw new ApiError(400, 'Select a valid backend');
      const options = {
        maxIterations: input.maxIterations === undefined ? DEFAULT_BUDGET.maxIterations : input.maxIterations,
        timeoutMs: input.timeoutMs === undefined ? DEFAULT_BUDGET.timeoutMs : input.timeoutMs,
      };
      try {
        validateBudget(options as typeof DEFAULT_BUDGET);
      } catch {
        throw new ApiError(400, 'Iterations and execution time must be valid positive integers');
      }
      if (Number(options.maxIterations) > 1000 || Number(options.timeoutMs) > 7_200_000)
        throw new ApiError(400, 'Web launches allow at most 1000 iterations and 120 minutes');
      if (input.backend === 'direct' && input.maxIterations !== undefined)
        throw new ApiError(400, 'Maximum iterations only applies to agent backends');
      const [tasks, models] = await Promise.all([taskCatalog(root), registry()]);
      const task = tasks.find((task) => task.path === input.task);
      const modelEntry = models.find((model) => model.id === input.modelId);
      if (!task) throw new ApiError(400, 'The selected task does not exist, refresh the options');
      if (!modelEntry)
        throw new ApiError(400, 'The selected model does not exist or is disabled, refresh the options');
      if (input.backend === 'openhands' && !(await agentStatus()).available)
        throw new ApiError(409, 'OpenHands is not ready, first install SDK and check the environment again');
      if (input.backend === 'claude-code') {
        try {
          await resolveEnvironment(['claude-code']);
        } catch {
          throw new ApiError(409, 'Claude Code Docker environment is not ready, run bun run setup:docker');
        }
      }
      // Recheck after async validation so simultaneous requests cannot start two jobs.
      const duplicate = requests.get(input.requestId);
      if (duplicate) return duplicate;
      if (activeRunId || activeBatch)
        throw new ApiError(
          409,
          'A task or batch is already running, wait for completion before starting another',
        );
      const backend = input.backend as 'direct' | 'openhands' | 'claude-code';
      const runId = createRunId(task.id, input.framework, modelEntry.id, backend);
      activeRunId = runId;
      const outputDir = join(root, '.runs', runId);
      const queued: RunResult = {
        runId,
        taskId: task.id,
        framework: input.framework,
        model: modelEntry.id,
        provider: modelEntry.provider,
        apiModel: modelEntry.settings.model,
        backend,
        environment: { node: process.version, ...ENVIRONMENT_VERSIONS },
        status: 'pending',
        phase: 'queued',
        outputDir,
        startedAt: new Date().toISOString(),
      };
      try {
        await mkdir(outputDir, { recursive: true });
        await writeFile(
          join(outputDir, 'prompt.json'),
          JSON.stringify({ task, framework: input.framework, backend: input.backend }, null, 2),
        );
        await writeFile(join(outputDir, 'result.json'), JSON.stringify(queued, null, 2));
      } catch (error) {
        activeRunId = null;
        throw error;
      }
      requests.set(input.requestId, { runId });
      if (requests.size > 1000) requests.delete(requests.keys().next().value!);
      void executeRun({
        taskPath: join(root, task.path),
        framework: input.framework,
        backend,
        modelEntry,
        agentOptions: options as typeof DEFAULT_BUDGET,
        runId,
        root,
      })
        .catch(async () => {
          let result = queued;
          try {
            result = JSON.parse(await readFile(join(outputDir, 'result.json'), 'utf8'));
          } catch {
            /* Keep the queued record. */
          }
          result.status = 'runner_error';
          result.error = 'The runner stopped unexpectedly. Check terminal output and the run log.';
          result.updatedAt = result.finishedAt = new Date().toISOString();
          await writeFile(join(outputDir, 'result.json'), JSON.stringify(result, null, 2));
        })
        .catch((error) => console.error('Unable to save the run result: ', (error as Error).message))
        .finally(() => {
          activeRunId = null;
        });
      return { runId };
    },
  };
}
