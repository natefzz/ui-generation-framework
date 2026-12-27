import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('Harbor output is read in chunks, preserves large UTF-8 JSON, nested errors and timeout cleanup', () => {
  const result = spawnSync(
    'python3',
    [fileURLToPath(new URL('../fixtures/harbor-output-check.py', import.meta.url))],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr + (result.error?.message ?? ''));
});
