import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMessages, validateTask } from '../../src/core/prompt.ts';
import { environment } from '../helpers/environment.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const taskPath = join(root, 'tasks/example.json');

function cli(file: string, args: string[], input?: string) {
  return spawnSync(process.execPath, ['--import=tsx', join(root, 'src/cli', file), ...args], {
    cwd: root,
    encoding: 'utf8',
    input,
    timeout: 15000,
  });
}

test('Prompt CLI prints only the messages produced by the shared engine', async () => {
  const task = validateTask(JSON.parse(await readFile(taskPath, 'utf8')));
  const result = cli('run.ts', [
    'prompt',
    '--task',
    taskPath,
    '--framework',
    'react',
    '--backend',
    'claude-code',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), createMessages(task, 'react', 'claude-code'));
});

test('Batch CLI rejects unknown flags before opening a configuration', () => {
  const result = cli('batch.ts', ['--config', 'missing.json', '--unexpected']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: bun run batch/);
  assert.equal(result.stdout, '');
});

test('Harbor worker reads stdin and returns a compact result for changed inputs', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ui-worker-'));
  try {
    const options = {
      root: work,
      taskPath,
      runId: 'worker-test',
      framework: 'react',
      environment,
      expectedFingerprint: 'changed',
      modelEntry: {
        id: 'test',
        provider: 'fixture',
        settings: { model: 'test', url: 'https://example.invalid/chat/completions', timeoutMs: 1000 },
      },
    };
    const result = cli('run.ts', ['worker'], JSON.stringify(options));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { runId: options.runId, status: 'infrastructure_error' });
    const record = JSON.parse(await readFile(join(work, '.runs', options.runId, 'result.json'), 'utf8'));
    assert.equal(record.infrastructureReason, 'input_changed');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
