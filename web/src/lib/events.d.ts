export type TimelineEntry = { id: number; records: unknown[] };
export function createTimeline(limit?: number): {
  entries: TimelineEntry[];
  eventCount: number;
  toolCount: number;
  iterationCount: number | null;
  add(record: Record<string, unknown>): TimelineEntry;
};
export function describeEntry(
  entry: TimelineEntry,
  running?: boolean,
): {
  title: string;
  tool: string;
  input: string;
  status: string;
  statusLabel: string;
  output: string;
  simulated: boolean;
  source: 'model' | 'platform';
  result: string;
  warning: string;
  turn?: number;
  timestamp?: string;
  durationMs: number | null;
  fileContent?: string;
  oldContent?: string;
  newContent?: string;
};
