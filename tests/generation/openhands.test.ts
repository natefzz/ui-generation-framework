import { agentEventFromRecord } from '../../src/core/eventRecords.ts';
import type { RuntimeSession } from '../../src/runtime/harbor.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, cp, symlink, mkdir, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBudget } from '../../src/core/budget.ts';
import { openHandsConnection, runAgent } from '../../src/generation/agentRunner.ts';
import { collectWorkspace, writeWorkspace } from '../../src/validation/output.ts';
import { createMessages, validateTask } from '../../src/core/prompt.ts';
import { execute } from '../../src/core/run.ts';
import { renderProject } from '../../src/validation/render.ts';
import { command } from '../../src/runtime/process.ts';
import { environment } from '../helpers/environment.ts';

const entry = {
  id: 'test',
  provider: 'local',
  settings: {
    url: 'http://localhost:9999/v1/chat/completions',
    model: 'test-model',
    apiKey: 'protocol-test-private-key',
    timeoutMs: 1500,
    agentStream: true,
    maxTokens: 32000,
    extraBody: { reasoning_effort: 'medium' },
    transportRetries: 2,
  },
};
const task = validateTask({ id: 'agent-test', spec: 'Build a test page' });

async function withSDKFixture(mode: string, run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'openhands-protocol-'));
  const saved = Object.fromEntries(
    ['PYTHONPATH', 'OPENHANDS_PYTHON', 'TEST_OPENHANDS_MODE'].map((key) => [key, process.env[key]]),
  );
  try {
    const fixture = fileURLToPath(new URL('../fixtures/openhands-sdk-stub.py', import.meta.url));
    await writeFile(
      join(directory, 'sitecustomize.py'),
      `import runpy\nrunpy.run_path(${JSON.stringify(fixture)})\n`,
    );
    process.env.PYTHONPATH = directory;
    process.env.OPENHANDS_PYTHON = 'python3';
    process.env.TEST_OPENHANDS_MODE = mode;
    await run(directory);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

async function generate(directory: string, options = { maxIterations: 4, timeoutMs: 5000 }) {
  await mkdir(join(directory, 'input'), { recursive: true });
  await cp(new URL('../../templates/react/', import.meta.url), join(directory, 'input/template'), {
    recursive: true,
  });
  return runAgent({
    outputDir: directory,
    framework: 'react',
    messages: createMessages(task, 'react', 'openhands'),
    modelEntry: entry,
    options,
    environment,
    runtime: new ProtocolRuntime(directory),
  });
}

// Exercise the real worker protocol explicitly, without enabling a production host fallback.
class ProtocolRuntime implements RuntimeSession {
  private workerWorkspace: string;
  private artifacts: string;
  constructor(directory: string) {
    this.workerWorkspace = join(directory, 'worker-workspace');
    this.artifacts = join(directory, 'worker-artifacts');
  }
  async request<T = Record<string, unknown>>(
    op: string,
    data: Record<string, unknown> = {},
    onLine?: (line: string) => void,
  ): Promise<T> {
    return (await this.respond(op, data, onLine)) as T;
  }
  private async respond(
    op: string,
    data: Record<string, unknown>,
    onLine?: (line: string) => void,
  ): Promise<unknown> {
    if (op === 'upload') {
      await cp(String(data.source), this.workerWorkspace, { recursive: true });
      return {};
    }
    if (op === 'exec') {
      const input = JSON.parse(String(data.input));
      input.workspace = this.workerWorkspace;
      input.outputDir = this.artifacts;
      return command('python3', [fileURLToPath(new URL('../../agents/run_openhands.py', import.meta.url))], {
        input: JSON.stringify(input),
        timeoutMs: Number(data.timeoutMs),
        env: { ...process.env },
        onLine,
      });
    }
    if (op === 'agentArtifacts') {
      const files: Record<string, string> = {};
      for (const name of ['agent-summary.json', 'agent-events.jsonl'])
        files[name] = await readFile(join(this.artifacts, name), 'utf8');
      return { files };
    }
    if (op === 'snapshot') {
      const files: Record<string, string> = {};
      const visit = async (prefix = '') => {
        for (const entry of await readdir(join(this.workerWorkspace, prefix), { withFileTypes: true })) {
          const path = prefix + entry.name;
          if (entry.isDirectory()) await visit(path + '/');
          else files[path] = await readFile(join(this.workerWorkspace, path), 'utf8');
        }
      };
      await visit();
      return { files };
    }
    return {};
  }
  async close() {}
}

test('SDK Wiring preserves base URL, supports explicit model aliases, rejects incompatible endpoints', () => {
  assert.deepEqual(openHandsConnection(entry), {
    model: 'openai/test-model',
    baseUrl: 'http://localhost:9999/v1',
  });
  assert.equal(openHandsConnection({ ...entry, agentModel: 'custom/test-model' }).model, 'custom/test-model');
  assert.throws(
    () =>
      openHandsConnection({ ...entry, settings: { ...entry.settings, url: 'https://example.com/custom' } }),
    /baseUrl/,
  );
  assert.throws(() => validateBudget({ maxIterations: 0, timeoutMs: 1000 }), /positive integer/);
  assert.throws(() => validateBudget({ maxIterations: 1, timeoutMs: NaN }), /positive integer/);
});

test('agent prompt shares task and framework requirements, uses actual file edits and build operations', () => {
  const direct = createMessages(task, 'react');
  const agent = createMessages(task, 'react', 'openhands');
  assert.equal(direct[1].content, agent[1].content);
  assert.match(direct[0].content, /Output only FILE/);
  assert.doesNotMatch(agent[0].content, /Output only FILE|### FILE:/);
  assert.match(agent[0].content, /npm run build/);
  assert.match(agent[0].content, /You must submit src\/App.jsx/);
});

test('Real Python worker in stdin/events/artifact pipeline works, logs contain no credentials', async () => {
  await withSDKFixture('finished', async (directory) => {
    const generated = await generate(directory);
    assert.equal(generated.summary.stopReason, 'finished');
    assert.equal(generated.summary.actionCount, 1);
    assert.equal(generated.summary.iterationCount, 1);
    assert.equal(generated.summary.observationCount, 1);
    assert.equal(generated.summary.metrics?.accumulated_cost, 0);
    assert.equal(generated.summary.appliedParameters?.stream, true);
    assert.equal(generated.summary.appliedParameters?.maxOutputTokens, 32000);
    assert.equal(generated.summary.appliedParameters?.reasoning_effort, 'medium');
    assert.equal(generated.summary.appliedParameters?.transportRetries, 2);
    for (const file of ['agent-summary.json', 'events.jsonl', 'agent.log']) {
      assert.ok(!(await readFile(join(directory, file), 'utf8')).includes(entry.settings.apiKey));
    }
    await assert.rejects(readFile(join(directory, 'agent-events.jsonl')), { code: 'ENOENT' });
    const events = (await readFile(join(directory, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .flatMap((line) => agentEventFromRecord(JSON.parse(line)) ?? []);
    assert.ok(events.some((event) => event.eventType === 'WorkerReadyEvent'));
    assert.deepEqual(
      events.filter((event) => event.eventType !== 'WorkerReadyEvent').map((event) => event.eventType),
      ['AgentIterationEvent', 'SystemPromptEvent', 'ActionEvent', 'ObservationEvent'],
    );
    const files = await collectWorkspace(generated.workspace, 'react', generated.helper);
    assert.deepEqual([...files.keys()], ['src/App.jsx']);
    const finalWorkspace = join(directory, 'final');
    await writeWorkspace(finalWorkspace, 'react', files);
    assert.match(await readFile(join(finalWorkspace, 'src/App.jsx'), 'utf8'), /Agent output/);
  });
});

test('iteration limit, SDK errors and overall timeouts have distinct stop reasons', async () => {
  for (const [mode, expected] of [
    ['iteration_limit', 'iteration_limit'],
    ['error', 'error'],
    ['timeout', 'timeout'],
  ]) {
    await withSDKFixture(mode, async (directory) => {
      const generated = await generate(directory, {
        maxIterations: 1,
        timeoutMs: mode === 'timeout' ? 500 : 5000,
      });
      assert.equal(generated.summary.stopReason, expected);
      if (expected === 'timeout') assert.equal(generated.summary.metrics?.accumulated_cost, 0);
      assert.ok(!JSON.stringify(generated.summary).includes(entry.settings.apiKey));
    });
  }
});

test('agent cannot enter final evaluation after modifying fixed template files', async () => {
  await withSDKFixture('modified_template', async (directory) => {
    const generated = await generate(directory);
    await assert.rejects(
      collectWorkspace(generated.workspace, 'react', generated.helper),
      /fixed template file/,
    );
  });
});

test('Export rejects symbolic links, out-of-scope files and missing fixed entry points', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'openhands-export-'));
  try {
    await cp(new URL('../../templates/react/', import.meta.url), directory, { recursive: true });
    await writeFile(join(directory, '.benchmark-install.mjs'), '// helper');
    await symlink('/etc/passwd', join(directory, 'src/App.jsx'));
    await assert.rejects(collectWorkspace(directory, 'react', '// helper'), /Symbolic link/);
    await rm(join(directory, 'src/App.jsx'));
    await writeFile(join(directory, 'src/App.jsx'), 'export default function App() {}');
    await writeFile(join(directory, 'unexpected.md'), 'unexpected');
    await assert.rejects(collectWorkspace(directory, 'react', '// helper'), /File path not allowed/);
    await rm(join(directory, 'unexpected.md'));
    await rm(join(directory, 'src/main.jsx'));
    await assert.rejects(collectWorkspace(directory, 'react', '// helper'), /fixed template file/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('runner puts agent artifacts into a clean template, preserves the stop reason and runs Vite build', async () => {
  await withSDKFixture('finished', async () => {
    const runtimeDirectory = await mkdtemp(join(tmpdir(), 'worker-integration-'));
    const result = await execute({
      taskPath: 'tasks/example.json',
      framework: 'react',
      backend: 'openhands',
      modelEntry: entry,
      services: {
        resolveEnvironment: async () => environment,
        runtime: new ProtocolRuntime(runtimeDirectory),
        render: (workspace, output, dependencies, _env, onPhase) =>
          renderProject(workspace, output, dependencies, onPhase),
      },
    });
    try {
      assert.equal(result.backend, 'openhands');
      assert.equal(result.agent?.stopReason, 'finished');
      assert.equal(result.phase, result.status === 'rendered' ? 'complete' : 'capturing');
      assert.ok(result.startedAt && result.updatedAt && result.finishedAt);
      const agentBuild = spawnSync('npm', ['run', 'build'], {
        cwd: join(result.outputDir, 'agent-workspace'),
        encoding: 'utf8',
      });
      assert.equal(agentBuild.status, 0, agentBuild.stdout + agentBuild.stderr);
      assert.ok(['rendered', 'runtime_error'].includes(result.status), JSON.stringify(result));
      await readFile(join(result.outputDir, 'workspace/dist/index.html'));
      assert.match(await readFile(join(result.outputDir, 'build.log'), 'utf8'), /built in/);
      await assert.rejects(readFile(join(result.outputDir, 'workspace/.benchmark-install.mjs')), {
        code: 'ENOENT',
      });
    } finally {
      await rm(result.outputDir, { recursive: true, force: true });
      await rm(runtimeDirectory, { recursive: true, force: true });
    }
  });
});
