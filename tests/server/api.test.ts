import type { IncomingMessage, ServerResponse, OutgoingHttpHeaders } from 'node:http';
import { execute } from '../../src/core/run.ts';
import { planBatch, validateBatchConfig } from '../../src/core/batchPlan.ts';
import { environment } from '../helpers/environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { createRunController, handleRequest, readEventPage } from '../../server/index.ts';

const model = {
  id: 'test-model',
  provider: 'test',
  settings: {
    model: 'api-alias',
    apiKey: 'private-key-never-send',
    url: 'https://example.com/v1/chat/completions',
    timeoutMs: 1000,
    agentStream: true,
    maxTokens: 32000,
    transportRetries: 2,
    extraBody: { reasoning_effort: 'medium', internal_option: 'never-send-extra-body' },
  },
};
const input = {
  task: 'tasks/demo.json',
  modelId: model.id,
  framework: 'react',
  backend: 'direct',
  requestId: 'request-1234567890',
};

type Controller = ReturnType<typeof createRunController>;
type ExecuteOptions = Parameters<typeof execute>[0];
interface Fixture {
  root: string;
  controller: Controller;
  calls: ExecuteOptions[];
  finishRun: () => void;
}

async function fixture(run: (fixture: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'viewer-launch-'));
  try {
    await mkdir(join(root, 'tasks'));
    await writeFile(join(root, 'tasks/demo.json'), JSON.stringify({ id: 'demo', spec: 'Build a task page' }));
    let finishRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishRun = resolve;
    });
    const calls: ExecuteOptions[] = [];
    const controller = createRunController(root, {
      loadModels: async () => [model],
      checkAgent: async () => 'ready',
      execute: async (options) => {
        calls.push(options);
        await gate;
        const path = join(root, '.runs', options.runId!, 'result.json');
        const result = JSON.parse(await readFile(path, 'utf8'));
        result.status = 'rendered';
        result.phase = 'complete';
        await writeFile(path, JSON.stringify(result));
        return result;
      },
    });
    try {
      await run({ root, controller, calls, finishRun });
    } finally {
      finishRun();
      for (let attempt = 0; controller.activeRunId && attempt < 100; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(controller.activeRunId, null);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function request(
  controller: Controller,
  url: string,
  {
    method = 'GET',
    body,
    headers = {},
  }: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const req = Readable.from(
    body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)],
  );
  Object.assign(req, {
    url,
    method,
    headers: {
      host: '127.0.0.1:4317',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
  });
  const chunks: Buffer[] = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  }) as Writable & {
    statusCode: number;
    headers?: OutgoingHttpHeaders;
    headersSent: boolean;
    writeHead: (status: number, headers?: OutgoingHttpHeaders) => typeof res;
  };
  res.writeHead = (status, headers) => {
    res.statusCode = status;
    res.headers = headers;
    res.headersSent = true;
    return res;
  };
  const complete = finished(res);
  await handleRequest(req as IncomingMessage, res as unknown as ServerResponse, controller);
  await complete;
  const text = Buffer.concat(chunks).toString('utf8');
  return { status: res.statusCode, text, json: () => JSON.parse(text) };
}

test('Launch options return only public model information, does not expose API key', async () => {
  await fixture(async ({ controller }) => {
    const response = await request(controller, '/api/options');
    assert.equal(response.status, 200);
    const options = response.json();
    assert.equal(options.tasks[0].path, 'tasks/demo.json');
    assert.equal(options.models[0].id, model.id);
    assert.deepEqual(options.models[0].configuration, {
      agentStream: true,
      maxTokens: 32000,
      reasoningEffort: 'medium',
      transportRetries: 2,
    });
    assert.equal(options.openhands.available, true);
    assert.ok(!response.text.includes(model.settings.apiKey));
    assert.ok(!response.text.includes('never-send-extra-body'));
    assert.equal(options.models[0].settings, undefined);
  });
});

test('When a built preview is unavailable, reports whether the run has a screenshot', async () => {
  await fixture(async ({ root, controller }) => {
    const runId = 'preview-fallback';
    const directory = join(root, '.runs', runId);
    const endpoint = `/api/runs/${runId}`;
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'result.json'), JSON.stringify({ runId }));
    await writeFile(join(directory, 'prompt.json'), JSON.stringify({ task: {} }));
    const missing = await request(controller, `${endpoint}/preview`);
    assert.equal(missing.status, 409);
    assert.equal(missing.json().hasScreenshot, false);
    assert.equal((await request(controller, `${endpoint}/preview-image`)).status, 404);

    await writeFile(join(directory, 'home-desktop.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    const available = await request(controller, `${endpoint}/preview`);
    assert.equal(available.status, 409);
    assert.equal(available.json().hasScreenshot, true);
    assert.equal((await request(controller, `${endpoint}/preview-image`, { method: 'HEAD' })).status, 200);
  });
});

