import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile, cp, mkdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { ROOT } from '../paths.ts';
import { publicModel } from '../models/config.ts';
import type { ModelEntry } from '../models/types.ts';
import { ENVIRONMENT_VERSIONS, type Message, type Task } from './prompt.ts';
import { HARBOR_VERSION, type ExecutionEnvironment } from '../runtime/environment.ts';
import type { GenerationBudget } from './budget.ts';

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value))
        .join(',') +
      '}'
    );
  return JSON.stringify(value) ?? 'null';
}
export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
export async function fileHashes(directory: string, prefix = ''): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const entry of (await readdir(join(directory, prefix), { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (entry.name === '__pycache__') continue;
    const path = join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`template/configuration must not contain symlink: ${path}`);
    if (entry.isDirectory()) Object.assign(entries, await fileHashes(directory, path));
    else entries[path] = sha256(await readFile(join(directory, path)));
  }
  return entries;
}
export async function provenance(framework: string) {
  const templateFiles = await fileHashes(join(ROOT, 'templates', framework));
  const sourceFiles = await fileHashes(join(ROOT, 'src'));
  const agents = await fileHashes(join(ROOT, 'agents'));
  const configs: Record<string, string> = {};
  for (const path of [
    'package.json',
    'bun.lock',
    'docker/package.json',
    'docker/package-lock.json',
    'prompts/system.md',
    'config/runtime.json',
    'config/models.json',
    'docker/Dockerfile',
  ])
    configs[path] = sha256(await readFile(join(ROOT, path)));
  return {
    templateFiles,
    templateSha256: sha256(canonical(templateFiles)),
    pipelineSha256: sha256(canonical({ sourceFiles, agents, configs })),
    sources: configs,
  };
}

// Planning and worker validation must hash the same inputs, excluding credentials.
export function trialFingerprint(input: {
  task: string;
  model: ModelEntry;
  backend: string;
  framework: string;
  messages: Message[];
  environment: ExecutionEnvironment;
  provenance: Awaited<ReturnType<typeof provenance>>;
  budget: GenerationBudget;
}) {
  return sha256(canonical({ ...input, model: publicModel(input.model) }));
}

export async function createManifest(input: {
  runId: string;
  outputDir: string;
  taskPath: string;
  task: Task;
  messages: Message[];
  framework: string;
  backend: string;
  model?: ModelEntry;
  responseFile?: string;
  budget: GenerationBudget;
  environment?: ExecutionEnvironment;
  batch?: { batchId: string; trialId: string; attempt: number; execution: number };
}) {
  const state = await provenance(input.framework);
  const manifest = {
    schemaVersion: 1,
    runId: input.runId,
    createdAt: new Date().toISOString(),
    task: {
      ...input.task,
      path: relative(ROOT, resolve(input.taskPath)),
      sha256: sha256(await readFile(input.taskPath)),
      specSha256: sha256(input.task.spec),
    },
    framework: input.framework,
    backend: {
      id: input.backend,
      version: input.backend === 'openhands' ? '1.59.0' : input.backend === 'claude-code' ? '2.1.187' : '1',
      tools:
        input.backend === 'openhands'
          ? ['terminal', 'file_editor', 'browser']
          : input.backend === 'claude-code'
            ? ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep']
            : [],
      iterationUnit:
        input.backend === 'openhands' ? 'sdk_iteration' : input.backend === 'claude-code' ? 'cli_turn' : null,
      ...(input.backend === 'openhands'
        ? {
            toolConfig: { browser: { headless: true, chromiumSandbox: false } },
            tokenBudgetEnforcement: 'response-boundary; may exceed by one completion',
          }
        : {}),
    },
    model: input.model
      ? publicModel(input.model)
      : { id: 'response-file', responseSha256: sha256(await readFile(input.responseFile!)) },
    prompt: {
      systemSha256: sha256(input.messages[0].content),
      userSha256: sha256(input.messages[1].content),
      messages: input.messages,
    },
    budget:
      input.backend === 'direct'
        ? {
            wallTimeMs: input.model ? input.budget.timeoutMs : null,
            maxModelCalls: 1,
            transportRetries: input.model?.settings.transportRetries ?? 0,
          }
        : input.budget,
    runtime: {
      orchestratorNode: process.version,
      harborVersion: HARBOR_VERSION,
      generation: input.backend === 'direct' ? 'host' : 'docker',
      validation: 'docker',
      ...(input.environment ?? { preflight: 'unavailable' }),
      versions: ENVIRONMENT_VERSIONS,
    },
    template: { sha256: state.templateSha256, files: state.templateFiles },
    provenance: state,
    ...(input.batch ? { batch: input.batch } : {}),
  };
  await mkdir(join(input.outputDir, 'input'), { recursive: true });
  await cp(join(ROOT, 'templates', input.framework), join(input.outputDir, 'input/template'), {
    recursive: true,
  });
  // Localize the template's <html lang> to the task language. Every later step (agent workspace,
  // final workspace, fixed-file checks) reads input/template, so they all see the same version.
  const entry = join(input.outputDir, 'input/template/index.html');
  const html = await readFile(entry, 'utf8').catch(() => null);
  if (html !== null)
    await writeFile(entry, html.replace(/(<html\b[^>]*\blang=")[^"]*(")/i, `$1${input.task.language}$2`));
  // wx is also an execution claim: a run can never silently overwrite another run.
  await writeFile(join(input.outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  return manifest;
}
