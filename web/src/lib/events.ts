export interface EventContent {
  type?: string;
  text?: string;
}

export interface AgentEvent {
  id?: string;
  kind?: string;
  tool_call_id?: string | null;
  action_id?: string | null;
  llm_response_id?: string | null;
  tool_name?: string;
  timestamp?: string;
  iterationNumber?: number;
  summary?: string | null;
  simulated?: boolean;
  source?: string;
  type?: string;
  code?: string;
  message?: { model?: string; content?: EventContent[] } | string;
  detail?: unknown;
  error?: unknown;
  action?: { command?: string; path?: string; file_text?: string; old_str?: string; new_str?: string } | null;
  observation?: {
    command?: string;
    path?: string;
    content?: string | EventContent[];
    is_error?: boolean;
    timeout?: boolean;
    exit_code?: number;
  };
  llm_message?: { content?: string | EventContent[] };
}

interface EventRecord {
  eventType: string;
  event: AgentEvent;
}

export interface TimelineEntry {
  id: number;
  tool: boolean;
  records: EventRecord[];
  keys: Set<string>;
  action?: AgentEvent;
  observation?: AgentEvent;
  error?: AgentEvent;
  turn?: number;
}

// Interpret persisted SDK events without additional model calls.
export function createTimeline(limit = 200) {
  const entries: TimelineEntry[] = [];
  const calls = new Map<string, TimelineEntry>();
  const turns = new Map<string, number>();
  let eventCount = 0;
  let toolCount = 0;
  let iterationCount: number | null = null;
  let sequence = 0;
  return {
    entries,
    get eventCount() {
      return eventCount;
    },
    get toolCount() {
      return toolCount;
    },
    get iterationCount() {
      return iterationCount;
    },
    add(input: Record<string, unknown>) {
      let record = input as {
        type?: string;
        timestamp?: string;
        data?: Record<string, unknown>;
        eventType?: string;
        event?: AgentEvent;
      };
      if (record.type === 'sdk.event') record = record.data!.record as typeof record;
      else if (record.type)
        record = {
          eventType: 'BenchmarkEvent',
          event: {
            timestamp: record.timestamp,
            message: `${record.type} · ${JSON.stringify(record.data)}`,
            summary: record.type,
            ...(record.data?.simulated === true ? { simulated: true } : {}),
          },
        };
      eventCount += 1;
      const event = record.event ?? {};
      const type = record.eventType ?? event.kind ?? 'UnknownEvent';
      if (
        type === 'AgentIterationEvent' &&
        typeof event.iterationNumber === 'number' &&
        Number.isSafeInteger(event.iterationNumber) &&
        event.iterationNumber > (iterationCount ?? 0)
      ) {
        iterationCount = event.iterationNumber;
      }
      const tool = ['ActionEvent', 'ObservationEvent', 'AgentErrorEvent'].includes(type);
      const keys = [
        event.tool_call_id && `call:${event.tool_call_id}`,
        (type === 'ActionEvent' ? event.id : event.action_id) &&
          `action:${type === 'ActionEvent' ? event.id : event.action_id}`,
      ].filter((key): key is string => Boolean(key));
      let entry = tool ? keys.map((key) => calls.get(key)).find(Boolean) : undefined;
      if (!entry) {
        entry = { id: ++sequence, tool, records: [], keys: new Set() };
        entries.push(entry);
      }
      entry.records.push({ eventType: type, event });
      if (type === 'ActionEvent') {
        toolCount += 1;
        entry.action = event;
        if (event.llm_response_id) {
          if (!turns.has(event.llm_response_id)) turns.set(event.llm_response_id, turns.size + 1);
          entry.turn = turns.get(event.llm_response_id);
        }
      } else if (type === 'ObservationEvent') entry.observation = event;
      else if (type === 'AgentErrorEvent') entry.error = event;
      for (const key of tool ? keys : []) {
        calls.set(key, entry);
        entry.keys.add(key);
      }
      while (entries.length > limit) {
        const removed = entries.shift()!;
        for (const key of removed.keys) if (calls.get(key) === removed) calls.delete(key);
      }
      return entry;
    },
  };
}

