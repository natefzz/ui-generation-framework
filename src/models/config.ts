import { readFile } from 'node:fs/promises';
import { parse } from 'dotenv';
import type { ModelEntry, ModelProtocol } from './types.ts';
const MODELS_CONFIG = new URL('../../config/models.json', import.meta.url);
const ENV_FILE = new URL('../../.env', import.meta.url);
type Parameter = 'temperature' | 'maxTokens' | 'timeoutMs';

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be a JSON object`);
}
function knownKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key))
      throw new Error(
        `${label} contains unsupported parameter ${key}; put provider inference parameters in extraBody`,
      );
}

function optionalParameters(value: Record<string, unknown>, label: string): void {
  if (value.agentStream != null && typeof value.agentStream !== 'boolean')
    throw new Error(`${label}.agentStream must be a boolean`);
  if (
    value.transportRetries != null &&
    (!Number.isSafeInteger(value.transportRetries) ||
      Number(value.transportRetries) < 0 ||
      Number(value.transportRetries) > 5)
  )
    throw new Error(`${label}.transportRetries must be 0 to 5`);
  if (value.extraBody != null) {
    assertRecord(value.extraBody, `${label}.extraBody`);
    for (const key of [
      'model',
      'messages',
      'stream',
      'tools',
      'tool_choice',
      'temperature',
      'max_tokens',
      'max_completion_tokens',
    ]) {
      if (Object.hasOwn(value.extraBody, key)) throw new Error(`${label}.extraBody must not override ${key}`);
    }
    if (/api.?key|authorization|bearer|password|secret|token/i.test(Object.keys(value.extraBody).join(' ')))
      throw new Error(`${label}.extraBody must not contain authentication fields`);
  }
  if (
    value.temperature != null &&
    (typeof value.temperature !== 'number' || !Number.isFinite(value.temperature))
  ) {
    throw new Error(`${label}.temperature must be a number or null`);
  }
  if (value.maxTokens != null && (!Number.isInteger(value.maxTokens) || Number(value.maxTokens) <= 0)) {
    throw new Error(`${label}.maxTokens must be a positive integer or null`);
  }
  if (value.timeoutMs != null && (!Number.isInteger(value.timeoutMs) || Number(value.timeoutMs) <= 0)) {
    throw new Error(`${label}.timeoutMs must be a positive integer or null`);
  }
}

function endpoint(provider: Record<string, unknown>, label: string, protocol: ModelProtocol): string {
  const baseUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim() : '';
  const apiUrl = typeof provider.apiUrl === 'string' ? provider.apiUrl.trim() : '';
  if (Boolean(baseUrl) === Boolean(apiUrl))
    throw new Error(`${label} must specify exactly one of baseUrl or apiUrl`);
  let url: URL;
  try {
    url = new URL(baseUrl || apiUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error();
  } catch {
    throw new Error(`${label} URL must be a complete HTTP(S) URL`);
  }
  return baseUrl
    ? new URL(
        protocol === 'anthropic' ? 'v1/messages' : 'chat/completions',
        `${url.href.replace(/\/$/, '')}/`,
      ).href
    : url.href;
}

function parameter(
  entry: Record<string, unknown>,
  defaults: Record<string, unknown>,
  key: Parameter,
): number | undefined {
  const value = Object.hasOwn(entry, key) ? entry[key] : defaults[key];
  return typeof value === 'number' ? value : undefined;
}

export function parseModelConfig(config: unknown, envText = ''): ModelEntry[] {
  assertRecord(config, 'config/models.json');
  knownKeys(config, ['providers', 'defaults', 'models'], 'config/models.json');
  const providers = config.providers;
  assertRecord(providers, 'providers');
  const defaults = config.defaults ?? {};
  assertRecord(defaults, 'defaults');
  const inferenceKeys = [
    'temperature',
    'maxTokens',
    'timeoutMs',
    'transportRetries',
    'extraBody',
    'agentStream',
  ];
  knownKeys(defaults, inferenceKeys, 'defaults');
  optionalParameters(defaults, 'defaults');
  if (!Array.isArray(config.models) || !config.models.length)
    throw new Error('models must be a nonempty array');
  const env = parse(envText);
  const ids = new Set<string>();
  const enabled: ModelEntry[] = [];
  const missingUrls = new Set<string>();
  for (const [index, rawEntry] of config.models.entries()) {
    const label = `models[${index}]`;
    assertRecord(rawEntry, label);
    knownKeys(rawEntry, ['id', 'provider', 'model', 'enabled', 'agentModel', ...inferenceKeys], label);
    const id = rawEntry.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
      throw new Error(
        `${label}.id has an invalid format; allowed characters are letters, numbers, periods, underscores, and hyphens`,
      );
    }
    if (ids.has(id)) throw new Error(`Duplicate model id: ${id}`);
    ids.add(id);
    if (typeof rawEntry.enabled !== 'boolean') throw new Error(`${label}.enabled must be a boolean`);
    const providerName = rawEntry.provider;
    if (typeof providerName !== 'string' || !Object.hasOwn(providers, providerName))
      throw new Error(`${label}.provider is undefined`);
    const provider = providers[providerName];
    assertRecord(provider, `providers.${providerName}`);
    knownKeys(
      provider,
      ['protocol', 'baseUrl', 'baseUrlEnv', 'apiUrl', 'apiKeyEnv'],
      `providers.${providerName}`,
    );
    const protocol = provider.protocol ?? 'openai';
    if (protocol !== 'openai' && protocol !== 'anthropic')
      throw new Error(`providers.${providerName}.protocol must be openai or anthropic`);
    const apiKeyEnv = provider.apiKeyEnv;
    if (typeof apiKeyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv)) {
      throw new Error(`providers.${providerName}.apiKeyEnv must be an environment variable name`);
    }
    const { baseUrlEnv } = provider;
    let baseUrl = provider.baseUrl;
    if (baseUrlEnv !== undefined) {
      if (typeof baseUrlEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(baseUrlEnv)) {
        throw new Error(`providers.${providerName}.baseUrlEnv must name an environment variable`);
      }
      if ('baseUrl' in provider || 'apiUrl' in provider) {
        throw new Error(`providers.${providerName}.baseUrlEnv cannot be combined with baseUrl or apiUrl`);
      }
      baseUrl = (process.env[baseUrlEnv] ?? env[baseUrlEnv])?.trim();
    }
    const model = rawEntry.model;
    if (typeof model !== 'string' || !model.trim()) throw new Error(`${label}.model must not be empty`);
    optionalParameters(rawEntry, label);
    if (
      rawEntry.agentModel != null &&
      (typeof rawEntry.agentModel !== 'string' || !rawEntry.agentModel.trim())
    ) {
      throw new Error(`${label}.agentModel must be a nonempty string`);
    }
    // An unset proxy should not prevent other providers from loading.
    if (baseUrlEnv !== undefined && !baseUrl) {
      if (rawEntry.enabled) missingUrls.add(baseUrlEnv);
      continue;
    }
    const url = endpoint({ baseUrl, apiUrl: provider.apiUrl }, `providers.${providerName}`, protocol);
    if (rawEntry.enabled)
      enabled.push({
        id,
        provider: providerName,
        ...(typeof rawEntry.agentModel === 'string' ? { agentModel: rawEntry.agentModel.trim() } : {}),
        settings: {
          url,
          protocol,
          ...(typeof baseUrl === 'string' ? { baseUrl: baseUrl.trim().replace(/\/$/, '') } : {}),
          apiKey: (process.env[apiKeyEnv] ?? env[apiKeyEnv])?.trim() || undefined,
          model: model.trim(),
          agentStream: (rawEntry.agentStream ?? defaults.agentStream) as boolean | undefined,
          temperature: parameter(rawEntry, defaults, 'temperature'),
          maxTokens: parameter(rawEntry, defaults, 'maxTokens'),
          timeoutMs: parameter(rawEntry, defaults, 'timeoutMs') ?? 180_000,
          transportRetries: Number(rawEntry.transportRetries ?? defaults.transportRetries ?? 0),
          ...((rawEntry.extraBody ?? defaults.extraBody)
            ? {
                extraBody: structuredClone(rawEntry.extraBody ?? defaults.extraBody) as Record<
                  string,
                  unknown
                >,
              }
            : {}),
        },
      });
  }
  if (!enabled.length && missingUrls.size) {
    throw new Error(
      `Set at least one provider base URL in .env or the shell: ${[...missingUrls].join(', ')}`,
    );
  }
  if (!enabled.length) throw new Error('At least one model must be enabled');
  return enabled;
}

export async function loadModels(): Promise<ModelEntry[]> {
  let config: unknown;
  try {
    config = JSON.parse(await readFile(MODELS_CONFIG, 'utf8'));
  } catch (error) {
    throw new Error(
      `Unable to read config/models.json: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let envText = '';
  try {
    envText = await readFile(ENV_FILE, 'utf8');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  return parseModelConfig(config, envText);
}

export function publicModel(entry: ModelEntry) {
  const settings = { ...entry.settings };
  delete settings.apiKey;
  const endpoint = new URL(settings.url);
  endpoint.search = '';
  endpoint.hash = '';
  endpoint.username = '';
  endpoint.password = '';
  return {
    id: entry.id,
    provider: entry.provider,
    agentModel:
      entry.agentModel ?? `${settings.protocol === 'anthropic' ? 'anthropic' : 'openai'}/${settings.model}`,
    ...settings,
    url: endpoint.href,
    temperature: settings.temperature ?? null,
    maxTokens: settings.maxTokens ?? null,
    transportRetries: settings.transportRetries ?? 0,
  };
}
