import { readFile, writeFile, mkdir, cp, readdir, lstat } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { ROOT } from '../paths.ts';
import { chromium, type Browser } from 'playwright';
import {
  CONTAINER_WORKSPACE,
  type ExecutionEnvironment,
  InfrastructureError,
} from '../runtime/environment.ts';
import { startRuntime, type RuntimeSession, type RuntimeExecResult } from '../runtime/harbor.ts';

const VITE_BIN = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

export const VIEWPORTS = Object.freeze([
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
]);

export interface Capture {
  route: string;
  viewport: string;
  status: number | null;
  navigationError: string | null;
  pageErrors: string[];
  horizontalOverflow: boolean | null;
  screenshot: string | null;
}

export interface RenderResult {
  status: 'dependency_error' | 'build_error' | 'runtime_error' | 'rendered';
  exitCode?: number | null;
  error?: string;
  discoveredRoutes?: string[];
  captures?: Capture[];
}

const NON_PAGE_EXTENSIONS = /\.(?:css|js|mjs|json|svg|png|jpe?g|gif|webp|avif|ico|pdf|zip|woff2?|ttf|otf)$/i;

export function routeFromHref(href: string, baseUrl: string): string | null {
  let target: URL;
  try {
    target = new URL(href, baseUrl);
  } catch {
    return null;
  }
  if (target.origin !== new URL(baseUrl).origin || NON_PAGE_EXTENSIONS.test(target.pathname)) return null;
  return `${target.pathname}${target.search}`;
}

export function routeName(path: string, used: Map<string, number>): string {
  const pathname = new URL(path, 'http://benchmark.local').pathname;
  const base =
    pathname === '/' ? 'home' : pathname.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9_-]+/gi, '-') || 'page';
  const previous = used.get(base) ?? 0;
  used.set(base, previous + 1);
  return previous ? `${base}-${previous + 1}` : base;
}

function processOutput(
  command: string,
  args: string[],
  options: { cwd?: string; timeout?: number } = {},
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveResult) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const append = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.length > 2_000_000) output = output.slice(-2_000_000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeout ?? 120_000);
    child.on('error', (error) => {
      append(error.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveResult({ code, output });
    });
  });
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveReady, reject) =>
    server.listen(0, '127.0.0.1', () => resolveReady()).on('error', reject),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to get the preview port');
  const port = address.port;
  await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
  return port;
}

async function waitForServer(port: number, child: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Preview server exited early: ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {
      /* Wait for the server to start */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error('Preview server startup timed out');
}

async function discoverRoutes(
  browser: Browser,
  baseUrl: string,
): Promise<Array<{ path: string; name: string }>> {
  const paths = ['/'];
  const seen = new Set(paths);
  for (let index = 0; index < paths.length && paths.length < 20; index++) {
    for (const viewport of VIEWPORTS) {
      const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
      try {
        const response = await page.goto(new URL(paths[index], baseUrl).href, {
          waitUntil: 'domcontentloaded',
          timeout: 20_000,
        });
        if (
          !response ||
          response.status() >= 400 ||
          !response.headers()['content-type']?.includes('text/html')
        )
          continue;
        await page.waitForTimeout(150);
        const hrefs = await page
          .locator('a[href]:not([download])')
          .evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).href));
        for (const href of hrefs) {
          const path = routeFromHref(href, baseUrl);
          if (path && !seen.has(path) && paths.length < 20) {
            seen.add(path);
            paths.push(path);
          }
        }
      } catch {
        /* Failed pages are still recorded during the final screenshot stage */
      } finally {
        await page.close();
      }
    }
  }
  const usedNames = new Map();
  return paths.map((path) => ({ path, name: routeName(path, usedNames) }));
}

