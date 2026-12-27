import type { AddressInfo } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorkbenchServer, createRunController } from '../../server/index.ts';

test('React deep links, raw event pages and isolated previews use the selected backend root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-server-'));
  const dist = join(root, 'viewer-dist');
  const run = join(root, '.runs', 'test-run');
  await mkdir(join(run, 'workspace/dist'), { recursive: true });
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(dist, 'index.html'), '<html><div id="root">React entry</div></html>');
  await writeFile(join(dist, 'assets/app.css'), 'body{color:black}');
  await writeFile(join(run, 'prompt.json'), JSON.stringify({ task: { spec: 'a page' } }));
  await writeFile(
    join(run, 'result.json'),
    JSON.stringify({
      runId: 'test-run',
      status: 'rendered',
      captures: [{ route: '/second', viewport: 'mobile', screenshot: 'second-mobile.png' }],
    }),
  );
  await writeFile(join(run, 'workspace/dist/index.html'), '<html><body>generated page</body></html>');
  await writeFile(join(run, 'second-mobile.png'), 'fixture-image');
  const common = { type: 'generation.started', data: { backend: 'direct' } };
  const agent = { eventType: 'AgentIterationEvent', event: { iterationNumber: 1 } };
  await writeFile(join(run, 'events.jsonl'), JSON.stringify(common) + '\n');
  await writeFile(join(run, 'agent-events.jsonl'), JSON.stringify(agent) + '\n');
  const server = createWorkbenchServer(createRunController(root), dist);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let previewUrl;
  try {
    for (const path of [
      '/',
      '/workbench',
      '/workbench/runs/test-run',
      '/runs/test-run',
      '/guide',
      '/samples',
    ]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /React entry/);
    }
    assert.match((await fetch(base + '/assets/app.css')).headers.get('content-type')!, /css/);
    assert.equal((await fetch(base + '/assets/missing.js')).status, 404);
    assert.equal((await fetch(base + '/api/missing')).status, 404);
    assert.deepEqual(await (await fetch(base + '/api/status')).json(), {
      activeRunId: null,
      activeBatchId: null,
    });
    assert.deepEqual((await (await fetch(base + '/api/runs/test-run/activity')).json()).events, [common]);
    assert.deepEqual((await (await fetch(base + '/api/runs/test-run/agent-activity')).json()).events, [
      agent,
    ]);
    const screenshot = await fetch(base + '/api/runs/test-run/capture?path=%2Fsecond&viewport=mobile');
    assert.equal(screenshot.status, 200);
    assert.equal(await screenshot.text(), 'fixture-image');
    assert.equal(
      (await fetch(base + '/api/runs/test-run/capture?path=..%2F.env&viewport=mobile')).status,
      404,
    );
    previewUrl = (await (await fetch(base + '/api/runs/test-run/preview')).json()).url;
    assert.notEqual(new URL(previewUrl).origin, base);
    const html = await (await fetch(previewUrl)).text();
    assert.match(html, /generated page/);
    assert.match(html, /script/);
    assert.match(await (await fetch(new URL('/second', previewUrl))).text(), /generated page/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
  await assert.rejects(fetch(previewUrl), 'Closing the API must close generated-site preview servers');
});

test('API remains available when the independently built frontend is absent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-api-only-'));
  const server = createWorkbenchServer(createRunController(root), join(root, 'no-dist'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.deepEqual(await (await fetch(base + '/api/runs')).json(), []);
    assert.equal((await fetch(base + '/')).status, 503);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
