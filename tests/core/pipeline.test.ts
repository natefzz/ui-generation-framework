import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execute } from '../../src/core/run.ts';
import { GenerationError } from '../../src/generation/types.ts';
import { InfrastructureError } from '../../src/runtime/environment.ts';
import { planBatch, validateBatchConfig } from '../../src/core/batchPlan.ts';
import { refreshBatch } from '../../src/core/batch.ts';
import { environment } from '../helpers/environment.ts';

const model = {
  id: 'fixture',
  provider: 'fixture-provider',
  settings: {
    model: 'fixture-model',
    apiKey: 'do-not-persist-this-key',
    url: 'https://example.com/v1/chat/completions',
    timeoutMs: 1000,
  },
};
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'bench-pipeline-'));
  try {
    await mkdir(join(root, 'tasks'));
    await writeFile(join(root, 'tasks/a.json'), JSON.stringify({ id: 'a', spec: 'Build a page' }));
    await writeFile(join(root, 'tasks/b.json'), JSON.stringify({ id: 'b', spec: 'Build a second page' }));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('Immutable manifest saves conditions without credentials; duplicate run ID cannot overwrite', async () => {
  await fixture(async (root) => {
    const options: Parameters<typeof execute>[0] = {
      root,
      runId: 'immutable-test',
      taskPath: join(root, 'tasks/a.json'),
      framework: 'react',
      modelEntry: model,
      services: {
        resolveEnvironment: async () => environment,
        generator: {
          id: 'direct',
          version: '1',
          generate: async () => {
            throw new GenerationError('bad response', 'format_error', 'completed', { total_tokens: 5 });
          },
        },
      },
    };
    const result = await execute(options);
    assert.equal(result.status, 'format_error');
    assert.equal(result.submissionStatus, 'invalid');
    assert.equal(result.generationStopReason, 'completed');
    assert.equal(result.usage?.total_tokens, 5);
    const manifest = await readFile(join(result.outputDir, 'manifest.json'), 'utf8');
    assert.ok(!manifest.includes(model.settings.apiKey));
    const { sources } = JSON.parse(manifest).provenance;
    assert.match(sources['bun.lock'], /^[a-f0-9]{64}$/);
    assert.match(sources['docker/package-lock.json'], /^[a-f0-9]{64}$/);
    assert.equal(JSON.parse(manifest).runtime.generation, 'host');
    assert.equal(JSON.parse(manifest).runtime.validationImage.id, environment.validationImage.id);
    await assert.rejects(execute(options), { code: 'EEXIST' });
    assert.equal(await readFile(join(result.outputDir, 'manifest.json'), 'utf8'), manifest);
    const events = (await readFile(join(result.outputDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((event) => event.sequence),
      events.map((_, index) => index + 1),
    );
    assert.equal(events.at(-1).type, 'run.finished');
  });
});

test('One-shot manifests record the selected generation deadline rather than the model default', async () => {
  await fixture(async (root) => {
    let timeout;
    const result = await execute({
      root,
      taskPath: join(root, 'tasks/a.json'),
      framework: 'react',
      modelEntry: model,
      agentOptions: { maxIterations: 20, timeoutMs: 90000 },
      services: {
        resolveEnvironment: async () => environment,
        generator: {
          id: 'direct',
          version: '1',
          generate: async (context) => {
            timeout = context.budget.timeoutMs;
            throw new GenerationError('fixture', 'format_error', 'completed');
          },
        },
      },
    });
    assert.equal(timeout, 90000);
    const manifest = JSON.parse(await readFile(join(result.outputDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.budget.wallTimeMs, 90000);
    assert.equal(model.settings.timeoutMs, 1000);
  });
});

test('Docker records an error when unavailable infrastructure error, without calling a model or falling back to the host', async () => {
  await fixture(async (root) => {
    let calls = 0;
    const result = await execute({
      root,
      taskPath: join(root, 'tasks/a.json'),
      framework: 'react',
      modelEntry: model,
      backend: 'openhands',
      services: {
        resolveEnvironment: async () => {
          throw new InfrastructureError('Docker unavailable', 'docker_unavailable');
        },
        generator: {
          id: 'probe',
          version: '1',
          generate: async () => {
            calls++;
            throw new Error();
          },
        },
      },
    });
    assert.equal(result.status, 'infrastructure_error');
    assert.equal(result.infrastructureReason, 'docker_unavailable');
    assert.equal(calls, 0);
    await readFile(join(result.outputDir, 'manifest.json'));
  });
});

test('reaches iteration limit in Agent can still submit, final validation preserves the generation stop reason', async () => {
  await fixture(async (root) => {
    const result = await execute({
      root,
      taskPath: join(root, 'tasks/a.json'),
      framework: 'react',
      modelEntry: model,
      backend: 'openhands',
      services: {
        resolveEnvironment: async () => environment,
        generator: {
          id: 'probe',
          version: '1',
          generate: async () => ({
            files: new Map([['src/App.jsx', 'export default function App(){return <h1>OK</h1>}']]),
            stopReason: 'iteration_limit',
            agent: { stopReason: 'iteration_limit', elapsedMs: 1 },
          }),
        },
        render: async () => ({ status: 'rendered', captures: [], discoveredRoutes: ['/'] }),
      },
    });
    assert.equal(result.status, 'rendered');
    assert.equal(result.generationStopReason, 'iteration_limit');
    assert.equal(result.submissionStatus, 'valid');
    const diff = JSON.parse(await readFile(join(result.outputDir, 'source-diff.json'), 'utf8'));
    assert.deepEqual(diff.added, ['src/App.jsx']);
  });
});

test('Batch planning expands the full Cartesian product, freezes identities, rejects unknown backend and reuse after conditions change', async () => {
  await fixture(async (root) => {
    const config = {
      id: 'matrix',
      tasks: ['tasks/a.json', 'tasks/b.json'],
      models: [model.id],
      backends: ['direct', 'openhands'],
      frameworks: ['react', 'vanilla'],
      nAttempts: 2,
      concurrency: 2,
    };
    const manifest = await planBatch(config, { root, models: [model], environment });
    assert.equal(manifest.trials.length, 16);
    assert.equal(new Set(manifest.trials.map((trial) => trial.trialId)).size, 16);
    assert.equal(
      (await planBatch(config, { root, models: [model], environment })).createdAt,
      manifest.createdAt,
    );
    assert.ok(!JSON.stringify(manifest).includes(model.settings.apiKey));
    assert.throws(() => validateBatchConfig({ ...config, backends: ['unknown'] }), /Unimplemented backend/);
    await writeFile(join(root, 'tasks/a.json'), JSON.stringify({ id: 'a', spec: 'New requirement' }));
    await assert.rejects(planBatch(config, { root, models: [model], environment }), /has changed/);
  });
});

test('Resume recognizes all terminal states, including format_error, regardless of reward to determine completion', async () => {
  await fixture(async (root) => {
    const manifest = await planBatch(
      {
        id: 'resume',
        tasks: ['tasks/a.json', 'tasks/b.json'],
        models: [model.id],
        backends: ['direct'],
        frameworks: ['react'],
      },
      { root, models: [model], environment },
    );
    const state = JSON.parse(await readFile(join(root, '.batches/resume/state.json'), 'utf8'));
    const trial = manifest.trials[0];
    await mkdir(join(root, '.runs/completed'), { recursive: true });
    await writeFile(join(root, '.runs/completed/result.json'), JSON.stringify({ status: 'format_error' }));
    state.trials[trial.trialId] = [{ execution: 1, runId: 'completed', state: 'running' }];
    const refreshed = await refreshBatch(root, manifest, state);
    assert.equal(refreshed.summary.finished, 1);
    assert.equal(refreshed.summary.queued, 1);
    assert.equal(refreshed.summary.results.format_error, 1);
  });
});

test('A cancelled run does not interrupt another execution of the same batch plan', async () => {
  await fixture(async (root) => {
    const plan = await planBatch(
      {
        id: 'cancel-test',
        tasks: ['tasks/a.json'],
        models: [model.id],
        backends: ['direct'],
        frameworks: ['react'],
      },
      { root, models: [model], environment },
    );
    const cancellation = new AbortController();
    const calls: string[] = [];
    const options: Parameters<typeof execute>[0] = {
      root,
      taskPath: join(root, 'tasks/a.json'),
      framework: 'react',
      modelEntry: model,
      environment,
      expectedFingerprint: plan.trials[0].fingerprint,
      agentOptions: plan.config.agentOptions,
      services: {
        generator: {
          id: 'direct',
          version: '1',
          async generate({ runId, signal }) {
            calls.push(runId);
            if (runId === 'first') cancellation.abort();
            signal?.throwIfAborted();
            throw new GenerationError('fixture failure', 'format_error', 'completed');
          },
        },
      },
    };
    const first = await execute({ ...options, runId: 'first', signal: cancellation.signal });
    const second = await execute({ ...options, runId: 'second' });
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(first.status, 'interrupted');
    assert.equal(second.status, 'format_error');
  });
});
