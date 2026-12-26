import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT } from '../paths.ts';
import { atomicJson } from './records.ts';
import { loadModels } from '../models/config.ts';
import type { ModelEntry } from '../models/types.ts';
import { createMessages, isFramework, validateTask, type Backend } from './prompt.ts';
import { DEFAULT_BUDGET, validateBudget, type GenerationBudget } from './budget.ts';
import { canonical, sha256, provenance, trialFingerprint } from './manifest.ts';
import { getGenerator } from '../generation/index.ts';
import { resolveEnvironment, type ExecutionEnvironment } from '../runtime/environment.ts';

export interface BatchConfig {
  id: string;
  tasks: string[];
  models: string[];
  backends: Backend[];
  frameworks: string[];
  nAttempts?: number;
  concurrency?: number;
  agentOptions?: GenerationBudget;
  providerConcurrency?: Record<string, number>;
  modelConcurrency?: Record<string, number>;
}
export function* batchCombinations<Task, Model>(config: BatchConfig, tasks: Task[], models: Model[]) {
  const attempts = Array.from({ length: config.nAttempts ?? 1 }, (_, index) => index + 1);
  for (const task of tasks)
    for (const model of models)
      for (const backend of config.backends)
        for (const framework of config.frameworks) yield { task, model, backend, framework, attempts };
}

export interface PlannedTrial {
  trialId: string;
  taskPath: string;
  taskId: string;
  taskSha256: string;
  modelId: string;
  backend: Backend;
  framework: string;
  attempt: number;
  fingerprint: string;
}
export interface BatchManifest {
  schemaVersion: 1;
  batchId: string;
  createdAt: string;
  fingerprint: string;
  config: BatchConfig;
  environment: ExecutionEnvironment;
  trials: PlannedTrial[];
}
export interface BatchExecution {
  execution: number;
  runId: string;
  state: 'queued' | 'running' | 'finished' | 'interrupted';
  status?: string;
}
export interface BatchState {
  batchId: string;
  status: 'planned' | 'running' | 'finished' | 'interrupted';
  updatedAt: string;
  trials: Record<string, BatchExecution[]>;
  harborJobs: Array<{ name: string; id?: string }>;
  summary: {
    planned: number;
    queued: number;
    running: number;
    finished: number;
    interrupted: number;
    results: Record<string, number>;
  };
}
function positive(value: unknown, name: string, maximum = 1000): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0 || Number(value) > maximum)
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
}
function stringList(value: unknown, name: string): asserts value is string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((v) => typeof v !== 'string') ||
    new Set(value).size !== value.length
  )
    throw new Error(`${name} must be a nonempty list of unique strings`);
}
export function validateBatchConfig(value: unknown): BatchConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('batch configuration must be a JSON object');
  const config = value as BatchConfig;
  const allowed = [
    'id',
    'tasks',
    'models',
    'backends',
    'frameworks',
    'nAttempts',
    'concurrency',
    'agentOptions',
    'providerConcurrency',
    'modelConcurrency',
  ];
  if (Object.keys(config).some((key) => !allowed.includes(key)))
    throw new Error('batch configuration contains unknown parameters');
  if (typeof config.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(config.id))
    throw new Error('Invalid batch id');
  for (const key of ['tasks', 'models', 'backends', 'frameworks'] as const) stringList(config[key], key);
  for (const path of config.tasks)
    if (!/^tasks\/[a-zA-Z0-9_./-]+\.json$/.test(path) || path.split('/').includes('..'))
      throw new Error(`Invalid task path: ${path}`);
  for (const id of config.backends) getGenerator(id);
  for (const framework of config.frameworks)
    if (!isFramework(framework)) throw new Error(`Invalid framework: ${framework}`);
  positive(config.nAttempts ?? 1, 'nAttempts', 100);
  positive(config.concurrency ?? 2, 'concurrency', 32);
  if (
    config.tasks.length *
      config.models.length *
      config.backends.length *
      config.frameworks.length *
      (config.nAttempts ?? 1) >
    10000
  )
    throw new Error('A batch can schedule at most 10000 trials');
  for (const key of ['providerConcurrency', 'modelConcurrency'] as const) {
    const limits = config[key];
    if (limits !== undefined && (!limits || typeof limits !== 'object' || Array.isArray(limits)))
      throw new Error(`${key} must be an object`);
    for (const value of Object.values(limits ?? {})) positive(value, key, 32);
  }
  const agentOptions = { ...DEFAULT_BUDGET, ...config.agentOptions };
  validateBudget(agentOptions);
  return { ...config, nAttempts: config.nAttempts ?? 1, concurrency: config.concurrency ?? 2, agentOptions };
}

