import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateWithModel } from '../../src/models/client.ts';
import { parseModelConfig } from '../../src/models/config.ts';
import { execute } from '../../src/core/run.ts';
import { environment } from '../helpers/environment.ts';

test('Multiple models can share a provider, individual parameter overrides, disabled models are not executed', () => {
  const entries = parseModelConfig(
    {
      providers: { local: { baseUrl: 'http://localhost:9999/v1', apiKeyEnv: 'LOCAL_API_KEY' } },
      defaults: { temperature: null, maxTokens: null, timeoutMs: 9000 },
      models: [
        { id: 'first', provider: 'local', model: 'model-a', enabled: true },
        {
          id: 'second',
          provider: 'local',
          model: 'model-b',
          enabled: true,
          temperature: 0.4,
          maxTokens: 256,
        },
        { id: 'disabled', provider: 'local', model: 'model-c', enabled: false },
      ],
    },
    'LOCAL_API_KEY=local-secret\n',
  );
  assert.deepEqual(
    entries.map((entry) => entry.id),
    ['first', 'second'],
  );
  assert.equal(entries[0].settings.url, 'http://localhost:9999/v1/chat/completions');
  assert.equal(entries[0].settings.apiKey, 'local-secret');
  assert.equal(entries[0].settings.temperature, undefined);
  assert.equal(entries[0].settings.maxTokens, undefined);
  assert.equal(entries[0].settings.timeoutMs, 9000);
  assert.equal(entries[1].settings.temperature, 0.4);
  assert.equal(entries[1].settings.maxTokens, 256);
});

test('different provider use their own credentials and endpoints', () => {
  const entries = parseModelConfig(
    {
      providers: {
        alpha: { apiUrl: 'http://localhost:1111/chat/completions', apiKeyEnv: 'ALPHA_KEY' },
        beta: { baseUrl: 'http://localhost:2222/v1/', apiKeyEnv: 'BETA_KEY' },
      },
      models: [
        { id: 'alpha-model', provider: 'alpha', model: 'a', enabled: true },
        { id: 'beta-model', provider: 'beta', model: 'b', enabled: true },
      ],
    },
    'ALPHA_KEY=first-secret\nBETA_KEY=second-secret\n',
  );
  assert.equal(entries[0].settings.apiKey, 'first-secret');
  assert.equal(entries[1].settings.apiKey, 'second-secret');
  assert.equal(entries[1].settings.url, 'http://localhost:2222/v1/chat/completions');
});

test('Rejects duplicate model ID and all-disabled configurations', () => {
  const config = {
    providers: { local: { apiUrl: 'http://localhost:9999/v1/chat/completions', apiKeyEnv: 'LOCAL_KEY' } },
    models: [{ id: 'same', provider: 'local', model: 'a', enabled: true }],
  };
  assert.throws(
    () => parseModelConfig({ ...config, models: [...config.models, { ...config.models[0], model: 'b' }] }),
    /Duplicate model/,
  );
  assert.throws(
    () => parseModelConfig({ ...config, models: [{ ...config.models[0], enabled: false }] }),
    /At least one model must be enabled/,
  );
});

test('Model ID accepts periods in version identifiers, while rejecting path separators', () => {
  const config = {
    providers: { local: { apiUrl: 'http://localhost:9999/v1/chat/completions', apiKeyEnv: 'LOCAL_KEY' } },
    models: [{ id: 'qwen3.8-flash', provider: 'local', model: 'qwen3.8-flash', enabled: true }],
  };
  assert.equal(parseModelConfig(config)[0].id, 'qwen3.8-flash');
  assert.throws(
    () => parseModelConfig({ ...config, models: [{ ...config.models[0], id: 'provider/model' }] }),
    /id has an invalid format/,
  );
});

test('OpenHands can use a separate SDK model alias, API baseUrl reserved for SDK', () => {
  const config = {
    providers: { local: { baseUrl: 'https://example.com/v1/', apiKeyEnv: 'LOCAL_KEY' } },
    models: [{ id: 'test', provider: 'local', model: 'alias', agentModel: 'custom/alias', enabled: true }],
  };
  const [entry] = parseModelConfig(config);
  assert.equal(entry.agentModel, 'custom/alias');
  assert.equal(entry.settings.baseUrl, 'https://example.com/v1');
  assert.equal(entry.settings.url, 'https://example.com/v1/chat/completions');
  assert.throws(
    () => parseModelConfig({ ...config, models: [{ ...config.models[0], agentModel: '' }] }),
    /agentModel/,
  );
});

