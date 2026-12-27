import { agentLifecycle, type AgentEventRecord } from '../core/eventRecords.ts';
import type { EventWriter } from '../core/events.ts';

export function writeAgentEvent(events: EventWriter, record: AgentEventRecord) {
  const { type, data } = agentLifecycle(record);
  return events.emit(type, data, record.eventType);
}
