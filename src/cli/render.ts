import { writeFile } from 'node:fs/promises';
import { CONTAINER_WORKSPACE } from '../runtime/environment.ts';
import { renderProject } from '../validation/render.ts';

if (process.argv[2] !== '--container') throw new Error('The render worker requires --container');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const { dependencies } = JSON.parse(input);
const result = await renderProject(CONTAINER_WORKSPACE, '/artifacts', dependencies, async (phase) => {
  console.log(`BENCH_PHASE=${phase}`);
});
await writeFile('/artifacts/render-result.json', JSON.stringify(result));
