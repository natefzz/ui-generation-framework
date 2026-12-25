#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunController } from './services/controller.ts';
import { createPreviewService } from './services/preview.ts';
import { fileExists, listRuns, readRun, safeRunId } from './services/runs.ts';
import { handleApiRequest } from './routes/api.ts';
import { sendFile, sendJson, notFound } from './http.ts';
import { ROOT, VIEWER_DIST } from './paths.ts';

export { createRunController } from './services/controller.ts';
export { readEventPage } from './services/runs.ts';

export function createApp(runs = createRunController(), dist = VIEWER_DIST) {
  const previews = createPreviewService(join(runs.root, '.runs'));
  return {
    close: () => previews.close(),
    async handleRequest(request: IncomingMessage, response: ServerResponse) {
      try {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
          await handleApiRequest(request, response, runs, previews);
          return;
        }
        if (!['GET', 'HEAD'].includes(request.method ?? '')) {
          response.writeHead(405).end();
          return;
        }
        let pathname: string;
        try {
          pathname = decodeURIComponent(url.pathname);
        } catch {
          response.writeHead(400).end();
          return;
        }
        const target = resolve(dist, '.' + pathname);
        const rel = relative(dist, target);
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          notFound(response);
          return;
        }
        if (await sendFile(request, response, target)) return;
        if (extname(pathname)) {
          notFound(response);
          return;
        }
        if (await sendFile(request, response, join(dist, 'index.html'))) return;
        sendJson(response, 503, {
          error:
            'Viewer has not been built. Run bun install --cwd web --frozen-lockfile and bun run --cwd web build first. The API remains available independently.',
        });
      } catch (error) {
        if (!response.headersSent)
          sendJson(response, 500, {
            error: 'Unable to process the request. Check the local service and artifacts.',
          });
        else response.destroy(error instanceof Error ? error : undefined);
      }
    },
  };
}

const apps = new WeakMap<ReturnType<typeof createRunController>, ReturnType<typeof createApp>>();
const defaultController = createRunController();
export function handleRequest(request: IncomingMessage, response: ServerResponse, runs = defaultController) {
  let app = apps.get(runs);
  if (!app) {
    app = createApp(runs);
    apps.set(runs, app);
  }
  return app.handleRequest(request, response);
}

export function createWorkbenchServer(runs = createRunController(), dist = VIEWER_DIST) {
  const app = createApp(runs, dist);
  const server = createServer((req, res) => {
    void app.handleRequest(req, res);
  });
  server.once('close', app.close);
  return server;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'preview') {
    if (args.length && (args.length !== 2 || args[0] !== '--run-id' || !safeRunId(args[1])))
      throw new Error('Usage: bun run preview [--run-id <run-id>]');
    const candidates = args[1] ? [await readRun(args[1])] : await listRuns();
    const selected = candidates.find((run) => run?.result.status === 'rendered' && run.canPreview);
    if (!selected) throw new Error('No successful result is available for preview');
    const previews = createPreviewService(join(ROOT, '.runs'));
    console.log(
      `Preview URL: ${await previews.startSite(join(ROOT, '.runs', selected.result.runId, 'workspace/dist'), 4173)}`,
    );
    const close = () => {
      previews.close();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    return;
  }
  if (command || args.length) throw new Error('Usage: bun run api; or bun run preview [--run-id <run-id>]');
  const port = Number(process.env.VIEWER_PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('VIEWER_PORT must be a valid port number');
  const server = createWorkbenchServer();
  await new Promise<void>((ready, reject) => server.listen(port, 'localhost', ready).once('error', reject));
  console.log(`UI Generation Framework: http://localhost:${port}/`);
  if (!(await fileExists(join(VIEWER_DIST, 'index.html'))))
    console.log('API is running. Start the Viewer with bun run dev in the web/ directory.');
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
