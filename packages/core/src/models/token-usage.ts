export interface TokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
}

export function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Absence means unknown. A cache hit count is a subset of the total input. */
export function reportedTokens(
  inputTokens: unknown,
  outputTokens: unknown,
  cachedInputTokens: unknown,
): TokenUsage {
  return {
    ...(tokenCount(inputTokens) ? { inputTokens } : {}),
    ...(tokenCount(outputTokens) ? { outputTokens } : {}),
    ...(tokenCount(cachedInputTokens) &&
    (inputTokens === undefined ||
      (tokenCount(inputTokens) && cachedInputTokens <= inputTokens))
      ? { cachedInputTokens }
      : {}),
  };
}
