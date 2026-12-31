import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFixtureResult } from '../scripts/fixture-result.ts';

test('fixture results preserve the complete dist and inline preview dependencies', async () => {
  const dist = await mkdtemp(join(tmpdir(), 'fixture-result-'));
  const files = {
    'index.html':
      '<html><head><link rel="stylesheet" href="/assets/main.css"></head><body><main></main><script type="module" src="/assets/main.js"></script></body></html>',
    'assets/main.js':
      "import { title } from './chunk.js'; document.querySelector('main').textContent = title;",
    'assets/chunk.js': "export const title = 'Bundled sample';",
    'assets/main.css': 'main { background-image: url(./cover.svg); }',
    'assets/cover.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    'assets/unused.bin': Buffer.from([0, 128, 255]),
  };
  try {
    await mkdir(join(dist, 'assets'));
    await Promise.all(Object.entries(files).map(([name, body]) => writeFile(join(dist, name), body)));
    const result = await createFixtureResult(dist);
    assert.deepEqual(
      result.files,
      Object.fromEntries(
        Object.entries(files).map(([name, body]) => [name, Buffer.from(body).toString('base64')]),
      ),
    );
    assert.match(result.previewHtml, /Bundled sample/);
    assert.match(result.previewHtml, /data:image\/svg\+xml/);
    assert.match(result.previewHtml, /Content-Security-Policy/);
    assert.doesNotMatch(result.previewHtml, /(?:src|href)="\/assets\//);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});
