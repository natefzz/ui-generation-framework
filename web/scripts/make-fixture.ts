/**
 * Build a timeline fixture from a real OpenHands run log.
 *
 *   bun scripts/make-fixture.ts <path/to/agent-events.jsonl> [name]
 *
 * Writes src/fixtures/<name>.json (default name: sample).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { modelSettings } from '../src/lib/modelCalls';
import { parseJsonl, toRunTrace, type RunTrace } from '../src/lib/toSpans.ts';

const [input, nameArg] = process.argv.slice(2);
if (!input) {
  console.error('usage: bun scripts/make-fixture.ts <agent-events.jsonl> [name]');
  process.exit(1);
}

const trace: RunTrace = toRunTrace(parseJsonl(readFileSync(resolve(input), 'utf8')));

// Sources are relative to this standalone viewer project.
const viewerRoot = resolve(import.meta.dirname, '..');

// Model / framework / task come from result.json next to the log, if present.
const resultPath = resolve(dirname(resolve(input)), 'result.json');
let meta: RunTrace['meta'];
let runModelConfig: RunTrace['runModelConfig'];
if (existsSync(resultPath)) {
  const r = JSON.parse(readFileSync(resultPath, 'utf8')) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
  meta = {
    runId: s(r.runId),
    taskId: s(r.taskId),
    model: s(r.model),
    framework: s(r.framework),
    backend: s(r.backend),
  };
  const settings = modelSettings((r.agent as { appliedParameters?: unknown } | undefined)?.appliedParameters);
  if (Object.keys(settings).length) runModelConfig = settings;
}

// claude-code logs carry no user MessageEvent; fall back to prompt.json's task spec.
let fallbackTask = '';
const promptPath = resolve(dirname(resolve(input)), 'prompt.json');
if (!trace.task && existsSync(promptPath)) {
  const p = JSON.parse(readFileSync(promptPath, 'utf8')) as { task?: { spec?: unknown } };
  if (typeof p.task?.spec === 'string') fallbackTask = p.task.spec;
}

const fixture: RunTrace = {
  ...trace,
  source: relative(viewerRoot, resolve(input)),
  meta,
  runModelConfig,
  task: trace.task || fallbackTask,
};

// Default name: <taskId>__<run suffix>, so a fixture maps straight back to its
// folder in .runs/ and logs/. Model and agent framework live in `meta`.
const runDir = dirname(resolve(input));
const runSuffix = (runDir.split('/').pop() ?? '').split('-').at(-1) ?? '';
const parts = [meta?.taskId, runSuffix].filter(Boolean);
const name = nameArg || parts.join('__') || 'sample';

const out = resolve(import.meta.dirname, '..', 'src', 'fixtures', `${name}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(fixture, null, 2) + '\n');

const byTool = new Map<string, number>();
for (const s of fixture.spans) byTool.set(s.tool, (byTool.get(s.tool) ?? 0) + 1);
const statuses = fixture.spans.reduce<Record<string, number>>((a, s) => {
  a[s.status] = (a[s.status] ?? 0) + 1;
  return a;
}, {});

console.log(`wrote ${out}`);
console.log(`source: ${fixture.source}`);
console.log(`task:   ${fixture.task.slice(0, 80)}`);
console.log(`spans:  ${fixture.spans.length}, total ${(fixture.totalMs / 1000).toFixed(1)}s`);
console.log(`turns:  ${[...new Set(fixture.spans.map((s) => s.turn))].length} distinct`);
console.log(`tools:  ${JSON.stringify(Object.fromEntries(byTool))}`);
console.log(`status: ${JSON.stringify(statuses)}`);
