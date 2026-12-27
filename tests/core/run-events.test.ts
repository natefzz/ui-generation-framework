import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentEventFromRecord, agentLifecycle } from '../../src/core/eventRecords.ts';

test('history migration preserves both views, including repeated and container-only agent events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-event-migration-'));
  const run = join(root, 'example');
  const script = fileURLToPath(new URL('../../scripts/migrate-run-events.ts', import.meta.url));
  const migrate = (...args: string[]) =>
    execFileSync(process.execPath, ['--import=tsx', script, root, ...args], { encoding: 'utf8' });
  const model = { eventType: 'ModelResponseEvent', event: { timestamp: 'first', text: 'host view' } };
  const action = { eventType: 'ActionEvent', event: { id: 'read' } };
  const observation = { eventType: 'ObservationEvent', event: { action_id: 'read' } };
  const events = [
    { schemaVersion: 1, type: 'run.created', data: {} },
    { schemaVersion: 1, ...agentLifecycle(model) },
    { schemaVersion: 1, ...agentLifecycle(action) },
    { schemaVersion: 1, ...agentLifecycle(action) },
    { schemaVersion: 1, type: 'run.finished', data: {} },
  ];
  const agentEvents = [
    { ...model, event: { ...model.event, text: 'container view' } },
    action,
    observation,
    action,
  ];
  const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record) + '\n').join('');
  try {
    await mkdir(run);
    await writeFile(join(run, 'result.json'), JSON.stringify({ runId: 'example', status: 'rendered' }));
    await writeFile(join(run, 'events.jsonl'), jsonl(events));
    await writeFile(join(run, 'agent-events.jsonl'), jsonl(agentEvents));
    assert.match(migrate(), /ready: 1/);
    assert.equal(await readFile(join(run, 'events.jsonl'), 'utf8'), jsonl(events));
    assert.match(migrate('--apply'), /ready: 1/);
    const migrated = await readFile(join(run, 'events.jsonl'), 'utf8');
    const rows = migrated
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      rows.flatMap((row) => agentEventFromRecord(row) ?? []),
      agentEvents,
    );
    assert.deepEqual(
      rows.filter((row) => !row.agentOnly).map(({ type, data }) => ({ type, data })),
      events.map(({ type, data }) => ({ type, data })),
    );
    await assert.rejects(readFile(join(run, 'agent-events.jsonl')), { code: 'ENOENT' });
    assert.equal(
      await readFile(join(root, '.event-backups/example/agent-events.jsonl'), 'utf8'),
      jsonl(agentEvents),
    );
    assert.match(migrate('--apply'), /ready: 0/);
    assert.equal(await readFile(join(run, 'events.jsonl'), 'utf8'), migrated);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
