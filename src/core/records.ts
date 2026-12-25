import { writeFile, rename } from 'node:fs/promises';

export async function atomicJson(path: string, data: unknown) {
  await writeFile(path + '.tmp', JSON.stringify(data, null, 2));
  await rename(path + '.tmp', path);
}
