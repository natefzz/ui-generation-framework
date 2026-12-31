import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { RunTrace, Span, SpanStatus } from '../lib/toSpans';
import { LuChevronDown } from 'react-icons/lu';
import { canonicalTool, classify } from '../lib/classify';
import { getRunOutcome } from '../lib/runOutcome';
import { readViewerState, writeViewerState } from '../lib/viewerStorage';
import { modelTimeSummary, type ModelCall, type TokenUsage } from '../lib/modelCalls';
import { ResultPreview } from './ResultPreview';
import type { FixtureResultLoader } from '../lib/fixtureResult';

// ---------------------------------------------------------------------------
// styling helpers (class strings are literal so Tailwind can detect them)
// ---------------------------------------------------------------------------

type ToolStyle = { group: string; bar: string; soft: string };

function toolStyle(tool: string): ToolStyle {
  if (tool === 'terminal' || tool === 'Bash')
    return {
      group: tool,
      bar: 'bg-amber-500',
      soft: 'bg-amber-50 text-amber-900 ring-amber-300',
    };
  if (['file_editor', 'Write', 'Edit', 'Read'].includes(tool))
    return {
      group: tool,
      bar: 'bg-sky-500',
      soft: 'bg-sky-50 text-sky-900 ring-sky-300',
    };
  if (tool.startsWith('browser_'))
    return {
      group: 'browser_*',
      bar: 'bg-violet-500',
      soft: 'bg-violet-50 text-violet-900 ring-violet-300',
    };
  if (tool === 'think')
    return {
      group: 'think',
      bar: 'bg-slate-400',
      soft: 'bg-slate-50 text-slate-800 ring-slate-300',
    };
  if (tool === 'finish')
    return {
      group: 'finish',
      bar: 'bg-emerald-500',
      soft: 'bg-emerald-50 text-emerald-900 ring-emerald-300',
    };
  return {
    group: tool,
    bar: 'bg-zinc-400',
    soft: 'bg-zinc-50 text-zinc-800 ring-zinc-300',
  };
}

/** Only terminal and file_editor have sub-operations worth a label. */
function hasSubOps(tool: string): boolean {
  return tool === 'terminal' || tool === 'file_editor' || tool === 'Bash';
}

/** Framework notices (CLI / SDK errors) are not conversation steps. */
function isNotice(tool: string): boolean {
  return tool === 'cli_error' || tool === 'conversation_error';
}

function getModelColorClass(model: string): string {
  if (model.startsWith('claude')) return 'bg-[#D97757]';
  if (model.startsWith('gemini')) return 'bg-[#4E88F4]';
  if (model.startsWith('qwen')) return 'bg-[#0928EF]';
  return 'bg-zinc-700';
}

function getBackendColorClass(backend: string): string {
  if (backend === 'claude-code') return 'bg-[#D97757]';
  if (backend === 'openhands') return 'bg-[#4B5563]';
  return 'bg-zinc-700';
}

/** Wall time covered by the spans: overlapping (parallel) calls count once. */
function mergedMs(spans: Span[]): number {
  const ranges = spans
    .filter((s) => s.endedAt !== null && s.endedAt > s.startedAt)
    .map((s) => [s.startedAt, s.endedAt as number] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let start = Number.NEGATIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const [s, e] of ranges) {
    if (s > end) {
      if (end > start) total += end - start;
      start = s;
      end = e;
    } else if (e > end) {
      end = e;
    }
  }
  if (end > start) total += end - start;
  return total;
}

type Batch = { key: number };

/** Multiple tool calls issued in one model response, regardless of overlap. */
function computeBatches(spans: Span[]): Map<string, Batch> {
  const out = new Map<string, Batch>();
  const byTurn = new Map<number, Span[]>();
  for (const s of spans) {
    const c = canonicalTool(s.tool);
    if (c === 'end' || c === 'note') continue;
    const list = byTurn.get(s.turn) ?? [];
    list.push(s);
    byTurn.set(s.turn, list);
  }
  for (const [turn, list] of byTurn) {
    if (list.length < 2) continue;
    const batch = { key: turn };
    for (const s of list) out.set(s.id, batch);
  }
  return out;
}

