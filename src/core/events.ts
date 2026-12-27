import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface RunEvent {
  schemaVersion: 2;
  sequence: number;
  timestamp: string;
  runId: string;
  backend: string;
  type: string;
  data: Record<string, unknown>;
  agentEventType?: string;
}

export class EventWriter {
  private sequence = 0;
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private directory: string,
    private runId: string,
    private backend: string,
    private secrets: string[] = [],
  ) {}
  redact(value: string): string {
    return this.secrets
      .filter(Boolean)
      .reduce((text, secret) => text.split(secret).join('[REDACTED]'), value);
  }
  emit(type: string, data: Record<string, unknown> = {}, agentEventType?: string): Promise<void> {
    const record: RunEvent = {
      schemaVersion: 2,
      sequence: ++this.sequence,
      timestamp: new Date().toISOString(),
      runId: this.runId,
      backend: this.backend,
      type,
      data,
      ...(agentEventType ? { agentEventType } : {}),
    };
    const line = this.redact(JSON.stringify(record)) + '\n';
    this.queue = this.queue.then(() => appendFile(join(this.directory, 'events.jsonl'), line));
    return this.queue;
  }
  flush() {
    return this.queue;
  }
}