test('Launching a run immediately returns runId, duplicate submissions do not call the model again', async () => {
  await fixture(async ({ root, controller, calls }) => {
    const first = await request(controller, '/api/runs', { method: 'POST', body: input });
    assert.equal(first.status, 202);
    const { runId } = first.json();
    const again = await request(controller, '/api/runs', { method: 'POST', body: input });
    assert.equal(again.json().runId, runId);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].modelEntry?.settings.apiKey, model.settings.apiKey);
    assert.equal(calls[0].taskPath, join(root, input.task));
    const listed = await request(controller, '/api/runs');
    assert.equal(listed.json()[0].result.phase, 'queued');
    assert.equal((await request(controller, `/api/runs/${runId}`)).json().result.status, 'pending');
    const busy = await request(controller, '/api/runs', {
      method: 'POST',
      body: { ...input, requestId: 'another-1234567890' },
    });
    assert.equal(busy.status, 409);
  });
});

test('Concurrent submissions start only one task, releases the execution slot on completion', async () => {
  await fixture(async ({ controller, calls, finishRun }) => {
    const results = await Promise.allSettled([
      controller.start(input),
      controller.start({ ...input, requestId: 'concurrent-1234567890' }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(calls.length, 1);
    finishRun();
    for (let attempt = 0; controller.activeRunId && attempt < 100; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await controller.catalog()).activeRunId, null);
  });
});

test('One-shot and OpenHands launches forward the selected time limit without changing the model configuration', async () => {
  for (const backend of ['direct', 'openhands']) {
    await fixture(async ({ controller, calls }) => {
      const response = await request(controller, '/api/runs', {
        method: 'POST',
        body: { ...input, backend, timeoutMs: 90000 },
      });
      assert.equal(response.status, 202, response.text);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].agentOptions?.timeoutMs, 90000);
      assert.equal(calls[0].modelEntry?.settings.timeoutMs, model.settings.timeoutMs);
    });
  }
});

test('The launch endpoint rejects out-of-scope tasks, unknown models, invalid budgets and cross-origin requests', async () => {
  await fixture(async ({ controller, calls }) => {
    for (const changes of [
      { task: '../.env' },
      { modelId: 'unknown' },
      { backend: 'shell' },
      { framework: '../react' },
      { backend: 'openhands', maxIterations: -1 },
      { timeoutMs: 0 },
      { timeoutMs: 1.5 },
      { timeoutMs: 7200001 },
      { maxIterations: 2 },
    ]) {
      const response = await request(controller, '/api/runs', {
        method: 'POST',
        body: { ...input, ...changes },
      });
      assert.equal(response.status, 400, response.text);
    }
    const crossOrigin = await request(controller, '/api/runs', {
      method: 'POST',
      body: input,
      headers: { origin: 'http://127.0.0.1:4999' },
    });
    assert.equal(crossOrigin.status, 403);
    const nonJson = await request(controller, '/api/runs', {
      method: 'POST',
      body: input,
      headers: { 'content-type': 'text/plain' },
    });
    assert.equal(nonJson.status, 415);
    const tooLarge = await request(controller, '/api/runs', { method: 'POST', body: 'x'.repeat(17000) });
    assert.equal(tooLarge.status, 413);
    assert.equal(calls.length, 0);
  });
});

test('Missing OpenHands refuses to start when the environment is unavailable, without exposing private checker output', async () => {
  await fixture(async ({ root }) => {
    const controller = createRunController(root, {
      loadModels: async () => [model],
      checkAgent: async () => {
        throw new Error(model.settings.apiKey);
      },
    });
    const options = await controller.catalog();
    assert.equal(options.openhands.available, false);
    assert.ok(!JSON.stringify(options).includes(model.settings.apiKey));
    const response = await request(controller, '/api/runs', {
      method: 'POST',
      body: { ...input, backend: 'openhands' },
    });
    assert.equal(response.status, 409);
    assert.equal(controller.activeRunId, null);
  });
});

