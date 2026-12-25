import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { planBatch } from '../core/batchPlan.ts';
import { runBatch } from '../core/batch.ts';
async function main() {
  const args = process.argv.slice(2);
  if (
    !args.includes('--config') ||
    args.some((arg) => arg.startsWith('--') && !['--config', '--resume', '--dry-run'].includes(arg))
  )
    throw new Error('Usage: bun run batch --config batches/example.json [--dry-run] [--resume]');
  const path = args[args.indexOf('--config') + 1];
  const config = JSON.parse(await readFile(resolve(path), 'utf8'));
  if (args.includes('--dry-run')) {
    console.log(JSON.stringify(await planBatch(config), null, 2));
    return;
  }
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  process.once('SIGTERM', () => abort.abort());
  const result = await runBatch(config, {
    resume: args.includes('--resume'),
    signal: abort.signal,
    onUpdate: (state) =>
      console.error(
        `${state.batchId}: ${state.summary.finished}/${state.summary.planned}, running=${state.summary.running}, queued=${state.summary.queued}`,
      ),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'finished' || Object.keys(result.summary.results).some((key) => key !== 'rendered'))
    process.exitCode = 1;
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
