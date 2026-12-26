import test from 'node:test';
import assert from 'node:assert/strict';
import { executionPlanPage } from '../src/lib/executionPlan.ts';

const selection = {
  tasks: [
    { path: 'a', id: 'Task A' },
    { path: 'b', id: 'Task B' },
  ],
  models: [{ id: 'Model A' }, { id: 'Model B' }],
  backends: ['direct', 'openhands'],
  frameworks: ['react', 'vanilla'],
  attempts: 2,
};

test('execution preview matches backend planning order and numbers independent attempts', () => {
  const { rows, total } = executionPlanPage(selection);
  assert.equal(total, 32);
  assert.deepEqual(rows[0], {
    sequence: 1,
    task: 'Task A',
    model: 'Model A',
    backend: 'direct',
    framework: 'react',
    attempt: 1,
  });
  assert.deepEqual(
    rows.slice(0, 5).map(({ backend, framework, attempt }) => [backend, framework, attempt]),
    [
      ['direct', 'react', 1],
      ['direct', 'react', 2],
      ['direct', 'vanilla', 1],
      ['direct', 'vanilla', 2],
      ['openhands', 'react', 1],
    ],
  );
  assert.equal(rows[8].model, 'Model B');
  assert.equal(rows[16].task, 'Task B');
  assert.deepEqual(rows[31], {
    sequence: 32,
    task: 'Task B',
    model: 'Model B',
    backend: 'openhands',
    framework: 'vanilla',
    attempt: 2,
  });
});

test('large plans paginate without gaps and clamp the page after a selection shrinks', () => {
  const large = {
    ...selection,
    tasks: Array.from({ length: 100 }, (_, i) => ({ path: `${i}`, id: `Task ${i}` })),
    models: [{ id: 'Model A' }],
    backends: ['direct'],
    frameworks: ['react'],
    attempts: 100,
  };
  const first = executionPlanPage(large);
  const second = executionPlanPage(large, 1);
  const last = executionPlanPage(large, 999);
  assert.equal(first.total, 10000);
  assert.equal(first.rows.length, 50);
  assert.equal(second.rows[0].sequence, 51);
  assert.equal(last.pageCount, 200);
  assert.equal(last.rows[0].sequence, 9951);
  assert.equal(last.rows.at(-1).sequence, 10000);
  assert.equal(executionPlanPage(selection, 199).page, 0);
});

test('incomplete, invalid or oversized plans produce no runnable rows', () => {
  for (const change of [
    { tasks: [] },
    { models: [] },
    { backends: [] },
    { frameworks: [] },
    { attempts: 0 },
    { attempts: 1.5 },
    { attempts: 101 },
    { attempts: NaN },
    { tasks: Array.from({ length: 1000 }, () => selection.tasks[0]) },
  ]) {
    assert.equal(executionPlanPage({ ...selection, ...change }).rows.length, 0);
  }
});

test('submitted rows follow the manifest and use trial IDs to resolve the latest attempt', async () => {
  const { batchQueueRows } = await import('../src/lib/executionPlan.ts');
  const trial = { taskId: 'daily-task-manager', modelId: 'model', backend: 'direct', framework: 'react' };
  const batch = {
    manifest: {
      trials: [
        { ...trial, trialId: 'second', attempt: 2 },
        { ...trial, trialId: 'first', attempt: 1 },
      ],
    },
    state: {
      trials: {
        first: [{ runId: 'one', state: 'finished', status: 'rendered' }],
        second: [
          { runId: 'old', state: 'interrupted' },
          { runId: 'new', state: 'running' },
        ],
      },
    },
  };
  const rows = batchQueueRows(batch, [{ result: { runId: 'new', status: 'pending', phase: 'building' } }]);
  assert.deepEqual(
    rows.map((row) => [row.key, row.attempt, row.status]),
    [
      ['second', 2, 'Building'],
      ['first', 1, 'Complete'],
    ],
  );
});