function fmtMs(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}m${s.toString().padStart(2, '0')}s`;
}

// ---------------------------------------------------------------------------
// main component
// ---------------------------------------------------------------------------

const FIRST_MODEL_REQUEST = 'first-model-request';
const TRACE_VIEWS = ['Events', 'Result'] as const;
type TraceView = (typeof TRACE_VIEWS)[number];

export function Timeline({
  trace,
  logName,
  active,
  eventsOnly = false,
  fixtureResult,
}: {
  trace: RunTrace;
  logName: string;
  active: boolean;
  eventsOnly?: boolean;
  fixtureResult?: FixtureResultLoader | null;
}) {
  const [view, setView] = useState<TraceView>('Events');
  const { spans } = trace;
  const firstModelCall = trace.modelCalls?.[0];
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const saved = readViewerState(`event:${logName}`);
    if (saved === FIRST_MODEL_REQUEST && firstModelCall) return saved;
    return spans.find((s) => s.id === saved)?.id ?? spans[0]?.id ?? null;
  });

  useEffect(() => {
    if (selectedId === null) return;
    writeViewerState(`event:${logName}`, selectedId);
    document.getElementById(`span-${selectedId}`)?.scrollIntoView({ block: 'nearest' });
  }, [logName, selectedId]);

  const batches = computeBatches(spans);
  const effectiveSelectedId = selectedId ?? spans[0]?.id ?? null;
  const selectedIndex = spans.findIndex((s) => s.id === effectiveSelectedId);
  const selected = spans[selectedIndex] ?? null;
  const selectedCall = selected?.modelCallId
    ? trace.modelCalls?.find((call) => call.requestId === selected.modelCallId)
    : undefined;
  const sharedCall =
    selectedCall !== undefined &&
    spans.some((span) => span.id !== selectedId && span.modelCallId === selectedCall.requestId);
  const selectedBatch = selected ? batches.get(selected.id) : undefined;
  let batchStartIndex = selectedIndex;
  if (selectedBatch) {
    while (batchStartIndex > 0 && batches.get(spans[batchStartIndex - 1]!.id) === selectedBatch) {
      batchStartIndex--;
    }
  }
  const claude = trace.backend === 'claude-code';

  function select(span: Span) {
    setSelectedId(span.id);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    if (firstModelCall && e.key === 'ArrowUp' && selected?.index === 0) {
      setSelectedId(FIRST_MODEL_REQUEST);
      return;
    }
    if (selectedId === FIRST_MODEL_REQUEST && e.key === 'ArrowUp') return;
    if (!spans.length) return;
    const i = selected ? selected.index : -1;
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const next = spans[Math.min(spans.length - 1, Math.max(0, i + delta))];
    if (next) select(next);
  }

  function onViewKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    let next: TraceView;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        next = view === 'Events' ? 'Result' : 'Events';
        break;
      case 'Home':
        next = 'Events';
        break;
      case 'End':
        next = 'Result';
        break;
      default:
        return;
    }
    event.preventDefault();
    setView(next);
    document.getElementById(`trace-tab-${next}`)?.focus();
  }

  return (
    <div className='mx-auto flex max-w-[1600px] flex-col gap-4 p-6'>
      <header className='flex flex-col gap-2'>
        <div className={`flex flex-wrap items-center gap-3 ${eventsOnly ? '' : 'min-[801px]:pr-64'}`}>
          <h1 className='text-lg font-semibold'>Trace Viewer</h1>
          {trace.meta?.model && (
            <span className='flex items-center gap-1.5 font-mono text-xs'>
              <span className={`rounded-md px-2 py-0.5 text-white ${getModelColorClass(trace.meta.model)}`}>
                {trace.meta.model}
              </span>
              {trace.meta.backend && (
                <>
                  <span className='text-zinc-400'>×</span>
                  <span
                    className={`rounded-md px-2 py-0.5 text-white ${getBackendColorClass(trace.meta.backend)}`}
                  >
                    {trace.meta.backend}
                  </span>
                </>
              )}
            </span>
          )}
        </div>
        <p className='truncate font-mono text-xs text-zinc-500' title={trace.source}>
          Source: {trace.source ?? '(unknown)'}
        </p>
      </header>

      <div className='flex flex-col gap-3'>
        <RunSummary trace={trace} batches={batches} />
        <hr className='border-zinc-200' />
        <RunTimeSummary trace={trace} />
        <hr className='border-zinc-200' />
        <ToolCallSummary spans={spans} />
      </div>

      {!eventsOnly && (
        <div
          role='tablist'
          aria-label='Run view'
          onKeyDown={onViewKeyDown}
          className='flex gap-4 border-b border-zinc-200'
        >
          {TRACE_VIEWS.map((label) => (
            <button
              key={label}
              id={`trace-tab-${label}`}
              type='button'
              role='tab'
              aria-selected={view === label}
              aria-controls={`trace-panel-${label}`}
              tabIndex={view === label ? 0 : -1}
              onClick={() => setView(label)}
              className={`-mb-px cursor-pointer border-b-2 px-1 pt-1 pb-1 text-xs font-medium focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-400 ${
                view === label
                  ? 'border-zinc-900 text-zinc-900'
                  : 'border-transparent text-zinc-500 hover:text-zinc-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      <section
        id='trace-panel-Events'
        role='tabpanel'
        aria-labelledby='trace-tab-Events'
        hidden={view !== 'Events'}
        className={
          view === 'Events'
            ? 'grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]'
            : undefined
        }
      >
        <div className='flex min-w-0 flex-col gap-2'>
          <div
            tabIndex={0}
            onKeyDown={onKeyDown}
            className='[scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-h-[calc(100vh-14rem)] overflow-y-auto rounded-lg border border-zinc-200 bg-white outline-none focus-visible:ring-1 focus-visible:ring-zinc-400'
          >
            <SequenceLane
              spans={spans}
              batches={batches}
              selectedId={effectiveSelectedId}
              onSelect={select}
              firstModelCall={firstModelCall}
              onSelectFirstModelCall={() => setSelectedId(FIRST_MODEL_REQUEST)}
            />
          </div>
        </div>

        <aside className='[scrollbar-width:none] [&::-webkit-scrollbar]:hidden min-w-0 lg:sticky lg:top-6 lg:max-h-[calc(100vh-14rem)] lg:self-start lg:overflow-y-auto'>
          {selectedId === FIRST_MODEL_REQUEST && firstModelCall ? (
            <ModelRequestDetail call={firstModelCall} runConfig={trace.runModelConfig} />
          ) : selected ? (
            <EventDetail
              span={selected}
              claude={claude}
              modelCall={selectedCall}
              sharedCall={sharedCall}
              batchStartedAt={selectedBatch ? spans[batchStartIndex]!.startedAt : undefined}
              legacyTiming={trace.modelCalls === undefined}
            />
          ) : (
            <div className='rounded-xl border border-dashed border-zinc-300 p-6 text-center text-sm text-zinc-400'>
              Select an event on the left to see its details
            </div>
          )}
        </aside>
      </section>

      {!eventsOnly && (
        <section
          id='trace-panel-Result'
          role='tabpanel'
          aria-labelledby='trace-tab-Result'
          hidden={view !== 'Result'}
          tabIndex={0}
        >
          <ResultPreview trace={trace} active={active && view === 'Result'} fixtureResult={fixtureResult} />
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// lanes
// ---------------------------------------------------------------------------

/** Consistent font style for metric values in summaries and details. */
const TIME_VALUE = 'font-medium text-zinc-900 tabular-nums';
const TOKEN_FORMAT = new Intl.NumberFormat('en-US');

function TokenCounts({
  usage,
  inputOnly = false,
  showMissingVariant = false,
}: {
  usage?: TokenUsage;
  inputOnly?: boolean;
  showMissingVariant?: boolean;
}) {
  const format = (count: number | null | undefined) => (count == null ? '—' : TOKEN_FORMAT.format(count));
  const missingVariant = showMissingVariant && <span className='text-zinc-500'> / —</span>;
  return (
    <span className='tabular-nums'>
      Input tokens <span className={TIME_VALUE}>{format(usage?.inputTokens)}</span>
      {missingVariant}
      {!inputOnly && (
        <>
          {' · Output tokens '}
          <span className={TIME_VALUE}>{format(usage?.outputTokens)}</span>
          {missingVariant}
        </>
      )}
    </span>
  );
}

function isToolCall({ tool }: Span) {
  const category = canonicalTool(tool);
  return category !== 'end' && category !== 'note';
}

export function RunResultValue({ outcome, errorCode }: { outcome: 'Success' | 'Error'; errorCode?: string }) {
  const color = outcome === 'Error' ? 'text-red-600' : 'text-emerald-600';
  return (
    <span className={`font-medium ${color}`}>
      {outcome}
      {outcome === 'Error' && errorCode && ` (${errorCode})`}
    </span>
  );
}

export function RunSummary({
  trace,
  batches = computeBatches(trace.spans),
  showResultVariants = false,
  showMissingTokenVariants = false,
  className = 'text-xs text-zinc-500',
}: {
  trace: RunTrace;
  batches?: Map<string, Batch>;
  showResultVariants?: boolean;
  showMissingTokenVariants?: boolean;
  className?: string;
}) {
  const outcome = getRunOutcome(trace);
  const subtype = trace.claudeResult?.subtype;
  const claudeErrorCode = subtype?.startsWith('error_') ? subtype : undefined;
  const errorCode = trace.claudeResult ? claudeErrorCode : trace.conversationErrorCode;
  const { spans } = trace;
  const responses = trace.responses ?? new Set(spans.map((span) => span.turn)).size;
  const batchCount = spans.filter((span, index) => {
    const batch = batches.get(span.id);
    const previous = spans[index - 1];
    return batch !== undefined && (!previous || batches.get(previous.id) !== batch);
  }).length;

  return (
    <div className={`flex flex-wrap items-center gap-x-2 tabular-nums ${className}`}>
      {outcome !== 'Unknown' && (
        <>
          <span>
            Result{' '}
            {showResultVariants ? (
              <>
                <RunResultValue outcome='Success' />
                <span className='text-zinc-400'> / </span>
                <RunResultValue outcome='Error' errorCode={errorCode} />
              </>
            ) : (
              <RunResultValue outcome={outcome} errorCode={errorCode} />
            )}
          </span>
          <span className='text-zinc-300'>·</span>
        </>
      )}
      <span>
        Responses <span className='font-medium text-zinc-900'>{responses}</span>
      </span>
      <span className='text-zinc-300'>·</span>
      <span>
        Batches <span className='font-medium text-zinc-900'>{batchCount}</span>
      </span>
      <span className='text-zinc-300'>·</span>
      <TokenCounts usage={trace.tokenUsage} showMissingVariant={showMissingTokenVariants} />
      {!!trace.tokenUsage?.missingRequests && (
        <span>
          · Incomplete usage for {trace.tokenUsage.missingRequests}{' '}
          {trace.tokenUsage.missingRequests === 1 ? 'request' : 'requests'}
        </span>
      )}
    </div>
  );
}

export function RunTimeSummary({
  trace,
  comparisonModelCalls,
}: {
  trace: RunTrace;
  comparisonModelCalls?: ModelCall[];
}) {
  return (
    <TimeMetrics
      modelTime={modelTimeSummary(trace)}
      comparisonModelTime={
        comparisonModelCalls && modelTimeSummary({ spans: trace.spans, modelCalls: comparisonModelCalls })
      }
      tool={mergedMs(trace.spans.filter(isToolCall))}
      total={trace.totalMs}
    />
  );
}

export function ToolCallSummary({ spans }: { spans: Span[] }) {
  type Group = ToolStyle & {
    count: number;
    errors: number;
    operations: Map<string, number>;
  };
  const toolSpans = spans.filter(isToolCall);
  const endSpan = [...spans].reverse().find((span) => canonicalTool(span.tool) === 'end');
  const groupMap = new Map<string, Group>();
  for (const s of toolSpans) {
    const st = toolStyle(s.tool);
    const g = groupMap.get(st.group) ?? {
      ...st,
      count: 0,
      errors: 0,
      operations: new Map<string, number>(),
    };
    g.count += 1;
    if (s.status === 'error') g.errors += 1;
    const operations = hasSubOps(s.tool)
      ? classify(s.tool, s.args).ranges.map(({ name }) => name)
      : st.group === 'browser_*'
        ? [s.tool]
        : [];
    for (const operation of operations) {
      g.operations.set(operation, (g.operations.get(operation) ?? 0) + 1);
    }
    groupMap.set(st.group, g);
  }
  const groups = [...groupMap.values()];
  const toolItems = [
    ...groups.map((g) => ({
      label: g.group,
      count: g.count,
      errors: g.errors,
      bar: g.bar,
      breakdown: [...g.operations].sort((a, b) => b[1] - a[1]),
    })),
    ...(endSpan ? [{ label: endSpan.tool, count: 1, errors: 0, bar: toolStyle(endSpan.tool).bar }] : []),
  ];

  return <ToolSplit items={toolItems} total={toolSpans.length} />;
}

function TimeMetrics({
  modelTime,
  comparisonModelTime,
  tool,
  total,
}: {
  modelTime: ReturnType<typeof modelTimeSummary>;
  comparisonModelTime?: ReturnType<typeof modelTimeSummary>;
  tool: number;
  total: number;
}) {
  const percentage = (ms: number | null) => {
    if (ms === null || total <= 0) return '—';
    const value = (ms / total) * 100;
    return value > 0 && value < 0.1 ? '<0.1%' : `${value.toFixed(1)}%`;
  };
  const hint = modelTime.legacy
    ? 'Legacy sum of event thinkMs values; may be incomplete or duplicated.'
    : 'Sum of individual model request durations, including failed requests. May overlap with tool time or other model calls.';
  return (
    <ul className='flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500 tabular-nums'>
      <li>
        Total <span className={TIME_VALUE}>{fmtMs(total)}</span>
      </li>
      <li className='flex flex-wrap items-center gap-1.5' title={hint}>
        <span aria-hidden='true' className='mr-0.5 text-zinc-300'>
          ·
        </span>
        Model response time
        <span className={TIME_VALUE}>{fmtMs(modelTime.durationMs)}</span>
        <span
          className='text-zinc-400'
          title='Percentage of total run time; model and tool time may overlap.'
        >
          {percentage(modelTime.durationMs)}
        </span>
        {comparisonModelTime && (
          <>
            <span className='text-zinc-400'>/</span>
            <span className={TIME_VALUE}>{fmtMs(comparisonModelTime.durationMs)}</span>
            <span className='text-zinc-400'>{percentage(comparisonModelTime.durationMs)}</span>
          </>
        )}
        {modelTime.legacy && <span>(legacy estimate)</span>}
      </li>
      <li
        className='flex items-center gap-1.5'
        title='Tool call intervals from dispatch to result; overlapping intervals count once. May overlap with model response time.'
      >
        <span aria-hidden='true' className='mr-0.5 text-zinc-300'>
          ·
        </span>
        Tool time <span className={TIME_VALUE}>{fmtMs(tool)}</span>
        <span
          className='text-zinc-400'
          title='Percentage of total run time; model and tool time may overlap.'
        >
          {percentage(tool)}
        </span>
      </li>
    </ul>
  );
}

function ToolSplit({
  items,
  total,
}: {
  items: Array<{
    label: string;
    count: number;
    bar: string;
    errors: number;
    breakdown?: Array<[string, number]>;
  }>;
  total: number;
}) {
  const pct = (n: number) => {
    const v = (n / total) * 100;
    return v > 0 && v < 0.1 ? '<0.1%' : `${v.toFixed(1)}%`;
  };
  return (
    <ul className='flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500 tabular-nums'>
      <li>
        Tool calls <span className={TIME_VALUE}>{total}</span>
      </li>
      {total > 0 &&
        items.map((item) => (
          <li key={item.label} className='group relative flex min-w-0 items-center gap-2'>
            <span aria-hidden='true' className='text-zinc-300'>
              ·
            </span>
            <div
              className={`flex items-center gap-1.5 ${item.breakdown?.length ? 'cursor-help rounded-sm focus-visible:outline-2 focus-visible:outline-zinc-400' : ''}`}
              tabIndex={item.breakdown?.length ? 0 : undefined}
            >
              <span className={`size-2.5 shrink-0 rounded-sm ${item.bar}`} />
              {item.label}
              <span className='inline-block min-w-[1.2rem] whitespace-nowrap text-left font-medium text-zinc-900'>
                {item.count}
                {item.errors > 0 && (
                  <span className='text-red-400' title='Failed tool calls'>
                    ({item.errors})
                  </span>
                )}
              </span>
              <span className='text-zinc-400'>{pct(item.count)}</span>
            </div>
            {!!item.breakdown?.length && (
              <div
                className={`absolute top-full z-50 hidden w-max min-w-full max-w-[calc(100vw-2rem)] pt-1.5 group-hover:block group-focus-within:block ${item.label === 'browser_*' ? 'right-0' : 'left-0'}`}
              >
                <div
                  className='[scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-h-[min(16rem,50vh)] overflow-auto overscroll-contain rounded-lg border border-zinc-200 bg-white p-2 shadow-md'
                  tabIndex={0}
                  role='region'
                  aria-label={`${item.label} operation counts`}
                >
                  <ul className='grid grid-cols-[max-content_auto] gap-x-2 gap-y-0.5'>
                    {item.breakdown.map(([name, count]) => (
                      <li key={name} className='col-span-2 grid grid-cols-subgrid'>
                        <span className='whitespace-nowrap'>{name}</span>
                        <span className='whitespace-nowrap text-right font-medium text-zinc-900'>
                          {count}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </li>
        ))}
    </ul>
  );
}

type LaneProps = {
  selectedId: string | null;
  onSelect: (span: Span) => void;
};

type LaneItem =
  | { kind: 'single'; span: Span; index: number }
  | { kind: 'batch'; key: number; spans: { span: Span; index: number }[] };

/** A batch completes when all of its tools have returned a result. */
function laneItemEnd(item: LaneItem): number | null {
  if (item.kind === 'single') return item.span.endedAt;
  const ends = item.spans.map(({ span }) => span.endedAt);
  if (ends.some((end) => end === null)) return null;
  return Math.max(...(ends as number[]));
}

export function SequenceLane({
  spans,
  batches = computeBatches(spans),
  selectedId,
  onSelect,
  firstModelCall,
  firstRequestId = FIRST_MODEL_REQUEST,
  onSelectFirstModelCall,
}: LaneProps & {
  spans: Span[];
  batches?: Map<string, Batch>;
  firstModelCall?: ModelCall;
  firstRequestId?: string;
  onSelectFirstModelCall: () => void;
}) {
  // Consecutive rows of one batch are drawn inside a single frame.
  const items: LaneItem[] = [];
  spans.forEach((span, index) => {
    const b = batches.get(span.id);
    if (!b) {
      items.push({ kind: 'single', span, index });
      return;
    }
    const last = items.at(-1);
    if (last?.kind === 'batch' && last.key === b.key) last.spans.push({ span, index });
    else items.push({ kind: 'batch', key: b.key, spans: [{ span, index }] });
  });

  return (
    <ol className='flex flex-col p-3'>
      {firstModelCall && (
        <li>
          <NoticeRow
            id={firstRequestId}
            label='First request sent'
            active={selectedId === firstRequestId}
            onSelect={onSelectFirstModelCall}
          />
        </li>
      )}
      {items.map((item, itemIndex) => {
        const first = item.kind === 'single' ? item.span : item.spans[0]!.span;
        const index = item.kind === 'single' ? item.index : item.spans[0]!.index;
        const notice = isNotice(first.tool);
        const initialRequest = itemIndex === 0 ? firstModelCall : undefined;
        const previous = items[itemIndex - 1];
        const previousEnd = previous ? laneItemEnd(previous) : null;
        const gapMs = previousEnd === null ? null : first.startedAt - previousEnd;
        const batchSpans = item.kind === 'batch' ? item.spans.map(({ span }) => span) : [];
        const batchToolTime = mergedMs(batchSpans);
        const prevStart = index > 0 ? (spans[index - 1]?.startedAt ?? 0) : 0;
        const fromMin = Math.floor(prevStart / 60_000) + 1;
        const toMin = Math.floor(first.startedAt / 60_000);
        const minuteLabel =
          toMin >= fromMin ? (toMin === fromMin ? `${toMin} min` : `${fromMin}–${toMin} min`) : null;
        return (
          <li key={item.kind === 'single' ? item.span.id : `batch-${item.key}`} className='flex flex-col'>
            {minuteLabel && (
              <div className='py-1 pl-2 text-[10px] text-zinc-800 tabular-nums'>{minuteLabel}</div>
            )}
            {(index > 0 || initialRequest) && (
              <div className='flex h-4 items-stretch gap-2 pl-4'>
                <div className='w-px bg-zinc-300' />
                <span
                  title={
                    initialRequest
                      ? 'Time from the first model request being sent to its response or error.'
                      : 'Gap from the previous event or batch completing to this one starting; negative gaps indicate overlap.'
                  }
                  className='self-center text-[10px] leading-none text-zinc-400 tabular-nums'
                >
                  {initialRequest
                    ? fmtMs(initialRequest.durationMs)
                    : gapMs !== null && gapMs < 0
                      ? `Overlap ${fmtMs(-gapMs)}`
                      : fmtMs(gapMs)}
                </span>
              </div>
            )}
            {item.kind === 'single' ? (
              notice ? (
                <NoticeRow
                  id={item.span.id}
                  label={item.span.tool}
                  message={item.span.args}
                  error={item.span.status === 'error'}
                  active={item.span.id === selectedId}
                  onSelect={() => onSelect(item.span)}
                />
              ) : (
                <EventRow span={item.span} active={item.span.id === selectedId} onSelect={onSelect} />
              )
            ) : (
              <div className='w-full overflow-hidden rounded-md border border-zinc-300 bg-white'>
                <div className='flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-zinc-200 bg-zinc-50 px-3 py-1 text-xs text-zinc-400'>
                  <span className='font-medium text-[10px]'>batch of {item.spans.length}</span>
                  <span className='ml-auto text-right text-xs tabular-nums'>
                    {fmtMs(batchSpans.some((span) => span.endedAt !== null) ? batchToolTime : null)}
                  </span>
                </div>
                <div className='divide-y divide-zinc-100'>
                  {item.spans.map(({ span }, idx) => (
                    <EventRow
                      key={span.id}
                      span={span}
                      active={span.id === selectedId}
                      onSelect={onSelect}
                      inBatch
                      isFirstInBatch={idx === 0}
                    />
                  ))}
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function NoticeRow({
  id,
  label,
  message,
  error = false,
  active,
  onSelect,
}: {
  id: string;
  label: string;
  message?: string;
  error?: boolean;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      id={`span-${id}`}
      type='button'
      onClick={onSelect}
      aria-current={active ? 'true' : undefined}
      className={`w-full cursor-pointer rounded-md border px-3 py-1.5 text-center text-[11px] ${
        error ? 'border-red-300' : 'border-zinc-200'
      } ${
        active
          ? error
            ? 'bg-red-50 text-red-700'
            : 'bg-green-100 text-zinc-600'
          : error
            ? 'bg-white text-red-600 hover:bg-red-50'
            : 'bg-white text-zinc-600 hover:bg-zinc-50'
      }`}
    >
      <span className='font-medium'>{label}</span>
      {message && (
        <>
          <span className='mx-2 opacity-40'>·</span>
          <span className='break-words whitespace-pre-wrap'>{message}</span>
        </>
      )}
    </button>
  );
}

function EventRow({
  span: s,
  active,
  onSelect,
  inBatch = false,
  isFirstInBatch = false,
}: {
  span: Span;
  active: boolean;
  onSelect: (s: Span) => void;
  inBatch?: boolean;
  isFirstInBatch?: boolean;
}) {
  const st = toolStyle(s.tool);
  const op = classify(s.tool, s.args);
  const labels = hasSubOps(s.tool) ? (op.ops.length ? op.ops : [op.op]) : [];
  // `text` is a model reply without a tool call, not a tool call.
  const isText = s.tool === 'text' || s.tool === 'agent_message';
  const skin = inBatch
    ? active
      ? 'bg-green-100'
      : 'hover:bg-zinc-50'
    : active
      ? 'rounded-md border border-zinc-200 bg-green-100'
      : 'rounded-md border border-zinc-200 bg-white hover:bg-zinc-50';
  return (
    <div
      id={`span-${s.id}`}
      onClick={() => onSelect(s)}
      className={`w-full cursor-pointer px-3 py-1.5 text-left ${skin} ${
        s.status === 'running' ? 'animate-pulse' : ''
      }`}
    >
      <div className='flex items-start gap-3 text-xs'>
        <span className='w-8 shrink-0 text-zinc-400 tabular-nums'>
          {!inBatch || isFirstInBatch ? s.turn : ''}
        </span>
        {!isText && <span className={`mt-1 size-2 shrink-0 rounded-full ${st.bar}`} />}
        <span className='flex w-72 shrink-0 items-start gap-3'>
          <span
            className={`w-28 shrink-0 truncate font-medium ${s.status === 'error' ? 'text-red-600' : ''} ${isText ? 'text-zinc-500' : ''}`}
          >
            {s.tool}
          </span>
          {labels.length > 0 && (
            <span
              title={op.all.length > 1 ? op.all.join(' → ') : undefined}
              className='flex min-w-0 flex-1 flex-wrap items-center gap-1'
            >
              {labels.slice(0, 3).map((name) => (
                <span
                  key={name}
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${st.soft}`}
                >
                  {name}
                </span>
              ))}
              {labels.length > 3 && (
                <span className='shrink-0 text-[10px] text-zinc-400'>+{labels.length - 3}</span>
              )}
            </span>
          )}
        </span>
        <ArgsText text={s.args} mono={!isText} />
        {isText || inBatch ? (
          <span className='w-14 shrink-0' />
        ) : (
          <span className='w-14 shrink-0 text-right text-zinc-400 tabular-nums'>{fmtMs(s.durationMs)}</span>
        )}
      </div>
    </div>
  );
}

/** Arguments clamped to 5 lines, with an expand / collapse toggle when clipped. */
function ArgsText({ text, mono = true }: { text: string; mono?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    // Measure rendered height, so long wrapped lines count too.
    // ResizeObserver also fires once right after observe().
    const ro = new ResizeObserver(() => setClipped(el.scrollHeight > el.clientHeight + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, expanded]);

  return (
    <span className='flex min-w-0 flex-1 flex-col'>
      <span
        ref={ref}
        className={`text-[11px] break-all whitespace-pre-wrap text-zinc-600 ${mono ? 'font-mono' : 'font-sans'} ${expanded ? 'block' : 'line-clamp-5'}`}
      >
        {text || '—'}
      </span>
      {(clipped || expanded) && (
        <button
          type='button'
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
          aria-label={expanded ? 'Collapse' : 'Expand'}
          title={expanded ? 'Collapse' : 'Expand'}
          aria-expanded={expanded}
          className='mt-1 self-center text-zinc-400 hover:text-zinc-900'
        >
          <LuChevronDown className={`size-4 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// detail panel
// ---------------------------------------------------------------------------

function StatusBadge({ status }: { status: SpanStatus }) {
  const cls =
    status === 'ok'
      ? 'bg-emerald-50 text-emerald-700 ring-emerald-200'
      : status === 'error'
        ? 'bg-red-50 text-red-700 ring-red-200'
        : 'bg-zinc-50 text-zinc-600 ring-zinc-200';
  return <span className={`rounded-md px-2 py-0.5 text-xs ring-1 ${cls}`}>{status}</span>;
}

function Block({ title, body, mono }: { title: string; body: string; mono?: boolean }) {
  if (!body) return null;
  return (
    <div className='mt-4'>
      <h3 className='mb-1 text-xs font-semibold tracking-wide text-zinc-500'>{title}</h3>
      <pre
        className={`[scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-h-72 overflow-auto rounded-lg bg-zinc-50 p-3 text-xs leading-relaxed break-words whitespace-pre-wrap text-zinc-800 ${
          mono ? 'font-mono' : 'font-sans'
        }`}
      >
        {body}
      </pre>
    </div>
  );
}

export function ModelRequestDetail({
  call,
  runConfig,
  showUnavailableVariants = false,
}: {
  call: ModelCall;
  runConfig?: ModelCall['requestConfig'];
  showUnavailableVariants?: boolean;
}) {
  return (
    <section className='rounded-lg border border-zinc-200 bg-white p-4'>
      <h2 className='text-sm font-medium text-zinc-900'>First request sent</h2>
      <p className='mt-2 text-xs text-zinc-500'>
        Started at <span className={TIME_VALUE}>{fmtMs(call.startedAt)}</span>
        {showUnavailableVariants && ' / —'}
      </p>
      <ModelTokenDetail call={call} inputOnly />
      <Block
        title='Request configuration'
        body={
          call.requestConfig
            ? JSON.stringify(call.requestConfig, null, 2)
            : 'No request configuration recorded.'
        }
        mono
      />
      {runConfig && <Block title='Run configuration' body={JSON.stringify(runConfig, null, 2)} mono />}
      <div className='mt-4 text-xs'>
        <h3 className='mb-1 font-semibold tracking-wide text-zinc-500'>
          Available tools
          {call.availableTools && (
            <>
              {' '}
              (<span className={TIME_VALUE}>{call.availableTools.length}</span>)
            </>
          )}
        </h3>
        {call.availableTools?.length ? (
          <ul className='[scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-h-72 divide-y divide-zinc-200 overflow-auto rounded-lg bg-zinc-50 px-3 text-zinc-800'>
            {call.availableTools.map((tool) => (
              <li key={tool.name} className='py-1.5'>
                {tool.description || tool.parameters?.length ? (
                  <details>
                    <summary className='cursor-pointer font-mono'>{tool.name}</summary>
                    {tool.description && <p className='mt-1 whitespace-pre-wrap'>{tool.description}</p>}
                    {!!tool.parameters?.length && (
                      <p className='mt-1 text-zinc-500'>
                        Parameters: <span className='font-mono'>{tool.parameters.join(', ')}</span>
                      </p>
                    )}
                  </details>
                ) : (
                  <span className='font-mono'>{tool.name}</span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className='text-zinc-500'>
            {call.availableTools ? 'No tools provided.' : 'No tool list recorded.'}
          </p>
        )}
        {showUnavailableVariants && (
          <p className='mt-2 text-zinc-500'>No tools provided. / No tool list recorded.</p>
        )}
      </div>
    </section>
  );
}

function ModelTokenDetail({
  call,
  shared = false,
  inputOnly = false,
}: {
  call?: ModelCall;
  shared?: boolean;
  inputOnly?: boolean;
}) {
  if (!call) return null;
  const usage = call.usage;
  let note: string | undefined;
  if (!usage) {
    if (call.status === 'error') note = 'The request failed without a usage record.';
    else if (call.status === 'incomplete')
      note = 'The log has no matching response or error for this request.';
    else note = 'The log has no token usage for this response.';
  } else if (usage.inputTokens === null || (!inputOnly && usage.outputTokens === null)) {
    note = inputOnly
      ? 'The log has no input token count for this request.'
      : 'The log only contains partial usage.';
  }

  return (
    <p className='mt-2 text-xs text-zinc-500'>
      <TokenCounts usage={usage} inputOnly={inputOnly} />
      {note && <span className='mt-1 block'>{note}</span>}
      {shared && usage && (
        <span className='mt-1 block'>This model request is shared by multiple events.</span>
      )}
    </p>
  );
}

export function EventDetail({
  span,
  claude,
  modelCall,
  sharedCall,
  batchStartedAt,
  legacyTiming,
  showStatusVariants = false,
}: {
  span: Span;
  claude: boolean;
  modelCall?: ModelCall;
  sharedCall: boolean;
  batchStartedAt?: number;
  legacyTiming: boolean;
  showStatusVariants?: boolean;
}) {
  const st = toolStyle(span.tool);
  const op = classify(span.tool, span.args);
  return (
    <section className='rounded-lg border border-zinc-200 bg-white p-4'>
      <header className='flex flex-wrap items-center gap-2'>
        <span className={`size-2 shrink-0 rounded-full ${st.bar}`} />
        <span className='text-sm font-medium text-zinc-900'>{span.tool}</span>
        {hasSubOps(span.tool) &&
          (op.ops.length ? op.ops : [op.op]).map((name) => (
            <span key={name} className={`rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ${st.soft}`}>
              {name}
            </span>
          ))}
        {showStatusVariants ? (
          <span className='inline-flex flex-wrap items-center gap-1 text-xs text-zinc-500'>
            <StatusBadge status='running' /> / <StatusBadge status='error' /> / <StatusBadge status='ok' />
          </span>
        ) : (
          <StatusBadge status={span.status} />
        )}
        <span className='w-full text-xs text-zinc-500 tabular-nums'>
          Started at <span className={TIME_VALUE}>{fmtMs(span.startedAt)}</span>
          {' · Duration '}
          <span className={TIME_VALUE}>
            {fmtMs(span.durationMs)}
            {batchStartedAt !== undefined && span.endedAt !== null && (
              <>
                {' '}
                ({span.startedAt - batchStartedAt}–{span.endedAt - batchStartedAt}ms)
              </>
            )}
          </span>
        </span>
        {modelCall && (
          <span className='w-full text-xs text-zinc-500 tabular-nums'>
            Model response time <span className={TIME_VALUE}>{fmtMs(modelCall.durationMs)}</span>
          </span>
        )}
        {legacyTiming && span.thinkMs !== null && (
          <span className='w-full text-xs text-zinc-500 tabular-nums'>
            Model response time <span className={TIME_VALUE}>{fmtMs(span.thinkMs)}</span> (legacy estimate)
          </span>
        )}
      </header>
      <ModelTokenDetail call={modelCall} shared={sharedCall} />
      {span.status === 'error' && canonicalTool(span.tool) === 'shell' && (
        <Block title='Command' body={span.args} mono />
      )}
      {claude ? (
        <>
          <Block
            title='Thinking'
            body={[
              span.reasoning,
              span.thinkingSignatureOnly
                ? '(the thinking block contains a signature but no thinking text)'
                : '',
              span.thinkingRedacted ? '(the log explicitly marks a thinking block as redacted)' : '',
              span.thinkingUnavailable
                ? '(empty thinking block: no thinking text or signature was recorded)'
                : '',
            ]
              .filter(Boolean)
              .join('\n\n')}
          />
          <Block title='Text' body={span.message} />
          <Block title='Tool result' body={span.output} mono />
        </>
      ) : (
        <>
          <Block title='Reasoning' body={span.reasoning} />
          <Block title='Thought' body={span.message} />
          <Block title='Observation' body={span.output} mono />
        </>
      )}
      {span.writeContent !== undefined && (
        <Block title='Write content' body={span.writeContent || '(empty file)'} mono />
      )}
    </section>
  );
}
