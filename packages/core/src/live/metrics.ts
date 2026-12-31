/**
 * Live runtime counters and the full-duplex runtime snapshot (spec §14).
 *
 * `LiveMetrics` is the single sink shared by the loop, the frame store and
 * the trigger router. It never throws and never blocks; the host reads it via
 * `snapshot()` for `getFullDuplexRuntimeSnapshot()` and the task log lines.
 */
import type { ProviderProfileKey } from "../models/provider-matrix.js";
import type { VoiceVadBackend } from "../voice/voice-session.js";
import type {
  FastStepTimingSample,
  LiveCounterName,
  LiveMetricsSink,
  ObservationEvent,
  Usage,
  VisualPipelineRateKind,
} from "./types.js";

export const LIVE_COUNTER_NAMES: readonly LiveCounterName[] = Object.freeze([
  "dualGearTurns",
  "slowGearCalls",
  "framesIngested",
  "motionSamplesRecorded",
  "proactiveWatchChecks",
  "speculativePrefetches",
  "liveFramePushes",
  "toolRounds",
  "evictions",
  "prefills",
]);

export type LiveCounters = Record<LiveCounterName, number>;

export type LiveMetricsTargetOs = "macos" | "windows" | "linux";

/**
 * Ledger view reported in the runtime snapshot; supplied lazily by the host.
 * Named `LiveMetricsLedgerView` so it never collides with `LiveLedgerStats`
 * exported by `live/ledger.ts`.
 */
export interface LiveMetricsLedgerView {
  readonly messages: number;
  readonly tokensEstimate: number;
  readonly evictions?: number;
  readonly cacheHitRatio?: number;
  readonly promptTokensTotal?: number;
  readonly cachedTokensTotal?: number;
}

export interface VoiceTriageMetricsSnapshot {
  readonly stop: number;
  readonly drop: number;
  readonly steer: number;
  readonly soft_steer: number;
  readonly hard_steer: number;
  readonly new_task: number;
  readonly progress_query: number;
  readonly queue_task: number;
  readonly clarify: number;
  readonly holdCount: number;
  readonly holdBypassCount: number;
  readonly holdDurationP95Ms: number;
  readonly speechGateQueuedCount: number;
  readonly speechGateStallMsP95: number;
  readonly partialStopLatencyMs?: number;
}

export interface LatencySummaryStats {
  readonly count: number;
  readonly p50Ms: number;
  readonly p90Ms: number;
  readonly p99Ms: number;
  readonly avgMs: number;
  readonly maxMs: number;
}

export interface FastStepStageBreakdown {
  readonly captureResize?: LatencySummaryStats;
  readonly visionJoin?: LatencySummaryStats;
  readonly modelTtft?: LatencySummaryStats;
  readonly firstCmd?: LatencySummaryStats;
  readonly modelDecode?: LatencySummaryStats;
  readonly roiZoom?: LatencySummaryStats;
  readonly actionExec?: LatencySummaryStats;
  readonly settleWait?: LatencySummaryStats;
  readonly modelFrameAge?: LatencySummaryStats;
  readonly executionFrameAge?: LatencySummaryStats;
  readonly localVisionProcess?: LatencySummaryStats;
}

export interface VisualPrimitiveUsageSnapshot {
  readonly dispatched: number;
  readonly succeeded: number;
  readonly byOperation: Readonly<Record<string, number>>;
  readonly byStatus: Readonly<Record<string, number>>;
}

export interface VisualPipelineMetricsSnapshot {
  readonly jpegPublishedFrames: number;
  readonly modelVisionOfferedFrames: number;
  readonly jpegPublishFps?: number;
  readonly modelVisionOfferFps?: number;
  readonly nativeCaptureFps?: number;
  readonly localControlFps?: number;
  readonly visualPrimitives?: VisualPrimitiveUsageSnapshot;
}

export interface FastTtftTelemetrySnapshot {
  readonly all?: LatencySummaryStats;
  readonly firstStep?: LatencySummaryStats;
  readonly continuation?: LatencySummaryStats;
  readonly visionJoined?: LatencySummaryStats;
  readonly cold?: LatencySummaryStats;
  readonly stages?: FastStepStageBreakdown;
}

