import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { build, type Loader, type Plugin } from 'esbuild';
import type { FixtureResult } from '../src/lib/fixtureResult';

const ASSET_ORIGIN = 'https://fixture.invalid';
const PREVIEW_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const LOADERS: Record<string, Loader> = { '.js': 'js', '.mjs': 'js', '.css': 'css', '.json': 'json' };
const MEDIA_TYPES: Record<string, string> = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
};

function localAsset(url: string, importer = 'index.html'): string | null {
  const base = new URL(`/${importer}`, ASSET_ORIGIN);
  const resolved = new URL(url, base);
  return resolved.origin === ASSET_ORIGIN ? decodeURIComponent(resolved.pathname.slice(1)) : null;
}

async function readDist(directory: string, files = new Map<string, Buffer>(), prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const name = `${prefix}${entry.name}`;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await readDist(path, files, `${name}/`);
    else if (entry.isFile()) files.set(name, await readFile(path));
    else throw new Error(`Fixture dist contains a non-regular file: ${name}`);
  }
  return files;
}

function attribute(tag: string, name: string) {
  return new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
}

function value(match: RegExpExecArray | null) {
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

export async function createFixtureResult(dist: string): Promise<FixtureResult> {
  const files = await readDist(dist);
  const index = files.get('index.html');
  if (!index) throw new Error(`Fixture dist is missing index.html: ${dist}`);

  // Resolve imports from the packaged files only. The preview never reaches back into the run directory.
  const fixtureAssets: Plugin = {
    name: 'fixture-assets',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
        if (path.startsWith('#')) return { path, external: true };
        const local = localAsset(path, importer || 'index.html');
        if (local === null) return { path, external: true };
        if (!files.has(local)) return { errors: [{ text: `Missing fixture asset: ${local}` }] };
        return { path: local, namespace: 'fixture' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
        contents: files.get(path),
        loader: LOADERS[extname(path).toLowerCase()] ?? 'dataurl',
      }));
    },
  };

  async function inlineEntry(path: string) {
    const { outputFiles } = await build({
      entryPoints: [`/${path}`],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      outdir: 'preview',
      write: false,
      logLevel: 'silent',
      plugins: [fixtureAssets],
    });
    return outputFiles
      .map((file) =>
        extname(file.path) === '.css'
          ? `<style>${file.text.replace(/<\/style/gi, '<\\/style')}</style>`
          : `<script type="module">${file.text.replace(/<\/script/gi, '<\\/script')}</script>`,
      )
      .join('\n');
  }

  async function inlineTag(tag: string) {
    const link = /^<link\b/i.test(tag);
    const rel = link ? value(attribute(tag, 'rel'))?.toLowerCase() : undefined;
    if (rel === 'modulepreload') return '';
    const name = link ? 'href' : attribute(tag, 'src') ? 'src' : 'poster';
    const ref = attribute(tag, name);
    const url = value(ref);
    if (!ref || !url) return tag;
    const path = localAsset(url);
    if (path === null) return tag;
    if (rel === 'stylesheet' || /^<script\b/i.test(tag)) return inlineEntry(path);
    const file = files.get(path);
    const mime = MEDIA_TYPES[extname(path).toLowerCase()];
    return file && mime
      ? tag.replace(ref[0], ` ${name}="data:${mime};base64,${file.toString('base64')}"`)
      : tag;
  }

  const html = index.toString('utf8');
  const tags = /<script\b[^>]*\bsrc\s*=[^>]*>\s*<\/script\s*>|<(?:link|img|source|video|audio)\b[^>]*>/gi;
  const replacements = await Promise.all([...html.matchAll(tags)].map(([tag]) => inlineTag(tag)));
  let next = 0;
  const inlined = html.replace(tags, () => replacements[next++]!);
  const policy = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_POLICY}">`;
  const previewHtml = /<head\b[^>]*>/i.test(inlined)
    ? inlined.replace(/<head\b[^>]*>/i, (head) => `${head}\n${policy}`)
    : inlined.replace(/^(\s*<!doctype[^>]*>)?/i, (doctype) => `${doctype}\n${policy}`);

  return {
    files: Object.fromEntries([...files].map(([path, file]) => [path, file.toString('base64')])),
    previewHtml,
  };
}

export async function writeFixtureResult(path: string, result: FixtureResult) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(result) + '\n');
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