export async function planBatch(
  value: unknown,
  services: { root?: string; models?: ModelEntry[]; environment?: ExecutionEnvironment } = {},
): Promise<BatchManifest> {
  const config = validateBatchConfig(value);
  const root = services.root ?? ROOT;
  const models = services.models ?? (await loadModels());
  const selected = config.models.map((id) => {
    const model = models.find((model) => model.id === id);
    if (!model) throw new Error(`Enabled model not found: ${id}`);
    return model;
  });
  for (const id of Object.keys(config.modelConcurrency ?? {}))
    if (!config.models.includes(id)) throw new Error(`modelConcurrency contains an unselected model: ${id}`);
  for (const provider of Object.keys(config.providerConcurrency ?? {}))
    if (!selected.some((model) => model.provider === provider))
      throw new Error(`providerConcurrency contains an unselected provider: ${provider}`);
  const environment = services.environment ?? (await resolveEnvironment(config.backends));
  const identities = await Promise.all(config.frameworks.map((framework) => provenance(framework)));
  const inputs = await Promise.all(
    config.tasks.map(async (path) => {
      const raw = await readFile(join(root, path), 'utf8');
      return { path, task: validateTask(JSON.parse(raw)), hash: sha256(raw) };
    }),
  );
  if (new Set(inputs.map((input) => input.task.id)).size !== inputs.length)
    throw new Error('Selected tasks have duplicate IDs; each task must have a unique ID');
  const trials: PlannedTrial[] = [];
  for (const { task: input, model, backend, framework, attempts } of batchCombinations(
    config,
    inputs,
    selected,
  )) {
    const messages = createMessages(input.task, framework, backend);
    const fingerprint = trialFingerprint({
      task: input.hash,
      model,
      backend,
      framework,
      messages,
      environment,
      provenance: identities[config.frameworks.indexOf(framework)],
      budget: config.agentOptions!,
    });
    for (const attempt of attempts)
      trials.push({
        trialId: fingerprint.slice(0, 20) + '-' + attempt,
        taskPath: input.path,
        taskId: input.task.id,
        taskSha256: input.hash,
        modelId: model.id,
        backend,
        framework,
        attempt,
        fingerprint,
      });
  }
  if (trials.length > 10000) throw new Error('A batch can schedule at most 10000 trials');
  const fingerprint = sha256(canonical({ config, identities, trials, environment }));
  const manifest: BatchManifest = {
    schemaVersion: 1,
    batchId: config.id,
    createdAt: new Date().toISOString(),
    fingerprint,
    config,
    environment,
    trials,
  };
  const directory = join(root, '.batches', config.id);
  await mkdir(directory, { recursive: true });
  try {
    const existing = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as BatchManifest;
    if (existing.fingerprint !== fingerprint)
      throw new Error(
        'batch id already exists but its configuration, task, prompt, template, model, image, or code has changed; use a new id',
      );
    return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  const state: BatchState = {
    batchId: config.id,
    status: 'planned',
    updatedAt: manifest.createdAt,
    trials: {},
    harborJobs: [],
    summary: {
      planned: trials.length,
      queued: trials.length,
      running: 0,
      finished: 0,
      interrupted: 0,
      results: {},
    },
  };
  await atomicJson(join(directory, 'state.json'), state);
  return manifest;
}
