import { agentEventFromRecord, rawAgentEvent } from '../../../src/core/eventRecords.ts';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type { AgentEvent, EventRecord, RunEntry } from '../api/types';
import { createTimeline, describeEntry } from '../lib/events.ts';
import { modelSettings } from '../lib/modelCalls';
import { toRunTrace } from '../lib/toSpans';
import { Timeline } from './Timeline';
import { ResultPreview } from './ResultPreview';

const lifecycleSources = {
  model: { label: 'Model', tone: 'bg-violet-100 text-violet-800' },
  platform: { label: 'Platform', tone: 'bg-sky-100 text-sky-800' },
};

export function RunDetail({ entry, traceUrl }: { entry: RunEntry; traceUrl: string | null }) {
  const { result } = entry;
  const [tab, setTab] = useState('activity');
  const [records, setRecords] = useState<EventRecord[]>([]);
  const [agentRecords, setAgentRecords] = useState<AgentEvent[]>([]);
  const [eventError, setEventError] = useState('');
  const id = result.runId;
  const path = `/api/runs/${encodeURIComponent(id)}`;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const cursors = [0, 0];
    const all: EventRecord[][] = [[], []];
    async function poll() {
      try {
        async function read(index: number) {
          let more = true;
          for (let pageNumber = 0; more && pageNumber < 20; pageNumber++) {
            const page = await api.events(id, cursors[index], index === 1, controller.signal);
            if (controller.signal.aborted) return;
            if (page.cursor < cursors[index]) all[index] = [];
            all[index].push(...page.events);
            more = page.hasMore && page.cursor !== cursors[index];
            cursors[index] = page.cursor;
          }
        }
        await read(0);
        const unified = all[0][0]?.schemaVersion === 2;
        if (!unified && result.backend !== 'direct') await read(1);
        if (!controller.signal.aborted) {
          setRecords(all[0].filter((record) => record.agentOnly !== true));
          setAgentRecords(
            unified
              ? all[0].flatMap((record) => agentEventFromRecord(record) ?? [])
              : all[1].flatMap((record) => rawAgentEvent(record) ?? []),
          );
          setEventError('');
        }
      } catch {
        if (!controller.signal.aborted)
          setEventError('Unable to update events. Retrying automatically shortly.');
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 2000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, result.backend]);

  const trace = useMemo(() => {
    const parsed = toRunTrace(agentRecords);
    return {
      ...parsed,
      runStatus: result.status,
      backend: result.backend,
      task: entry.spec || parsed.task,
      meta: {
        runId: id,
        taskId: result.taskId,
        model: result.model,
        framework: result.framework,
        backend: result.backend,
      },
      source: `${id}/events.jsonl`,
      runModelConfig: modelSettings(result.agent?.appliedParameters),
    };
  }, [
    agentRecords,
    entry.spec,
    id,
    result.taskId,
    result.model,
    result.framework,
    result.backend,
    result.status,
    result.agent?.appliedParameters,
  ]);
  const lifecycle = useMemo(() => {
    const timeline = createTimeline(200);
    for (const record of records) timeline.add(record);
    return timeline;
  }, [records]);

  return (
    <section className='rounded-xl border border-zinc-200 bg-white p-4 min-w-0' aria-label='Run details'>
      {result.simulated && (
        <p className='mb-3 rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-800'>Mock run</p>
      )}
      {result.error && (
        <p
          className='my-2 rounded-md bg-red-50 p-3 text-[.8125rem] text-red-700 [overflow-wrap:anywhere]'
          role='alert'
        >
          {result.error}
        </p>
      )}
      <nav
        className='flex gap-4 border-b border-zinc-200 [&_button]:border-b-2 [&_button]:border-transparent [&_button]:px-1 [&_button]:py-3 [&_button]:text-[.8125rem] [&_button[aria-selected=true]]:border-zinc-900 [&_button[aria-selected=true]]:font-semibold'
        role='tablist'
        aria-label='Run content'
      >
        {[
          ['activity', 'Activity'],
          ['live', 'Preview'],
          ['details', 'Run information'],
        ].map(([key, title]) => (
          <button
            id={`run-tab-${key}`}
            key={key}
            role='tab'
            aria-selected={tab === key}
            aria-controls={`run-panel-${key}`}
            data-tab={key}
            onClick={() => setTab(key)}
          >
            {title}
          </button>
        ))}
      </nav>
      <div
        id='run-panel-activity'
        role='tabpanel'
        aria-labelledby='run-tab-activity'
        hidden={tab !== 'activity'}
      >
        <div className='flex flex-wrap items-center gap-2 [&_button]:rounded-md [&_button]:border [&_button]:border-zinc-300 [&_button]:bg-white [&_button]:px-[.65rem] [&_button]:py-[.4rem] [&_button]:text-xs [&_a]:cursor-pointer [&_a]:rounded-md [&_a]:border [&_a]:border-zinc-300 [&_a]:bg-white [&_a]:px-[.65rem] [&_a]:py-[.4rem] [&_a]:text-xs my-4'>
          {['events', 'build-log', 'install-log', 'preview-log', 'agent-log', 'manifest'].map((log) => (
            <a key={log} href={`${path}/${log}`} target='_blank' rel='noopener noreferrer'>
              {log} ↗
            </a>
          ))}
          {traceUrl && (
            <a href={traceUrl} target='_blank' rel='noopener noreferrer'>
              Laminar ↗
            </a>
          )}
          {result.agent?.conversationId && (
            <button
              onClick={() => {
                void navigator.clipboard
                  .writeText(result.agent!.conversationId!)
                  .catch(() =>
                    setEventError('Unable to copy. Select the session ID from Run information instead.'),
                  );
              }}
            >
              Copy session ID
            </button>
          )}
        </div>
        {eventError && (
          <p
            role='status'
            className='my-2 rounded-md bg-red-50 p-3 text-[.8125rem] text-red-700 [overflow-wrap:anywhere]'
          >
            {eventError}
          </p>
        )}
        {result.backend !== 'direct' && (
          <>
            {agentRecords.some((record) => record.event.simulated === true) && (
              <p className='mb-2 text-xs text-zinc-500'>Simulated agent activity</p>
            )}
            <Timeline trace={trace} logName={id} active={tab === 'activity'} eventsOnly />
          </>
        )}
        <details open={result.backend === 'direct'}>
          <summary className='cursor-pointer py-2 text-[.8125rem]'>
            Lifecycle · {lifecycle.eventCount} events
          </summary>
          <div className='[&>details]:border-t [&>details]:border-zinc-100 [&>details]:py-1'>
            {lifecycle.entries.map((item) => {
              const view = describeEntry(item, result.status === 'pending');
              const source = lifecycleSources[view.source];
              return (
                <details key={item.id}>
                  <summary className='cursor-pointer py-2 text-[.8125rem]'>
                    <span
                      className={`mr-2 inline-flex min-w-14 justify-center rounded px-1.5 py-0.5 text-[.625rem] font-medium ${source.tone}`}
                    >
                      {source.label}
                    </span>
                    {view.title}{' '}
                    <span className='text-xs text-zinc-400'>
                      {view.statusLabel}
                      {view.simulated && ' · Simulated'}
                    </span>
                  </summary>
                  <p className='my-2 text-xs text-zinc-500'>{view.result}</p>
                  <pre className='max-h-[500px] overflow-auto rounded-md bg-zinc-50 p-3 text-[.6875rem] whitespace-pre-wrap [overflow-wrap:anywhere]'>
                    {JSON.stringify(item.records, null, 2)}
                  </pre>
                </details>
              );
            })}
            {!lifecycle.entries.length && (
              <p className='my-2 text-xs text-zinc-500'>Waiting for execution events…</p>
            )}
          </div>
        </details>
      </div>
      <div
        id='run-panel-live'
        role='tabpanel'
        aria-labelledby='run-tab-live'
        hidden={tab !== 'live'}
        className='pt-4'
      >
        <ResultPreview
          key={`${id}:${result.status}:${entry.canPreview}`}
          trace={trace}
          active={tab === 'live'}
          routes={result.discoveredRoutes}
          captures={result.captures}
        />
      </div>
      <div
        id='run-panel-details'
        role='tabpanel'
        aria-labelledby='run-tab-details'
        hidden={tab !== 'details'}
        className='pt-4'
      >
        <h3>Task</h3>
        <p className='my-3 whitespace-pre-wrap text-sm'>{entry.spec}</p>
        <h3>Run record</h3>
        <pre className='max-h-[500px] overflow-auto rounded-md bg-zinc-50 p-3 text-[.6875rem] whitespace-pre-wrap [overflow-wrap:anywhere]'>
          {JSON.stringify(result, null, 2)}
        </pre>
      </div>
    </section>
  );
}
