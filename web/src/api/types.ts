// Public HTTP contract. This project never imports the benchmark implementation.
export type Backend = 'direct' | 'openhands' | 'claude-code';
export type Framework = 'react' | 'vanilla';
export type AgentEvent = { eventType: string; event: Record<string, unknown> };
export type EventRecord = Record<string, unknown>;
export type EventPage = { cursor: number; events: EventRecord[]; hasMore: boolean };
export type Capture = {
  route: string;
  viewport: string;
  screenshot: string | null;
  status: number | null;
  pageErrors?: string[];
  navigationError?: string | null;
  horizontalOverflow?: boolean | null;
};
export type RunEntry = {
  result: {
    runId: string;
    taskId: string;
    model: string;
    framework: Framework;
    backend: Backend;
    status: string;
    phase?: string;
    startedAt?: string;
    updatedAt?: string;
    finishedAt?: string;
    simulated?: boolean;
    simulationMode?: 'docker' | 'local';
    error?: string;
    files?: string[];
    discoveredRoutes?: string[];
    captures?: Capture[];
    generationStopReason?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    agent?: {
      iterationCount?: number;
      actionCount?: number;
      modelCallCount?: number;
      stopReason?: string;
      conversationId?: string;
      cost?: number;
      appliedParameters?: Record<string, unknown>;
    };
    batch?: { batchId: string };
    [key: string]: unknown;
  };
  spec: string;
  canPreview: boolean;
  logs: { build: boolean };
};
export type ActivityStatus = { activeRunId: string | null; activeBatchId: string | null };
export type Catalog = ActivityStatus & {
  tasks: { path: string; id: string; spec: string; language: string }[];
  models: {
    id: string;
    provider: string;
    model: string;
    configuration: {
      agentStream: boolean | null;
      maxTokens: number | null;
      reasoningEffort: string | null;
      transportRetries: number;
    };
  }[];
  backends: { id: Backend; label: string }[];
  errors: string[];
  traceUrl: string | null;
  openhands: { available: boolean; message: string };
  claudeCode: { available: boolean; message: string };
  defaults: { framework: Framework; backend: Backend; maxIterations: number; timeoutMs: number };
};
export type BatchConfig = {
  id: string;
  tasks: string[];
  models: string[];
  backends: Backend[];
  frameworks: Framework[];
  nAttempts: number;
  concurrency: number;
  agentOptions: { maxIterations: number; timeoutMs: number; [key: string]: unknown };
  providerConcurrency?: Record<string, number>;
  modelConcurrency?: Record<string, number>;
};
export type BatchEntry = {
  manifest: {
    batchId: string;
    createdAt: string;
    config: BatchConfig;
    simulated?: boolean;
    simulationMode?: 'docker' | 'local';
    trials?: {
      trialId: string;
      taskPath: string;
      taskId: string;
      modelId: string;
      backend: Backend;
      framework: Framework;
      attempt: number;
    }[];
  };
  state: {
    status: string;
    trials?: Record<string, { execution: number; runId: string; state: string; status?: string }[]>;
    summary: {
      planned: number;
      queued: number;
      running: number;
      finished: number;
      interrupted: number;
      results: Record<string, number>;
    };
  };
  error?: string;
};
