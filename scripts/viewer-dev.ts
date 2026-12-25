import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vite = resolve(root, 'web/node_modules/vite/bin/vite.js');
if (!existsSync(vite))
  throw new Error('Run bun install --cwd web --frozen-lockfile to install frontend dependencies.');
const api = spawn(process.execPath, ['--import=tsx', 'server/index.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, BENCH_DEV_SIMULATION: '1' },
});
const frontend = spawn(process.execPath, [vite], {
  cwd: resolve(root, 'web'),
  stdio: 'inherit',
  env: {
    ...process.env,
    BENCH_API_URL: process.env.BENCH_API_URL ?? `http://localhost:${process.env.VIEWER_PORT ?? 4317}`,
  },
});
let closing = false;
function close(code: number) {
  if (closing) return;
  closing = true;
  process.exitCode = code;
  api.kill('SIGTERM');
  frontend.kill('SIGTERM');
}
process.once('SIGINT', () => close(0));
process.once('SIGTERM', () => close(0));
for (const child of [api, frontend]) {
  child.once('error', (error) => {
    console.error(error.message);
    close(1);
  });
  child.once('exit', (code) => close(code ?? 1));
}
