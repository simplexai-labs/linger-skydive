export interface TokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
}

export type ReportedTokenState =
  | "known_positive"
  | "observed_zero"
  | "missing";

export interface TokenPricingRates {
  readonly inputPerMillionUsd: number;
  readonly cachedInputPerMillionUsd?: number;
  readonly outputPerMillionUsd: number;
}

export function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function classifyReportedTokenCount(
  value: number | undefined,
): ReportedTokenState {
  if (value === undefined) return "missing";
  return value > 0 ? "known_positive" : "observed_zero";
}

/** Absence means unknown. A cache hit count is a subset of the total input. */
export function reportedTokens(
  inputTokens: unknown,
  outputTokens: unknown,
  cachedInputTokens: unknown,
): TokenUsage {
  const inputAbsent = inputTokens === undefined || inputTokens === null;
  const validInput = tokenCount(inputTokens);
  return {
    ...(validInput ? { inputTokens } : {}),
    ...(tokenCount(outputTokens) ? { outputTokens } : {}),
    ...(tokenCount(cachedInputTokens) &&
    (inputAbsent || (validInput && cachedInputTokens <= inputTokens))
      ? { cachedInputTokens }
      : {}),
  };
}

/**
 * Computes uncached fresh input tokens when total `inputTokens` already
 * includes `cachedInputTokens`. Never double-adds cached tokens.
 */
export function computeUncachedInputTokens(
  usage: TokenUsage,
): number | undefined {
  if (usage.inputTokens === undefined) return undefined;
  const cached =
    usage.cachedInputTokens !== undefined
      ? Math.min(usage.inputTokens, Math.max(0, usage.cachedInputTokens))
      : 0;
  return Math.max(0, usage.inputTokens - cached);
}

/**
 * Computes dollar cost for a reported token usage snapshot without ever
 * double-adding `cachedInputTokens` onto total `inputTokens`.
 */
export function computeTokenUsageCost(
  usage: TokenUsage,
  rates: TokenPricingRates,
): number | undefined {
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) {
    return undefined;
  }
  const totalInput = usage.inputTokens ?? 0;
  const cachedInput =
    usage.cachedInputTokens !== undefined
      ? Math.min(totalInput, Math.max(0, usage.cachedInputTokens))
      : 0;
  const uncachedInput = Math.max(0, totalInput - cachedInput);
  const output = usage.outputTokens ?? 0;
  const cachedRate =
    rates.cachedInputPerMillionUsd ?? rates.inputPerMillionUsd;
  const totalUsd =
    (uncachedInput * rates.inputPerMillionUsd +
      cachedInput * cachedRate +
      output * rates.outputPerMillionUsd) /
    1_000_000;
  return Number(totalUsd.toFixed(8));
}
