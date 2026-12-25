import type { Message } from '../core/prompt.ts';
import {
  ModelCallError,
  type TokenUsage,
  type ModelResponse,
  type ModelSettings,
  type Observer,
} from './types.ts';
function tokenUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const usage: TokenUsage = {};
  const isCount = (count: unknown): count is number =>
    typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens'] as const) {
    if (isCount(source[key])) usage[key] = source[key];
  }
  for (const key of ['prompt_tokens_details', 'completion_tokens_details'] as const) {
    const detail = source[key];
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) continue;
    const counts = Object.fromEntries(Object.entries(detail).filter(([, count]) => isCount(count))) as Record<
      string,
      number
    >;
    if (Object.keys(counts).length) usage[key] = counts;
  }
  return Object.keys(usage).length ? usage : undefined;
}

export async function generateWithOpenAI(
  messages: Message[],
  { url, apiKey, model, temperature, maxTokens, timeoutMs, transportRetries = 0, extraBody }: ModelSettings,
  observer?: Observer,
  signal?: AbortSignal,
): Promise<ModelResponse> {
  const body: { model: string; messages: Message[]; temperature?: number; max_tokens?: number } = {
    ...extraBody,
    model,
    messages,
  };
  if (temperature !== undefined) body.temperature = temperature;
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  const deadline = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    await observer?.('llm.request.started', { attempt: attempt + 1, model });
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: deadline,
      });
      const payload = (await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      })) as { choices?: Array<{ message?: { content?: unknown } }>; usage?: unknown } | null;
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < transportRetries) {
          await observer?.('llm.request.failed', {
            attempt: attempt + 1,
            httpStatus: response.status,
            retrying: true,
          });
          await new Promise<void>((resolve, reject) => {
            if (deadline.aborted) {
              reject(deadline.reason);
              return;
            }
            const aborted = () => {
              clearTimeout(timer);
              reject(deadline.reason);
            };
            const timer = setTimeout(
              () => {
                deadline.removeEventListener('abort', aborted);
                resolve();
              },
              Math.min(1000 * 2 ** attempt, 8000),
            );
            deadline.addEventListener('abort', aborted, { once: true });
          });
          continue;
        }
        throw new Error(
          `Model API returned HTTP ${response.status}: ${JSON.stringify(payload)?.slice(0, 500)}`,
        );
      }
      const usage = tokenUsage(payload?.usage);
      await observer?.('llm.request.finished', {
        attempt: attempt + 1,
        elapsedMs: Date.now() - started,
        ...(usage ? { usage } : {}),
      });
      const content = payload?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim())
        throw new ModelCallError('Model API returned no text content', usage);
      return { content, ...(usage ? { usage } : {}) };
    } catch (error) {
      await observer?.('llm.request.failed', {
        attempt: attempt + 1,
        elapsedMs: Date.now() - started,
        retrying: false,
      });
      if (error instanceof Error && error.name === 'TimeoutError')
        throw new Error(
          `Model API request exceeded ${timeoutMs / 1000} seconds, increase the generation time limit or model request timeout`,
          { cause: error },
        );
      throw error;
    }
  }
}
