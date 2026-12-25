import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDependencies, parseFiles, writeWorkspace } from '../../src/validation/output.ts';

test('Accepts multiple-file responses and preserves content', () => {
  const files = parseFiles(
    '### FILE: index.html\n```html\n<h1>Hello</h1>\n```\n\n### FILE: about/index.html\n```html\n<h1>About</h1>\n```',
    'vanilla',
  );
  assert.equal(files.get('index.html'), '<h1>Hello</h1>\n');
  assert.equal(files.size, 2);
});

test('Rejects missing, duplicate and out-of-scope paths', () => {
  assert.throws(
    () => parseFiles('### FILE: src/Other.jsx\n```jsx\nexport default function Other() {}\n```', 'react'),
    /Missing required file/,
  );
  assert.throws(
    () => parseFiles('### FILE: ../index.html\n```html\n<h1>x</h1>\n```', 'vanilla'),
    /File path not allowed/,
  );
  assert.throws(
    () =>
      parseFiles('### FILE: index.html\n```html\nA\n```\n### FILE: index.html\n```html\nB\n```', 'vanilla'),
    /Duplicate file/,
  );
  assert.throws(
    () =>
      parseFiles(
        '### FILE: src/App.jsx\n```jsx\nexport default function App() {}\n```\n### FILE: src/main.jsx\n```jsx\n// override\n```',
        'react',
      ),
    /File path not allowed/,
  );
});

test('Allows additional dependencies, but cannot override core framework versions', () => {
  const files = new Map([['benchmark.dependencies.json', '{"lucide-react":"^0.500.0"}']]);
  assert.deepEqual(parseDependencies(files), { 'lucide-react': '^0.500.0' });
  files.set('benchmark.dependencies.json', '{"react":"*"}');
  assert.throws(() => parseDependencies(files), /Core framework dependencies are pinned/);
});

test('Both frameworks can write offline responses into templates, preserves fixed files and dependency declarations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ui-output-'));
  try {
    for (const framework of ['vanilla', 'react']) {
      const response = await readFile(
        new URL(`../../examples/${framework}.response.txt`, import.meta.url),
        'utf8',
      );
      const files = parseFiles(response, framework);
      files.set('benchmark.dependencies.json', '{"lucide-react":"^0.500.0"}');
      const workspace = join(root, framework);
      await writeWorkspace(workspace, framework, files);
      for (const [path, content] of files) {
        if (path !== 'benchmark.dependencies.json')
          assert.equal(await readFile(join(workspace, path), 'utf8'), content);
      }
      for (const path of [
        'package.json',
        'vite.config.mjs',
        ...(framework === 'react' ? ['index.html', 'src/main.jsx'] : []),
      ]) {
        assert.equal(
          await readFile(join(workspace, path), 'utf8'),
          await readFile(new URL(`../../templates/${framework}/${path}`, import.meta.url), 'utf8'),
        );
      }
      await assert.rejects(readFile(join(workspace, 'benchmark.dependencies.json')), { code: 'ENOENT' });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
