import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { provenance, fileHashes } from '../../src/core/manifest.ts';

test('project protocol bridge converts Messages, tools and SSE through the real local gateway', () => {
  const result = spawnSync(
    'python3',
    [fileURLToPath(new URL('../fixtures/protocol-bridge.py', import.meta.url))],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('provenance tracks the project adapter without reading the WorkBuddy checkout', async () => {
  const record = await provenance('react');
  assert.ok(Object.keys(record.sources).every((path) => !path.startsWith('workbuddy-bench-main/')));
  const agents = await fileHashes(fileURLToPath(new URL('../../agents', import.meta.url)));
  assert.match(agents['protocol_bridge.py'], /^[a-f0-9]{64}$/);
});
