import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('Gemini Tool signatures survive SDK format conversion and are matched by call ID are returned unchanged', () => {
  const result = spawnSync(
    'python3',
    [fileURLToPath(new URL('../fixtures/gemini-signatures.py', import.meta.url))],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