export function summarizeLatencySamples(
  samples: readonly number[],
): LatencySummaryStats | undefined {
  const clean = samples.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (clean.length === 0) return undefined;
  const sorted = [...clean].sort((a, b) => a - b);
  const pick = (pct: number): number => {
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil(sorted.length * pct) - 1),
    );
    return Number((sorted[idx] ?? 0).toFixed(1));
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    p50Ms: pick(0.5),
    p90Ms: pick(0.9),
    p99Ms: pick(0.99),
    avgMs: Number((sum / sorted.length).toFixed(1)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(1)),
  };
}

export interface FullDuplexRuntimeSnapshot extends Readonly<LiveCounters> {
  readonly observations?: Readonly<Partial<Record<ObservationEvent, number>>>;
  readonly activeProviderProfile: ProviderProfileKey;
  readonly ledgerMessages: number;
  readonly ledgerTokensEstimate: number;
  readonly lastTtftMs?: number;
  readonly fastTtft?: FastTtftTelemetrySnapshot;
  readonly visualPipeline?: VisualPipelineMetricsSnapshot;
  readonly lastTaskTotalMs?: number;
  /** cached_tokens / prompt_tokens summed over the whole session (0 when unknown). */
  readonly cacheHitRatio: number;
  readonly promptTokens: number;
  readonly cachedTokens: number;
  readonly completionTokens: number;
  readonly tasksCompleted: number;
  readonly commandsDispatched: number;
  readonly commandErrors: number;
  readonly leaseAcquisitions: number;
  readonly targetOs: LiveMetricsTargetOs;
  /** Backward-compatible desktop diagnostics fields. */
  readonly framesDeduped: number;
  readonly onsetAnchorsLocked: number;
  readonly failoverSwitches: number;
  readonly vaultEnabled: boolean;
  readonly vaultRecordCount: number;
  readonly prefixLedgerMessages: number;
  readonly vadBackend?: VoiceVadBackend;
  readonly speechGateQueuedCount: number;
  readonly speechGateStallMsP95: number;
  readonly partialStopLatencyMs?: number;
  readonly voiceTriage: VoiceTriageMetricsSnapshot;
}

export interface LiveMetricsOptions {
  readonly providerProfile?: () => ProviderProfileKey;
  readonly ledgerStats?: () => LiveMetricsLedgerView | undefined;
  readonly targetOs?: LiveMetricsTargetOs;
  readonly vaultEnabled?: boolean;
  readonly vaultRecordCount?: () => number;
  readonly vadBackend?: () => VoiceVadBackend | undefined;
}

function defaultTargetOs(): LiveMetricsTargetOs {
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return "macos";
}

function emptyCounters(): LiveCounters {
  const counters = {} as LiveCounters;
  for (const name of LIVE_COUNTER_NAMES) counters[name] = 0;
  return counters;
}

function finiteNonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

export class LiveMetrics implements LiveMetricsSink {
  #counters: LiveCounters = emptyCounters();
  #observations: Partial<Record<ObservationEvent, number>> = {};

