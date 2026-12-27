import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelTimeSummary } from '../src/lib/modelCalls.ts';
import { parseJsonl, toRunTrace, type RunTrace } from '../src/lib/toSpans.ts';
import type { Op } from '../src/lib/classify.ts';

export const timingCases = {
  claudeLong: ['physics-ball-sandbox__95sh0v', 13, 1431981],
  timeout: ['running-form-3d__yizlam', 4, 546495],
  openHands: ['physics-ball-sandbox__xfi4ns', 108, 1284412],
  claude: ['physics-ball-sandbox__ot5jgv', 5, 78511],
} as const;

export function checkTrace(name: string, count: number, duration: number, logsDir?: string): RunTrace {
  const fixture: RunTrace = JSON.parse(
    readFileSync(new URL(`../src/fixtures/${name}.json`, import.meta.url), 'utf8'),
  );
  let trace = fixture;
  if (logsDir !== undefined) {
    const runId = fixture.source?.replaceAll('\\', '/').split('/').at(-2);
    assert.ok(runId && runId !== '.' && runId !== '..', `Missing run ID for ${name}`);
    const previous = join(logsDir, runId, 'agent-events.jsonl');
    const file = existsSync(previous) ? previous : join(logsDir, runId, 'events.jsonl');
    assert.ok(
      existsSync(file),
      `Missing original log: ${file}. Omit the directory to check bundled traces only.`,
    );
    trace = toRunTrace(parseJsonl(readFileSync(file, 'utf8')));
    assert.deepEqual(trace.tokenUsage, fixture.tokenUsage, name);
    assert.deepEqual(trace.modelCalls?.[0]?.availableTools, fixture.modelCalls?.[0]?.availableTools, name);
  }
  assert.equal(trace.modelCalls!.length, count, name);
  assert.equal(modelTimeSummary(trace).durationMs, duration, name);
  assert.equal(modelTimeSummary(trace).missing, 0, name);
  const ids = new Set(trace.modelCalls!.map((call) => call.requestId));
  assert.ok(
    trace.spans.every((span) => !span.modelCallId || ids.has(span.modelCallId)),
    name,
  );
  return trace;
}

export function operationProblems(args: string, op: Op): string[] {
  const problems: string[] = [];
  let prevEnd = 0;
  const main = new Set<string>();
  for (const r of op.ranges) {
    const got = args.slice(r.start, r.end);
    if (got !== r.name) problems.push(`range ${r.start}-${r.end} is "${got}", expected "${r.name}"`);
    if (r.start < prevEnd) problems.push(`range ${r.start}-${r.end} overlaps the previous one`);
    prevEnd = r.end;
    if (r.role === 'main') main.add(r.name);
  }
  for (const name of op.ops) if (!main.has(name)) problems.push(`label "${name}" has no highlighted range`);
  for (const name of main) if (!op.ops.includes(name)) problems.push(`highlighted "${name}" has no label`);
  return problems;
}
