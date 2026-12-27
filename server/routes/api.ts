import { agentEventFromRecord } from '../../src/core/eventRecords.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ApiError, type createRunController } from '../services/controller.ts';
import { fileExists, listRuns, readRun, readEventPage } from '../services/runs.ts';
import type { createPreviewService } from '../services/preview.ts';
import { readBody, sendJson, sendFile, notFound } from '../http.ts';

export async function handleApiRequest(
  request: IncomingMessage,
  response: ServerResponse,
  runs: ReturnType<typeof createRunController>,
  previews: ReturnType<typeof createPreviewService>,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname === '/api/batches' && request.method === 'POST') {
    try {
      sendJson(response, 202, await runs.startBatch(await readBody(request)));
    } catch (error) {
      sendJson(response, error instanceof ApiError ? error.statusCode : 500, {
        error: (error as Error).message,
      });
    }
    return;
  }
  if (url.pathname === '/api/dev/simulate' && request.method === 'POST') {
    try {
      sendJson(response, 202, await runs.simulate(await readBody(request)));
    } catch (error) {
      sendJson(response, error instanceof ApiError ? error.statusCode : 500, {
        error: (error as Error).message,
      });
    }
    return;
  }
  const stop = /^\/api\/batches\/([a-z0-9._-]+)\/stop$/i.exec(url.pathname);
  if (stop && request.method === 'POST') {
    try {
      await readBody(request);
      sendJson(response, 202, runs.stopBatch(stop[1]));
    } catch (error) {
      sendJson(response, error instanceof ApiError ? error.statusCode : 500, {
        error: (error as Error).message,
      });
    }
    return;
  }
  if (url.pathname === '/api/runs' && request.method === 'POST') {
    try {
      sendJson(response, 202, await runs.start(await readBody(request)));
    } catch (error) {
      sendJson(response, error instanceof ApiError ? error.statusCode : 500, {
        error:
          error instanceof ApiError
            ? error.message
            : 'Unable to start the run, Check task and model configuration.',
      });
    }
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405).end();
    return;
  }
  const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
  if (pathname === '/api/status') {
    sendJson(response, 200, { activeRunId: runs.activeRunId, activeBatchId: runs.activeBatchId });
    return;
  }
  if (pathname === '/api/options') {
    sendJson(response, 200, await runs.catalog(url.searchParams.get('refresh') === '1'));
    return;
  }
  if (pathname === '/api/batches') {
    sendJson(response, 200, await runs.batches());
    return;
  }
  if (pathname === '/api/runs') {
    sendJson(response, 200, await listRuns(runs.root));
    return;
  }
  const match =
    /^\/api\/runs\/([^/]+)(?:\/(preview|preview-image|activity|agent-activity|build-log|install-log|preview-log|agent-events|agent-log|events|manifest|capture))?$/.exec(
      pathname,
    );
  if (match) {
    const runId = decodeURIComponent(match[1]);
    const run = await readRun(runId, runs.root);
    if (!run) {
      notFound(response);
      return;
    }
    if (!match[2]) {
      sendJson(response, 200, run);
      return;
    }
    if (match[2] === 'activity' || match[2] === 'agent-activity') {
      try {
        const directory = join(runs.root, '.runs', runId);
        const agent = match[2] === 'agent-activity';
        const events = join(directory, 'events.jsonl');
        const agentEvents = join(directory, 'agent-events.jsonl');
        const hasAgentLog = await fileExists(agentEvents);
        const path = agent
          ? hasAgentLog
            ? agentEvents
            : events
          : (await fileExists(events))
            ? events
            : agentEvents;
        const page = await readEventPage(path, Number(url.searchParams.get('cursor') ?? 0));
        sendJson(
          response,
          200,
          agent && !hasAgentLog
            ? { ...page, events: page.events.flatMap((record) => agentEventFromRecord(record) ?? []) }
            : page,
        );
      } catch (error) {
        sendJson(response, error instanceof ApiError ? error.statusCode : 500, {
          error: 'Unable to read execution events',
        });
      }
      return;
    }
    if (match[2] === 'events' || match[2] === 'manifest') {
      if (
        !(await sendFile(
          request,
          response,
          join(runs.root, '.runs', runId, match[2] === 'events' ? 'events.jsonl' : 'manifest.json'),
        ))
      )
        notFound(response);
      return;
    }
    if (match[2] === 'agent-events' || match[2]?.endsWith('-log')) {
      const filename = match[2] === 'agent-events' ? 'agent-events.jsonl' : `${match[2].slice(0, -4)}.log`;
      if (!(await sendFile(request, response, join(runs.root, '.runs', runId, filename)))) notFound(response);
      return;
    }
    if (match[2] === 'capture') {
      const capture = run.result.captures?.find(
        (item) =>
          item.route === url.searchParams.get('path') && item.viewport === url.searchParams.get('viewport'),
      );
      if (!capture?.screenshot || !/^[a-zA-Z0-9._-]+\.png$/.test(capture.screenshot)) {
        notFound(response);
        return;
      }
      if (!(await sendFile(request, response, join(runs.root, '.runs', runId, capture.screenshot))))
        notFound(response);
      return;
    }
    if (match[2] === 'preview-image' || match[2] === 'preview') {
      await previews.handle(request, response, runId, match[2]);
      return;
    }
  }
  notFound(response);
}
