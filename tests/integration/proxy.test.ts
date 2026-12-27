import type { AddressInfo } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWorkbenchServer, createRunController } from '../../server/index.ts';

test(
  'Vite dev and preview proxy same-origin writes and reject a foreign origin',
  { skip: process.env.BENCH_UI_TESTS !== '1', timeout: 30000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bench-proxy-'));
    await mkdir(join(root, 'tasks'));
    await writeFile(join(root, 'tasks/a.json'), JSON.stringify({ id: 'a', spec: 'a page' }));
    const controller = createRunController(root, {
      loadModels: async () => [
        {
          id: 'test',
          provider: 'test',
          settings: { model: 'test', url: 'http://example.invalid/chat/completions', timeoutMs: 1000 },
        },
      ],
      checkAgent: async () => 'ready',
      execute: async (options) =>
        JSON.parse(await readFile(join(root, '.runs', options.runId!, 'result.json'), 'utf8')),
    });
    const backend = createWorkbenchServer(controller);
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const previous = process.env.BENCH_API_URL;
    process.env.BENCH_API_URL = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    const viewer = fileURLToPath(new URL('../../web/', import.meta.url));
    const require = createRequire(join(viewer, 'package.json'));
    const vite = await import(pathToFileURL(require.resolve('vite')).href);
    const config = {
      root: viewer,
      configFile: join(viewer, 'vite.config.ts'),
      cacheDir: join(root, 'vite-cache'),
    };
    const frontends = [];
    try {
      const dev = await vite.createServer({ ...config, server: { host: '127.0.0.1', port: 0 } });
      await dev.listen();
      frontends.push(dev);
      const built = await vite.preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
      frontends.push(built);
      for (const [index, frontend] of frontends.entries()) {
        const base = `http://127.0.0.1:${(frontend.httpServer!.address() as AddressInfo).port}`;
        assert.equal((await fetch(base + '/')).status, 200);
        if (index === 0) assert.equal((await fetch(base + '/src/main.tsx')).status, 200);
        const body = {
          requestId: `proxy-request-0000${index}`,
          task: 'tasks/a.json',
          modelId: 'test',
          framework: 'react',
          backend: 'direct',
        };
        const response = await fetch(base + '/api/runs', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: base },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 202, await response.clone().text());
        assert.equal(typeof (await response.json()).runId, 'string');
        const denied = await fetch(base + '/api/runs', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://example.com' },
          body: JSON.stringify(body),
        });
        assert.equal(denied.status, 403);
      }
    } finally {
      for (const frontend of frontends) {
        if ('close' in frontend) await frontend.close();
        else await new Promise((resolve) => frontend.httpServer.close(resolve));
      }
      await new Promise((resolve) => backend.close(resolve));
      if (previous === undefined) delete process.env.BENCH_API_URL;
      else process.env.BENCH_API_URL = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
);
