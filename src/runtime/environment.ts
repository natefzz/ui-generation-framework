import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT } from '../paths.ts';
import { command } from './process.ts';

export const HARBOR_VERSION = '0.18.0';
export const CONTAINER_WORKSPACE = '/opt/bench/workspace';
export interface RuntimeSettings {
  validationImage: string;
  agentImage: string;
  claudeImage?: string;
  cpus: number;
  memoryMb: number;
  startupTimeoutMs: number;
  generationNetwork: 'public' | 'no-network';
  validationNetwork: 'public' | 'no-network';
}
export interface ImageIdentity {
  reference: string;
  id: string;
  platform: string;
  versions?: Record<string, string>;
  sourceHashes?: Record<string, string>;
}
export interface ExecutionEnvironment {
  settings: RuntimeSettings;
  validationImage: ImageIdentity;
  agentImage?: ImageIdentity;
  claudeImage?: ImageIdentity;
}
export class InfrastructureError extends Error {
  constructor(
    message: string,
    public reason = 'runtime_failure',
  ) {
    super(message);
  }
}
export async function loadRuntimeSettings(): Promise<RuntimeSettings> {
  const value = JSON.parse(await readFile(join(ROOT, 'config/runtime.json'), 'utf8'));
  const keys = [
    'validationImage',
    'agentImage',
    'claudeImage',
    'cpus',
    'memoryMb',
    'startupTimeoutMs',
    'generationNetwork',
    'validationNetwork',
  ];
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new Error('runtime.json contains unknown parameters');
  for (const key of ['validationImage', 'agentImage', 'claudeImage'])
    if (typeof value[key] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/.test(value[key]))
      throw new Error(`Invalid runtime.${key}`);
  for (const key of ['cpus', 'memoryMb', 'startupTimeoutMs'])
    if (!Number.isSafeInteger(value[key]) || value[key] <= 0)
      throw new Error(`runtime.${key} must be a positive integer`);
  for (const key of ['generationNetwork', 'validationNetwork'])
    if (!['public', 'no-network'].includes(value[key])) throw new Error(`Unsupported network policy: ${key}`);
  return value;
}

export function harborPython(): string {
  return process.env.HARBOR_PYTHON ?? join(ROOT, '.harbor-venv/bin/python');
}
export async function inspectImage(reference: string): Promise<ImageIdentity> {
  const result = await command('docker', ['image', 'inspect', reference, '--format', '{{json .}}'], {
    timeoutMs: 15_000,
  });
  if (result.code !== 0)
    throw new InfrastructureError(
      `Docker image is not ready: ${reference}; run bun run setup:docker`,
      'image_unavailable',
    );
  const image = JSON.parse(result.output);
  const probe = await command(
    'docker',
    [
      'run',
      '--rm',
      '--network=none',
      '--read-only',
      '--entrypoint',
      'node',
      image.Id,
      '-e',
      `
const fs = require('node:fs'), crypto = require('node:crypto'), cp = require('node:child_process');
const paths = ['src/cli/render.ts','src/validation/render.ts','src/validation/output.ts','src/core/prompt.ts','src/paths.ts','src/runtime/environment.ts','src/runtime/harbor.ts','src/runtime/process.ts','agents/export_workspace.py','agents/run_openhands.py','agents/run_claude.py','agents/claude_hook.py','agents/protocol_bridge.py'];
const sourceHashes = Object.fromEntries(paths.filter(p=>fs.existsSync('/opt/bench/'+p)).map(p=>[p,crypto.createHash('sha256').update(fs.readFileSync('/opt/bench/'+p)).digest('hex')]));
const packageJson = JSON.parse(fs.readFileSync('/opt/bench/package.json','utf8'));
console.log(JSON.stringify({versions:{node:process.version,npm:cp.execFileSync('npm',['--version'],{encoding:'utf8'}).trim(),python:cp.execFileSync('python',['--version'],{encoding:'utf8'}).trim(),...packageJson.dependencies},sourceHashes}));`,
    ],
    { timeoutMs: 30_000 },
  );
  if (probe.code !== 0)
    throw new InfrastructureError(`Unable to check image toolchain: ${reference}`, 'invalid_image');
  const metadata = JSON.parse(probe.output);
  return { reference, id: image.Id, platform: `${image.Os}/${image.Architecture}`, ...metadata };
}
export async function resolveEnvironment(agent: boolean | string[]): Promise<ExecutionEnvironment> {
  const settings = await loadRuntimeSettings();
  try {
    const check = await command(harborPython(), [join(ROOT, 'agents/harbor_runtime.py'), '--check'], {
      timeoutMs: 30_000,
    });
    if (check.code !== 0) throw new Error(check.output);
  } catch {
    throw new InfrastructureError(
      'Harbor environment is not ready, run bun run setup:harbor',
      'harbor_unavailable',
    );
  }
  const docker = await command('docker', ['info', '--format', '{{.ServerVersion}}'], {
    timeoutMs: 15_000,
  }).catch(() => null);
  if (!docker || docker.code !== 0)
    throw new InfrastructureError('Docker daemon unavailable, start Docker Desktop', 'docker_unavailable');
  const validationImage = await inspectImage(settings.validationImage);
  const backends = Array.isArray(agent) ? agent : agent ? ['openhands'] : [];
  const agentImage = backends.includes('openhands') ? await inspectImage(settings.agentImage) : undefined;
  const claudeImage = backends.includes('claude-code')
    ? await inspectImage(settings.claudeImage!)
    : undefined;
  if (claudeImage && !claudeImage.sourceHashes?.['agents/protocol_bridge.py'])
    throw new InfrastructureError(
      'Claude Code image is missing the project protocol adapter, run bun run setup:docker',
      'stale_image',
    );
  for (const image of [validationImage, agentImage, claudeImage].filter((image): image is ImageIdentity =>
    Boolean(image),
  )) {
    if (!image.sourceHashes?.['src/cli/render.ts'] || !image.sourceHashes['src/validation/output.ts']) {
      throw new InfrastructureError(
        `Image ${image.reference} needs the new validation entry points; run bun run setup:docker`,
        'stale_image',
      );
    }
    for (const [path, hash] of Object.entries(image.sourceHashes ?? {})) {
      const { createHash } = await import('node:crypto');
      if (
        createHash('sha256')
          .update(await readFile(join(ROOT, path)))
          .digest('hex') !== hash
      )
        throw new InfrastructureError(
          `Image ${image.reference} contains stale ${path}; run bun run setup:docker`,
          'stale_image',
        );
    }
    const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    for (const dependency of ['vite', 'react', 'react-dom', 'playwright'])
      if (image.versions?.[dependency] !== manifest.dependencies[dependency])
        throw new InfrastructureError(
          `Image ${image.reference} has a ${dependency} version that does not match configuration`,
          'version_mismatch',
        );
  }
  if (agentImage && agentImage.platform !== validationImage.platform)
    throw new InfrastructureError('Agent and validation image platform mismatch', 'platform_mismatch');
  if (claudeImage && claudeImage.platform !== validationImage.platform)
    throw new InfrastructureError('Claude Code and validation image platform mismatch', 'platform_mismatch');
  return {
    settings,
    validationImage,
    ...(agentImage ? { agentImage } : {}),
    ...(claudeImage ? { claudeImage } : {}),
  };
}

// Same protocol over child stdin (single run) or a private localhost socket (Harbor Job).

export async function checkOpenHands(): Promise<string> {
  const environment = await resolveEnvironment(true);
  return `Harbor Docker / OpenHands ${environment.agentImage!.id}`;
}
