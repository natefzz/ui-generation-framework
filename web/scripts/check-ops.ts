// Check labels and highlighted command ranges in bundled traces or an explicit runs directory.
import { operationProblems } from './traceChecks.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonl, toRunTrace, type RunTrace } from '../src/lib/toSpans.ts';
import { categoryOf, classify, type OpRange } from '../src/lib/classify.ts';

const fixturesOnly = process.argv[2] === '--fixtures';
const runsDir = fixturesOnly ? undefined : (process.argv[2] ?? process.env.BENCH_RUNS_DIR);
const directory = runsDir ? resolve(runsDir) : fileURLToPath(new URL('../src/fixtures/', import.meta.url));
if (!existsSync(directory)) {
  console.error(`Directory not found: ${directory}. Omit the path to check bundled traces.`);
  process.exit(1);
}
const files = readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  if (!runsDir) return entry.isFile() && entry.name.endsWith('.json') ? [join(directory, entry.name)] : [];
  const previous = join(directory, entry.name, 'agent-events.jsonl');
  const log = existsSync(previous) ? previous : join(directory, entry.name, 'events.jsonl');
  return entry.isDirectory() && existsSync(log) ? [log] : [];
});
if (!files.length) {
  console.error(`No ${runsDir ? 'run logs' : 'JSON fixtures'} found in ${directory}`);
  process.exit(1);
}

const oneLine = (s: string, n = 110) => s.replace(/\s+/g, ' ').trim().slice(0, n);

const MARK: Record<OpRange['role'], [string, string]> = {
  main: ['[', ']'],
  aux: ['(', ')'],
  pipe: ['{', '}'],
};
function mark(args: string, ranges: OpRange[]): string {
  let out = '';
  let at = 0;
  for (const r of ranges) {
    const [open, close] = MARK[r.role];
    out += args.slice(at, r.start) + open + args.slice(r.start, r.end) + close;
    at = r.end;
  }
  return out + args.slice(at);
}

let terminal = 0;
let fileEditor = 0;
const problems: string[] = [];
const empty: string[] = [];
const unknown = new Map<string, { count: number; example: string }>();
const samples: string[] = [];

for (const file of files) {
  const run = runsDir ? basename(dirname(file)) : basename(file, '.json');
  const input = readFileSync(file, 'utf8');
  const trace: RunTrace = runsDir ? toRunTrace(parseJsonl(input)) : JSON.parse(input);
  for (const s of trace.spans) {
    const shell = s.tool === 'terminal' || s.tool === 'Bash';
    if (shell) terminal++;
    else if (s.tool === 'file_editor') fileEditor++;
    else continue;

    const where = `${run} #${s.turn}`;
    const op = classify(s.tool, s.args);
    for (const issue of operationProblems(s.args, op)) problems.push(`${where}: ${issue}`);
    if (!op.ranges.length) {
      empty.push(`${where}: ${oneLine(s.args)}`);
      continue;
    }

    for (const r of op.ranges) {
      if (shell && categoryOf(r.name) === 'other') {
        const u = unknown.get(r.name) ?? { count: 0, example: `${where}: ${oneLine(s.args, 80)}` };
        u.count++;
        unknown.set(r.name, u);
      }
    }

    if (shell && op.ranges.length > 1 && samples.length < 12) {
      samples.push(oneLine(mark(s.args, op.ranges), 140));
    }
  }
}

console.log(
  `runs: ${files.length}, calls checked: ${terminal + fileEditor} (terminal ${terminal}, file_editor ${fileEditor})`,
);

console.log(`\n== range / label mismatches: ${problems.length}`);
for (const p of problems.slice(0, 30)) console.log(`  ${p}`);

if (fixturesOnly) process.exit(problems.length ? 1 : 0);

console.log(`\n== calls with no operation found: ${empty.length}`);
for (const e of empty.slice(0, 20)) console.log(`  ${e}`);

console.log(`\n== terminal commands without a category: ${unknown.size}`);
for (const [name, u] of [...unknown].sort((a, b) => b[1].count - a[1].count)) {
  console.log(`  ${String(u.count).padStart(3)}  ${name.padEnd(14)} ${u.example}`);
}

console.log('\n== samples   [main]  (helper)  {pipe filter}');
for (const s of samples) console.log(`  ${s}`);

process.exitCode = problems.length ? 1 : 0;
