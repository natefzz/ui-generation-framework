import { useEffect, useState } from 'react';
import type { RunTrace } from '../lib/toSpans';
import type { Capture } from '../api/types';
import type { FixtureResultLoader } from '../lib/fixtureResult';

type Preview =
  | { kind: 'live'; url: string }
  | { kind: 'image'; url: string }
  | { kind: 'fixture'; html: string }
  | { kind: 'unavailable' | 'error'; message: string };

function previewRunId(trace: RunTrace) {
  const id =
    trace.meta?.runId ??
    trace.source?.match(/(?:^|[/\\])(?:\.runs|logs)[/\\]([^/\\]+)[/\\](?:agent-)?events\.jsonl$/)?.[1];
  return id && /^[a-z0-9][a-z0-9._-]*$/i.test(id) ? id : undefined;
}

async function loadPreview(runId: string, signal: AbortSignal): Promise<Preview> {
  const path = `/api/runs/${encodeURIComponent(runId)}`;
  const response = await fetch(`${path}/preview`, { signal });
  if (response.status === 404) {
    return {
      kind: 'unavailable',
      message: 'The original run is unavailable. Its files may be missing from .runs.',
    };
  }
  if (response.status === 409) {
    const result = await response.json();
    return result.hasScreenshot
      ? { kind: 'image', url: `${path}/preview-image` }
      : { kind: 'unavailable', message: 'This run has no built preview or screenshot.' };
  }
  if (!response.ok) throw new Error('Preview request failed');
  const result = await response.json();
  if (typeof result.url !== 'string') throw new Error('Missing preview URL');
  const url = new URL(result.url);
  // Generated code runs on its own local origin, separate from the viewer.
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    !url.port ||
    url.origin === window.location.origin ||
    url.username ||
    url.password
  ) {
    throw new Error('Invalid preview URL');
  }
  return { kind: 'live', url: url.href };
}

