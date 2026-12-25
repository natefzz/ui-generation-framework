type RequestTool = { name: string; description?: string; parameters?: string[] };

export type TokenUsage = { inputTokens: number | null; outputTokens: number | null };
export type RunTokenUsage = TokenUsage & { missingRequests: number };

export type ModelCall = {
  requestId: string;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  status: 'success' | 'error' | 'incomplete';
  timingSource: 'recorded' | 'timestamps' | 'legacy' | null;
  requestConfig?: Record<string, string | number | boolean>;
  availableTools?: RequestTool[];
  usage?: TokenUsage;
};

type Event = { eventType: string; event: Record<string, unknown> };
type RecordValue = Record<string, unknown>;
const rec = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' ? (value as RecordValue) : {};
const nonnegative = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function readTokenUsage(value: unknown): TokenUsage {
  const usage = rec(value);
  return {
    inputTokens: nonnegative(usage.prompt_tokens) ?? nonnegative(usage.input_tokens),
    outputTokens: nonnegative(usage.completion_tokens) ?? nonnegative(usage.output_tokens),
  };
}

function requestTools(value: unknown): RequestTool[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tools: RequestTool[] = [];
  const names = new Set<string>();
  for (const entry of value) {
    const tool = rec(entry);
    const name = typeof tool.name === 'string' ? tool.name : tool.title;
    if (typeof name !== 'string' || !name.trim() || names.has(name)) continue;
    names.add(name);
    const description = typeof tool.description === 'string' ? tool.description.trim() : '';
    const parameters = Object.keys(rec(rec(tool.input_schema).properties));
    tools.push({
      name,
      ...(description ? { description } : {}),
      ...(parameters.length ? { parameters } : {}),
    });
  }
  return tools.length || value.length === 0 ? tools : undefined;
}

/** Select displayable settings without copying prompts, headers or credentials. */
export function modelSettings(value: unknown) {
  const settings = rec(value);
  const fields = [
    'model',
    'temperature',
    'top_p',
    'top_k',
    'max_tokens',
    'max_completion_tokens',
    'maxOutputTokens',
    'maxTokens',
    'stream',
    'reasoning_effort',
    'protocol',
    'timeoutMs',
    'transportRetries',
  ];
  const result: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    const setting = settings[field];
    if (typeof setting === 'string' || typeof setting === 'number' || typeof setting === 'boolean') {
      result[field] = setting;
    }
  }
  const effort = rec(settings.output_config).effort;
  if (result.reasoning_effort === undefined && typeof effort === 'string') result.reasoning_effort = effort;
  return result;
}