test('Event pagination resumes at byte offsets, preserves partial records and handles UTF-8 and large events', async () => {
  await fixture(async ({ root }) => {
    const path = join(root, 'events.jsonl');
    const first = JSON.stringify({ eventType: 'ActionEvent', event: { command: 'Read tasks' } }) + '\n';
    await writeFile(path, first + '{"eventType":"ObservationEvent"');
    const page = await readEventPage(path);
    assert.equal(page.events.length, 1);
    assert.equal(page.cursor, Buffer.byteLength(first));
    const partial = await readEventPage(path, page.cursor);
    assert.equal(partial.cursor, page.cursor);
    assert.equal(partial.events.length, 0);
    await appendFile(path, ',"event":{"result":"Complete"}}\n');
    const next = await readEventPage(path, page.cursor);
    assert.equal(next.events[0].event.result, 'Complete');
    await appendFile(
      path,
      JSON.stringify({ eventType: 'ActionEvent', event: { text: 'x'.repeat(300000) } }) + '\n',
    );
    const large = await readEventPage(path, next.cursor);
    assert.equal(large.events[0].event.text.length, 300000);
    await assert.rejects(readEventPage(path, -1), /cursor/);
  });
});

test('Unexpected runner errors save failure status and release the execution slot, without returning credentials from exceptions', async () => {
  await fixture(async ({ root }) => {
    const controller = createRunController(root, {
      loadModels: async () => [model],
      execute: async () => {
        throw new Error(model.settings.apiKey);
      },
    });
    const { runId } = await controller.start(input);
    for (let attempt = 0; controller.activeRunId && attempt < 100; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const result = (await request(controller, `/api/runs/${runId}`)).json().result;
    assert.equal(result.status, 'runner_error');
    assert.ok(!JSON.stringify(result).includes(model.settings.apiKey));
  });
});

test('Batch launch supports idempotent submissions, prevents concurrent individual runs, and can be cancelled', async () => {
  await fixture(async ({ root }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    let submittedConfig: ReturnType<typeof validateBatchConfig> | undefined;
    let count = 0;
    const controller = createRunController(root, {
      loadModels: async () => [model],
      checkAgent: async () => 'ready',
      planBatch: (config) => planBatch(config, { root, models: [model], environment }),
      runBatch: async (config, options) => {
        submittedConfig = validateBatchConfig(config);
        count++;
        signal = options?.signal;
        await gate;
        return {
          batchId: submittedConfig.id,
          status: 'finished',
          updatedAt: new Date().toISOString(),
          trials: {},
          harborJobs: [],
          summary: { planned: 0, queued: 0, running: 0, finished: 0, interrupted: 0, results: {} },
        };
      },
    });
    const body = {
      requestId: 'batch-123456789012',
      config: {
        id: 'web-batch',
        tasks: [input.task],
        models: [model.id],
        backends: ['direct'],
        frameworks: ['react'],
        agentOptions: { maxIterations: 20, timeoutMs: 90000 },
      },
    };
    try {
      assert.equal((await request(controller, '/api/batches', { method: 'POST', body })).status, 202);
      assert.equal((await request(controller, '/api/batches', { method: 'POST', body })).status, 202);
      assert.equal(count, 1);
      assert.equal(controller.activeBatchId, 'web-batch');
      assert.ok(submittedConfig);
      assert.equal(submittedConfig.agentOptions?.timeoutMs, 90000);
      assert.equal((await request(controller, '/api/runs', { method: 'POST', body: input })).status, 409);
      assert.equal(
        (await request(controller, '/api/batches/web-batch/stop', { method: 'POST', body: {} })).status,
        202,
      );
      assert.ok(signal);
      assert.equal(signal.aborted, true);
      assert.equal(
        (
          await request(controller, '/api/batches', {
            method: 'POST',
            body,
            headers: { origin: 'https://example.com' },
          })
        ).status,
        403,
      );
    } finally {
      release();
    }
  });
});

test('One event file powers both activity API views', async () => {
  await fixture(async ({ root, controller }) => {
    const directory = join(root, '.runs', 'unified');
    await mkdir(directory, { recursive: true });
    const event = { requestNumber: 1, model: 'test-model' };
    const record = {
      schemaVersion: 2,
      type: 'llm.request.started',
      data: event,
      agentEventType: 'ModelRequestEvent',
    };
    await writeFile(join(directory, 'result.json'), JSON.stringify({ runId: 'unified', status: 'rendered' }));
    await writeFile(join(directory, 'prompt.json'), '{}');
    await writeFile(join(directory, 'events.jsonl'), JSON.stringify(record) + '\n');
    const activity = await request(controller, '/api/runs/unified/activity');
    const agentActivity = await request(controller, '/api/runs/unified/agent-activity');
    assert.deepEqual(activity.json().events, [record]);
    assert.deepEqual(agentActivity.json().events, [{ eventType: 'ModelRequestEvent', event }]);
  });
});
