/**
 * Live runtime counters and the full-duplex runtime snapshot (spec §14).
 *
 * `LiveMetrics` is the single sink shared by the loop, the frame store and
 * the trigger router. It never throws and never blocks; the host reads it via
 * `snapshot()` for `getFullDuplexRuntimeSnapshot()` and the task log lines.
 */
import type { ProviderProfileKey } from "../models/provider-matrix.js";
import type { VoiceVadBackend } from "../voice/voice-session.js";
import type { LiveCounterName, LiveMetricsSink, Usage } from "./types.js";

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
  readonly holdCount: number;
  readonly holdBypassCount: number;
  readonly holdDurationP95Ms: number;
  readonly speechGateQueuedCount: number;
  readonly speechGateStallMsP95: number;
  readonly partialStopLatencyMs?: number;
}

export interface FullDuplexRuntimeSnapshot extends Readonly<LiveCounters> {
  readonly activeProviderProfile: ProviderProfileKey;
  readonly ledgerMessages: number;
  readonly ledgerTokensEstimate: number;
  readonly lastTtftMs?: number;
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
  };
  #speechHoldCount = 0;
  #speechHoldBypassCount = 0;
  #speechHoldDurationsMs: number[] = [];
  #speechGateQueuedCount = 0;
  #speechGateStallDurationsMs: number[] = [];
  #lastPartialStopLatencyMs: number | undefined;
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

  recordTaskTotal(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.#lastTaskTotalMs = Math.round(ms);
    this.#tasksCompleted += 1;
  }

  recordCommandDispatched(ok: boolean): void {
    this.#commandsDispatched += 1;
    if (!ok) this.#commandErrors += 1;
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
    };
    this.#speechHoldCount = 0;
    this.#speechHoldBypassCount = 0;
    this.#speechHoldDurationsMs = [];
    this.#speechGateQueuedCount = 0;
    this.#speechGateStallDurationsMs = [];
    this.#lastPartialStopLatencyMs = undefined;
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

    return {
      ...this.#counters,
      evictions,
      activeProviderProfile: profile,
      ledgerMessages,
      ledgerTokensEstimate,
      ...(this.#lastTtftMs !== undefined
        ? { lastTtftMs: this.#lastTtftMs }
        : {}),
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
