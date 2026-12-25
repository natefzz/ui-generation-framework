import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execute } from '../core/run.ts';
import { createMessages, validateTask, type Backend } from '../core/prompt.ts';
import { getGenerator } from '../generation/index.ts';
import { DEFAULT_BUDGET, validateBudget } from '../core/budget.ts';
import { loadModels } from '../models/config.ts';
import { abortRuntimes } from '../runtime/harbor.ts';

const cancellation = new AbortController();
function argumentsMap(args: string[]): Record<string, string | undefined> {
  const values: Record<string, string | undefined> = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) throw new Error(`Unknown parameter: ${args[i]}`);
    if (!args[i + 1] || args[i + 1].startsWith('--'))
      throw new Error(`${args[i]} requires an argument value`);
    values[args[i].slice(2)] = args[++i];
  }
  return values;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'worker') {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const options = JSON.parse(input);
    const result = await execute({ ...options, signal: cancellation.signal });
    console.log(JSON.stringify({ runId: result.runId, status: result.status }));
    return;
  }
  if (!['run', 'prompt'].includes(command)) {
    throw new Error(
      'Usage: bun run prompt --task tasks/example.json --framework react; or bun run run --task ... --framework ... [--response-file file]',
    );
  }
  const options = argumentsMap(args);
  const allowed = new Set(
    command === 'run'
      ? [
          'task',
          'framework',
          'response-file',
          'backend',
          'model',
          'max-iterations',
          'agent-timeout-ms',
          'max-tool-calls',
          'max-model-calls',
          'max-input-tokens',
          'max-output-tokens',
        ]
      : ['task', 'framework', 'backend'],
  );
  for (const option of Object.keys(options)) {
    if (!allowed.has(option)) throw new Error(`Unknown parameter: --${option}`);
  }
  if (!options.task || !options.framework) throw new Error('Must specify --task and --framework');
  const backend = (options.backend ?? 'direct') as Backend;
  getGenerator(backend);
  const agentOptions = {
    maxIterations:
      options['max-iterations'] === undefined
        ? DEFAULT_BUDGET.maxIterations
        : Number(options['max-iterations']),
    timeoutMs:
      options['agent-timeout-ms'] === undefined
        ? DEFAULT_BUDGET.timeoutMs
        : Number(options['agent-timeout-ms']),
    ...Object.fromEntries(
      [
        ['max-tool-calls', 'maxToolCalls'],
        ['max-model-calls', 'maxModelCalls'],
        ['max-input-tokens', 'maxInputTokens'],
        ['max-output-tokens', 'maxOutputTokens'],
      ]
        .filter(([flag]) => options[flag] !== undefined)
        .map(([flag, name]) => [name, Number(options[flag])]),
    ),
  };
  validateBudget(agentOptions);
  if (
    backend === 'direct' &&
    Object.keys(options).some((key) => key.startsWith('max-') || key === 'agent-timeout-ms')
  )
    throw new Error('Agent budget parameters only apply to --backend openhands or claude-code');
  if (command === 'prompt') {
    const task = validateTask(JSON.parse(await readFile(resolve(options.task), 'utf8')));
    console.log(JSON.stringify(createMessages(task, options.framework, backend), null, 2));
    return;
  }
  if (options['response-file']) {
    if (backend !== 'direct' || options.model)
      throw new Error('--response-file is only supported for direct, and cannot also specify --model');
    const result = await execute({
      signal: cancellation.signal,
      taskPath: options.task,
      framework: options.framework,
      responseFile: options['response-file'],
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'rendered') process.exitCode = 1;
    return;
  }
  const models = (await loadModels()).filter((model) => !options.model || model.id === options.model);
  if (!models.length) throw new Error(`Enabled model not found: ${options.model}`);
  const results = [];
  for (const modelEntry of models) {
    if (cancellation.signal.aborted) break;
    const result = await execute({
      signal: cancellation.signal,
      taskPath: options.task,
      framework: options.framework,
      modelEntry,
      backend,
      agentOptions: backend === 'direct' ? undefined : agentOptions,
    });
    results.push(result);
    console.error(`${modelEntry.id}: ${result.status} (${result.outputDir})`);
  }
  console.log(JSON.stringify({ results }, null, 2));
  if (results.some((result) => result.status !== 'rendered')) process.exitCode = 1;
}

const stop = () => {
  cancellation.abort();
  void abortRuntimes();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  if (cancellation.signal.aborted) process.exitCode = 130;
}
