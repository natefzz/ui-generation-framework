import type { Message } from '../core/prompt.ts';
import type { ModelSettings, ModelResponse, Observer } from './types.ts';
import { generateWithAnthropic } from './anthropic.ts';
import { generateWithOpenAI } from './openai.ts';
export async function generateWithModel(
  messages: Message[],
  settings: ModelSettings,
  observer?: Observer,
  signal?: AbortSignal,
): Promise<ModelResponse> {
  return settings.protocol === 'anthropic'
    ? generateWithAnthropic(messages, settings, observer, signal)
    : generateWithOpenAI(messages, settings, observer, signal);
}
