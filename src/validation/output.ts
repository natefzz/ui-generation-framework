import { cp, mkdir, writeFile, readdir, readFile, lstat } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FRAMEWORKS, isFramework } from '../core/prompt.ts';
import type { Framework } from '../core/prompt.ts';

const SOURCE_EXTENSIONS = new Set([
  '.html',
  '.css',
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.json',
  '.svg',
  '.txt',
  '.webmanifest',
]);

function validPath(filePath: string, framework: Framework): boolean {
  if (!/^[a-zA-Z0-9_./-]+$/.test(filePath) || filePath.startsWith('/') || filePath.includes('//'))
    return false;
  if (filePath.split('/').some((part) => part === '.' || part === '..' || !part)) return false;
  if (filePath === 'benchmark.dependencies.json') return true;
  if (!SOURCE_EXTENSIONS.has(posix.extname(filePath))) return false;
  if (framework === 'vanilla')
    return filePath.endsWith('.html') || filePath.startsWith('src/') || filePath.startsWith('public/');
  if (framework === 'react')
    return filePath !== 'src/main.jsx' && (filePath.startsWith('src/') || filePath.startsWith('public/'));
  return false;
}

export function parseFiles(response: unknown, framework: string): Map<string, string> {
  if (!isFramework(framework)) throw new Error(`Unsupported framework: ${framework}`);
  if (typeof response !== 'string') throw new Error('Model response is not text');
  const lines = response.replace(/\r\n/g, '\n').split('\n');
  const files = new Map<string, string>();
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      i++;
      continue;
    }
    const header = /^### FILE: ([^\s]+)$/.exec(lines[i]);
    if (!header) throw new Error(`Line ${i + 1} is not a FILE code block header`);
    const filePath = header[1];
    if (!validPath(filePath, framework)) throw new Error(`File path not allowed: ${filePath}`);
    if (files.has(filePath)) throw new Error(`Duplicate file: ${filePath}`);
    i++;
    if (lines[i] === '') i++;
    if (!/^```[a-zA-Z0-9_-]+$/.test(lines[i] ?? ''))
      throw new Error(`${filePath} is missing a language-tagged code block`);
    i++;
    const content = [];
    while (i < lines.length && lines[i] !== '```') content.push(lines[i++]);
    if (i >= lines.length) throw new Error(`${filePath} code block is not terminated`);
    i++;
    const source = content.join('\n').replace(/\n+$/, '') + '\n';
    if (!source.trim()) throw new Error(`${filePath} has empty content`);
    files.set(filePath, source);
    if (files.size > 100) throw new Error('A response exceeds 100 files');
  }
  validateFiles(files, framework);
  return files;
}

export function validateFiles(files: Map<string, string>, framework: string): void {
  if (!isFramework(framework)) throw new Error(`Unsupported framework: ${framework}`);
  if (files.size > 100) throw new Error('A submission exceeds 100 files');
  for (const [path, content] of files) {
    if (!validPath(path, framework)) throw new Error(`File path not allowed: ${path}`);
    if (!content.trim()) throw new Error(`${path} has empty content`);
  }
  if (!files.has(FRAMEWORKS[framework].required)) {
    throw new Error(`Missing required file: ${FRAMEWORKS[framework].required}`);
  }
  const totalBytes = [...files.values()].reduce((sum, source) => sum + Buffer.byteLength(source), 0);
  if (totalBytes > 2_000_000) throw new Error('Source code exceeds 2 MB');
}

// Collect only source files. Agent-created build products and installed packages
// never become the final evaluation workspace.
export async function collectWorkspace(
  workspace: string,
  framework: string,
  helper: string,
  templatePath?: string,
): Promise<Map<string, string>> {
  if (!isFramework(framework)) throw new Error(`Unsupported framework: ${framework}`);
  const template = new Map<string, string>();
  async function templateFiles(directory: URL, prefix = ''): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) await templateFiles(new URL(`${entry.name}/`, directory), `${path}/`);
      else template.set(path, await readFile(new URL(entry.name, directory), 'utf8'));
    }
  }
  await templateFiles(
    templatePath
      ? pathToFileURL(templatePath + '/')
      : new URL(`../../templates/${framework}/`, import.meta.url),
  );
  template.set('.benchmark-install.mjs', helper);
  const files = new Map<string, string>();
  const protectedFiles = new Map<string, string>();
  let totalBytes = 0;
  async function walk(prefix = ''): Promise<void> {
    for (const entry of await readdir(join(workspace, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (['node_modules', 'dist', 'package-lock.json'].includes(path)) continue;
      const info = await lstat(join(workspace, path));
      if (info.isSymbolicLink()) throw new Error(`Symbolic link not allowed: ${path}`);
      if (info.isDirectory()) {
        await walk(`${path}/`);
        continue;
      }
      if (!info.isFile()) throw new Error(`File type not allowed: ${path}`);
      const frozen = template.has(path) && !(framework === 'vanilla' && path.endsWith('.html'));
      if (!frozen && (!isFramework(framework) || !validPath(path, framework)))
        throw new Error(`File path not allowed: ${path}`);
      totalBytes += info.size;
      if (totalBytes > 2_100_000) throw new Error('Workspace source exceeds 2 MB');
      const content = await readFile(join(workspace, path), 'utf8');
      (frozen ? protectedFiles : files).set(path, content);
      if (files.size > 100) throw new Error('A submission exceeds 100 files');
    }
  }
  await walk();
  const dependencies = parseDependencies(files);
  for (const [path, original] of template) {
    if (framework === 'vanilla' && path.endsWith('.html')) continue;
    const actual = protectedFiles.get(path);
    if (path === 'package.json' && actual !== undefined) {
      const expected = JSON.parse(original);
      if (Object.keys(dependencies).length)
        expected.dependencies = { ...expected.dependencies, ...dependencies };
      // The trusted dependency installer may add only the declared dependencies.
      const parsed = JSON.parse(actual);
      if (JSON.stringify(parsed) === JSON.stringify(expected) || actual === original) continue;
    } else if (actual === original) continue;
    throw new Error(`A fixed template file was modified or deleted: ${path}`);
  }
  validateFiles(files, framework);
  return files;
}

export function parseDependencies(files: Map<string, string>): Record<string, string> {
  const manifest = files.get('benchmark.dependencies.json');
  if (!manifest) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    throw new Error('benchmark.dependencies.json is not valid JSON');
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error(
      'benchmark.dependencies.json must be a JSON object mapping package names to version ranges',
    );
  }
  const dependencies: Record<string, string> = {};
  for (const [name, version] of Object.entries(parsed)) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || typeof version !== 'string' || !version.trim()) {
      throw new Error(`Invalid npm dependency: ${name}`);
    }
    if (['vite', '@vitejs/plugin-react', 'react', 'react-dom'].includes(name)) {
      throw new Error(
        `Core framework dependencies are pinned by the template and cannot be overridden: ${name}`,
      );
    }
    dependencies[name] = version;
  }
  return dependencies;
}

export async function writeWorkspace(
  workspace: string,
  framework: string,
  files: Map<string, string>,
  templatePath?: string,
): Promise<void> {
  await cp(templatePath ?? new URL(`../../templates/${framework}/`, import.meta.url), workspace, {
    recursive: true,
  });
  for (const [filePath, content] of files) {
    if (filePath === 'benchmark.dependencies.json') continue;
    const destination = join(workspace, filePath);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content);
  }
}
