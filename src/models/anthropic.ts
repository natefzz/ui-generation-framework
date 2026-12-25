import Anthropic from '@anthropic-ai/sdk';
import type { Message } from '../core/prompt.ts';
import {
  ModelCallError,
  type TokenUsage,
  type ModelResponse,
  type ModelSettings,
  type Observer,
} from './types.ts';
import { providerExtraBody } from './parameters.ts';
// Anthropic Messages API via the official SDK. Streaming avoids HTTP timeouts on long outputs;
// cache_control on the system prompt lets repeated runs with the same prompt hit the prompt cache.
export async function generateWithAnthropic(
  messages: Message[],
  {
    url,
    baseUrl,
    apiKey,
    model,
    temperature,
    maxTokens,
    timeoutMs,
    transportRetries = 0,
    extraBody,
  }: ModelSettings,
  observer?: Observer,
  signal?: AbortSignal,
): Promise<ModelResponse> {
  if (!apiKey) throw new Error('Missing model API key; set the provider apiKeyEnv variable in .env');
  const client = new Anthropic({
    apiKey,
    baseURL: baseUrl ?? url.replace(/\/v1\/messages\/?$/, ''),
    timeout: timeoutMs,
    maxRetries: transportRetries,
    // SDK 1.x sends the key as Authorization: Bearer; also send x-api-key for gateways that only accept that header.
    defaultHeaders: { 'x-api-key': apiKey },
  });
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  const params = {
    ...providerExtraBody('anthropic', extraBody),
    model,
    max_tokens: maxTokens ?? 64000,
    ...(system ? { system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] } : {}),
    messages: messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({ role: 'user', content: message.content })),
    ...(temperature !== undefined ? { temperature } : {}),
  } as Anthropic.MessageStreamParams;
  const deadline = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  const started = Date.now();
  await observer?.('llm.request.started', { attempt: 1, model, protocol: 'anthropic' });
  let message: Anthropic.Message;
  try {
    message = await client.messages.stream(params, { signal: deadline }).finalMessage();
  } catch (error) {
    await observer?.('llm.request.failed', {
      attempt: 1,
      elapsedMs: Date.now() - started,
      retrying: false,
      ...(error instanceof Anthropic.APIError && error.status ? { httpStatus: error.status } : {}),
    });
    if (
      error instanceof Anthropic.APIConnectionTimeoutError ||
      (deadline.aborted && (deadline.reason as Error | undefined)?.name === 'TimeoutError')
    ) {
      throw new Error(
        `Model API request exceeded ${timeoutMs / 1000} seconds, increase the generation time limit or model request timeout`,
        { cause: error },
      );
    }
    if (error instanceof Anthropic.APIError)
      throw new Error(`Model API returned HTTP ${error.status}: ${error.message.slice(0, 500)}`, {
        cause: error,
      });
    throw error;
  }
  const cacheRead = message.usage.cache_read_input_tokens ?? 0;
  const cacheWrite = message.usage.cache_creation_input_tokens ?? 0;
  const promptTokens = message.usage.input_tokens + cacheRead + cacheWrite;
  const usage: TokenUsage = {
    prompt_tokens: promptTokens,
    completion_tokens: message.usage.output_tokens,
    total_tokens: promptTokens + message.usage.output_tokens,
    prompt_tokens_details: { cached_tokens: cacheRead, cache_creation_tokens: cacheWrite },
  };
  await observer?.('llm.request.finished', {
    attempt: 1,
    elapsedMs: Date.now() - started,
    usage,
    stopReason: message.stop_reason,
  });
  if (message.stop_reason === 'refusal')
    throw new ModelCallError(
      `The model refused the request (${message.stop_details?.category ?? 'unknown'})`,
      usage,
    );
  const content = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
  if (!content.trim()) throw new ModelCallError('Model API returned no text content', usage);
  return { content, usage };
}