test('Model adapters use provider settings to call compatible endpoints, preserves API token usage', async (context) => {
  let received!: { path: string; authorization?: string; headers?: Headers; body: Record<string, unknown> };
  const usage = {
    prompt_tokens: 1200,
    completion_tokens: 300,
    total_tokens: 1500,
    prompt_tokens_details: { cached_tokens: 1024 },
    completion_tokens_details: { reasoning_tokens: 40 },
  };
  context.mock.method(
    globalThis,
    'fetch',
    async (url: string | URL, options: RequestInit & { body: string; headers: Record<string, string> }) => {
      received = {
        path: new URL(url).pathname,
        authorization: options.headers.authorization,
        body: JSON.parse(options.body),
      };
      return Response.json({
        choices: [{ message: { content: '### FILE: index.html\n```html\n<h1>OK</h1>\n```' } }],
        usage,
      });
    },
  );
  const [entry] = parseModelConfig(
    {
      providers: { local: { baseUrl: 'https://example.com/v1', apiKeyEnv: 'LOCAL_KEY' } },
      models: [{ id: 'test', provider: 'local', model: 'test-model', maxTokens: 256, enabled: true }],
    },
    'LOCAL_KEY=local-secret\n',
  );
  const output = await generateWithModel([{ role: 'user', content: 'Build a page' }], entry.settings);
  assert.match(output.content, /<h1>OK<\/h1>/);
  assert.deepEqual(output.usage, usage);
  assert.equal(received.path, '/v1/chat/completions');
  assert.equal(received.authorization, 'Bearer local-secret');
  assert.equal(received.body.model, 'test-model');
  assert.equal(received.body.max_tokens, 256);
  assert.equal(received.body.temperature, undefined);
});

test('Anthropic protocol uses /v1/messages, system includes cache_control, and records cache usage', async (context) => {
  let received!: { path: string; authorization?: string; headers?: Headers; body: Record<string, unknown> };
  const sse = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: '[REDACTED]',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '### FILE: index.html\n```html\n<h1>OK</h1>\n```' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 50 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
  context.mock.method(
    globalThis,
    'fetch',
    async (url: string | URL, options: RequestInit & { body: string; headers: Record<string, string> }) => {
      received = {
        path: new URL(String(url)).pathname,
        headers: new Headers(options.headers),
        body: JSON.parse(options.body),
      };
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    },
  );
  const [entry] = parseModelConfig(
    {
      providers: {
        claude: { protocol: 'anthropic', baseUrl: 'https://example.com', apiKeyEnv: 'CLAUDE_KEY' },
      },
      models: [
        {
          id: 'claude',
          provider: 'claude',
          model: '[REDACTED]',
          maxTokens: 32000,
          extraBody: { reasoning_effort: 'medium' },
          enabled: true,
        },
      ],
    },
    'CLAUDE_KEY=claude-secret\n',
  );
  assert.equal(entry.settings.url, 'https://example.com/v1/messages');
  const output = await generateWithModel(
    [
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'Build a page' },
    ],
    entry.settings,
  );
  assert.match(output.content, /<h1>OK<\/h1>/);
  assert.equal(received.path, '/v1/messages');
  assert.equal(received.headers!.get('x-api-key'), 'claude-secret');
  assert.equal(received.headers!.get('authorization'), 'Bearer ' + 'claude-secret');
  assert.equal(received.body.model, '[REDACTED]');
  assert.equal(received.body.max_tokens, 32000);
  assert.deepEqual(received.body.output_config, { effort: 'medium' });
  assert.equal(received.body.reasoning_effort, undefined);
  assert.equal(received.body.stream, true);
  assert.deepEqual(received.body.system, [
    { type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } },
  ]);
  assert.deepEqual(received.body.messages, [{ role: 'user', content: 'Build a page' }]);
  assert.equal(received.body.temperature, undefined);
  assert.deepEqual(output.usage, {
    prompt_tokens: 2010,
    completion_tokens: 50,
    total_tokens: 2060,
    prompt_tokens_details: { cached_tokens: 2000, cache_creation_tokens: 0 },
  });
});

test('Model timeout errors include the configured duration', async (context) => {
  context.mock.method(
    globalThis,
    'fetch',
    (_url: string | URL | Request, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ choices: [] })), 100);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      }),
  );
  await assert.rejects(
    generateWithModel([{ role: 'user', content: 'Test' }], {
      url: 'https://example.com/v1/chat/completions',
      model: 'slow-model',
      timeoutMs: 10,
    }),
    /exceeded 0.01 seconds/,
  );
});

test('Transport retries are disabled by default, a successful response without text preserves usage and is not regenerated', async (context) => {
  const settings = { url: 'https://example.com/v1/chat/completions', model: 'test', timeoutMs: 1000 };
  const mock = context.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'busy' }, { status: 503 }),
  );
  await assert.rejects(generateWithModel([], settings), /HTTP 503/);
  assert.equal(mock.mock.callCount(), 1);
  mock.mock.mockImplementation(async () =>
    Response.json({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
  );
  await assert.rejects(
    generateWithModel([], settings),
    (error) =>
      error instanceof Error &&
      'usage' in error &&
      (error.usage as { completion_tokens?: number })?.completion_tokens === 5,
  );
  assert.equal(mock.mock.callCount(), 2);
});

