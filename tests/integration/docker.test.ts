import type { AddressInfo } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runBatch } from '../../src/core/batch.ts';
import { toolModel } from '../helpers/tool-model.ts';

test(
  'real Harbor Job Batch generation, independent Docker validation, resume does not repeat completed failures',
  { skip: process.env.BENCH_DOCKER_TESTS !== '1', timeout: 180000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'harbor-batch-integration-'));
    let requests = 0;
    const server = createServer(async (request, response) => {
      let input = '';
      for await (const chunk of request) input += chunk;
      const body = JSON.parse(input);
      requests++;
      assert.equal(request.headers.authorization, 'Bearer integration-private-key');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  body.model === 'bad'
                    ? 'invalid submission'
                    : '### FILE: src/App.jsx\n```jsx\nexport default function App(){return <h1>Docker integration</h1>}\n```',
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await mkdir(join(root, 'tasks'));
      for (const name of ['a', 'b'])
        await writeFile(join(root, `tasks/${name}.json`), JSON.stringify({ id: name, spec: 'Build a page' }));
      const models = ['good', 'bad'].map((id) => ({
        id,
        provider: 'fixture',
        settings: {
          model: id,
          apiKey: 'integration-private-key',
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
          timeoutMs: 5000,
        },
      }));
      const config = {
        id: 'docker-batch',
        tasks: ['tasks/a.json', 'tasks/b.json'],
        models: ['good', 'bad'],
        backends: ['direct'],
        frameworks: ['react'],
        concurrency: 2,
      };
      const result = await runBatch(config, { root, models });
      assert.equal(result.status, 'finished');
      assert.equal(result.summary.planned, 4);
      assert.equal(result.summary.results.rendered, 2, JSON.stringify(result));
      assert.equal(result.summary.results.format_error, 2, JSON.stringify(result));
      assert.equal(requests, 4);
      for (const executions of Object.values(result.trials)) {
        const directory = join(root, '.runs', executions[0].runId);
        const manifestText = await readFile(join(directory, 'manifest.json'), 'utf8');
        assert.ok(!manifestText.includes('integration-private-key'));
        assert.equal(JSON.parse(manifestText).runtime.validation, 'docker');
        await readFile(join(directory, 'harbor-link.json'));
      }
      const resumed = await runBatch(config, { root, models, resume: true });
      assert.equal(resumed.summary.finished, 4);
      assert.equal(requests, 4);
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'Harbor mixed batch: two tasks × two models × two real Agent',
  { skip: process.env.BENCH_AGENT_DOCKER_TESTS !== '1', timeout: 240000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'harbor-agent-matrix-'));
    const content =
      'export default function App(){return <h1>Large batch tool event</h1>}\n/*' +
      'batch source code🙂'.repeat(6000) +
      '*/\n';
    const mock = await toolModel({ content });
    let passed = false;
    try {
      await mkdir(join(root, 'tasks'));
      for (const id of ['a', 'b'])
        await writeFile(join(root, `tasks/${id}.json`), JSON.stringify({ id, spec: 'Build a simple page' }));
      const models = ['one', 'two'].map((id) => ({
        id,
        provider: 'fixture',
        settings: {
          model: 'benchmark-mock',
          url: `http://host.docker.internal:${(mock.server.address() as AddressInfo).port}/v1/chat/completions`,
          timeoutMs: 30000,
          maxTokens: 2048,
        },
      }));
      const state = await runBatch(
        {
          id: 'agent-matrix',
          tasks: ['tasks/a.json', 'tasks/b.json'],
          models: ['one', 'two'],
          backends: ['openhands', 'claude-code'],
          frameworks: ['react'],
          concurrency: 2,
          providerConcurrency: { fixture: 2 },
          modelConcurrency: { one: 1, two: 1 },
          agentOptions: { maxIterations: 8, timeoutMs: 90000 },
        },
        { root, models },
      );
      assert.equal(state.summary.planned, 8);
      assert.equal(state.summary.results.rendered, 8, JSON.stringify(state));
      assert.ok(state.harborJobs[0].id);
      for (const executions of Object.values(state.trials)) {
        const result = JSON.parse(
          await readFile(join(root, '.runs', executions[0].runId, 'result.json'), 'utf8'),
        );
        assert.ok(result.harbor.trialId);
        assert.ok(result.agent.actionCount >= 1);
        assert.ok(result.agent.iterationCount >= 1);
        assert.equal(await readFile(join(result.outputDir, 'workspace/src/App.jsx'), 'utf8'), content);
        const events = (await readFile(join(result.outputDir, 'events.jsonl'), 'utf8')).trim().split('\n');
        assert.ok(events.some((line) => Buffer.byteLength(line) > 65536));
        for (const line of events) JSON.parse(line);
      }
      passed = true;
    } finally {
      mock.server.close();
      if (passed) await rm(root, { recursive: true, force: true });
      else console.error('Mixed Agent matrix artifacts:', root);
    }
  },
);

test(
  'Interrupting a batch cleans up its containers, resume uses a new execution and preserves previous records',
  { skip: process.env.BENCH_DOCKER_TESTS !== '1', timeout: 120000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'harbor-cancel-resume-'));
    let notifyStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const server = createServer(async (request, response) => {
      await request.toArray();
      calls++;
      notifyStarted();
      await hold;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '### FILE: src/App.jsx\n```jsx\nexport default function App(){return <h1>Resumed</h1>}\n```',
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await mkdir(join(root, 'tasks'));
      await writeFile(join(root, 'tasks/a.json'), JSON.stringify({ id: 'a', spec: 'Build a page' }));
      const models = [
        {
          id: 'mock',
          provider: 'fixture',
          settings: {
            model: 'mock',
            url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
            timeoutMs: 60000,
          },
        },
      ];
      const config = {
        id: 'resume-test',
        tasks: ['tasks/a.json'],
        models: ['mock'],
        backends: ['direct'],
        frameworks: ['react'],
        concurrency: 1,
      };
      const abort = new AbortController();
      const active = runBatch(config, { root, models, signal: abort.signal });
      let timer;
      try {
        await Promise.race([
          started,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Trial did not start')), 30000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      abort.abort();
      const stopped = await active;
      assert.equal(stopped.status, 'interrupted');
      assert.equal(stopped.summary.interrupted, 1, JSON.stringify(stopped));
      release();
      const resumed = await runBatch(config, { root, models, resume: true });
      assert.equal(resumed.summary.results.rendered, 1, JSON.stringify(resumed));
      const executions = Object.values(resumed.trials)[0];
      assert.equal(executions.length, 2);
      assert.notEqual(executions[0].runId, executions[1].runId);
      assert.equal(executions[0].state, 'interrupted');
      assert.equal(executions[1].state, 'finished');
      assert.equal(calls, 2);
    } finally {
      release();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
