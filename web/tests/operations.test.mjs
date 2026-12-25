import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { classify } from '../src/lib/classify.ts';
import { operationProblems } from '../scripts/traceChecks.ts';

test('Shell helpers and pipe filters are highlighted but excluded from command labels', () => {
  const args = 'cd /app && npm run build | tail -10';
  const op = classify('Bash', args);
  assert.deepEqual(op.ops, ['npm']);
  assert.deepEqual(
    op.ranges.map((r) => [args.slice(r.start, r.end), r.role]),
    [
      ['cd', 'aux'],
      ['npm', 'main'],
      ['tail', 'pipe'],
    ],
  );
});

test('Repeated shell commands share a label and keep both highlights', () => {
  const op = classify('terminal', 'mkdir src && mkdir test');
  assert.deepEqual(op.ops, ['mkdir']);
  assert.equal(op.ranges.filter((r) => r.role === 'main').length, 2);
});

test('File editor highlights only the operation at the start of the arguments', () => {
  const op = classify('file_editor', 'view src/view.ts');
  assert.deepEqual(op.ops, ['view']);
  assert.deepEqual(op.ranges, [{ name: 'view', role: 'main', start: 0, end: 4 }]);
});

test('Command labels match the highlighted ranges across all bundled traces', () => {
  const directory = new URL('../src/fixtures/', import.meta.url);
  let checked = 0;
  for (const name of readdirSync(directory).filter((name) => name.endsWith('.json'))) {
    const trace = JSON.parse(readFileSync(new URL(name, directory), 'utf8'));
    for (const { tool, args, turn } of trace.spans) {
      if (!['terminal', 'Bash', 'file_editor'].includes(tool)) continue;
      const problems = operationProblems(args, classify(tool, args));
      assert.deepEqual(problems, [], `${name} #${turn}: ${problems.join(', ')}`);
      checked++;
    }
  }
  assert.ok(checked > 0, 'Expected at least one command in the bundled traces');
});
