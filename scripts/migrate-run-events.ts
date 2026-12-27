import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { agentEventFromRecord, agentLifecycle, rawAgentEvent } from '../src/core/eventRecords.ts';
import { canonical } from '../src/core/manifest.ts';

async function optionalFile(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function parseLines(input: string | undefined): Record<string, unknown>[] {
  return (input ?? '')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const row = JSON.parse(line);
      assert.ok(row && typeof row === 'object' && !Array.isArray(row), 'Invalid event row');
      return row;
    });
}

const [root = '.runs', ...flags] = process.argv.slice(2);
assert.ok(
  flags.every((flag) => flag === '--apply'),
  'Usage: migrate-run-events.ts [.runs] [--apply]',
);
const apply = flags.includes('--apply');
const directory = resolve(root);
let ready = 0;
let skipped = 0;
let blocked = 0;
let supplemental = 0;
let variants = 0;

for (const item of await readdir(directory, { withFileTypes: true })) {
  if (!item.isDirectory() || item.name.startsWith('.')) continue;
  const run = join(directory, item.name);
  try {
    const resultText = await optionalFile(join(run, 'result.json'));
    if (!resultText) continue;
    const result = JSON.parse(resultText);
    if (result.status === 'pending') {
      console.log('Skipped active or queued run:', item.name);
      skipped++;
      continue;
    }
    const eventPath = join(run, 'events.jsonl');
    const agentPath = join(run, 'agent-events.jsonl');
    const original = await optionalFile(eventPath);
    const originalAgent = await optionalFile(agentPath);
    const lifecycle = parseLines(original);
    if (lifecycle.some((row) => row.schemaVersion === 2)) {
      assert.ok(
        lifecycle.every((row) => row.schemaVersion === 2),
        'Mixed event schema versions',
      );
      if (originalAgent === undefined) {
        skipped++;
        continue;
      }
      assert.deepEqual(
        lifecycle.flatMap((row) => agentEventFromRecord(row) ?? []),
        parseLines(originalAgent).map(rawAgentEvent),
        'Existing migrated log differs from the agent log',
      );
    }
    if (original !== undefined && lifecycle.length === 0 && originalAgent === undefined) {
      skipped++;
      continue;
    }
    const agents = parseLines(originalAgent).map((row) => {
      const record = rawAgentEvent(row);
      assert.ok(record, 'Invalid agent event row');
      return record;
    });
    const candidates = lifecycle.map((row) => {
      if (row.type === 'sdk.event') return rawAgentEvent((row.data as Record<string, unknown>)?.record);
      if (typeof row.type !== 'string' || !row.data) return;
      const event = row.data as Record<string, unknown>;
      for (const eventType of [
        'ModelRequestEvent',
        'ModelResponseEvent',
        'ModelErrorEvent',
        'TransportRetryEvent',
      ]) {
        const record = { eventType, event };
        if (agentLifecycle(record).type === row.type) return record;
      }
    });
    // Preserve both original view orders. A differing payload may be matched only
    // when its type and timestamp identify a unique event on both sides.
    const identity = (record: (typeof agents)[number]) =>
      typeof record.event.timestamp === 'string' ? canonical([record.eventType, record.event.timestamp]) : '';
    const keyCounts = (records: typeof candidates) => {
      const counts = new Map<string, number>();
      for (const record of records) {
        if (record) {
          const key = identity(record);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      return counts;
    };
    const left = keyCounts(candidates);
    const right = keyCounts(agents);
    const keys = candidates.map((record) => record && canonical(record));
    const rows: Record<string, unknown>[] = [];
    let cursor = 0;
    let recovered = 0;
    let differing = 0;
    let pending: typeof agents = [];
    for (const agent of agents) {
      const key = canonical(agent);
      const id = identity(agent);
      const exact = keys.indexOf(key, cursor);
      const match =
        exact !== -1
          ? exact
          : id && left.get(id) === 1 && right.get(id) === 1
            ? candidates.findIndex(
                (candidate, index) => index >= cursor && candidate && identity(candidate) === id,
              )
            : -1;
      if (match < 0) {
        pending.push(agent);
        continue;
      }
      rows.push(...lifecycle.slice(cursor, match));
      for (const record of pending) rows.push(supplement(record));
      pending = [];
      if (keys[match] !== key) differing++;
      rows.push({
        ...lifecycle[match],
        agentEventType: agent.eventType,
        ...(keys[match] === key ? {} : { agentEvent: agent }),
      });
      cursor = match + 1;
    }
    for (const record of pending) rows.push(supplement(record));
    rows.push(...lifecycle.slice(cursor));

    function supplement(agent: (typeof agents)[number]) {
      recovered++;
      return {
        runId: result.runId ?? item.name,
        backend: result.backend,
        timestamp: agent.event.timestamp ?? result.startedAt,
        type: 'sdk.event',
        data: { record: agent },
        agentEventType: agent.eventType,
        ...(original === undefined ? {} : { agentOnly: true }),
      };
    }

    const output = lifecycle.some((row) => row.schemaVersion === 2)
      ? lifecycle
      : rows.map((row, index) => ({ ...row, schemaVersion: 2, sequence: index + 1 }));
    const serialized = output.map((row) => JSON.stringify(row) + '\n').join('');
    const parsed = parseLines(serialized);
    assert.deepEqual(
      parsed.flatMap((row) => agentEventFromRecord(row) ?? []),
      agents,
    );
    const visible = parsed.filter((row) => row.agentOnly !== true);
    const displayRecord = (row: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([key]) => !['schemaVersion', 'sequence', 'agentEventType', 'agentEvent'].includes(key),
        ),
      );
    if (original !== undefined) assert.deepEqual(visible.map(displayRecord), lifecycle.map(displayRecord));
    else
      assert.deepEqual(
        visible.map((row) => (row.data as Record<string, unknown>).record),
        agents,
      );

    if (apply) {
      const backup = join(directory, '.event-backups', item.name);
      await mkdir(backup, { recursive: true });
      for (const [name, contents] of [
        ['events.jsonl', original],
        ['agent-events.jsonl', originalAgent],
      ] as const) {
        if (contents === undefined) continue;
        const path = join(backup, name);
        const existing = await optionalFile(path);
        if (existing === undefined) await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
        else if (!lifecycle.some((row) => row.schemaVersion === 2) || name === 'agent-events.jsonl')
          assert.equal(existing, contents, 'Backup does not match source');
      }
      assert.equal(await optionalFile(eventPath), original, 'Run events changed during migration');
      assert.equal(await optionalFile(agentPath), originalAgent, 'Agent events changed during migration');
      assert.equal(
        await optionalFile(join(run, 'result.json')),
        resultText,
        'Run status changed during migration',
      );
      const temporary = join(run, `.events-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, serialized, { flag: 'wx', mode: 0o600 });
        await rename(temporary, eventPath);
      } finally {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      if (originalAgent !== undefined) await unlink(agentPath);
    }
    ready++;
    supplemental += recovered;
    variants += differing;
  } catch (error) {
    blocked++;
    // Assertions can contain event payloads. Print only the reason, not a diff.
    console.error('Blocked:', item.name, String((error as Error).message).split('\n')[0]);
  }
}
console.log({ mode: apply ? 'apply' : 'dry run', ready, skipped, blocked, supplemental, variants });
if (blocked) process.exitCode = 1;