/** Keep requests independent of the actions produced by a streamed response. */
export function collectModelCalls(lines: Event[], time: (value: string) => number) {
  const calls: ModelCall[] = [];
  const byKey = new Map<string, ModelCall>();
  const pending = new Set<ModelCall>();
  const spanCalls = new Map<string, string>();
  const messageCalls = new Map<string, string>();
  const unpairedUsage: TokenUsage[] = [];
  const toolsByRequestNumber = new Map<number, RequestTool[] | undefined>();
  let initialTools: RequestTool[] | undefined;
  let lastCall: ModelCall | undefined;
  const timestamp = (value: unknown): number | null => {
    if (typeof value !== 'string') return null;
    const parsed = time(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const keys = (event: RecordValue): string[] =>
    [
      typeof event.requestId === 'string' ? `id:${event.requestId}` : '',
      typeof event.requestNumber === 'number' ? `number:${event.requestNumber}` : '',
    ].filter(Boolean);
  const create = (event: RecordValue) => {
    const call: ModelCall = {
      requestId: typeof event.requestId === 'string' ? event.requestId : `legacy-request-${calls.length + 1}`,
      startedAt: timestamp(event.startedAt),
      endedAt: null,
      durationMs: null,
      status: 'incomplete',
      timingSource: null,
    };
    calls.push(call);
    for (const key of keys(event)) byKey.set(key, call);
    return call;
  };
  const match = (event: RecordValue) => {
    const eventKeys = keys(event);
    if (eventKeys.length) return eventKeys.map((key) => byKey.get(key)).find(Boolean);
    return pending.size === 1 ? [...pending][0] : undefined;
  };
  const finish = (call: ModelCall, event: RecordValue, status: 'success' | 'error', inferred = false) => {
    call.startedAt ??= timestamp(event.startedAt);
    call.endedAt = timestamp(event.endedAt) ?? timestamp(event.timestamp);
    const elapsed = nonnegative(event.elapsedMs);
    const difference =
      call.startedAt !== null && call.endedAt !== null ? nonnegative(call.endedAt - call.startedAt) : null;
    call.durationMs = elapsed ?? difference;
    call.status = status;
    call.timingSource = inferred
      ? 'legacy'
      : elapsed !== null
        ? 'recorded'
        : difference !== null
          ? 'timestamps'
          : null;
    const usage = readTokenUsage(event.usage);
    if (usage.inputTokens !== null || usage.outputTokens !== null) {
      call.usage = {
        inputTokens: usage.inputTokens ?? call.usage?.inputTokens ?? null,
        outputTokens: usage.outputTokens ?? call.usage?.outputTokens ?? null,
      };
    }
    pending.delete(call);
    lastCall = call;
  };

  for (const { eventType, event } of lines) {
    if (eventType === 'SystemPromptEvent' && calls.length === 0) {
      const number = nonnegative(event.requestNumber);
      const tools = requestTools(event.tools);
      if (number === null) initialTools = tools;
      else toolsByRequestNumber.set(number, tools);
    } else if (eventType === 'ModelRequestEvent') {
      const firstRequest = calls.length === 0;
      const identified = keys(event).length > 0;
      const call = (identified ? match(event) : undefined) ?? create(event);
      call.startedAt ??= timestamp(event.startedAt) ?? timestamp(event.timestamp);
      const config = modelSettings({ model: event.model, ...rec(event.parameters) });
      if (Object.keys(config).length) call.requestConfig = config;
      if (firstRequest) {
        // Older Claude Code logs number the system prompt but not the request.
        const number = nonnegative(event.requestNumber) ?? 1;
        const tools = toolsByRequestNumber.has(number) ? toolsByRequestNumber.get(number) : initialTools;
        if (tools !== undefined) call.availableTools = tools;
      }
      pending.add(call);
      lastCall = call;
    } else if (eventType === 'ModelResponseEvent' || eventType === 'ModelErrorEvent') {
      // Never guess which of several unidentified pending requests completed.
      if (!keys(event).length && pending.size > 1) {
        // The run can include the recorded usage even when it cannot be attributed.
        unpairedUsage.push(readTokenUsage(event.usage));
        continue;
      }
      const call = match(event) ?? create(event);
      finish(call, event, eventType === 'ModelResponseEvent' ? 'success' : 'error');
    } else if (eventType === 'ClaudeRawEvent' && event.type === 'assistant' && !event.parent_tool_use_id) {
      const message = rec(event.message);
      const id =
        typeof message.id === 'string' ? message.id : typeof event.uuid === 'string' ? event.uuid : '';
      if (message.model === '<synthetic>') {
        // Old workers have no ModelErrorEvent. Only an explicit API error can
        // close a single outstanding request; ordinary CLI notices cannot.
        const blocks = Array.isArray(message.content) ? message.content : [];
        const apiError = blocks.some((block) => /^API Error:/i.test(String(rec(block).text ?? '')));
        if (apiError && pending.size === 1) {
          const call = [...pending][0]!;
          finish(call, event, 'error', true);
          if (id) spanCalls.set(`cli_error-${id}`, call.requestId);
        }
      } else if (id) {
        const call = pending.size === 1 ? [...pending][0] : pending.size === 0 ? lastCall : undefined;
        if (call && !messageCalls.has(id)) messageCalls.set(id, call.requestId);
        const linked = messageCalls.get(id);
        if (linked) spanCalls.set(`text-${id}`, linked);
      }
    } else if (
      eventType === 'ActionEvent' &&
      typeof event.id === 'string' &&
      pending.size === 0 &&
      lastCall?.status === 'success'
    ) {
      spanCalls.set(event.id, lastCall.requestId);
    } else if (
      eventType === 'MessageEvent' &&
      event.source === 'agent' &&
      typeof event.id === 'string' &&
      pending.size === 0 &&
      lastCall?.status === 'success'
    ) {
      spanCalls.set(`agent_message-${event.id}`, lastCall.requestId);
    }
  }
  const reportedUsage = [...calls.flatMap((call) => (call.usage ? [call.usage] : [])), ...unpairedUsage];
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let completeRecords = 0;
  for (const usage of reportedUsage) {
    if (usage.inputTokens !== null) inputTokens = (inputTokens ?? 0) + usage.inputTokens;
    if (usage.outputTokens !== null) outputTokens = (outputTokens ?? 0) + usage.outputTokens;
    if (usage.inputTokens !== null && usage.outputTokens !== null) completeRecords++;
  }
  const tokenUsage: RunTokenUsage = {
    inputTokens,
    outputTokens,
    missingRequests:
      Math.max(
        calls.length,
        calls.filter((call) => call.status !== 'incomplete').length + unpairedUsage.length,
      ) - completeRecords,
  };
  return { calls, spanCalls, messageCalls, tokenUsage };
}

export function modelTimeSummary(trace: { modelCalls?: ModelCall[]; spans: { thinkMs: number | null }[] }) {
  if (trace.modelCalls === undefined) {
    const values = trace.spans.flatMap((span) => (span.thinkMs === null ? [] : [span.thinkMs]));
    return {
      durationMs: values.length ? values.reduce((a, b) => a + b, 0) : null,
      missing: 0,
      legacy: true,
      inferred: 0,
    };
  }
  const known = trace.modelCalls.filter((call) => call.durationMs !== null);
  return {
    durationMs: known.length ? known.reduce((sum, call) => sum + call.durationMs!, 0) : null,
    missing: trace.modelCalls.length - known.length,
    legacy: false,
    inferred: known.filter((call) => call.timingSource === 'legacy').length,
  };
}
