export type DualGearReasoningEffort = "none" | "low" | "medium" | "high";

export type ReflectMode = "always" | "on_error" | "never";

export interface FullDuplexRuntimeTuning {
  // Dual-gear
  readonly actionMaxTokens: number;
  readonly fastTemperature: number;
  readonly reflexReasoningEffort: DualGearReasoningEffort;
  readonly reflexEnableThinking: boolean;
  readonly reflectMaxTokens: number;
  readonly slowTemperature: number;
  readonly arbiterReasoningEffort: DualGearReasoningEffort;
  readonly arbiterEnableThinking: boolean;
  readonly reflectMode: ReflectMode;
  readonly maxStepsPerTask: number;
  readonly fastBurstMaxSteps: number;

  // Prefix & KV cache
  readonly evictHighRatio: number;
  readonly rolloverIdleRatio: number;
  readonly evictTargetRatio: number;
  readonly prefillOnRollover: boolean;
  readonly imageTokenEstimate: number;

  // Vision & dynamic perception
  readonly watchMaxEdge: number;
  readonly jpegQuality: number;
  readonly postActionSettleMs: number;
  readonly postActionFreshTimeoutMs: number;
  readonly proactiveScreenWatch: boolean;
  readonly watchMinIntervalMs: number;
  readonly watchMinChangeRatio: number;
  readonly watchPostActionCooldownMs: number;
  readonly activeStreamMinIntervalMs: number;
  readonly activeStreamMinChangeRatio: number;
  readonly thinkFrameIntervalMs: number;

  // Speculative partial
  readonly earlyActionOnPartial: boolean;
  readonly earlyActionMinChars: number;
  readonly earlyActionMaxPerUtterance: number;

  // Arbiter shell probe & companion receipts
  readonly allowSlowShell: boolean;
  readonly slowShellTimeoutMs: number;
  readonly slowMaxToolRounds: number;
  readonly receiptTimeoutMs: number;
}

export const DEFAULT_FULL_DUPLEX_TUNING: Readonly<FullDuplexRuntimeTuning> =
  Object.freeze({
    // Dual-gear
    actionMaxTokens: 768,
    fastTemperature: 0.1,
    reflexReasoningEffort: "none",
    reflexEnableThinking: false,
    reflectMaxTokens: 6144,
    slowTemperature: 0.4,
    arbiterReasoningEffort: "low",
    arbiterEnableThinking: true,
    reflectMode: "always",
    maxStepsPerTask: 36,
    fastBurstMaxSteps: 12,

    // Prefix & KV cache
    evictHighRatio: 0.90,
    rolloverIdleRatio: 0.85,
    evictTargetRatio: 0.50,
    prefillOnRollover: true,
    imageTokenEstimate: 900,

    // Vision & dynamic perception
    watchMaxEdge: 1280,
    jpegQuality: 65,
    postActionSettleMs: 180,
    postActionFreshTimeoutMs: 400,
    proactiveScreenWatch: true,
    watchMinIntervalMs: 600,
    watchMinChangeRatio: 0.03,
    watchPostActionCooldownMs: 800,
    activeStreamMinIntervalMs: 120,
    activeStreamMinChangeRatio: 0.012,
    thinkFrameIntervalMs: 220,

    // Speculative partial
    earlyActionOnPartial: true,
    earlyActionMinChars: 3,
    earlyActionMaxPerUtterance: 5,

    // Arbiter shell probe & companion receipts
    allowSlowShell: true,
    slowShellTimeoutMs: 30_000,
    slowMaxToolRounds: 12,
    receiptTimeoutMs: 5_000,
  });

export function createFullDuplexTuning(
  overrides: Partial<FullDuplexRuntimeTuning> = {},
): FullDuplexRuntimeTuning {
  const definedEntries = Object.entries(overrides).filter(
    ([, value]) => value !== undefined,
  );
  return {
    ...DEFAULT_FULL_DUPLEX_TUNING,
    ...(Object.fromEntries(definedEntries) as Partial<FullDuplexRuntimeTuning>),
  };
}