  recordObservation(event: ObservationEvent): void {
    this.#observations[event] = (this.#observations[event] ?? 0) + 1;
  }
  #promptTokens = 0;
  #cachedTokens = 0;
  #completionTokens = 0;
  #lastTtftMs: number | undefined;
  #lastTaskTotalMs: number | undefined;
  #tasksCompleted = 0;
  #commandsDispatched = 0;
  #commandErrors = 0;
  #leaseAcquisitions = 0;
  #framesDeduped = 0;
  #onsetAnchorsLocked = 0;
  #failoverSwitches = 0;
  #voiceTriageCounts = {
    stop: 0,
    drop: 0,
    soft_steer: 0,
    hard_steer: 0,
    new_task: 0,
    progress_query: 0,
    queue_task: 0,
    clarify: 0,
  };
  #speechHoldCount = 0;
  #speechHoldBypassCount = 0;
  #speechHoldDurationsMs: number[] = [];
  #speechGateQueuedCount = 0;
  #speechGateStallDurationsMs: number[] = [];
  #lastPartialStopLatencyMs: number | undefined;
  #fastTtftAllMs: number[] = [];
  #fastTtftFirstStepMs: number[] = [];
  #fastTtftContinuationMs: number[] = [];
  #fastTtftVisionJoinedMs: number[] = [];
  #fastTtftColdMs: number[] = [];
  #stageCaptureResizeMs: number[] = [];
  #stageVisionJoinMs: number[] = [];
  #stageFirstCmdMs: number[] = [];
  #stageModelDecodeMs: number[] = [];
  #stageRoiZoomMs: number[] = [];
  #stageActionExecMs: number[] = [];
  #stageSettleWaitMs: number[] = [];
  #stageModelFrameAgeMs: number[] = [];
  #stageExecutionFrameAgeMs: number[] = [];
  #stageLocalVisionProcessMs: number[] = [];
  #jpegPublishedFrames = 0;
  #modelVisionOfferedFrames = 0;
  #jpegPublishTimestamps: number[] = [];
  #modelVisionOfferTimestamps: number[] = [];
  #reportedNativeCaptureFps: number | undefined;
  #reportedLocalControlFps: number | undefined;
  #visualPrimitiveDispatched = 0;
  #visualPrimitiveSucceeded = 0;
  #visualPrimitiveByOp: Record<string, number> = {};
  #visualPrimitiveByStatus: Record<string, number> = {};
  #providerProfile: () => ProviderProfileKey;
  #ledgerStats: () => LiveMetricsLedgerView | undefined;
  readonly #targetOs: LiveMetricsTargetOs;
  readonly #vaultEnabled: boolean;
  #vaultRecordCount: () => number;
  #vadBackend: () => VoiceVadBackend | undefined;

  constructor(options: LiveMetricsOptions = {}) {
    this.#providerProfile =
      options.providerProfile ?? (() => "openai-compatible");
    this.#ledgerStats = options.ledgerStats ?? (() => undefined);
    this.#targetOs = options.targetOs ?? defaultTargetOs();
    this.#vaultEnabled = options.vaultEnabled ?? false;
    this.#vaultRecordCount = options.vaultRecordCount ?? (() => 0);
    this.#vadBackend = options.vadBackend ?? (() => undefined);
  }

  /** Late binding: the ledger and model may be created after the sink. */
  bind(options: Omit<LiveMetricsOptions, "targetOs" | "vaultEnabled">): void {
    if (options.providerProfile) {
      this.#providerProfile = options.providerProfile;
    }
    if (options.ledgerStats) {
      this.#ledgerStats = options.ledgerStats;
    }
    if (options.vaultRecordCount) {
      this.#vaultRecordCount = options.vaultRecordCount;
    }
    if (options.vadBackend) {
      this.#vadBackend = options.vadBackend;
    }
  }

  /** Sets the active provider profile directly on startup and hot-swaps. */
  setProviderProfile(profile: ProviderProfileKey): void {
    this.#providerProfile = () => profile;
  }

  increment(counter: LiveCounterName, by = 1): void {
    if (!(counter in this.#counters)) return;
    if (!Number.isFinite(by) || by <= 0) return;
    this.#counters[counter] += by;
  }

  recordUsage(usage: Usage): void {
    const prompt = finiteNonNegative(usage.promptTokens);
    const completion = finiteNonNegative(usage.completionTokens);
    const cached = Math.min(finiteNonNegative(usage.cachedTokens), prompt);
    this.#promptTokens += prompt;
    this.#completionTokens += completion;
    this.#cachedTokens += cached;
  }

  recordTtft(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) {
      this.#lastTtftMs = Math.round(ms);
    }
  }

  #pushBoundedLatency(bucket: number[], ms: number | undefined): void {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return;
    bucket.push(Number(ms.toFixed(1)));
    if (bucket.length > 256) {
      bucket.splice(0, bucket.length - 256);
    }
  }

  recordFastStepTiming(sample: FastStepTimingSample): void {
    if (
      typeof sample.ttftMs === "number" &&
      Number.isFinite(sample.ttftMs) &&
      sample.ttftMs >= 0
    ) {
      this.#pushBoundedLatency(this.#fastTtftAllMs, sample.ttftMs);
      if (sample.firstStep === true) {
        this.#pushBoundedLatency(this.#fastTtftFirstStepMs, sample.ttftMs);
      } else if (sample.firstStep === false) {
        this.#pushBoundedLatency(this.#fastTtftContinuationMs, sample.ttftMs);
      }
      if (sample.visionJoined === true) {
        this.#pushBoundedLatency(this.#fastTtftVisionJoinedMs, sample.ttftMs);
      } else if (sample.visionJoined === false) {
        this.#pushBoundedLatency(this.#fastTtftColdMs, sample.ttftMs);
      }
    }
    this.#pushBoundedLatency(this.#stageVisionJoinMs, sample.visionJoinMs);
    this.#pushBoundedLatency(this.#stageFirstCmdMs, sample.firstCmdMs);
    this.#pushBoundedLatency(this.#stageModelDecodeMs, sample.modelDecodeMs);
    this.#pushBoundedLatency(this.#stageRoiZoomMs, sample.roiZoomMs);
    this.#pushBoundedLatency(this.#stageActionExecMs, sample.actionExecMs);
    this.#pushBoundedLatency(this.#stageSettleWaitMs, sample.settleWaitMs);
    this.#pushBoundedLatency(
      this.#stageModelFrameAgeMs,
      sample.modelFrameAgeMs,
    );
    this.#pushBoundedLatency(
      this.#stageExecutionFrameAgeMs,
      sample.executionFrameAgeMs,
    );
    this.#pushBoundedLatency(
      this.#stageLocalVisionProcessMs,
      sample.localVisionProcessMs,
    );
  }

  recordVisualPipelineFrame(
    kind: VisualPipelineRateKind,
    reportedFps?: number,
    nowMs = performance.now(),
  ): void {
    const cleanFps =
      typeof reportedFps === "number" &&
      Number.isFinite(reportedFps) &&
      reportedFps >= 0
        ? Number(reportedFps.toFixed(1))
        : undefined;
    if (kind === "nativeCapture") {
      if (cleanFps !== undefined) this.#reportedNativeCaptureFps = cleanFps;
      return;
    }
    if (kind === "localControl") {
      if (cleanFps !== undefined) this.#reportedLocalControlFps = cleanFps;
      return;
    }
    const pushStamp = (list: number[]): void => {
      list.push(nowMs);
      const cutoff = nowMs - 2_000;
      while (list.length > 0 && list[0]! < cutoff) {
        list.shift();
      }
      if (list.length > 128) {
        list.splice(0, list.length - 128);
      }
    };
    if (kind === "jpegPublish") {
      this.#jpegPublishedFrames += 1;
      pushStamp(this.#jpegPublishTimestamps);
    } else if (kind === "modelVisionOffer") {
      this.#modelVisionOfferedFrames += 1;
      pushStamp(this.#modelVisionOfferTimestamps);
    }
  }

  #computeRollingFps(timestamps: readonly number[]): number | undefined {
    if (timestamps.length < 2) return undefined;
    const spanMs = timestamps[timestamps.length - 1]! - timestamps[0]!;
    if (!Number.isFinite(spanMs) || spanMs <= 0) return undefined;
    return Number((((timestamps.length - 1) * 1000) / spanMs).toFixed(1));
  }

  #buildVisualPipelineSnapshot(): VisualPipelineMetricsSnapshot | undefined {
    const jpegPublishFps = this.#computeRollingFps(this.#jpegPublishTimestamps);
    const modelVisionOfferFps = this.#computeRollingFps(
      this.#modelVisionOfferTimestamps,
    );
    if (
      this.#jpegPublishedFrames === 0 &&
      this.#modelVisionOfferedFrames === 0 &&
      this.#reportedNativeCaptureFps === undefined &&
      this.#reportedLocalControlFps === undefined &&
      this.#visualPrimitiveDispatched === 0
    ) {
      return undefined;
    }
    const visualPrimitives: VisualPrimitiveUsageSnapshot | undefined =
      this.#visualPrimitiveDispatched > 0
        ? {
            dispatched: this.#visualPrimitiveDispatched,
            succeeded: this.#visualPrimitiveSucceeded,
            byOperation: { ...this.#visualPrimitiveByOp },
            byStatus: { ...this.#visualPrimitiveByStatus },
          }
        : undefined;
    return {
      jpegPublishedFrames: this.#jpegPublishedFrames,
      modelVisionOfferedFrames: this.#modelVisionOfferedFrames,
      ...(jpegPublishFps !== undefined ? { jpegPublishFps } : {}),
      ...(modelVisionOfferFps !== undefined ? { modelVisionOfferFps } : {}),
      ...(this.#reportedNativeCaptureFps !== undefined
        ? { nativeCaptureFps: this.#reportedNativeCaptureFps }
        : {}),
      ...(this.#reportedLocalControlFps !== undefined
        ? { localControlFps: this.#reportedLocalControlFps }
        : {}),
      ...(visualPrimitives !== undefined ? { visualPrimitives } : {}),
    };
  }

  recordCaptureResize(ms: number): void {
    this.#pushBoundedLatency(this.#stageCaptureResizeMs, ms);
  }

  #buildFastTtftSnapshot(): FastTtftTelemetrySnapshot | undefined {
    const all = summarizeLatencySamples(this.#fastTtftAllMs);
    const firstStep = summarizeLatencySamples(this.#fastTtftFirstStepMs);
    const continuation = summarizeLatencySamples(this.#fastTtftContinuationMs);
    const visionJoined = summarizeLatencySamples(this.#fastTtftVisionJoinedMs);
    const cold = summarizeLatencySamples(this.#fastTtftColdMs);
    const captureResize = summarizeLatencySamples(this.#stageCaptureResizeMs);
    const visionJoin = summarizeLatencySamples(this.#stageVisionJoinMs);
    const firstCmd = summarizeLatencySamples(this.#stageFirstCmdMs);
    const modelDecode = summarizeLatencySamples(this.#stageModelDecodeMs);
    const roiZoom = summarizeLatencySamples(this.#stageRoiZoomMs);
    const actionExec = summarizeLatencySamples(this.#stageActionExecMs);
    const settleWait = summarizeLatencySamples(this.#stageSettleWaitMs);
    const modelFrameAge = summarizeLatencySamples(this.#stageModelFrameAgeMs);
    const executionFrameAge = summarizeLatencySamples(
      this.#stageExecutionFrameAgeMs,
    );
    const localVisionProcess = summarizeLatencySamples(
      this.#stageLocalVisionProcessMs,
    );
    const stages: FastStepStageBreakdown = {
      ...(captureResize ? { captureResize } : {}),
      ...(visionJoin ? { visionJoin } : {}),
      ...(all ? { modelTtft: all } : {}),
      ...(firstCmd ? { firstCmd } : {}),
      ...(modelDecode ? { modelDecode } : {}),
      ...(roiZoom ? { roiZoom } : {}),
      ...(actionExec ? { actionExec } : {}),
      ...(settleWait ? { settleWait } : {}),
      ...(modelFrameAge ? { modelFrameAge } : {}),
      ...(executionFrameAge ? { executionFrameAge } : {}),
      ...(localVisionProcess ? { localVisionProcess } : {}),
    };
    const hasStages = Object.keys(stages).length > 0;
    if (!all && !firstStep && !continuation && !visionJoined && !cold && !hasStages) {
      return undefined;
    }
    return {
      ...(all ? { all } : {}),
      ...(firstStep ? { firstStep } : {}),
      ...(continuation ? { continuation } : {}),
      ...(visionJoined ? { visionJoined } : {}),
      ...(cold ? { cold } : {}),
      ...(hasStages ? { stages } : {}),
    };
  }

  recordTaskTotal(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.#lastTaskTotalMs = Math.round(ms);
    this.#tasksCompleted += 1;
  }

  recordCommandDispatched(ok: boolean): void {
    this.#commandsDispatched += 1;
    if (!ok) this.#commandErrors += 1;
  }

  recordVisualPrimitiveOutcome(
    operation: string,
    status: string | undefined,
    ok: boolean,
  ): void {
    this.#visualPrimitiveDispatched += 1;
    if (ok) this.#visualPrimitiveSucceeded += 1;
    const op = operation.trim().toLowerCase() || "unknown";
    this.#visualPrimitiveByOp[op] = (this.#visualPrimitiveByOp[op] ?? 0) + 1;
    const st = status?.trim().toLowerCase() || (ok ? "ok" : "error");
    this.#visualPrimitiveByStatus[st] =
      (this.#visualPrimitiveByStatus[st] ?? 0) + 1;
  }

  recordLeaseAcquired(): void {
    this.#leaseAcquisitions += 1;
  }

  recordFrameDeduped(by = 1): void {
    if (Number.isFinite(by) && by > 0) this.#framesDeduped += by;
  }

  recordOnsetAnchorLocked(by = 1): void {
    if (Number.isFinite(by) && by > 0) this.#onsetAnchorsLocked += by;
  }

  recordFailoverSwitch(by = 1): void {
    if (Number.isFinite(by) && by > 0) this.#failoverSwitches += by;
  }

  recordVoiceTriage(
    decision:
      | "stop"
      | "drop"
      | "soft_steer"
      | "hard_steer"
      | "steer"
      | "progress_query"
      | "queue_task"
      | "clarify"
      | "new_task",
  ): void {
    if (decision === "steer") {
      this.#voiceTriageCounts.hard_steer += 1;
      return;
    }
    this.#voiceTriageCounts[decision] += 1;
  }

  recordSpeechHoldDuration(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.#speechHoldCount += 1;
    this.#speechHoldDurationsMs.push(Math.round(ms));
    if (this.#speechHoldDurationsMs.length > 128) {
      this.#speechHoldDurationsMs.splice(
        0,
        this.#speechHoldDurationsMs.length - 128,
      );
    }
  }

  recordSpeechHoldBypass(by = 1): void {
    if (Number.isFinite(by) && by > 0) this.#speechHoldBypassCount += by;
  }

  recordSpeechGateQueued(by = 1): void {
    if (Number.isFinite(by) && by > 0) this.#speechGateQueuedCount += by;
  }

  recordSpeechGateStallDuration(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.#speechGateStallDurationsMs.push(Math.round(ms));
    if (this.#speechGateStallDurationsMs.length > 128) {
      this.#speechGateStallDurationsMs.splice(
        0,
        this.#speechGateStallDurationsMs.length - 128,
      );
    }
  }

  recordPartialStopLatency(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.#lastPartialStopLatencyMs = Math.round(ms);
  }

  #computeP95Ms(samples: readonly number[]): number {
    if (samples.length === 0) return 0;
    const sorted = [...samples].sort((a, b) => a - b);
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil(sorted.length * 0.95) - 1),
    );
    return sorted[idx] ?? 0;
  }

  #computeSpeechHoldP95Ms(): number {
    return this.#computeP95Ms(this.#speechHoldDurationsMs);
  }

  #computeSpeechGateStallP95Ms(): number {
    return this.#computeP95Ms(this.#speechGateStallDurationsMs);
  }

  counter(name: LiveCounterName): number {
    return this.#counters[name] ?? 0;
  }

  get cacheHitRatio(): number {
    if (this.#promptTokens > 0) {
      return this.#cachedTokens / this.#promptTokens;
    }
    try {
      return this.#ledgerStats()?.cacheHitRatio ?? 0;
    } catch {
      return 0;
    }
  }

  reset(): void {
    this.#counters = emptyCounters();
    this.#observations = {};
    this.#promptTokens = 0;
    this.#cachedTokens = 0;
    this.#completionTokens = 0;
    this.#lastTtftMs = undefined;
    this.#lastTaskTotalMs = undefined;
    this.#tasksCompleted = 0;
    this.#commandsDispatched = 0;
    this.#commandErrors = 0;
    this.#leaseAcquisitions = 0;
    this.#framesDeduped = 0;
    this.#onsetAnchorsLocked = 0;
    this.#failoverSwitches = 0;
    this.#voiceTriageCounts = {
      stop: 0,
      drop: 0,
      soft_steer: 0,
      hard_steer: 0,
      new_task: 0,
      progress_query: 0,
      queue_task: 0,
      clarify: 0,
    };
    this.#speechHoldCount = 0;
    this.#speechHoldBypassCount = 0;
    this.#speechHoldDurationsMs = [];
    this.#speechGateQueuedCount = 0;
    this.#speechGateStallDurationsMs = [];
    this.#lastPartialStopLatencyMs = undefined;
    this.#fastTtftAllMs = [];
    this.#fastTtftFirstStepMs = [];
    this.#fastTtftContinuationMs = [];
    this.#fastTtftVisionJoinedMs = [];
    this.#fastTtftColdMs = [];
    this.#stageCaptureResizeMs = [];
    this.#stageVisionJoinMs = [];
    this.#stageFirstCmdMs = [];
    this.#stageModelDecodeMs = [];
    this.#stageRoiZoomMs = [];
    this.#stageActionExecMs = [];
    this.#stageSettleWaitMs = [];
    this.#stageModelFrameAgeMs = [];
    this.#stageExecutionFrameAgeMs = [];
    this.#stageLocalVisionProcessMs = [];
    this.#jpegPublishedFrames = 0;
    this.#modelVisionOfferedFrames = 0;
    this.#jpegPublishTimestamps = [];
    this.#modelVisionOfferTimestamps = [];
    this.#reportedNativeCaptureFps = undefined;
    this.#reportedLocalControlFps = undefined;
    this.#visualPrimitiveDispatched = 0;
    this.#visualPrimitiveSucceeded = 0;
    this.#visualPrimitiveByOp = {};
    this.#visualPrimitiveByStatus = {};
  }

  snapshot(): FullDuplexRuntimeSnapshot {
    let ledger: LiveMetricsLedgerView | undefined;
    let profile: ProviderProfileKey;
    let vaultRecords: number;
    let vadBackend: VoiceVadBackend | undefined;
    try {
      ledger = this.#ledgerStats();
    } catch {
      ledger = undefined;
    }
    try {
      profile = this.#providerProfile();
    } catch {
      profile = "openai-compatible";
    }
    try {
      vaultRecords = Math.max(0, Math.floor(this.#vaultRecordCount()));
    } catch {
      vaultRecords = 0;
    }
    try {
      vadBackend = this.#vadBackend();
    } catch {
      vadBackend = undefined;
    }

    const ledgerMessages = ledger?.messages ?? 0;
    const ledgerTokensEstimate = ledger?.tokensEstimate ?? 0;
    const promptTokens =
      this.#promptTokens > 0
        ? this.#promptTokens
        : finiteNonNegative(ledger?.promptTokensTotal);
    const cachedTokens =
      this.#promptTokens > 0
        ? this.#cachedTokens
        : Math.min(promptTokens, finiteNonNegative(ledger?.cachedTokensTotal));
    const cacheHitRatio =
      promptTokens > 0
        ? cachedTokens / promptTokens
        : (ledger?.cacheHitRatio ?? 0);
    const evictions =
      this.#counters.evictions > 0
        ? this.#counters.evictions
        : Math.max(0, Math.floor(ledger?.evictions ?? 0));

    const fastTtft = this.#buildFastTtftSnapshot();
    const visualPipeline = this.#buildVisualPipelineSnapshot();

    return {
      ...this.#counters,
      observations: { ...this.#observations },
      evictions,
      activeProviderProfile: profile,
      ledgerMessages,
      ledgerTokensEstimate,
      ...(this.#lastTtftMs !== undefined
        ? { lastTtftMs: this.#lastTtftMs }
        : {}),
      ...(fastTtft !== undefined ? { fastTtft } : {}),
      ...(visualPipeline !== undefined ? { visualPipeline } : {}),
      ...(this.#lastTaskTotalMs !== undefined
        ? { lastTaskTotalMs: this.#lastTaskTotalMs }
        : {}),
      cacheHitRatio,
      promptTokens,
      cachedTokens,
      completionTokens: this.#completionTokens,
      tasksCompleted: this.#tasksCompleted,
      commandsDispatched: this.#commandsDispatched,
      commandErrors: this.#commandErrors,
      leaseAcquisitions: this.#leaseAcquisitions,
      targetOs: this.#targetOs,
      framesDeduped: this.#framesDeduped,
      onsetAnchorsLocked: this.#onsetAnchorsLocked,
      failoverSwitches: this.#failoverSwitches,
      vaultEnabled: this.#vaultEnabled,
      vaultRecordCount: vaultRecords,
      prefixLedgerMessages: ledgerMessages,
      ...(vadBackend !== undefined ? { vadBackend } : {}),
      speechGateQueuedCount: this.#speechGateQueuedCount,
      speechGateStallMsP95: this.#computeSpeechGateStallP95Ms(),
      ...(this.#lastPartialStopLatencyMs !== undefined
        ? { partialStopLatencyMs: this.#lastPartialStopLatencyMs }
        : {}),
      voiceTriage: {
        stop: this.#voiceTriageCounts.stop,
        drop: this.#voiceTriageCounts.drop,
        steer:
          this.#voiceTriageCounts.soft_steer +
          this.#voiceTriageCounts.hard_steer,
        soft_steer: this.#voiceTriageCounts.soft_steer,
        hard_steer: this.#voiceTriageCounts.hard_steer,
        new_task: this.#voiceTriageCounts.new_task,
        progress_query: this.#voiceTriageCounts.progress_query,
        queue_task: this.#voiceTriageCounts.queue_task,
        clarify: this.#voiceTriageCounts.clarify,
        holdCount: this.#speechHoldCount,
        holdBypassCount: this.#speechHoldBypassCount,
        holdDurationP95Ms: this.#computeSpeechHoldP95Ms(),
        speechGateQueuedCount: this.#speechGateQueuedCount,
        speechGateStallMsP95: this.#computeSpeechGateStallP95Ms(),
        ...(this.#lastPartialStopLatencyMs !== undefined
          ? { partialStopLatencyMs: this.#lastPartialStopLatencyMs }
          : {}),
      },
    };
  }
}
