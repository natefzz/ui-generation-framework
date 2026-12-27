import test from 'node:test';
import assert from 'node:assert/strict';
import { collectModelCalls, modelTimeSummary } from '../src/lib/modelCalls.ts';
import { parseTimestamp } from '../src/lib/toSpans.ts';
import { checkTrace, timingCases } from '../scripts/traceChecks.ts';

const event = (eventType: string, value: Record<string, unknown>) => ({ eventType, event: value });
const collect = (events: Parameters<typeof collectModelCalls>[0]) =>
  collectModelCalls(events, parseTimestamp).calls;
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 14) + seconds * 1000).toISOString();

test('Request IDs pair concurrent calls despite duplicate and out-of-order responses', () => {
  const concurrent = collect([
    event('ModelRequestEvent', { requestId: 'a', timestamp: at(0) }),
    event('ModelRequestEvent', { requestId: 'b', timestamp: at(1) }),
    event('ModelResponseEvent', { requestId: 'b', timestamp: at(3), elapsedMs: 1900 }),
    event('ModelResponseEvent', { requestId: 'b', timestamp: at(3), elapsedMs: 1900 }),
    event('ModelErrorEvent', { requestId: 'a', timestamp: at(4), elapsedMs: 3900 }),
  ]);
  assert.equal(concurrent.length, 2);
  assert.deepEqual(
    concurrent.map((call) => [call.requestId, call.status, call.durationMs]),
    [
      ['a', 'error', 3900],
      ['b', 'success', 1900],
    ],
  );
});

test('Older OpenHands logs preserve durations without inventing timestamps or tool lists', () => {
  const oldOpenHands = collect([
    event('ModelRequestEvent', { requestNumber: 1 }),
    event('ModelResponseEvent', { requestNumber: 1, elapsedMs: 1234 }),
    event('ModelRequestEvent', { requestNumber: 2 }),
  ]);
  assert.equal(oldOpenHands[0].durationMs, 1234);
  assert.equal(oldOpenHands[0].startedAt, null);
  assert.equal(oldOpenHands[0].endedAt, null);
  assert.equal(oldOpenHands[1].durationMs, null);
  assert.equal(oldOpenHands[1].status, 'incomplete');
  assert.deepEqual(modelTimeSummary({ modelCalls: oldOpenHands, spans: [] }), {
    durationMs: 1234,
    missing: 1,
    legacy: false,
    inferred: 0,
  });
  assert.equal(oldOpenHands[0].availableTools, undefined);
});

test('Claude timestamps supply missing elapsed time', () => {
  const oldClaude = collect([
    event('ModelRequestEvent', { timestamp: at(0) }),
    event('ModelResponseEvent', { timestamp: at(2) }),
  ]);
  assert.equal(oldClaude[0].durationMs, 2000);
  assert.equal(oldClaude[0].timingSource, 'timestamps');
});

test('Ambiguous responses do not produce durations', () => {
  const ambiguous = collect([
    event('ModelRequestEvent', { timestamp: at(0) }),
    event('ModelRequestEvent', { timestamp: at(1) }),
    event('ModelResponseEvent', { timestamp: at(3) }),
  ]);
  assert.equal(ambiguous.length, 2);
  assert.ok(ambiguous.every((call) => call.durationMs === null));
});

test('A synthetic CLI notice does not complete a pending request', () => {
  const notice = collect([
    event('ModelRequestEvent', { timestamp: at(0) }),
    event('ClaudeRawEvent', {
      type: 'assistant',
      timestamp: at(3),
      message: {
        id: 'notice',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'CLI notice' }],
      },
    }),
  ]);
  assert.equal(notice[0].status, 'incomplete');
});

test('Legacy span timing applies only when model calls are absent', () => {
  assert.deepEqual(modelTimeSummary({ spans: [{ thinkMs: null }, { thinkMs: 20 }] }), {
    durationMs: 20,
    missing: 0,
    legacy: true,
    inferred: 0,
  });
  assert.equal(modelTimeSummary({ modelCalls: [], spans: [{ thinkMs: 20 }] }).durationMs, null);
});