// eslint-disable-next-line no-control-regex -- Strip ANSI escape sequences from terminal output.
const ansiEscape = /\u001b\[[0-?]*[ -/]*[@-~]/g;

export function cleanOutput(value: unknown) {
  return String(value ?? '')
    .replace(ansiEscape, '')
    .replace(/\r/g, '');
}

function contentText(content: unknown) {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .map((part) => part?.text ?? '')
        .filter(Boolean)
        .join('\n')
    : '';
}

export function displayPath(path: unknown) {
  const text = String(path ?? '').replaceAll('\\', '/');
  for (const marker of ['/agent-workspace/', '/workspace/']) {
    if (text.includes(marker)) return text.slice(text.lastIndexOf(marker) + marker.length);
  }
  return text;
}

const fileVerbs: Record<string, string> = {
  create: 'Create',
  view: 'Read',
  str_replace: 'Edit',
  insert: 'Insert content into',
  undo_edit: 'Undo changes',
};
const fileResults: Record<string, string> = {
  create: 'File created',
  view: 'File read',
  str_replace: 'Changes saved',
  insert: 'Content inserted',
  undo_edit: 'Changes reverted',
};
const eventNames: Record<string, string> = {
  BenchmarkEvent: 'Execution record',
  AgentIterationEvent: 'Agent Iteration',
  SystemPromptEvent: 'Initialize instructions and tools',
  MessageEvent: 'Conversation message',
  ConversationErrorEvent: 'Execution error',
  AgentErrorEvent: 'Tool call error',
  ObservationEvent: 'Tool result',
};

function readableSummary(event: AgentEvent) {
  const text = typeof event.summary === 'string' ? event.summary.trim() : '';
  if (!text || /^(?:[\w.-]+\s*:\s*\{|\{)/.test(text)) return '';
  return text.replace(/\s+/g, ' ').slice(0, 220);
}

function terminalTitle(command: string) {
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|\bvite\s+build\b/.test(command)) return 'Build project';
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:install|add)\b|\.benchmark-install\.mjs\b/.test(command))
    return 'Install dependencies';
  if (/\bnpm\s+(?:view|info)\b/.test(command)) return 'Query package information';
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/.test(command)) return 'Run tests';
  if (/^\s*(?:cat|head|tail|sed)\b/.test(command)) return 'Read file contents';
  if (/^\s*(?:pwd|ls|find|rg)\b/.test(command)) return 'List directories or search files';
  return 'Run shell command';
}

// This is a warning about the output, not a claim that arbitrary shell code failed.
const outputError =
  /^(?:[\w.]*Error:|Traceback \(most recent call last\):|npm (?:ERR!|error)\b|error TS\d+:|ERROR:)/m;

function eventSource({ eventType, event }: EventRecord): 'model' | 'platform' {
  const message = typeof event.message === 'object' ? event.message : undefined;
  // Request telemetry and runtime setup are orchestrated by the platform.
  if (['ActionEvent', 'ObservationEvent', 'AgentErrorEvent'].includes(eventType)) return 'model';
  if (eventType === 'MessageEvent' && event.source === 'agent') return 'model';
  if (eventType === 'ClaudeRawEvent' && event.type === 'assistant' && message?.model !== '<synthetic>') {
    return 'model';
  }
  if (
    eventType === 'ClaudeRawEvent' &&
    event.type === 'user' &&
    Array.isArray(message?.content) &&
    message.content.some((block) => block?.type === 'tool_result')
  )
    return 'model';
  return 'platform';
}

