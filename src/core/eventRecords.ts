export interface AgentEventRecord {
  eventType: string;
  event: Record<string, unknown>;
}

const lifecycleTypes: Record<string, string> = {
  ModelRequestEvent: 'llm.request.started',
  ModelResponseEvent: 'llm.request.finished',
  ModelErrorEvent: 'llm.request.failed',
  TransportRetryEvent: 'llm.transport.retry',
};

export function agentLifecycle(record: AgentEventRecord) {
  const type = lifecycleTypes[record.eventType];
  return type ? { type, data: record.event } : { type: 'sdk.event', data: { record } };
}

export function rawAgentEvent(value: unknown): AgentEventRecord | undefined {
  const record = value as Partial<AgentEventRecord> | null;
  if (
    typeof record?.eventType === 'string' &&
    record.event &&
    typeof record.event === 'object' &&
    !Array.isArray(record.event)
  )
    return { eventType: record.eventType, event: record.event };
}

export function agentEventFromRecord(value: unknown): AgentEventRecord | undefined {
  const record = value as {
    schemaVersion?: number;
    agentEventType?: string;
    agentEvent?: AgentEventRecord;
    type?: string;
    data?: Record<string, unknown>;
  } | null;
  if (record?.schemaVersion !== 2) return rawAgentEvent(value);
  if (record.agentEvent) return rawAgentEvent(record.agentEvent);
  if (!record.agentEventType) return;
  return record.type === 'sdk.event'
    ? rawAgentEvent(record.data?.record)
    : rawAgentEvent({ eventType: record.agentEventType, event: record.data });
}