async function capture(
  workspace: string,
  outputDir: string,
): Promise<{ routes: string[]; captures: Capture[]; previewLog: string }> {
  const port = await availablePort();
  const preview = spawn(
    process.execPath,
    [VITE_BIN, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: workspace,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let previewLog = '';
  preview.stdout.on('data', (chunk) => {
    previewLog += chunk.toString();
  });
  preview.stderr.on('data', (chunk) => {
    previewLog += chunk.toString();
  });
  let browser: Browser | undefined;
  try {
    await waitForServer(port, preview);
    browser = await chromium.launch({ headless: true });
    const baseUrl = `http://127.0.0.1:${port}`;
    const routes = await discoverRoutes(browser, baseUrl);
    const captures: Capture[] = [];
    for (const route of routes) {
      for (const viewport of VIEWPORTS) {
        const page = await browser.newPage({
          viewport: { width: viewport.width, height: viewport.height },
          deviceScaleFactor: 1,
        });
        const pageErrors: string[] = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        const url = new URL(route.path, baseUrl);
        let status = null;
        let navigationError = null;
        try {
          const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          status = response?.status() ?? null;
          await page.evaluate(() => document.fonts.ready);
          await page.waitForTimeout(300);
        } catch (error) {
          navigationError = error instanceof Error ? error.message : String(error);
        }
        const screenshot = `${route.name}-${viewport.name}.png`;
        let overflow = null;
        if (!navigationError) {
          overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
          await page.screenshot({ path: join(outputDir, screenshot), fullPage: true });
        }
        captures.push({
          route: route.path,
          viewport: viewport.name,
          status,
          navigationError,
          pageErrors,
          horizontalOverflow: overflow,
          screenshot: navigationError ? null : screenshot,
        });
        await page.close();
      }
    }
    return { routes: routes.map((route) => route.path), captures, previewLog };
  } finally {
    if (browser) await browser.close();
    preview.kill('SIGTERM');
    await new Promise<void>((resolveDone) => {
      if (preview.exitCode !== null) return resolveDone();
      preview.once('close', resolveDone);
      setTimeout(() => {
        preview.kill('SIGKILL');
        resolveDone();
      }, 2_000).unref();
    });
  }
}

export async function renderProject(
  workspace: string,
  outputDir: string,
  dependencies: Record<string, string>,
  onPhase?: (phase: 'installing' | 'building' | 'capturing') => Promise<void>,
): Promise<RenderResult> {
  if (Object.keys(dependencies).length) {
    await onPhase?.('installing');
    const packagePath = join(workspace, 'package.json');
    const packageData = JSON.parse(await readFile(packagePath, 'utf8'));
    packageData.dependencies = { ...packageData.dependencies, ...dependencies };
    await writeFile(packagePath, JSON.stringify(packageData, null, 2));
    const install = await processOutput('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: workspace,
      timeout: 180_000,
    });
    await writeFile(join(outputDir, 'install.log'), install.output);
    if (install.code !== 0) {
      return { status: 'dependency_error', exitCode: install.code };
    }
  }

  await onPhase?.('building');
  const build = await processOutput(process.execPath, [VITE_BIN, 'build'], {
    cwd: workspace,
    timeout: 120_000,
  });
  await writeFile(join(outputDir, 'build.log'), build.output);
  if (build.code !== 0) {
    return { status: 'build_error', exitCode: build.code };
  }

  const result: RenderResult = { status: 'runtime_error' };
  try {
    await onPhase?.('capturing');
    const { routes, captures, previewLog } = await capture(workspace, outputDir);
    await writeFile(join(outputDir, 'preview.log'), previewLog);
    result.discoveredRoutes = routes;
    result.captures = captures;
    result.status = captures.every(
      (c) =>
        c.status &&
        c.status < 400 &&
        !c.navigationError &&
        !c.pageErrors.length &&
        c.horizontalOverflow === false,
    )
      ? 'rendered'
      : 'runtime_error';
  } catch (error) {
    result.status = 'runtime_error';
    result.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}

async function assertRegularTree(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()))
      throw new InfrastructureError('Container output contains an unsupported file type', 'invalid_artifact');
    if (info.isDirectory()) await assertRegularTree(path);
  }
}

export async function renderInDocker(
  workspace: string,
  outputDir: string,
  dependencies: Record<string, string>,
  environment: ExecutionEnvironment,
  onPhase?: (phase: 'installing' | 'building' | 'capturing') => Promise<void>,
  supplied?: RuntimeSession,
): Promise<RenderResult> {
  const runtime = supplied ?? (await startRuntime(environment, 'validation', outputDir));
  let phases = Promise.resolve();
  try {
    await runtime.request('upload', { source: workspace, target: CONTAINER_WORKSPACE });
    const execution = await runtime.request<RuntimeExecResult>(
      'exec',
      {
        args: ['node', '--import=tsx', '/opt/bench/src/cli/render.ts', '--container'],
        input: JSON.stringify({ dependencies }),
        timeoutMs: 900_000,
      },
      (line) => {
        const phase = line.trim().replace(/^BENCH_PHASE=/, '');
        if (['installing', 'building', 'capturing'].includes(phase))
          phases = phases.then(() => onPhase?.(phase as 'installing' | 'building' | 'capturing'));
      },
    );
    await phases;
    if (execution.timedOut)
      throw new InfrastructureError('Docker validation exceeded its time limit', 'validation_timeout');
    if (execution.code !== 0)
      throw new InfrastructureError(
        `validation process exited unexpectedly (${execution.code}): ${execution.output.slice(-1500)}`,
        execution.code === 137 ? 'resource_limit' : 'validation_process_error',
      );
    const artifacts = join(outputDir, 'validation-artifacts');
    await runtime.request('download', { source: '/artifacts', target: artifacts });
    await assertRegularTree(artifacts);
    const result = JSON.parse(await readFile(join(artifacts, 'render-result.json'), 'utf8')) as RenderResult;
    for (const entry of await readdir(artifacts))
      if (/^(?:build|install|preview)\.log$|^[a-zA-Z0-9_-]+-(?:desktop|mobile)\.png$/.test(entry))
        await cp(join(artifacts, entry), join(outputDir, entry));
    if (result.status === 'rendered' || result.status === 'runtime_error') {
      await mkdir(join(workspace, 'dist'), { recursive: true });
      await runtime.request('download', {
        source: CONTAINER_WORKSPACE + '/dist',
        target: join(workspace, 'dist'),
      });
      await assertRegularTree(join(workspace, 'dist'));
    }
    return result;
  } finally {
    if (!supplied) await runtime.close();
  }
}