export function describeEntry(entry: TimelineEntry, running = false) {
  const first = entry.records[0];
  const event = entry.action ?? first.event;
  const action = event.action ?? {};
  const returned = entry.observation?.observation;
  const tool = event.tool_name ?? entry.observation?.tool_name ?? entry.error?.tool_name ?? '';
  const command = action.command ?? returned?.command ?? '';
  const path = displayPath(action.path ?? returned?.path);
  const summary = readableSummary(event);
  const output = cleanOutput(entry.error?.error ?? contentText(returned?.content));
  const errorLine = output.split('\n').find((line) => outputError.test(line.trim()));
  let title =
    summary ||
    (tool === 'terminal'
      ? terminalTitle(command)
      : tool === 'file_editor'
        ? `${fileVerbs[command] ?? 'File operation'}${path ? ` ${path}` : ''}`
        : `Call ${tool || 'tool'}`);
  if (!entry.tool)
    title =
      first.eventType === 'BenchmarkEvent'
        ? (event.summary ?? first.eventType)
        : (eventNames[first.eventType] ?? first.eventType);
  if (first.eventType === 'AgentIterationEvent') title = `Iteration ${event.iterationNumber}`;
  const stopped = !entry.tool && ['MaxIterationsReached', 'MaxBudgetReached'].includes(event.code ?? '');
  if (stopped)
    title = event.code === 'MaxIterationsReached' ? 'Iteration limit reached' : 'Usage limit reached';
  const failed = Boolean(
    entry.error ||
    returned?.is_error ||
    returned?.timeout ||
    (Number.isInteger(returned?.exit_code) && returned?.exit_code !== 0),
  );
  const status = !entry.tool
    ? stopped
      ? 'stopped'
      : first.eventType === 'ConversationErrorEvent'
        ? 'failed'
        : 'info'
    : failed
      ? 'failed'
      : returned
        ? tool === 'terminal' && errorLine
          ? 'warning'
          : 'returned'
        : running
          ? 'pending'
          : 'missing';
  const labels = {
    failed: 'Failed',
    warning: 'Errors in output',
    returned: 'Returned',
    pending: 'Waiting for result',
    missing: 'No result received',
    stopped: 'Stopped',
    info: 'Recorded',
  };
  let result;
  if (entry.tool) {
    if (entry.error) result = output;
    else if (returned) {
      result = returned.timeout
        ? 'Execution timed out'
        : tool === 'terminal'
          ? `${Number.isInteger(returned.exit_code) ? `exit code ${returned.exit_code}` : 'Command returned'}${errorLine ? ` · ${errorLine.trim()}` : ''}`
          : returned.is_error
            ? output
            : `${fileResults[command] ?? 'File operation returned'}${path ? ` · ${path}` : ''}`;
    } else
      result = running
        ? 'Waiting for the tool result.'
        : 'Execution ended without a recorded result for this action.';
  } else
    result =
      event.detail ??
      event.error ??
      event.message ??
      (first.eventType === 'AgentIterationEvent'
        ? 'This iteration has started.'
        : first.eventType === 'SystemPromptEvent'
          ? 'System instructions and tool definitions loaded.'
          : contentText(event.llm_message?.content));
  const input = tool === 'terminal' ? command : path || '';
  const ended = entry.error?.timestamp ?? entry.observation?.timestamp;
  const start = Date.parse(entry.action?.timestamp ?? '');
  const duration = ended && Number.isFinite(start) ? Date.parse(ended) - start : NaN;
  return {
    title,
    tool,
    input,
    status,
    statusLabel: labels[status],
    output,
    source: eventSource(first),
    simulated: first.event.simulated === true,
    result: cleanOutput(result).replace(/\s+/g, ' ').slice(0, 360),
    warning:
      status === 'warning'
        ? 'Exit code is 0, but the output contains an error marker. Inspect the full output to confirm.'
        : '',
    turn: entry.turn,
    timestamp: event.timestamp ?? first.event.timestamp,
    durationMs: Number.isFinite(duration) && duration >= 0 ? duration : null,
    fileContent: action.file_text,
    oldContent: action.old_str,
    newContent: action.new_str,
  };
}
