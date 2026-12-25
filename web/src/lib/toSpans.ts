/**
 * Convert an OpenHands `agent-events.jsonl` log into a flat list of tool-call
 * spans for the horizontal timeline.
 *
 * Pure functions only: no DOM, no fetch. The same code runs in the browser
 * and in `scripts/make-fixture.ts` (under bun / node).
 */

import { collectModelCalls, type ModelCall, type RunTokenUsage } from './modelCalls';

export type SpanStatus = 'running' | 'ok' | 'error';

export type Span = {
  id: string;
  /** 0-based order of the tool call in the run */
  index: number;
  /** Agent iteration this call belongs to */
  turn: number;
  /**
   * The tool's own name in each framework: OpenHands terminal / file_editor /
   * browser_* / finish; Claude Code Bash / Write / Edit / Read / Glob / Grep.
   * Synthetic closing rows: `agent_message` (OpenHands MessageEvent) and
   * `agent_message` (OpenHands MessageEvent). `text` rows are model responses
   * that carried only text; the name is the log's own block type.
   */
  tool: string;
  /** ActionEvent.action.kind, e.g. TerminalAction */
  kind: string;
  /** One-line summary of the arguments (command, path, url ...) */
  args: string;
  /** Full content submitted to a file creation / Write tool (not a file readback). */
  writeContent?: string;
  /** ms since the run started */
  startedAt: number;
  /** ms since the run started; null while the call has no observation */
  endedAt: number | null;
  durationMs: number | null;
  /** LLM latency of the model response that produced this action */
  thinkMs: number | null;
  /** Only present when this event can be linked to a model request. */
  modelCallId?: string;
  status: SpanStatus;
  output: string;
  /** OpenHands reasoning_content; Claude Code thinking text */
  reasoning: string;
  /** OpenHands thought; Claude Code text blocks of the same response */
  message: string;
  /** Claude Code: an explicit redacted_thinking block was recorded. */
  thinkingRedacted?: boolean;
  /** An empty thinking block with a non-empty signature was recorded. */
  thinkingSignatureOnly?: boolean;
  /** An empty thinking block without a signature was recorded. */
  thinkingUnavailable?: boolean;
};

export type Backend = 'direct' | 'openhands' | 'claude-code';

/** Claude Code's closing `result` message */
export type ClaudeResult = { subtype: string; numTurns: number | null; isError: boolean; result?: string };

export type RunMeta = {
  runId?: string;
  taskId?: string;
  model?: string;
  framework?: string;
  backend?: string;
};

export type RunTrace = {
  /** Authoritative benchmark status when loaded from the live API. */
  runStatus?: string;
  /** The user's task prompt */
  task: string;
  /** Source log path relative to the repo root (set by make-fixture) */
  source?: string;
  /** Run metadata from result.json next to the log (set by make-fixture) */
  meta?: RunMeta;
  /** Epoch ms of the first timestamped event */
  startedAt: number;
  /** ms from start to the last known event */
  totalMs: number;
  /**
   * Model responses: OpenHands steps (ModelResponseEvent) or Claude Code
   * assistant messages (distinct message.id). Comparable across frameworks.
   */
  responses?: number;
  /** Independent model API calls; absent in older fixture formats. */
  modelCalls?: ModelCall[];
  /** Totals from observed model responses, including unpaired responses in older logs. */
  tokenUsage?: RunTokenUsage;
  /** Model settings reported by the runner for the whole run. */
  runModelConfig?: ModelCall['requestConfig'];
  /**
   * Run-level failure reported by the framework (Claude Code CLI notice or
   * OpenHands ConversationErrorEvent). Not a conversation step, so it is shown
   * above the timeline rather than as a row.
   */
  runError?: string;
  /** Recorded code from the OpenHands ConversationErrorEvent. */
  conversationErrorCode?: string;
  spans: Span[];
  /** Which agent framework wrote the log (missing in old fixtures = openhands) */
  backend?: Backend;
  claudeResult?: ClaudeResult;
};

type Rec = Record<string, unknown>;
type RawLine = { eventType: string; event: Rec };

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function asRec(v: unknown): Rec | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Some payloads are JSON encoded as a string; decode one layer if so. */
function maybeJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

/** Join the `text` fields of an OpenHands content array. */
function joinText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => str(asRec(c)?.text))
    .filter(Boolean)
    .join('\n');
}

