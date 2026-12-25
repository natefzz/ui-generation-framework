import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { PREVIEW_SIZE_PATH, PREVIEW_SIZE_SCRIPT } from './previewSize.ts';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function localPath(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function within(root: string, path: string): Promise<string | null> {
  const candidate = resolve(root, path);
  if (!inside(root, candidate)) return null;
  const actual = await localPath(candidate);
  return actual && inside(root, actual) ? actual : null;
}

async function asset(root: string, path: string) {
  const file = await within(root, path);
  if (!file) return null;
  const info = await stat(file);
  if (!info.isFile()) return null;
  return {
    file,
    size: info.size,
    contentType: CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
  };
}

async function sendAsset(
  req: IncomingMessage,
  res: ServerResponse,
  file: NonNullable<Awaited<ReturnType<typeof asset>>>,
) {
  res.writeHead(200, {
    'content-type': file.contentType,
    'content-length': file.size,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(file.file), res);
}

function sendTextAsset(req: IncomingMessage, res: ServerResponse, body: string, contentType: string) {
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function json(res: ServerResponse, status: number, data: object) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function fail(res: ServerResponse, error: unknown) {
  if (!res.headersSent) json(res, 500, { error: 'Could not serve the local preview.' });
  else res.destroy(error instanceof Error ? error : undefined);
}

async function serveSite(req: IncomingMessage, res: ServerResponse, dist: string) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  let path: string;
  try {
    path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname).replace(/^\/+/, '');
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (path === PREVIEW_SIZE_PATH) {
    sendTextAsset(req, res, PREVIEW_SIZE_SCRIPT, CONTENT_TYPES['.js']);
    return;
  }
  let file = await asset(dist, path);
  if (!file && !extname(path)) {
    file = (await asset(dist, `${path ? `${path}/` : ''}index.html`)) ?? (await asset(dist, 'index.html'));
  }
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  if (file.contentType === CONTENT_TYPES['.html']) {
    const html = await readFile(file.file, 'utf8');
    const script = `<script src="/${PREVIEW_SIZE_PATH}" defer></script>`;
    const ending = [...html.matchAll(/<\/body\s*>/gi)].at(-1);
    const index = ending?.index ?? html.length;
    sendTextAsset(req, res, `${html.slice(0, index)}${script}${html.slice(index)}`, file.contentType);
    return;
  }
  await sendAsset(req, res, file);
}

export function createPreviewService(runsDir: string) {
  const sites = new Map<string, Promise<string>>();
  const servers = new Set<Server>();
  let closing = false;

  function startSite(dist: string, port = 0) {
    const existing = sites.get(dist);
    if (existing) return existing;
    const startup = new Promise<string>((done, reject) => {
      if (closing) {
        reject(new Error('Preview service is closing'));
        return;
      }
      const server = createServer(
        (req, res) => void serveSite(req, res, dist).catch((error: unknown) => fail(res, error)),
      );
      server.once('error', reject);
      server.listen(port, 'localhost', () => {
        const address = server.address();
        if (closing || !address || typeof address === 'string') {
          server.close();
          reject(new Error('Could not start the preview server'));
          return;
        }
        servers.add(server);
        done(`http://localhost:${address.port}/`);
      });
    }).catch((error: unknown) => {
      sites.delete(dist);
      throw error;
    });
    sites.set(dist, startup);
    return startup;
  }

  function close() {
    closing = true;
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    servers.clear();
    sites.clear();
  }

  async function preview(req: IncomingMessage, res: ServerResponse, runId: string, type: string) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    const root = await localPath(runsDir);
    const run = root && (await within(root, runId));
    if (!run || !(await asset(run, 'result.json'))) {
      json(res, 404, { error: 'Run not found' });
      return;
    }
    if (type === 'preview-image') {
      const screenshot = await asset(run, 'home-desktop.png');
      if (screenshot) await sendAsset(req, res, screenshot);
      else res.writeHead(404).end();
      return;
    }
    const dist = await within(run, 'workspace/dist');
    if (!dist || !(await asset(dist, 'index.html'))) {
      json(res, 409, { hasScreenshot: Boolean(await asset(run, 'home-desktop.png')) });
      return;
    }
    json(res, 200, { url: await startSite(dist) });
  }

  return {
    close,
    startSite,
    async handle(req: IncomingMessage, res: ServerResponse, runId: string, type: string) {
      await preview(req, res, runId, type);
    },
  };
}
