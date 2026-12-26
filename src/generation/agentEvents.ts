import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventWriter } from '../core/events.ts';

const lifecycleTypes: Record<string, string> = {
  ModelRequestEvent: 'llm.request.started',
  ModelResponseEvent: 'llm.request.finished',
  ModelErrorEvent: 'llm.request.failed',
  TransportRetryEvent: 'llm.transport.retry',
};

export async function writeAgentEvent(
  outputDir: string | undefined,
  events: EventWriter | undefined,
  record: { eventType: string; event: Record<string, unknown> },
) {
  if (outputDir) await appendFile(join(outputDir, 'agent-events.jsonl'), JSON.stringify(record) + '\n');
  const type = lifecycleTypes[record.eventType];
  await events?.emit(type ?? 'sdk.event', type ? record.event : { record });
}
