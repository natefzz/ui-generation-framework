import type { Task, Message } from '../core/prompt.ts';
import type { ModelEntry, TokenUsage } from '../models/types.ts';
import type { GenerationBudget } from '../core/budget.ts';
import type { EventWriter } from '../core/events.ts';
import type { ExecutionEnvironment } from '../runtime/environment.ts';
import type { RuntimeSession } from '../runtime/harbor.ts';

export interface AgentSummary {
  stopReason:
    | 'finished'
    | 'iteration_limit'
    | 'timeout'
    | 'error'
    | 'tool_call_limit'
    | 'model_call_limit'
    | 'token_limit';
  sdkStatus?: string;
  sdkVersion?: string;
  sdkModel?: string;
  toolsVersion?: string;
  tools?: string[];
  conversationId?: string;
  actionCount?: number;
  observationCount?: number;
  modelCallCount?: number;
  iterationCount?: number;
  elapsedMs: number;
  metrics?: Record<string, unknown>;
  appliedParameters?: Record<string, unknown>;
  error?: string;
}

export interface GenerationContext {
  runId: string;
  outputDir: string;
  framework: string;
  task: Task;
  messages: Message[];
  model?: ModelEntry;
  responseFile?: string;
  budget: GenerationBudget;
  events: EventWriter;
  environment: ExecutionEnvironment;
  runtime?: RuntimeSession;
  signal?: AbortSignal;
}
export interface GenerationOutput {
  files: Map<string, string>;
  usage?: TokenUsage;
  agent?: AgentSummary;
  stopReason: string;
}
export class GenerationError extends Error {
  constructor(
    message: string,
    public status: string,
    public stopReason: string,
    public usage?: TokenUsage,
    public agent?: AgentSummary,
  ) {
    super(message);
  }
}
export interface Generator {
  id: string;
  version: string;
  generate(context: GenerationContext): Promise<GenerationOutput>;
}
