import { execute } from '../../src/core/run.ts';
import { planBatch, validateBatchConfig } from '../../src/core/batchPlan.ts';
import { environment } from '../helpers/environment.ts';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createRunController, createWorkbenchServer } from '../../server/index.ts';

test(
  'Viewer Batch multiple selection, progress, filtering and submission work in the browser',
  { skip: process.env.BENCH_UI_TESTS !== '1', timeout: 30000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bench-viewer-ui-'));
    const model = {
      id: 'fixture-model',
      provider: 'fixture',
      settings: { model: 'fixture', url: 'https://example.com/chat/completions', timeoutMs: 1000 },
    };
    let submitted: ReturnType<typeof validateBatchConfig> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mkdir(join(root, 'tasks'));
    for (const id of ['a', 'b'])
      await writeFile(join(root, `tasks/${id}.json`), JSON.stringify({ id, spec: `Build a page ${id}` }));
    await mkdir(join(root, '.batches/visual-batch'), { recursive: true });
    await writeFile(
      join(root, '.batches/visual-batch/manifest.json'),
      JSON.stringify({ batchId: 'visual-batch', createdAt: new Date().toISOString(), config: {} }),
    );
    await writeFile(
      join(root, '.batches/visual-batch/state.json'),
      JSON.stringify({
        status: 'interrupted',
        summary: {
          planned: 12,
          queued: 6,
          running: 0,
          finished: 4,
          interrupted: 2,
          results: { rendered: 3, format_error: 1 },
        },
      }),
    );
    for (const [runId, backend, iterationCount] of [
      ['z-openhands', 'openhands', 4],
      ['y-claude', 'claude-code', 3],
      ['x-direct', 'direct', null],
      ['w-old', 'openhands', null],
    ] as const) {
      const directory = join(root, '.runs', runId);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'prompt.json'), JSON.stringify({ task: { spec: 'Test page' } }));
      await writeFile(
        join(directory, 'result.json'),
        JSON.stringify({
          runId,
          taskId: 'a',
          framework: 'react',
          backend,
          model: `fixture-${runId}`,
          status: 'rendered',
          phase: 'complete',
          ...(backend === 'direct'
            ? {}
            : {
                agent: {
                  actionCount: 2,
                  ...(iterationCount === null || runId === 'z-openhands' ? {} : { iterationCount }),
                },
              }),
        }),
      );
      if (runId === 'z-openhands')
        await writeFile(
          join(directory, 'events.jsonl'),
          JSON.stringify({
            type: 'sdk.event',
            data: {
              record: { eventType: 'AgentIterationEvent', event: { iterationNumber: iterationCount } },
            },
          }) + '\n',
        );
    }
    const controller = createRunController(root, {
      loadModels: async () => [model],
      checkAgent: async () => 'ready',
      planBatch: (config) => planBatch(config, { root, models: [model], environment }),
      runBatch: async (config) => {
        submitted = validateBatchConfig(config);
        await gate;
        return {
          batchId: submitted.id,
          status: 'finished',
          updatedAt: new Date().toISOString(),
          trials: {},
          harborJobs: [],
          summary: { planned: 0, queued: 0, running: 0, finished: 0, interrupted: 0, results: {} },
        };
      },
    });
    const server = createWorkbenchServer(controller);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      await page.getByRole('listbox', { name: 'Log' }).waitFor();
      await page
        .getByRole('navigation', { name: 'Page navigation' })
        .getByRole('link', { name: 'Workbench' })
        .click();
      assert.equal(new URL(page.url()).pathname, '/workbench');
      await page.getByRole('checkbox', { name: 'b', exact: true }).waitFor();
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid=run-history-entry]').length === 4,
      );
      assert.equal(await page.locator('html').getAttribute('lang'), 'en');
      assert.doesNotMatch(await page.locator('body').innerText(), /\p{Script=Han}/u);
      await page.locator('[data-tab="activity"]').click();
      for (const runId of ['z-openhands', 'y-claude', 'x-direct', 'w-old']) {
        await page
          .locator('[data-testid=run-history-entry]')
          .filter({ hasText: `fixture-${runId}` })
          .click();
        await page.getByRole('region', { name: 'Run details', exact: true }).waitFor();
        assert.equal(await page.locator('#metric-iterations').count(), 0);
      }
      const generate = page.getByRole('region', { name: 'Generate', exact: true });
      const initialHeight = (await generate.boundingBox())!.height;
      assert.equal(await page.getByLabel('Concurrent trials', { exact: true }).isDisabled(), true);
      const taskGroup = page.getByRole('group', { name: /^Task/ });
      await taskGroup.getByRole('checkbox', { name: 'b', exact: true }).click();
      await page.getByRole('checkbox', { name: 'OpenHands', exact: true }).click();
      await page.getByRole('checkbox', { name: 'Claude Code', exact: true }).click();
      assert.equal((await generate.boundingBox())!.height, initialHeight);
      assert.equal(await page.getByLabel('Concurrent trials', { exact: true }).isEnabled(), true);
      await generate.getByRole('region', { name: 'Execution plan', exact: true }).waitFor();
      assert.equal(
        await generate.getByRole('table', { name: 'Planned generation runs' }).getByRole('row').count(),
        7,
      );
      assert.equal(await page.getByRole('dialog').count(), 0);
      await generate.getByRole('button', { name: 'View task descriptions', exact: true }).click();
      const drawer = page.getByRole('dialog', { name: 'Task descriptions', exact: true });
      const descriptions = drawer.getByRole('region', { name: 'Task descriptions', exact: true });
      await descriptions.getByRole('tab', { name: 'b', exact: true }).click();
      assert.equal(
        await descriptions.getByRole('tabpanel', { name: 'b', exact: true }).innerText(),
        'Build a page b',
      );
      assert.equal((await generate.boundingBox())!.height, initialHeight);
      await page.keyboard.press('ArrowLeft');
      assert.equal(
        await descriptions.getByRole('tab', { name: 'a', exact: true }).getAttribute('aria-selected'),
        'true',
      );
      assert.equal(
        await descriptions.getByRole('tabpanel', { name: 'a', exact: true }).innerText(),
        'Build a page a',
      );
      await descriptions.getByRole('tab', { name: 'b', exact: true }).click();
      await drawer.getByRole('button', { name: 'Close task descriptions' }).click();
      await taskGroup.getByRole('checkbox', { name: 'b', exact: true }).click();
      await generate.getByRole('button', { name: 'View task descriptions', exact: true }).click();
      await descriptions.getByRole('tabpanel', { name: 'a', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal((await generate.boundingBox())!.height, initialHeight);
      await taskGroup.getByRole('checkbox', { name: 'b', exact: true }).click();
      assert.equal((await generate.boundingBox())!.height, initialHeight);
      const advanced = generate;
      await advanced.getByLabel('Maximum iterations', { exact: true }).fill('30');
      await advanced.getByLabel('Time limit (minutes)', { exact: true }).fill('12');
      await advanced
        .getByRole('textbox', { name: 'Batch name (optional)', exact: true })
        .fill('ui-submission');
      await page.getByRole('checkbox', { name: 'OpenHands', exact: true }).click();
      await page.getByRole('checkbox', { name: 'OpenHands', exact: true }).click();
      assert.equal(await advanced.getByLabel('Maximum iterations', { exact: true }).inputValue(), '30');
      assert.equal((await generate.boundingBox())!.height, initialHeight);
      assert.equal(await page.getByRole('button', { name: 'Start 6 runs ↗', exact: true }).isEnabled(), true);
      assert.match(await page.locator('#batch-list').innerText(), /Finished 4\/12/);
      const screenshot = join(tmpdir(), `ui-bench-workbench-${crypto.randomUUID()}.png`);
      await page.screenshot({ path: screenshot, fullPage: true });
      console.log('Viewer screenshot:', screenshot);
      await page.getByRole('button', { name: 'Start 6 runs ↗', exact: true }).click();
      await page.getByText('Batch submitted.', { exact: true }).waitFor();
      assert.ok(submitted);
      assert.deepEqual(submitted.backends, ['direct', 'openhands', 'claude-code']);
      assert.equal(submitted.tasks.length, 2);
      assert.equal(submitted.nAttempts, 1);
      assert.equal(submitted.agentOptions?.maxIterations, 30);
      assert.equal(submitted.agentOptions?.timeoutMs, 720000);
      assert.deepEqual(errors, []);
    } finally {
      release();
      await browser.close();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'React single-run flow polls events, previews routes and mobile size, and supports deep links',
  { skip: process.env.BENCH_UI_TESTS !== '1', timeout: 30000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bench-viewer-single-'));
    await mkdir(join(root, 'tasks'));
    await writeFile(join(root, 'tasks/a.json'), JSON.stringify({ id: 'a', spec: 'Build a page' }));
    let launch: Parameters<typeof execute>[0] | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = createRunController(root, {
      loadModels: async () => [
        {
          id: 'fixture',
          provider: 'fixture',
          settings: { model: 'fixture', url: 'http://example.invalid/chat/completions', timeoutMs: 1000 },
        },
      ],
      checkAgent: async () => 'ready',
      execute: async (options) => {
        launch = options;
        const directory = join(root, '.runs', options.runId!);
        await writeFile(
          join(directory, 'events.jsonl'),
          JSON.stringify({
            type: 'generation.started',
            timestamp: new Date().toISOString(),
            data: { backend: 'direct' },
          }) + '\n',
        );
        await gate;
        await mkdir(join(directory, 'workspace/dist'), { recursive: true });
        await writeFile(
          join(directory, 'workspace/dist/index.html'),
          '<html><body><h1>Generated fixture</h1><a href="/second">Second</a></body></html>',
        );
        const result = {
          ...JSON.parse(await readFile(join(directory, 'result.json'), 'utf8')),
          status: 'rendered',
          phase: 'complete',
          discoveredRoutes: ['/', '/second'],
        };
        await writeFile(join(directory, 'result.json'), JSON.stringify(result));
        await appendFile(
          join(directory, 'events.jsonl'),
          JSON.stringify({
            type: 'run.finished',
            timestamp: new Date().toISOString(),
            data: { status: 'rendered' },
          }) + '\n',
        );
        return result;
      },
    });
    const server = createWorkbenchServer(controller);
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    const base = `http://localhost:${(server.address() as AddressInfo).port}`;
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(base + '/workbench');
      await page.waitForFunction(
        () => document.querySelector<HTMLButtonElement>('#start-run')?.disabled === false,
      );
      assert.equal(await page.getByLabel('Time limit (minutes)', { exact: true }).isEnabled(), true);
      await page.getByLabel('Time limit (minutes)', { exact: true }).fill('12');
      await page.locator('#start-run').click();
      await page.waitForURL(/\/workbench\/runs\//);
      await page.getByText('generation.started', { exact: false }).first().waitFor();
      assert.ok(launch);
      assert.equal(launch.backend, 'direct');
      assert.equal(launch.framework, 'react');
      assert.equal(launch.agentOptions?.timeoutMs, 720000);
      release();
      await page.getByText('run.finished', { exact: false }).first().waitFor();
      await page.locator('[data-tab="live"]').click();
      await page.frameLocator('iframe').getByRole('heading', { name: 'Generated fixture' }).waitFor();
      const iframe = page.locator('iframe');
      assert.notEqual(new URL((await iframe.getAttribute('src'))!).origin, base);
      assert.equal(new URL((await iframe.getAttribute('src'))!).hostname, 'localhost');
      await page.getByLabel('Select page').selectOption('/second');
      await page.waitForFunction(() => document.querySelector('iframe')?.src.endsWith('/second'));
      await page.getByRole('button', { name: 'mobile', exact: true }).click();
      assert.equal(Math.round((await iframe.boundingBox())!.width), 390);
      await page.reload();
      await page.getByRole('region', { name: 'Run details', exact: true }).waitFor();
      assert.equal(await page.locator('#metric-iterations').count(), 0);
      await page
        .getByRole('navigation', { name: 'Page navigation' })
        .getByRole('link', { name: 'Back to trace', exact: true })
        .click();
      assert.equal(new URL(page.url()).pathname, '/');
      await page.getByRole('listbox', { name: 'Log' }).waitFor();
      await page
        .getByRole('navigation', { name: 'Page navigation' })
        .getByRole('link', { name: 'Field guide' })
        .click();
      await page.locator('#guide').waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${base}/workbench/runs/${launch.runId}`);
      await page.getByRole('region', { name: 'Run details', exact: true }).waitFor();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
      );
      assert.deepEqual(errors, []);
    } finally {
      release();
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