test('Missing or invalid usage is not recorded as zero, preserves valid provider usage fields', async (context) => {
  const settings = { url: 'https://example.com/v1/chat/completions', model: 'test', timeoutMs: 1000 };
  let usage: unknown;
  context.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: 'response' } }], usage }),
  );
  for (const value of [
    undefined,
    null,
    [],
    {},
    'unknown',
    { prompt_tokens: -1, completion_tokens: '123', total_tokens: 1.5 },
  ]) {
    usage = value;
    assert.equal((await generateWithModel([], settings)).usage, undefined);
  }
  usage = {
    prompt_tokens: 0,
    completion_tokens: 50,
    total_tokens: Infinity,
    prompt_tokens_details: { cached_tokens: 0, invalid: -1, unknown: null, note: 'private text' },
    completion_tokens_details: { reasoning_tokens: 20 },
  };
  assert.deepEqual((await generateWithModel([], settings)).usage, {
    prompt_tokens: 0,
    completion_tokens: 50,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 20 },
  });
  usage = { completion_tokens: 100 };
  assert.deepEqual((await generateWithModel([], settings)).usage, { completion_tokens: 100 });
});

test('Single generation saves token usage, even when submission format validation fails; offline responses do not produce usage', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'direct-usage-'));
  const outputDirs = [];
  const usage = { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 };
  const content = 'This is not a FILE response';
  const fetchMock = context.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content } }], usage }),
  );
  try {
    const taskPath = join(directory, 'task.json');
    const responseFile = join(directory, 'response.txt');
    await writeFile(taskPath, JSON.stringify({ id: 'usage-test', spec: 'Build a task page' }));
    await writeFile(responseFile, content);
    const result = await execute({
      taskPath,
      framework: 'react',
      modelEntry: {
        id: 'test',
        provider: 'test',
        settings: {
          url: 'https://example.com/v1/chat/completions',
          model: 'test-model',
          timeoutMs: 1000,
        },
      },
      services: { resolveEnvironment: async () => environment },
    });
    outputDirs.push(result.outputDir);
    assert.equal(result.status, 'format_error');
    const saved = JSON.parse(await readFile(join(result.outputDir, 'result.json'), 'utf8'));
    assert.deepEqual(saved.usage, usage);
    assert.equal(await readFile(join(result.outputDir, 'raw_response.txt'), 'utf8'), content);
    const offline = await execute({
      taskPath,
      framework: 'react',
      responseFile,
      services: { resolveEnvironment: async () => environment },
    });
    outputDirs.push(offline.outputDir);
    assert.equal(offline.usage, undefined);
    assert.equal(fetchMock.mock.callCount(), 1);
  } finally {
    await Promise.all([directory, ...outputDirs].map((path) => rm(path, { recursive: true, force: true })));
  }
});

test('Proxy URLs resolve per protocol and missing proxies leave other providers available', () => {
  const config = {
    providers: {
      direct: { baseUrl: 'https://direct.example', apiKeyEnv: 'TEST_KEY' },
      chat: {
        baseUrlEnv: 'BENCH_TEST_CHAT_URL',
        apiKeyEnv: 'TEST_KEY',
      },
      messages: { protocol: 'anthropic', baseUrlEnv: 'BENCH_TEST_MESSAGES_URL', apiKeyEnv: 'TEST_KEY' },
    },
    models: ['direct', 'chat', 'messages'].map((provider) => ({
      id: provider,
      provider,
      model: 'test',
      enabled: true,
    })),
  };
  assert.deepEqual(
    parseModelConfig(config).map((entry) => entry.id),
    ['direct'],
  );
  const [, chat, messages] = parseModelConfig(
    config,
    'BENCH_TEST_CHAT_URL=https://chat.example/v1/\nBENCH_TEST_MESSAGES_URL=https://messages.example/',
  );
  assert.equal(chat.settings.url, 'https://chat.example/v1/chat/completions');
  assert.equal(messages.settings.url, 'https://messages.example/v1/messages');
  assert.equal(messages.settings.baseUrl, 'https://messages.example');
  assert.throws(() => parseModelConfig(config, 'BENCH_TEST_CHAT_URL=invalid'), /HTTP/);
  assert.throws(
    () =>
      parseModelConfig({
        ...config,
        providers: {
          ...config.providers,
          chat: { ...config.providers.chat, apiUrl: 'https://other.example' },
        },
      }),
    /cannot be combined/,
  );
});