export function PreviewStatus({
  message,
  onRetry,
  compact = false,
}: {
  message: string;
  onRetry?: () => void;
  compact?: boolean;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center gap-3 rounded-xl border border-zinc-200 bg-white p-6 text-center text-sm text-zinc-500 ${compact ? 'min-h-24' : 'min-h-80'}`}
    >
      <p role='status'>{message}</p>
      {onRetry && (
        <button
          type='button'
          onClick={onRetry}
          className='cursor-pointer rounded-md border border-zinc-200 px-3 py-1.5 text-zinc-700 hover:bg-zinc-50'
        >
          Retry
        </button>
      )}
    </div>
  );
}

export function ResultPreview({
  trace,
  active,
  routes,
  captures,
  fixtureResult,
}: {
  trace: RunTrace;
  active: boolean;
  routes?: string[];
  captures?: Capture[];
  fixtureResult?: FixtureResultLoader | null;
}) {
  const runId = fixtureResult === undefined ? previewRunId(trace) : undefined;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [route, setRoute] = useState('/');
  const [viewport, setViewport] = useState('desktop');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!active || preview !== null) return;
    const controller = new AbortController();
    const { signal } = controller;
    const result = fixtureResult
      ? fixtureResult().then<Preview>(({ previewHtml }) => ({ kind: 'fixture', html: previewHtml }))
      : runId && loadPreview(runId, signal);
    if (!result) return;
    void result
      .then((result) => {
        if (!signal.aborted) setPreview(result);
      })
      .catch(() => {
        if (!signal.aborted) {
          setPreview({
            kind: 'error',
            message: fixtureResult
              ? 'Could not load the bundled result.'
              : 'Could not load the local preview. Open Agent Viewer through its local server and try again.',
          });
        }
      });
    return () => controller.abort();
  }, [active, fixtureResult, runId, preview]);

  if (fixtureResult === null) return <PreviewStatus message='This fixture has no bundled result.' />;

  if (preview?.kind === 'live' || preview?.kind === 'image' || preview?.kind === 'fixture') {
    const availableRoutes = [
      ...new Set(['/', ...(routes ?? []), ...(captures ?? []).map((capture) => capture.route)]),
    ];
    const liveTarget = preview.kind === 'live' ? new URL(preview.url) : null;
    // Keep discovered paths on the generated site's isolated origin.
    if (liveTarget) {
      const parsed = new URL(route, liveTarget);
      liveTarget.pathname = parsed.pathname;
      liveTarget.search = parsed.search;
      liveTarget.hash = parsed.hash;
    }
    const screenshot = captures?.find(
      (capture) => capture.route === route && capture.viewport === viewport && capture.screenshot,
    );
    const imageUrl =
      preview.kind !== 'image'
        ? null
        : screenshot && runId
          ? `/api/runs/${encodeURIComponent(runId)}/capture?path=${encodeURIComponent(route)}&viewport=${viewport}`
          : route === '/' && viewport === 'desktop'
            ? preview.url
            : null;
    const target = liveTarget?.href ?? imageUrl;
    return (
      <div className='overflow-hidden rounded-xl border border-zinc-200 bg-white'>
        <div className='flex flex-wrap items-center gap-6 border-b border-zinc-200 px-3 py-2 text-xs text-zinc-600'>
          <span>{preview.kind === 'image' ? 'Screenshot' : 'Live preview'}</span>
          <label className='flex items-center gap-1.5 text-xs text-zinc-600'>
            Page{' '}
            <select
              className='min-w-0 max-w-full rounded-md border border-zinc-300 cursor-pointer bg-white px-2 py-0.5 text-[.8125rem] text-zinc-900'
              aria-label='Select page'
              value={route}
              onChange={(event) => setRoute(event.target.value)}
            >
              {availableRoutes.map((path) => (
                <option key={path}>{path}</option>
              ))}
            </select>
          </label>
          <div role='group' aria-label='Preview viewport'>
            {['desktop', 'mobile'].map((size) => (
              <button
                key={size}
                type='button'
                aria-pressed={viewport === size}
                onClick={() => setViewport(size)}
                className='rounded px-2 py-1 aria-pressed:bg-zinc-100 cursor-pointer'
              >
                {size}
              </button>
            ))}
          </div>
          <button
            type='button'
            onClick={() => setReload((value) => value + 1)}
            className='rounded px-2 py-1 hover:bg-zinc-100 cursor-pointer'
          >
            Reload
          </button>
          {target && (
            <a
              href={target}
              target='_blank'
              rel='noopener noreferrer'
              className='rounded px-2 py-1 font-medium hover:bg-zinc-100'
            >
              Open in new tab ↗
            </a>
          )}
        </div>
        <div className='overflow-auto bg-white'>
          <div className={`mx-auto w-full bg-white ${viewport === 'mobile' ? 'max-w-[390px]' : ''}`}>
            {preview.kind !== 'image' ? (
              <iframe
                key={`${route}:${viewport}:${reload}`}
                title='Generated result preview'
                src={liveTarget?.href}
                srcDoc={preview.kind === 'fixture' ? preview.html : undefined}
                sandbox={
                  preview.kind === 'fixture' ? 'allow-scripts' : 'allow-scripts allow-same-origin allow-forms'
                }
                className='block w-full bg-white'
                height={viewport === 'mobile' ? 844 : 900}
              />
            ) : imageUrl ? (
              <img
                key={reload}
                src={imageUrl}
                alt={`${viewport} screenshot of ${route}`}
                className='block h-auto w-full'
              />
            ) : (
              <PreviewStatus message='No screenshot is available for this page and viewport.' />
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <PreviewStatus
      message={
        preview?.message ??
        (!runId && !fixtureResult ? 'This log does not reference a run.' : 'Loading result preview…')
      }
      onRetry={preview !== null ? () => setPreview(null) : undefined}
    />
  );
}
