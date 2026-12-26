export interface GenerationBudget {
  maxIterations: number;
  timeoutMs: number;
  maxToolCalls?: number;
  maxModelCalls?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

export const DEFAULT_BUDGET = Object.freeze({ maxIterations: 100, timeoutMs: 600_000 });
export function validateBudget(value: GenerationBudget): void {
  const allowed = new Set([
    'maxIterations',
    'timeoutMs',
    'maxToolCalls',
    'maxModelCalls',
    'maxInputTokens',
    'maxOutputTokens',
  ]);
  for (const [key, count] of Object.entries(value)) {
    if (!allowed.has(key)) throw new Error(`Unsupported budget parameter: ${key}`);
    if (count !== undefined && (!Number.isSafeInteger(count) || count <= 0 || count > 2_147_483_647))
      throw new Error(`${key} must be a positive integer no greater than 2147483647`);
  }
}