test('All pending calls count towards missing durations', () => {
  const tenIncomplete = collect(
    Array.from({ length: 10 }, (_, index) => event('ModelRequestEvent', { requestId: `missing-${index}` })),
  );
  assert.equal(modelTimeSummary({ modelCalls: tenIncomplete, spans: [] }).missing, 10);
});

test('System tool lists are scoped to each request', () => {
  const distinctToolLists = collect([
    event('SystemPromptEvent', { requestNumber: 1, tools: [{ name: 'Read' }] }),
    event('SystemPromptEvent', { requestNumber: 2, tools: [{ name: 'Write' }] }),
    event('ModelRequestEvent', { requestNumber: 1, timestamp: at(1) }),
  ]);
  assert.deepEqual(distinctToolLists[0].availableTools, [{ name: 'Read' }]);
});

test('Unpaired token usage contributes only to the total', () => {
  const usageEvents = collectModelCalls(
    [
      event('ModelRequestEvent', { timestamp: at(0) }),
      event('ModelRequestEvent', { timestamp: at(1) }),
      event('ModelResponseEvent', { timestamp: at(3), usage: { prompt_tokens: 42, completion_tokens: 0 } }),
    ],
    parseTimestamp,
  );
  assert.deepEqual(usageEvents.tokenUsage, { inputTokens: 42, outputTokens: 0, missingRequests: 1 });
  assert.ok(usageEvents.calls.every((call) => call.usage === undefined));
});

test('Duplicate usage events merge without double counting', () => {
  const duplicateUsage = collectModelCalls(
    [
      event('ModelRequestEvent', { requestId: 'a', timestamp: at(0) }),
      event('ModelResponseEvent', { requestId: 'a', timestamp: at(1), usage: { input_tokens: 7 } }),
      event('ModelResponseEvent', { requestId: 'a', timestamp: at(1), usage: { output_tokens: 3 } }),
    ],
    parseTimestamp,
  );
  assert.deepEqual(duplicateUsage.tokenUsage, { inputTokens: 7, outputTokens: 3, missingRequests: 0 });
  assert.deepEqual(duplicateUsage.calls[0].usage, { inputTokens: 7, outputTokens: 3 });
});

for (const [name, count, duration] of Object.values(timingCases)) {
  test(`Recorded request counts, timing and span links for ${name}`, () => {
    checkTrace(name, count, duration);
  });
}

test('Streamed text and a later timeout belong to one request', () => {
  const timeout = checkTrace(...timingCases.timeout);
  assert.equal(modelTimeSummary(timeout).inferred, 1);
  assert.equal(timeout.modelCalls!.at(-1)!.durationMs, 396096);
  assert.equal(timeout.modelCalls!.at(-1)!.status, 'error');
  // Streamed text and the later timeout belong to ONE request, counted once.
  assert.equal(timeout.spans.at(-2)!.modelCallId, timeout.spans.at(-1)!.modelCallId);
  assert.equal(timeout.tokenUsage?.missingRequests, 1);
  assert.equal(timeout.modelCalls!.at(-1)!.usage, undefined);
});

test('Claude Code records tool parameters and complete token usage', () => {
  const claude = checkTrace(...timingCases.claude);
  const claudeTools = claude.modelCalls![0].availableTools!;
  assert.deepEqual(
    claudeTools.map(({ name }) => name),
    ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'],
  );
  assert.ok(claudeTools.find(({ name }) => name === 'Bash')?.parameters?.includes('command'));
  assert.deepEqual(claude.tokenUsage, { inputTokens: 42969, outputTokens: 9205, missingRequests: 0 });
});

test('OpenHands exposes the browser tool catalogue', () => {
  const openHands = checkTrace(...timingCases.openHands);
  const openHandsTools = openHands.modelCalls![0].availableTools!;
  assert.equal(openHandsTools.length, 18);
  assert.ok(openHandsTools.some(({ name }) => name === 'browser_get_state'));
});
