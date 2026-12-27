import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimeline, describeEntry } from '../src/lib/events.ts';
import { parseJsonl, toRunTrace } from '../src/lib/toSpans.ts';
import { getRunOutcome } from '../src/lib/runOutcome.ts';

test('live benchmark status takes precedence over an agent that finished successfully', () => {
  const trace = {
    ...toRunTrace([]),
    backend: 'claude-code' as const,
    claudeResult: { subtype: 'success', numTurns: 1, isError: false },
    runStatus: 'build_error',
  };
  assert.equal(getRunOutcome(trace), 'Error');
  assert.equal(getRunOutcome({ ...trace, runStatus: 'pending' }), 'Unknown');
  assert.equal(getRunOutcome({ ...trace, runStatus: 'rendered' }), 'Success');
});

test('live agent records pair actions across polls without requiring fixtures', () => {
  const action = {
    eventType: 'ActionEvent',
    event: {
      id: 'action',
      tool_call_id: 'tool',
      tool_name: 'terminal',
      timestamp: '2026-12-01T00:00:01Z',
      action: { command: 'npm run build' },
    },
  };
  const observation = {
    eventType: 'ObservationEvent',
    event: {
      action_id: 'action',
      tool_call_id: 'tool',
      timestamp: '2026-12-01T00:00:02Z',
      observation: { exit_code: 1, is_error: true, content: [{ type: 'text', text: 'Build failed' }] },
    },
  };
  const before = toRunTrace([action]);
  assert.equal(before.spans[0].endedAt, null);
  const after = toRunTrace([action, observation]);
  assert.equal(after.spans.length, 1);
  assert.equal(after.spans[0].status, 'error');
  assert.equal(after.spans[0].durationMs, 1000);
});

test('Direct lifecycle events remain visible without inventing agent iterations', () => {
  const timeline = createTimeline();
  timeline.add({
    type: 'generation.started',
    timestamp: '2026-12-01T00:00:00Z',
    data: { backend: 'direct' },
  });
  const end = timeline.add({
    type: 'run.finished',
    timestamp: '2026-12-01T00:00:01Z',
    data: { status: 'rendered' },
  });
  assert.equal(describeEntry(end).title, 'run.finished');
  assert.equal(timeline.iterationCount, null);
  assert.equal(timeline.toolCount, 0);
});

test('a partial final JSONL record is held back rather than crashing the trace', () => {
  assert.equal(parseJsonl('{"eventType":"ActionEvent","event":').length, 0);
});
