import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateWithModel } from '../models/client.ts';
import { ModelCallError } from '../models/types.ts';
import { parseFiles } from '../validation/output.ts';
import { GenerationError, type Generator } from './types.ts';

export const directGenerator: Generator = {
  id: 'direct',
  version: '1',
  async generate(context) {
    let response: string, usage;
    try {
      if (context.responseFile) response = await readFile(context.responseFile, 'utf8');
      else {
        const generated = await generateWithModel(
          context.messages,
          { ...context.model!.settings, timeoutMs: context.budget.timeoutMs },
          (type, data) => context.events.emit(type, data),
          context.signal,
        );
        response = generated.content;
        usage = generated.usage;
      }
    } catch (error) {
      throw new GenerationError(
        String(error),
        'model_error',
        'model_error',
        error instanceof ModelCallError ? error.usage : undefined,
      );
    }
    await writeFile(join(context.outputDir, 'raw_response.txt'), context.events.redact(response));
    try {
      return { files: parseFiles(response, context.framework), usage, stopReason: 'completed' };
    } catch (error) {
      throw new GenerationError(String(error), 'format_error', 'completed', usage);
    }
  },
};
