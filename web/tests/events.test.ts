import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimeline, describeEntry } from '../src/lib/events.ts';

const action = (overrides = {}) => ({
  eventType: 'ActionEvent',
  event: {
    id: 'action-1',
    tool_call_id: 'call-1',
    llm_response_id: 'response-1',
    tool_name: 'terminal',
    timestamp: '2026-11-04T15:19:00.000',
    summary: 'Read template files',
    action: { command: 'cat package.json' },
    ...overrides,
  },
});
const observation = (overrides = {}, outcome = {}) => ({
  eventType: 'ObservationEvent',
  event: {
    tool_call_id: 'call-1',
    action_id: 'action-1',
    tool_name: 'terminal',
    timestamp: '2026-11-04T15:19:00.125',
    observation: { exit_code: 0, is_error: false, content: [{ type: 'text', text: 'done' }], ...outcome },
    ...overrides,
  },
});

test('Tool calls pair across pages in the same card, the same LLM multiple actions from one response share a turn', () => {
  const timeline = createTimeline();
  const first = timeline.add(action());
  assert.equal(describeEntry(first, true).status, 'pending');
  const second = timeline.add(action({ id: 'action-2', tool_call_id: 'call-2' }));
  assert.equal(second.turn, first.turn);
  assert.equal(timeline.add(observation()), first);
  assert.equal(first.records.length, 2);
  assert.equal(timeline.entries.length, 2);
  assert.equal(timeline.eventCount, 3);
  assert.equal(timeline.toolCount, 2);
  assert.equal(describeEntry(first).status, 'returned');
  assert.equal(describeEntry(first).durationMs, 125);
  assert.equal(
    timeline.add(action({ id: 'action-3', tool_call_id: 'call-3', llm_response_id: 'response-2' })).turn,
    2,
  );
});

test('Iteration events are independent of model and tool counts, repeated reads do not increase counts', () => {
  const timeline = createTimeline();
  assert.equal(timeline.iterationCount, null);
  const first = timeline.add({ eventType: 'AgentIterationEvent', event: { iterationNumber: 1 } });
  assert.equal(describeEntry(first).title, 'Iteration 1');
  timeline.add(action());
  timeline.add({ eventType: 'AgentIterationEvent', event: { iterationNumber: 2 } });
  timeline.add({ eventType: 'AgentIterationEvent', event: { iterationNumber: 2 } });
  assert.equal(timeline.iterationCount, 2);
  assert.equal(timeline.toolCount, 1);
});

test('Missing tool_call_id falls back to action_id pairing, missing response ID does not infer turns when absent', () => {
  const timeline = createTimeline();
  const entry = timeline.add(action({ tool_call_id: null, llm_response_id: null }));
  assert.equal(timeline.add(observation({ tool_call_id: null })), entry);
  assert.equal(describeEntry(entry).turn, undefined);
  const orphan = timeline.add(observation({ tool_call_id: 'unmatched', action_id: null }));
  assert.notEqual(orphan, entry);
  assert.equal(timeline.entries.length, 2);
});

test('Structured errors and nonzero exit codes indicate failure, exit code 0 error output is treated as a warning', () => {
  const timeline = createTimeline();
  const entry = timeline.add(action());
  timeline.add(
    observation(
      {},
      {
        content: [
          { text: '\u001b[31mError: Core framework dependencies are fixed by the template: react\u001b[0m' },
        ],
      },
    ),
  );
  const warning = describeEntry(entry);
  assert.equal(warning.status, 'warning');
  assert.match(warning.result, /exit code 0.*Error: Core framework dependencies/);
  assert.ok(!warning.output.includes('\u001b'));
  assert.ok(warning.warning);
  timeline.add(observation({}, { exit_code: 1 }));
  assert.equal(describeEntry(entry).status, 'failed');
  timeline.add(observation({}, { timeout: true }));
  assert.match(describeEntry(entry).result, /timed out/);

  const invalid = timeline.add(
    action({ id: 'bad-action', tool_call_id: 'bad-call', action: null, summary: null }),
  );
  timeline.add({
    eventType: 'AgentErrorEvent',
    event: { tool_call_id: 'bad-call', error: 'path: Field required' },
  });
  assert.equal(invalid.records.length, 2);
  assert.equal(describeEntry(invalid).status, 'failed');
  assert.match(describeEntry(invalid).result, /path: Field required/);
});

test('Prefer concise summaries, File tool JSON summaries use operations and relative paths', () => {
  const timeline = createTimeline();
  assert.equal(describeEntry(timeline.add(action())).title, 'Read template files');
  const file = timeline.add(
    action({
      id: 'file',
      tool_call_id: 'file-call',
      tool_name: 'file_editor',
      summary: 'file_editor: {"command":"create","file_text":"huge source"}',
      action: {
        command: 'create',
        path: '/project/.runs/demo/agent-workspace/src/App.jsx',
        file_text: '<h1>Daily tasks</h1>',
      },
    }),
  );
  assert.equal(describeEntry(file).title, 'Create src/App.jsx');
  assert.equal(describeEntry(file).input, 'src/App.jsx');
  assert.equal(describeEntry(file).fileContent, '<h1>Daily tasks</h1>');
  assert.equal(describeEntry(file).status, 'missing');
  assert.equal(describeEntry(file, true).status, 'pending');
  const fallback = timeline.add(
    action({ id: 'fallback', tool_call_id: 'fallback', summary: null, action: { command: 'npm run build' } }),
  );
  assert.equal(describeEntry(fallback).title, 'Build project');
});

test('Text mentioning Error does not automatically indicate failure; system stops, missing results remain visible', () => {
  const timeline = createTimeline();
  const entry = timeline.add(action());
  timeline.add(observation({}, { content: [{ text: 'No Error: all checks passed' }] }));
  assert.equal(describeEntry(entry).status, 'returned');
  const stop = timeline.add({
    eventType: 'ConversationErrorEvent',
    event: { code: 'MaxIterationsReached', detail: 'Agent reached maximum iterations limit (20).' },
  });
  assert.equal(describeEntry(stop).status, 'stopped');
  assert.match(describeEntry(stop).result, /maximum iterations/);
});

test('Entry retention is bounded, removed calls do not attach to unrelated cards', () => {
  const timeline = createTimeline(2);
  const old = timeline.add(action());
  timeline.add(action({ id: '2', tool_call_id: '2' }));
  timeline.add(action({ id: '3', tool_call_id: '3' }));
  assert.equal(timeline.entries.length, 2);
  assert.ok(!timeline.entries.includes(old));
  const late = timeline.add(observation());
  assert.notEqual(late, old);
  assert.equal(timeline.entries.length, 2);
});

test('Common events and SDK events share a timeline, preserves tool pairing', () => {
  const timeline = createTimeline();
  const lifecycle = timeline.add({
    type: 'generation.started',
    timestamp: '2026-11-10T00:00:00Z',
    data: { backend: 'direct' },
  });
  assert.equal(describeEntry(lifecycle).title, 'generation.started');
  timeline.add({
    type: 'sdk.event',
    data: {
      record: {
        eventType: 'ActionEvent',
        event: {
          id: 'sdk-action',
          tool_call_id: 'call-1',
          tool_name: 'terminal',
          action: { command: 'npm run build' },
        },
      },
    },
  });
  timeline.add({
    type: 'sdk.event',
    data: {
      record: {
        eventType: 'ObservationEvent',
        event: { tool_call_id: 'call-1', observation: { exit_code: 0 } },
      },
    },
  });
  assert.equal(timeline.entries.length, 2);
  assert.equal(timeline.toolCount, 1);
});
