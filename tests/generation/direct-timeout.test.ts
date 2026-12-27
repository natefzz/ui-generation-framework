import { EventWriter } from '../../src/core/events.ts';
import { validateTask } from '../../src/core/prompt.ts';
import { environment } from '../helpers/environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directGenerator } from '../../src/generation/direct.ts';

const content = '### FILE: index.html\n```html\n<h1>Hello</h1>\n```';
function generationContext(outputDir: string, modelTimeout: number, timeLimit: number, retries = 0) {
  return {
    outputDir,
    runId: 'timeout-fixture',
    task: validateTask({ id: 'timeout-fixture', spec: 'Build a page' }),
    environment,
    framework: 'vanilla',
    messages: [{ role: 'user' as const, content: 'Build a page' }],
    model: {
      id: 'fixture',
      provider: 'fixture',
      settings: {
        url: 'https://example.invalid/v1/chat/completions',
        model: 'fixture',
        timeoutMs: modelTimeout,
        transportRetries: retries,
      },
    },
    budget: { maxIterations: 20, timeoutMs: timeLimit },
    events: new EventWriter(outputDir, 'timeout-fixture', 'direct'),
  };
}

test('One-shot uses the run time limit even when the model configuration has a shorter timeout', async (context) => {
  context.mock.method(
    globalThis,
    'fetch',
    (_url: string | URL | Request, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ choices: [{ message: { content } }] })), 20);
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
  const directory = await mkdtemp(join(tmpdir(), 'direct-time-limit-'));
  try {
    const input = generationContext(directory, 1, 1000);
    const result = await directGenerator.generate(input);
    assert.equal(result.files.get('index.html'), '<h1>Hello</h1>\n');
    assert.equal(input.model.settings.timeoutMs, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('One-shot aborts at the selected time limit when the model allows longer', async (context) => {
  let aborted = false;
  context.mock.method(
    globalThis,
    'fetch',
    (_url: string | URL | Request, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ choices: [] })), 1000);
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      }),
  );
  const directory = await mkdtemp(join(tmpdir(), 'direct-time-limit-'));
  try {
    await assert.rejects(
      directGenerator.generate(generationContext(directory, 1000, 10)),
      /exceeded 0.01 seconds/,
    );
    assert.equal(aborted, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('One-shot retries share the same time limit instead of restarting the deadline', async (context) => {
  const fetch = context.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'retry' }, { status: 429 }),
  );
  const directory = await mkdtemp(join(tmpdir(), 'direct-time-limit-'));
  try {
    await assert.rejects(
      directGenerator.generate(generationContext(directory, 1000, 10, 2)),
      /exceeded 0.01 seconds/,
    );
    assert.equal(fetch.mock.callCount(), 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
