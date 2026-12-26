import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { BsLayoutSidebarInset } from 'react-icons/bs';
import { useLocation, useRoute } from 'wouter';
import { api, postJson } from '../api/client';
import type { ActivityStatus, BatchConfig, BatchEntry, Catalog, RunEntry } from '../api/types';
import { LaunchForms } from '../components/LaunchForms';
import { RunDetail } from '../components/RunDetail';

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

export function Workbench({ navigation }: { navigation: ReactNode }) {
  const [, navigate] = useLocation();
  const [, currentParams] = useRoute('/workbench/runs/:id');
  const [, legacyParams] = useRoute('/runs/:id');
  const params = currentParams ?? legacyParams;
  const [runs, setRuns] = useState<RunEntry[]>([]);
  const [batches, setBatches] = useState<BatchEntry[]>([]);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [status, setStatus] = useState<ActivityStatus>({
    activeRunId: null,
    activeBatchId: null,
  });
  const [error, setError] = useState('');
  const [framework, setFramework] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const currentId = params?.id;
  const current = runs.find((run) => run.result.runId === currentId);
  const busy = pending || Boolean(status.activeRunId || status.activeBatchId);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const [nextRuns, nextBatches, nextStatus] = await Promise.all([
      api.runs(signal),
      api.batches(signal),
      api.status(signal),
    ]);
    if (signal?.aborted) return;
    setRuns(nextRuns);
    setBatches(nextBatches);
    setStatus(nextStatus);
    setError('');
    setLoading(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        await refresh(controller.signal);
      } catch {
        if (!controller.signal.aborted) {
          setLoading(false);
          setError('Unable to connect to the framework API. Check the backend and API URL settings.');
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 2000);
    }
    void poll();
    void api
      .catalog(false, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setCatalog(data);
      })
      .catch(() => {});
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [refresh]);

  async function submitBatch(config: BatchConfig, resume = false) {
    setPending(true);
    try {
      const receipt = await postJson<{ batchId: string }>('/api/batches', {
        config,
        resume,
        requestId: crypto.randomUUID(),
      });
      setStatus((previous) => ({
        ...previous,
        activeBatchId: receipt.batchId,
      }));
      await refresh();
    } finally {
      setPending(false);
    }
  }

  const visible = runs.filter(({ result }) => !framework || result.framework === framework);

  return (
    <div className='flex min-h-0 flex-1 flex-col bg-zinc-50 text-zinc-900 min-[800px]:flex-row [&_button]:cursor-pointer [&_button:disabled]:cursor-not-allowed [&_button:disabled]:opacity-45 [&_button:focus-visible]:outline-2 [&_button:focus-visible]:outline-offset-2 [&_button:focus-visible]:outline-zinc-500 [&_a:focus-visible]:outline-2 [&_a:focus-visible]:outline-offset-2 [&_a:focus-visible]:outline-zinc-500'>
      <div className='min-[800px]:hidden'>{navigation}</div>
      <aside
        className={
          collapsed
            ? 'flex shrink-0 items-start p-3 min-[800px]:w-12'
            : 'flex min-h-0 w-full shrink-0 flex-col border-b border-zinc-200 bg-white min-[800px]:w-62 min-[800px]:border-r min-[800px]:border-b-0'
        }
        aria-label='Run history'
      >
        <div className='flex items-center justify-between gap-2 p-4'>
          {!collapsed && <span className='text-xs text-zinc-500'>Run history {runs.length}</span>}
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
          <>
            <div
              className='flex flex-wrap items-center gap-1.5 px-4 pb-3 [&_button]:rounded-md [&_button]:border [&_button]:border-zinc-200 [&_button]:bg-white [&_button]:px-2 [&_button]:py-1 [&_button]:text-xs [&_button]:text-zinc-600 [&_button:hover]:bg-zinc-50 [&_button[aria-pressed=true]]:border-zinc-900 [&_button[aria-pressed=true]]:bg-zinc-900 [&_button[aria-pressed=true]]:text-white'
              role='group'
              aria-label='Filter by framework'
            >
              {[
                ['', 'All'],
                ['react', 'React'],
                ['vanilla', 'HTML'],
              ].map(([value, label]) => (
                <button key={value} aria-pressed={framework === value} onClick={() => setFramework(value)}>
                  {label}
                </button>
              ))}
            </div>
            <div
              aria-live='polite'
              className='scrollbar-none [&::-webkit-scrollbar]:hidden flex min-h-0 max-h-80 flex-col gap-1 overflow-y-auto overscroll-contain px-2 pb-4 min-[800px]:max-h-none min-[800px]:flex-1'
            >
              {visible.map(({ result }) => {
                const checked = currentId === result.runId;
                const suffix = result.runId.split('-').at(-1);
                const label = suffix ? `${result.taskId}__${suffix}` : result.taskId;
                return (
                  <button
                    data-testid='run-history-entry'
                    type='button'
                    className={`flex w-full items-start gap-2 rounded-md px-2 py-2 text-left text-xs ${checked ? 'bg-zinc-100' : 'hover:bg-zinc-50'}`}
                    key={result.runId}
                    onClick={() => navigate(`/workbench/runs/${encodeURIComponent(result.runId)}`)}
                    aria-current={checked ? 'page' : undefined}
                  >
                    <span
                      className={`mt-1.5 size-1.5 shrink-0 rounded-full ${result.status === 'rendered' ? 'bg-emerald-600' : result.status === 'pending' ? 'bg-amber-600' : 'bg-red-600'}`}
                    />
                    <span className='min-w-0'>
                      <span className='sr-only'>{result.status}</span>
                      <span className='block font-medium break-all'>{label}</span>
                      {(result.model || result.backend) && (
                        <span className='flex flex-wrap items-baseline gap-x-2 gap-y-0.5 pt-1'>
                          {result.model && (
                            <span className={`font-medium break-all ${getModelColorClass(result.model)}`}>
                              {result.model}
                            </span>
                          )}
                          {result.backend && (
                            <span className={`shrink-0 ${getBackendColorClass(result.backend)}`}>
                              {result.backend}
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
              {!visible.length && (
                <p className='px-2 py-2 text-xs text-zinc-500'>
                  {loading ? 'Loading…' : 'No matching runs.'}
                </p>
              )}
            </div>
          </>
        )}
      </aside>
      <main className='min-h-0 min-w-0 flex-1 min-[800px]:overflow-y-auto'>
        <div className='relative flow-root'>
          <div className='max-[800px]:hidden'>{navigation}</div>
          <div className='mx-auto flex w-full max-w-[1660px] flex-col gap-4 px-6 pt-10 pb-6 max-[800px]:p-3'>
            <nav
              className='flex items-center gap-1 border-b border-zinc-200'
              role='tablist'
              aria-label='Workbench views'
            >
              <button
                role='tab'
                aria-selected={!currentId}
                className='border-b-2 border-transparent px-3 py-2 text-sm text-zinc-500 aria-selected:border-zinc-900 aria-selected:font-medium aria-selected:text-zinc-900'
                onClick={() => navigate('/workbench')}
              >
                Generate
              </button>
              {currentId && (
                <button
                  role='tab'
                  aria-selected='true'
                  className='max-w-64 truncate border-b-2 border-zinc-900 px-3 py-2 text-sm font-medium text-zinc-900'
                  onClick={() => navigate(`/workbench/runs/${encodeURIComponent(currentId)}`)}
                  title={current ? `${current.result.taskId} · ${currentId}` : currentId}
                >
                  {current?.result.taskId ?? 'Run details'}
                </button>
              )}
            </nav>
            {error && (
              <p
                className='my-2 rounded-md bg-red-50 p-3 text-[.8125rem] text-red-700 [overflow-wrap:anywhere]'
                role='alert'
              >
                {error}
              </p>
            )}
            {current ? (
              <>
                <RunDetail key={current.result.runId} entry={current} traceUrl={catalog?.traceUrl ?? null} />
              </>
            ) : params?.id ? (
              <section className='rounded-xl border border-zinc-200 bg-white p-5 py-12 text-center text-zinc-500'>
                {loading ? 'Loading run records…' : 'Run not found.'}
              </section>
            ) : (
              <>
                <LaunchForms
                  catalog={catalog}
                  busy={busy}
                  runs={runs}
                  batches={batches}
                  onRun={(id) => {
                    setStatus((previous) => ({ ...previous, activeRunId: id }));
                    void refresh().catch(() => {});
                  }}
                  onBatch={submitBatch}
                />
              </>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
