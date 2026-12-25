import { access, open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunResult } from '../../src/core/run.ts';
import { ApiError } from './controller.ts';
import { ROOT } from '../paths.ts';

export async function readEventPage(path: string, cursor = 0) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new ApiError(400, 'Invalid event cursor');
  let file;
  try {
    file = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { cursor: 0, events: [], hasMore: false };
    throw error;
  }
  try {
    const size = (await file.stat()).size;
    const start = cursor > size ? 0 : cursor;
    let length = Math.min(262144, size - start);
    let buffer = Buffer.alloc(length);
    let count = (await file.read(buffer, 0, length, start)).bytesRead;
    let newline = buffer.lastIndexOf(10, count - 1);
    while (newline < 0 && count === length && length < size - start && length < 8_388_608) {
      length = Math.min(length * 2, size - start, 8_388_608);
      buffer = Buffer.alloc(length);
      count = (await file.read(buffer, 0, length, start)).bytesRead;
      newline = buffer.lastIndexOf(10, count - 1);
    }
    if (newline < 0) {
      if (count === 8_388_608)
        return {
          cursor: start + count,
          events: [
            {
              eventType: 'Notice',
              event: {
                message:
                  'An event exceeded the size limit, some content was skipped; See the raw log for the complete content.',
              },
            },
          ],
          hasMore: start + count < size,
        };
      return { cursor: start, events: [], hasMore: false };
    }
    const events = buffer
      .subarray(0, newline + 1)
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
    return { cursor: start + newline + 1, events, hasMore: start + newline + 1 < size };
  } finally {
    await file.close();
  }
}

export function safeRunId(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(value);
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function readRun(
  runId: string,
  root = ROOT,
): Promise<{ result: RunResult; spec: string; canPreview: boolean; logs: { build: boolean } } | null> {
  if (!safeRunId(runId)) return null;
  const outputDir = join(root, '.runs', runId);
  try {
    const result = JSON.parse(await readFile(join(outputDir, 'result.json'), 'utf8')) as RunResult;
    const prompt = JSON.parse(await readFile(join(outputDir, 'prompt.json'), 'utf8')) as {
      task?: { spec?: string };
    };
    return {
      result,
      spec: prompt.task?.spec ?? '',
      canPreview: await fileExists(join(outputDir, 'workspace', 'dist', 'index.html')),
      logs: { build: await fileExists(join(outputDir, 'build.log')) },
    };
  } catch {
    return null;
  }
}

export async function listRuns(
  root = ROOT,
): Promise<Array<{ result: RunResult; spec: string; canPreview: boolean; logs: { build: boolean } }>> {
  let names: string[];
  try {
    names = (await readdir(join(root, '.runs'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const entries = await Promise.all(
    names
      .sort()
      .reverse()
      .map((runId) => readRun(runId, root)),
  );
  return entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
}