/**
 * OpenHands timestamps look like `2026-11-11T02:01:11.296456` – microseconds
 * and no timezone. Trim to milliseconds and treat as UTC so parsing is
 * consistent across engines. Only relative times matter for the timeline.
 */
export function parseTimestamp(ts: string): number {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(ts);
  if (!m) return Date.parse(ts);
  const frac = m[2] ? m[2].slice(0, 4).padEnd(4, '0') : '';
  return Date.parse(`${m[1]}${frac}${m[3] ?? 'Z'}`);
}

function eventTime(e: Rec): number | null {
  const ts = str(e.timestamp);
  if (!ts) return null;
  const t = parseTimestamp(ts);
  return Number.isNaN(t) ? null : t;
}

// ---------------------------------------------------------------------------
// field extraction
// ---------------------------------------------------------------------------

const ARG_KEYS = ['command', 'path', 'url', 'text', 'thought', 'message', 'index', 'direction'];

export function describeAction(action: Rec | null, tool = ''): string {
  if (!action) return '';
  const kind = str(action.kind);

  if (kind === 'TerminalAction') return str(action.command);

  if (kind === 'FileEditorAction' || tool === 'file_editor') {
    // OpenHands sends `command`; claude-code only sends the fields, so infer it.
    const command =
      str(action.command) ||
      (action.file_text != null
        ? 'create'
        : action.old_str != null
          ? 'str_replace'
          : action.path
            ? 'view'
            : '');
    return [command, str(action.path)].filter(Boolean).join(' ');
  }

  // claude-code native tools that are not mapped to OpenHands names
  if (tool === 'Grep') return [str(action.pattern), str(action.path)].filter(Boolean).join(' ');
  if (tool === 'Read') return str(action.file_path);

  if ('path' in action && !kind) return str(action.path);

  for (const k of ARG_KEYS) {
    const v = action[k];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return `${k}=${v}`;
  }

  const rest = Object.fromEntries(Object.entries(action).filter(([k]) => k !== 'kind'));
  return Object.keys(rest).length ? JSON.stringify(rest) : '';
}

/** Claude Code tool_use input, shown with the tool's own name. */
function describeClaudeInput(name: string, input: Rec | null): string {
  if (!input) return '';
  if (name === 'Bash') return str(input.command);
  if (name === 'Write' || name === 'Edit' || name === 'Read') return str(input.file_path);
  if (name === 'Glob' || name === 'Grep')
    return [str(input.pattern), str(input.path)].filter(Boolean).join(' ');
  return JSON.stringify(input);
}

function observationText(raw: unknown): string {
  const v = maybeJson(raw);
  if (typeof v === 'string') return v;
  const r = asRec(v);
  if (!r) return v == null ? '' : JSON.stringify(v);
  const text = joinText(r.content);
  if (text) return text;
  if (typeof r.content === 'string') return r.content;
  // claude-code: { output, is_error }
  if (typeof r.output === 'string') return r.output;
  return JSON.stringify(r);
}

function observationFailed(raw: unknown): boolean {
  const r = asRec(maybeJson(raw));
  if (!r) return false;
  if (r.is_error === true || r.error === true) return true;
  const exit = num(r.exit_code) ?? num(asRec(r.metadata)?.exit_code);
  return exit !== null && exit !== 0 && exit !== -1;
}

function userTask(e: Rec): string {
  if (str(e.source) !== 'user') return '';
  return joinText(asRec(e.llm_message)?.content);
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/** Parse jsonl text into raw lines, skipping blank or malformed lines. */
export function parseJsonl(text: string): RawLine[] {
  const out: RawLine[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const r = asRec(JSON.parse(t));
      const event = asRec(r?.event);
      if (r && typeof r.eventType === 'string' && event) {
        out.push({ eventType: r.eventType, event });
      }
    } catch {
      // ignore a truncated last line etc.
    }
  }
  return out;
}

type Draft = Omit<Span, 'startedAt' | 'endedAt' | 'durationMs'> & {
  startAbs: number;
  endAbs: number | null;
  toolCallId: string;
};

