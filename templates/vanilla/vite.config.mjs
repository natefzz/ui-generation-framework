import { defineConfig } from 'vite';
import { readdirSync } from 'node:fs';
import { resolve, relative } from 'node:path';

function htmlEntries(dir, root = dir) {
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!['node_modules', 'dist', 'public', 'src'].includes(entry.name)) {
        result.push(...htmlEntries(resolve(dir, entry.name), root));
      }
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      const absolute = resolve(dir, entry.name);
      result.push([relative(root, absolute), absolute]);
    }
  }
  return result;
}

export default defineConfig({
  build: {
    rolldownOptions: {
      input: Object.fromEntries(htmlEntries(process.cwd()))
    }
  }
});
