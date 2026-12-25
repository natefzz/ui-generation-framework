// openai: OpenAI Chat Completions (`{baseUrl}/chat/completions`).
// anthropic: Anthropic Messages (`{baseUrl}/v1/messages`); required for Claude models so prompt caching works.
export type ModelProtocol = 'openai' | 'anthropic';

export interface ModelSettings {
  url: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  apiKey?: string;
  model: string;
  agentStream?: boolean;
  temperature?: number;
  maxTokens?: number;
  timeoutMs: number;
  transportRetries?: number;
  extraBody?: Record<string, unknown>;
}

export interface ModelEntry {
  id: string;
  provider: string;
  agentModel?: string;
  settings: ModelSettings;
}

export interface TokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: Record<string, number>;
  completion_tokens_details?: Record<string, number>;
}

export interface ModelResponse {
  content: string;
  usage?: TokenUsage;
}
export class ModelCallError extends Error {
  constructor(
    message: string,
    public usage?: TokenUsage,
  ) {
    super(message);
  }
}

export type Observer = (type: string, data: Record<string, unknown>) => void | Promise<void>;