export function toRunTrace(lines: RawLine[]): RunTrace {
  const modelTiming = collectModelCalls(lines, parseTimestamp);
  const drafts: Draft[] = [];
  const byActionId = new Map<string, Draft>();
  const byToolCallId = new Map<string, Draft>();

  // Claude Code: one API response is split into several assistant events sharing message.id.
  type ClaudeMsg = {
    id: string;
    t: number;
    texts: string[];
    thinking: string[];
    redacted: boolean;
    signatureOnly?: boolean;
    unavailable?: boolean;
    hasTool: boolean;
    think: number | null;
    after: number;
  };
  const claudeMsgs = new Map<string, ClaudeMsg>();
  const toolUseMsg = new Map<string, string>();
  const toolUseNative = new Map<string, { name: string; input: Rec | null }>();
  let claudeResult: ClaudeResult | undefined;
  let runError = '';
  let conversationErrorCode = '';
  // Framework notices (CLI error message, ConversationErrorEvent): rows, not responses.
  const notices: { id: string; t: number; text: string; tool: string; think: number | null }[] = [];
  let backend: Backend = 'openhands';
  // OpenHands: last agent MessageEvent; becomes an `agent_message` row if nothing ran after it.
  let finalCand: {
    id: string;
    t: number;
    text: string;
    reasoning: string;
    think: number | null;
    after: number;
  } | null = null;
  let task = '';
  let turn = 0;
  let pendingThink: number | null = null;
  let requestAt: number | null = null;
  let modelResponses = 0;
  let origin = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;

  for (const { eventType, event: e } of lines) {
    const t = eventTime(e);
    if (t !== null) {
      origin = Math.min(origin, t);
      last = Math.max(last, t);
    }

    switch (eventType) {
      case 'MessageEvent': {
        if (!task) task = userTask(e);
        // OpenHands: the agent answered with text instead of a tool call.
        if (str(e.source) === 'agent' && t !== null) {
          const msg = asRec(e.llm_message);
          const text = joinText(msg?.content) || str(msg?.content);
          if (text) {
            finalCand = {
              id: str(e.id) || 'final',
              t,
              text,
              reasoning: str(msg?.reasoning_content),
              think: pendingThink,
              after: drafts.length,
            };
          }
        }
        break;
      }

      case 'ClaudeRawEvent': {
        backend = 'claude-code';
        if (str(e.type) === 'result') {
          claudeResult = {
            subtype: str(e.subtype),
            numTurns: num(e.num_turns),
            isError: e.is_error === true,
            result: str(e.result),
          };
          break;
        }
        if (str(e.type) !== 'assistant' || t === null) break;
        if (e.parent_tool_use_id) break; // subagent messages are not the main conversation
        const message = asRec(e.message);
        const msgId = str(message?.id) || str(e.uuid);
        // `<synthetic>` messages are CLI notices about the run, not model replies.
        if (str(message?.model) === '<synthetic>') {
          const text = joinText(message?.content) || str(message?.content);
          if (text) {
            runError = text;
            const fallbackThink = t !== null && requestAt !== null ? Math.max(0, t - requestAt) : null;
            notices.push({ id: msgId, t, text, tool: 'cli_error', think: fallbackThink });
          }
          break;
        }
        let m = claudeMsgs.get(msgId);
        if (!m) {
          const fallbackThink = pendingThink ?? (requestAt !== null ? Math.max(0, t - requestAt) : null);
          m = {
            id: msgId,
            t,
            texts: [],
            thinking: [],
            redacted: false,
            hasTool: false,
            think: fallbackThink,
            after: drafts.length,
          };
          claudeMsgs.set(msgId, m);
        }
        const content = message?.content;
        for (const b of Array.isArray(content) ? content.map(asRec) : []) {
          const type = str(b?.type);
          if (type === 'text') {
            if (str(b?.text).trim()) m.texts.push(str(b?.text).trim());
          } else if (type === 'thinking') {
            if (str(b?.thinking)) m.thinking.push(str(b?.thinking));
            else if (str(b?.signature)) m.signatureOnly = true;
            else m.unavailable = true;
          } else if (type === 'redacted_thinking') {
            m.redacted = true;
          } else if (type === 'tool_use' && str(b?.id)) {
            m.hasTool = true;
            toolUseMsg.set(str(b?.id), msgId);
            toolUseNative.set(str(b?.id), { name: str(b?.name), input: asRec(b?.input) });
          }
        }
        break;
      }

      case 'AgentIterationEvent':
        turn = num(e.iterationNumber) ?? num(e.iteration) ?? turn + 1;
        break;

      case 'ModelRequestEvent':
        requestAt = t;
        break;

      case 'ModelResponseEvent': {
        modelResponses += 1;
        // OpenHands records elapsedMs; claude-code only timestamps both ends.
        pendingThink =
          num(e.elapsedMs) ?? (t !== null && requestAt !== null ? Math.max(0, t - requestAt) : null);
        requestAt = null;
        break;
      }

      case 'ActionEvent': {
        if (t === null) break;
        const action = asRec(e.action);
        // Claude Code: show the native tool name and input from the raw tool_use.
        const native = toolUseNative.get(str(e.tool_call_id));
        const writeContent =
          native?.name === 'Write'
            ? native.input?.content
            : str(e.tool_name) === 'file_editor' && (!action?.command || action.command === 'create')
              ? action?.file_text
              : undefined;
        const d: Draft = {
          id: str(e.id) || `action-${drafts.length}`,
          index: drafts.length,
          turn: turn || drafts.length + 1,
          tool: native?.name || str(e.tool_name) || 'unknown',
          kind: str(action?.kind),
          args: native
            ? describeClaudeInput(native.name, native.input)
            : describeAction(action, str(e.tool_name)),
          ...(typeof writeContent === 'string' ? { writeContent } : {}),
          thinkMs: pendingThink,
          status: 'running',
          output: '',
          // OpenHands keeps both on the action; Claude Code is filled in after the loop.
          reasoning: str(e.reasoning_content),
          message: joinText(e.thought),
          startAbs: t,
          endAbs: null,
          toolCallId: str(e.tool_call_id),
        };
        pendingThink = null;
        drafts.push(d);
        byActionId.set(d.id, d);
        if (d.toolCallId) byToolCallId.set(d.toolCallId, d);
        break;
      }

      case 'ConversationErrorEvent': {
        // OpenHands reports run-level failures here, not as a conversation step.
        conversationErrorCode = str(e.code).trim();
        const text = str(e.detail) || str(e.error) || str(e.code) || 'error';
        runError = text;
        if (t !== null) {
          const fallbackThink = requestAt !== null ? Math.max(0, t - requestAt) : null;
          notices.push({
            id: str(e.id) || `error-${notices.length}`,
            t,
            text,
            tool: 'conversation_error',
            think: fallbackThink,
          });
        }
        break;
      }

      case 'ObservationEvent':
      case 'AgentErrorEvent':
      case 'UserRejectObservation': {
        const d = byActionId.get(str(e.action_id)) ?? byToolCallId.get(str(e.tool_call_id));
        if (!d) break;
        d.endAbs = t;
        if (eventType === 'ObservationEvent') {
          d.output = observationText(e.observation);
          d.status = observationFailed(e.observation) ? 'error' : 'ok';
        } else {
          d.output = str(e.error) || str(e.rejection_reason) || observationText(e);
          d.status = 'error';
        }
        break;
      }
    }
  }

  const closingRow = (args: {
    tool: string;
    id: string;
    t: number;
    text: string;
    reasoning: string;
    think: number | null;
    redacted: boolean;
    signatureOnly?: boolean;
    unavailable?: boolean;
    status?: SpanStatus;
    turn: number;
  }): Draft => ({
    id: `${args.tool}-${args.id}`,
    index: drafts.length,
    turn: args.turn,
    tool: args.tool,
    kind: '',
    args: args.text,
    thinkMs: args.think,
    status: args.status ?? 'ok',
    output: '',
    reasoning: args.reasoning,
    message: args.text,
    ...(args.redacted ? { thinkingRedacted: true } : {}),
    ...(args.signatureOnly ? { thinkingSignatureOnly: true } : {}),
    ...(args.unavailable ? { thinkingUnavailable: true } : {}),
    startAbs: args.t,
    endAbs: args.t,
    toolCallId: '',
  });

  if (backend === 'claude-code') {
    const msgTurn = new Map([...claudeMsgs.keys()].map((id, i) => [id, i + 1]));
    // Attach each response's text / thinking to its first tool call.
    const firstOfMsg = new Map<string, Draft>();
    for (const d of drafts) {
      const msgId = toolUseMsg.get(d.toolCallId);
      if (msgId && !firstOfMsg.has(msgId)) firstOfMsg.set(msgId, d);
    }
    for (const [msgId, d] of firstOfMsg) {
      const m = claudeMsgs.get(msgId);
      if (!m) continue;
      d.message = m.texts.join('\n\n');
      d.reasoning = m.thinking.join('\n\n');
      d.turn = msgTurn.get(msgId) ?? d.turn;
      if (m.redacted) d.thinkingRedacted = true;
      if (m.signatureOnly) d.thinkingSignatureOnly = true;
      if (m.unavailable) d.thinkingUnavailable = true;
    }
    // Every response that answered with text and no tool call gets its own row,
    // so the numbering has no gaps. The name `text` is the log's block type.
    const textOnly = [...claudeMsgs.values()].filter((m) => !m.hasTool && m.texts.length);
    for (const m of textOnly) {
      drafts.push(
        closingRow({
          tool: 'text',
          id: m.id,
          t: m.t,
          text: m.texts.join('\n\n'),
          reasoning: m.thinking.join('\n\n'),
          think: m.think,
          redacted: m.redacted,
          signatureOnly: m.signatureOnly,
          unavailable: m.unavailable,
          status: 'ok',
          turn: msgTurn.get(m.id) ?? turn,
        }),
      );
    }
  } else if (finalCand && finalCand.after === drafts.length && drafts.at(-1)?.tool !== 'finish') {
    // OpenHands answered with a MessageEvent instead of the finish tool.
    drafts.push(
      closingRow({
        tool: 'agent_message',
        id: finalCand.id,
        t: finalCand.t,
        text: finalCand.text,
        reasoning: finalCand.reasoning,
        think: finalCand.think,
        redacted: false,
        turn: turn || drafts.length + 1,
      }),
    );
  }

  // Notices sit at their own time position and share the last response's number.
  const noticeTurn = backend === 'claude-code' ? claudeMsgs.size : modelResponses;
  for (const n of notices) {
    drafts.push(
      closingRow({
        tool: n.tool,
        id: n.id,
        t: n.t,
        text: n.text,
        reasoning: '',
        think: n.think,
        redacted: false,
        status: 'error',
        turn: noticeTurn || drafts.length + 1,
      }),
    );
  }

  // Rows added after the loop belong at their real position in time.
  drafts.sort((a, b) => a.startAbs - b.startAbs);
  drafts.forEach((d, i) => {
    d.index = i;
  });

  if (!Number.isFinite(origin)) origin = 0;
  if (!Number.isFinite(last)) last = origin;

  const spans: Span[] = drafts.map(({ startAbs, endAbs, toolCallId: _unused, ...rest }) => {
    void _unused;
    const startedAt = startAbs - origin;
    const endedAt = endAbs === null ? null : endAbs - origin;
    const msgId = toolUseMsg.get(_unused);
    const modelCallId =
      (msgId ? modelTiming.messageCalls.get(msgId) : undefined) ?? modelTiming.spanCalls.get(rest.id);
    return {
      ...rest,
      ...(modelCallId ? { modelCallId } : {}),
      startedAt,
      endedAt,
      durationMs: endedAt === null ? null : Math.max(0, endedAt - startedAt),
    };
  });

  // Synthetic messages (model "<synthetic>") are CLI notices, not model responses.
  const responses = backend === 'claude-code' ? claudeMsgs.size : modelResponses;
  if (!runError && claudeResult?.isError && claudeResult.result) runError = claudeResult.result;
  const modelCalls = modelTiming.calls.map((call) => ({
    ...call,
    startedAt: call.startedAt === null ? null : call.startedAt - origin,
    endedAt: call.endedAt === null ? null : call.endedAt - origin,
  }));
  return {
    task,
    backend,
    responses,
    modelCalls,
    tokenUsage: modelTiming.tokenUsage,
    ...(runError ? { runError } : {}),
    ...(conversationErrorCode ? { conversationErrorCode } : {}),
    ...(claudeResult ? { claudeResult } : {}),
    startedAt: origin,
    totalMs: last - origin,
    spans,
  };
}

/** Convenience: jsonl text -> spans. */
export function toSpans(jsonl: string): Span[] {
  return toRunTrace(parseJsonl(jsonl)).spans;
}
