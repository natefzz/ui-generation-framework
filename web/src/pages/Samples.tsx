import { useEffect, useState, type ReactNode } from 'react';
import { BsLayoutSidebarInset } from 'react-icons/bs';
import { Timeline } from '../components/Timeline';
import { getRunOutcome } from '../lib/runOutcome';
import type { FixtureResult } from '../lib/fixtureResult';
import type { RunTrace } from '../lib/toSpans';
import { readViewerState, writeViewerState } from '../lib/viewerStorage';

// Every fixture in src/fixtures/ is picked up automatically.
const modules = import.meta.glob<RunTrace>('../fixtures/*.json', { eager: true, import: 'default' });
const results = import.meta.glob<FixtureResult>('../fixtures/results/*.json', { import: 'default' });

// sample.json holds the same data as tasks-demo.json
const HIDDEN = new Set(['sample']);

const fixtures = Object.entries(modules)
  .map(([path, trace]) => ({ name: path.replace(/^.*\//, '').replace(/\.json$/, ''), trace }))
  .filter((f) => !HIDDEN.has(f.name))
  .sort((a, b) => (b.trace.startedAt ?? 0) - (a.trace.startedAt ?? 0));

function getModelColorClass(model: string): string {
  if (model.startsWith('claude')) return 'text-[#D97757]';
  if (model.startsWith('gemini')) return 'text-[#4E88F4]';
  if (model.startsWith('qwen')) return 'text-[#0928EF]';
  return '';
}

function getBackendColorClass(backend: string): string {
  if (backend === 'claude-code') return 'text-[#D97757]';
  if (backend === 'openhands') return 'text-[#4B5563]';
  return '';
}

export default function Samples({ navigation }: { navigation: ReactNode }) {
  const [name, setName] = useState(() => {
    const saved = readViewerState('log');
    return fixtures.find((item) => item.name === saved)?.name ?? fixtures[0]?.name ?? '';
  });
  const [collapsed, setCollapsed] = useState(false);
  const current = fixtures.find((item) => item.name === name) ?? fixtures[0];
  useEffect(() => {
    if (name) writeViewerState('log', name);
  }, [name]);

  return (
    <div className='flex min-h-0 flex-1 flex-col overflow-hidden bg-zinc-50 text-zinc-900 md:flex-row'>
      <aside
        className={
          collapsed
            ? 'flex shrink-0 items-start p-3 md:h-full md:w-12'
            : 'flex w-full shrink-0 flex-col border-b border-zinc-200 bg-white md:h-full md:w-62 md:border-r md:border-b-0'
        }
      >
        <div className='flex items-center justify-between gap-2 p-4'>
          {!collapsed && <span className='text-xs text-zinc-500'>Logs {fixtures.length}</span>}
          <button
            type='button'
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
            className='rounded p-1 text-zinc-500 hover:bg-zinc-100'
          >
            <BsLayoutSidebarInset />
          </button>
        </div>
        {!collapsed && (
          <div
            role='listbox'
            aria-label='Log'
            className='[scrollbar-width:none] [&::-webkit-scrollbar]:hidden flex min-h-0 max-h-80 flex-col gap-1 overflow-y-auto px-2 pb-4 md:max-h-none md:flex-1'
          >
            {fixtures.map((item) => {
              const checked = item.name === current?.name;
              const status = getRunOutcome(item.trace);
              const meta = item.trace.meta;
              return (
                <button
                  key={item.name}
                  type='button'
                  role='option'
                  aria-selected={checked}
                  onClick={() => setName(item.name)}
                  className={`flex items-start gap-2 rounded-md px-2 py-2 text-left text-xs ${checked ? 'bg-zinc-100' : 'hover:bg-zinc-50'}`}
                >
                  <span
                    className={`mt-1.5 size-1.5 shrink-0 rounded-full ${status === 'Success' ? 'bg-emerald-600' : status === 'Error' ? 'bg-red-600' : 'bg-zinc-400'}`}
                  />
                  <span className='min-w-0'>
                    <span className='sr-only'>{status}</span>
                    <span className='block font-medium break-all'>{item.name}</span>
                    <div className='flex gap-2 items-center'>
                      {meta?.model && (
                        <span
                          className={`block pt-1 font-medium break-all ${getModelColorClass(meta.model)}`}
                        >
                          {meta.model}
                        </span>
                      )}
                      {meta?.backend && (
                        <span className={`block pt-1 ${getBackendColorClass(meta.backend)}`}>
                          {meta.backend}
                        </span>
                      )}
                    </div>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </aside>
      <main className='min-h-0 min-w-0 flex-1 overflow-y-auto'>
        <div className='relative min-h-full'>
          {navigation}
          {current ? (
            <Timeline
              key={current.name}
              trace={current.trace}
              logName={current.name}
              active
              fixtureResult={results[`../fixtures/results/${current.name}.json`] ?? null}
            />
          ) : (
            <p className='p-6 text-sm text-zinc-500'>No fixtures found in src/fixtures/</p>
          )}
        </div>
      </main>
    </div>
  );
}
