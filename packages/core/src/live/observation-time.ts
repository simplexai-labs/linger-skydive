import type { LiveActionResult, LiveClock, LiveFrame } from "./types.js";

/** Preserve deterministic clocks supplied by tests and replay. */
export function hostMonotonicClock(clock: LiveClock = Date.now): LiveClock {
  return clock === Date.now ? () => performance.now() : clock;
}

export type ActionBoundary = Pick<
  LiveActionResult,
  "completedMonotonicMs" | "settledFrameSeq"
>;

/**
 * Single-clock-domain action timing snapshot (native companion monotonic ms).
 * Ages are computed strictly within the native monotonic clock domain so
 * wall-clock skew between host and companion can never corrupt measurements.
 */
export interface ActionTimingTelemetry {
  /** Native monotonic capture time of the frame shown to the model (`F0`). */
  readonly tModelMs?: number;
  /** Native monotonic capture time of the latest frame observed before dispatch (`F_now`). */
  readonly tObservedMs?: number;
  /** Native monotonic time when companion started executing the action. */
  readonly tDispatchMs?: number;
  /** Native monotonic time when companion completed the action (`t_effect`). */
  readonly tEffectMs?: number;
  /** `tDispatchMs - tModelMs` (>= 0) when both are in the native monotonic clock. */
  readonly modelFrameAgeMs?: number;
  /** `tDispatchMs - tObservedMs` (>= 0) when both are in the native monotonic clock. */
  readonly executionFrameAgeMs?: number;
  /** `tEffectMs - tDispatchMs` (>= 0) when both are in the native monotonic clock. */
  readonly nativeExecMs?: number;
  /** Native local vision processing time (ms) reported by companion, if any. */
  readonly localVisionProcessMs?: number;
}

function finiteMs(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function computeActionTiming(input: {
  readonly modelFrame?: Pick<LiveFrame, "captureMonotonicMs">;
  readonly observedFrame?: Pick<LiveFrame, "captureMonotonicMs">;
  readonly result?: Pick<
    LiveActionResult,
    | "startedMonotonicMs"
    | "completedMonotonicMs"
    | "observedMonotonicMs"
    | "localVisionProcessMs"
  >;
}): ActionTimingTelemetry {
  const tModelMs = finiteMs(input.modelFrame?.captureMonotonicMs);
  const tObservedMs =
    finiteMs(input.result?.observedMonotonicMs) ??
    finiteMs(input.observedFrame?.captureMonotonicMs) ??
    tModelMs;
  const tDispatchMs = finiteMs(input.result?.startedMonotonicMs);
  const tEffectMs = finiteMs(input.result?.completedMonotonicMs);
  const localVisionProcessMs = finiteMs(input.result?.localVisionProcessMs);

  const modelFrameAgeMs =
    tDispatchMs !== undefined && tModelMs !== undefined
      ? Math.max(0, Number((tDispatchMs - tModelMs).toFixed(1)))
      : undefined;
  const executionFrameAgeMs =
    tObservedMs !== undefined && tDispatchMs !== undefined
      ? tObservedMs > tDispatchMs && tEffectMs !== undefined
        ? Math.max(0, Number((tEffectMs - tObservedMs).toFixed(1)))
        : Math.max(0, Number((tDispatchMs - tObservedMs).toFixed(1)))
      : undefined;
  const nativeExecMs =
    tEffectMs !== undefined && tDispatchMs !== undefined
      ? Math.max(0, Number((tEffectMs - tDispatchMs).toFixed(1)))
      : undefined;

  return {
    ...(tModelMs !== undefined ? { tModelMs } : {}),
    ...(tObservedMs !== undefined ? { tObservedMs } : {}),
    ...(tDispatchMs !== undefined ? { tDispatchMs } : {}),
    ...(tEffectMs !== undefined ? { tEffectMs } : {}),
    ...(modelFrameAgeMs !== undefined ? { modelFrameAgeMs } : {}),
    ...(executionFrameAgeMs !== undefined ? { executionFrameAgeMs } : {}),
    ...(nativeExecMs !== undefined ? { nativeExecMs } : {}),
    ...(localVisionProcessMs !== undefined ? { localVisionProcessMs } : {}),
  };
}

/** True only with native evidence. Undefined lets legacy peers use a host
 * fallback for display, never for an action-relative change claim. */
export function capturedAfterAction(
  frame: LiveFrame,
  { completedMonotonicMs, settledFrameSeq }: ActionBoundary,
): boolean | undefined {
  const settled = settledFrameSeq !== undefined && settledFrameSeq > 0;
  if (settled && frame.companionSeq < settledFrameSeq) return false;
  if (
    completedMonotonicMs !== undefined &&
    frame.captureMonotonicMs !== undefined
  )
    return frame.captureMonotonicMs >= completedMonotonicMs;
  if (settled) return true;
  return completedMonotonicMs === undefined ? undefined : false;
}
