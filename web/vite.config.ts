import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';

const require = createRequire(import.meta.url);
const projectDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, projectDir, '');
  const target = process.env.BENCH_API_URL ?? env.BENCH_API_URL ?? 'http://localhost:4317';
  // Preserve Host and Origin together for the API's same-origin POST checks.
  const proxy = { '/api': { target, changeOrigin: false } };
  return {
    plugins: [react(), babel({ plugins: [require.resolve('babel-plugin-react-compiler')] }), tailwindcss()],
    server: {
      host: 'localhost',
      proxy,
      fs: {
        allow: [
          searchForWorkspaceRoot(projectDir),
          fileURLToPath(new URL('../src/core/eventRecords.ts', import.meta.url)),
        ],
      },
    },
    preview: { host: 'localhost', proxy },
  };
});
