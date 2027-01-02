/**
 * Frozen live runtime constants (spec §3). These are not user-tunable; values
 * shared with the legacy tuning table are re-exported from it so there is a
 * single source of truth. Constructors may accept overrides for tests only.
 */
import { DEFAULT_FULL_DUPLEX_TUNING as T } from "../engine/full-duplex-tuning.js";

export interface LiveParams {
  /** Auto follows negotiated table delivery, including after a reconnect. */
  readonly fastAxHints: boolean | "auto";
  /** Negotiate demand-driven tables with macOS drive companions. */
  readonly macosAxOnDemand: boolean;
  readonly fastMaxTokens: number;
  readonly fastTemperature: number;
  readonly slowMaxTokens: number;
  readonly slowTemperature: number;
  readonly slowReasoningEffort: "low";
  readonly reflectMode: "smart" | "always";
  readonly maxStepsPerTask: number;
  /** Optional external cutoff for a bounded observation. Never raises the task budget. */
  readonly executionStepLimit?: number | null;
  readonly fastBurstMaxSteps: number;
  /** Max executable action lines dispatched within a single Fast turn. */
  readonly fastTurnMaxActions: number;
  /** Max coalesced left clicks dispatched within a single Fast turn on static AX/UIA button grids (`K2`). */
  readonly fastMaxCoalescedClicks: number;
  /** Visual diff ratio that preempts remaining queued GUI actions mid-burst (0 disables). */
  readonly fastBurstVisualPreemptRatio: number;

  readonly contextWindowTokens: number;
  readonly evictHighRatio: number;
  readonly rolloverIdleRatio: number;
  readonly evictTargetRatio: number;
  readonly prefillOnRollover: boolean;
  readonly imageTokenEstimate: number;
  /** Local endpoints (active Fast turns): batch-prune older unpinned screenshots once more than this many are attached (`K3`). */
  readonly fastImageStripThreshold: number;
  /** Local endpoints (active Fast turns): recent unpinned image-bearing turns kept after batch pruning (`K3`). */
  readonly fastImageKeepTurns: number;
  /** Local endpoints (active Fast turns): batch-prune redundant intermediate motion/wait-only screenshots once more than this many accumulate (0 disables). */
  readonly fastRedundantImageStripThreshold: number;
  /** Local endpoints (active Fast turns): recent unpinned image-bearing turns shielded from redundant motion/wait pruning. */
  readonly fastRedundantImageKeepTurns: number;
  /** Slow gear: maximum recent unpinned images attached in Slow's non-mutating visual view (0 disables, sending all ledger images). */
  readonly slowMaxRecentImages: number;
  /** Local endpoints (idle rollover): prune old images once more than this many are attached. */
  readonly localImageStripThreshold: number;
  /** Local endpoints: recent unpinned image-bearing turns kept after pruning. */
  readonly localImageKeepTurns: number;
  /** Remote endpoints (post-task): strip images once more than this many are attached. */
  readonly remoteImageStripThreshold: number;
  /** Remote endpoints (post-task): image-bearing turns kept after stripping. */
  readonly remoteImageKeepTurns: number;
  /** Remote endpoints (active multi-step Fast turns): batch-prune older screenshots once more than this many are attached to avoid public WAN base64 re-upload stalls (0 disables). */
  readonly remoteActiveImageStripThreshold: number;
  /** Remote endpoints (active multi-step Fast turns): recent image-bearing turns kept after active batch pruning. */
  readonly remoteActiveImageKeepTurns: number;

  readonly frameMaxEdge: number;
  readonly frameJpegQuality: number;
  readonly motionFrameMaxEdge: number;
  readonly motionFrameJpegQuality: number;
  readonly postActionSettleMs: number;
  readonly postActionFreshTimeoutMs: number;
  /** Time window (ms) within which a speculative instant open/clear satisfies a standalone final utterance. */
  readonly instantDedupWindowMs: number;
  /** Consecutive `stale_context` GUI failure steps before failing fast when capture fails to advance. */
  readonly maxConsecutiveStaleContextSteps: number;
  readonly watchMinIntervalMs: number;
  readonly watchMinChangeRatio: number;
  readonly watchPostActionCooldownMs: number;
  readonly activeStreamMinIntervalMs: number;
  readonly activeStreamMinChangeRatio: number;
  readonly thinkFrameIntervalMs: number;
  readonly thinkFrameMinIntervalMs: number;
  readonly motionSampleMaxFrames: number;
  readonly liveFrameQueueCap: number;
  readonly liveNoteCap: number;
  /** Max bounded wait (ms) for foreground `joinVisionFrame` to await an in-flight matching preencode. */
  readonly visionJoinMaxWaitMs: number;

  readonly speculativeMinChars: number;
  readonly speculativeMinDeltaChars: number;
  readonly speculativeMaxPerUtterance: number;
  /** Speculative left-click policy (`"safe_click"` executes SafetyGate-approved low-risk clicks; `"hover_only"` moves cursor and defers click). */
  readonly speculativeClickPolicy: "safe_click" | "hover_only";

  readonly slowShellTimeoutMs: number;
  readonly slowMaxToolRounds: number;

  readonly waitMinMs: number;
  readonly waitMaxMs: number;
  /** Frame-woken waits coalesce this much longer to gather a trajectory. */
  readonly waitFrameCoalesceMs: number;
  /** When frames already stream, `wait` observes at most this long. */
  readonly waitStreamingObserveMs: number;
  /** When live audio cues are active and no input is held, let polling waits sleep quietly up to this long and wake in 0ms on the next audio/speech event. */
  readonly waitAudioStreamingObserveMs: number;
  /** Maximum total wall-clock wait (ms) for event-driven local idle-wait coalescing when zero frame/speech events occur (0 disables). */
  readonly waitEventMaxIdleMs: number;
  /** Maximum event-driven passive `wait`-only turns per task excluded from decision step / burst caps (0 disables). */
  readonly maxPassiveWaitTurnsPerTask: number;
  readonly maxConsecutiveWaitSteps: number;
  readonly maxConsecutiveWaitStepsWithMotion: number;

  readonly finalVoiceFrameReuseMs: number;
  readonly finalVoiceFrameReuseMaxDiff: number;
  readonly speculativeFrameReuseMs: number;
  readonly thinkRecorderMinDiff: number;

  readonly idleWatchBackoffNoops: number;
  readonly idleWatchBackoffRatio: number;
  readonly idleWatchBackoffIntervalMs: number;
  readonly idleWatchArchiveOnlyNoops: number;
  readonly idleWatchArchiveOnlyRatio: number;
  readonly idleWatchArchiveOnlyIntervalMs: number;

  readonly softPauseAutoResumeMs: number;
  readonly cycleWindow: number;
  /** Consecutive static GUI actions with virtually zero visual change (`< 0.1%` luma diff on fresh post-action frames) before waking Slow gear (0 disables). */
  readonly staticNoProgressSlowSteps: number;
  /** Consecutive stalled Fast->Slow bursts without verified progress before exiting with `status: "stuck"` (0 disables). */
  readonly maxConsecutiveStalledBursts: number;
  /** Persistent failed/no-effect GUI steps following `roi_zoom` / 4K ROI refinement before flagging a `post_roi_miss` stall (0 disables). */
  readonly maxPostRoiZoomMisses: number;
  /** Minimum burst-level non-oscillating luma diff ratio counted as host-verified visual progress. */
  readonly burstProgressMinLumaDiff: number;
  readonly receiptTimeoutMs: number;
  /** Rolling visual max-edge (px) used during continuous `set_keys` / typed keyboard control. */
  readonly continuousControlFrameMaxEdge: number;
  /** JPEG quality used for rolling continuous-control frames. */
  readonly continuousControlFrameQuality: number;
  /** Companion capture frame rate (FPS) requested while continuous keyboard control is active. */
  readonly continuousControlCaptureFps: number;
  /** Max wait (ms) for a newer streaming frame between continuous `set_keys` ticks. */
  readonly continuousControlWaitFreshMs: number;
  /** Compact Fast output token cap during continuous `set_keys` control. */
  readonly continuousControlMaxTokens: number;
  /** Consecutive static ticks (`lumaDiff < 0.002`) before releasing keys and escalating to Slow. */
  readonly continuousControlStaticStallTicks: number;
  /** Maximum continuous control ticks per task (separate from desktop `maxStepsPerTask`). */
  readonly continuousControlMaxTicks: number;
}

export const LIVE_PARAMS: LiveParams = Object.freeze({
  fastAxHints: "auto",
  macosAxOnDemand: true,
  fastMaxTokens: T.actionMaxTokens,
  fastTemperature: T.fastTemperature,
  slowMaxTokens: T.reflectMaxTokens,
  slowTemperature: T.slowTemperature,
  slowReasoningEffort: "low",
  reflectMode: "smart",
  maxStepsPerTask: T.maxStepsPerTask,
  executionStepLimit: null,
  fastBurstMaxSteps: T.fastBurstMaxSteps,
  fastTurnMaxActions: 1,
  fastMaxCoalescedClicks: 6,
  fastBurstVisualPreemptRatio: 0,

  contextWindowTokens: 131_072,
  evictHighRatio: T.evictHighRatio,
  rolloverIdleRatio: T.rolloverIdleRatio,
  evictTargetRatio: T.evictTargetRatio,
  prefillOnRollover: T.prefillOnRollover,
  imageTokenEstimate: T.imageTokenEstimate,
  fastImageStripThreshold: 128,
  fastImageKeepTurns: 16,
  fastRedundantImageStripThreshold: 0,
  fastRedundantImageKeepTurns: 4,
  slowMaxRecentImages: 6,
  localImageStripThreshold: 8,
  localImageKeepTurns: 4,
  remoteImageStripThreshold: 12,
  remoteImageKeepTurns: 4,
  remoteActiveImageStripThreshold: 4,
  remoteActiveImageKeepTurns: 2,

  frameMaxEdge: T.watchMaxEdge,
  frameJpegQuality: T.jpegQuality,
  motionFrameMaxEdge: 640,
  motionFrameJpegQuality: 50,
  postActionSettleMs: T.postActionSettleMs,
  postActionFreshTimeoutMs: T.postActionFreshTimeoutMs,
  instantDedupWindowMs: 12_000,
  maxConsecutiveStaleContextSteps: 2,
  watchMinIntervalMs: T.watchMinIntervalMs,
  watchMinChangeRatio: T.watchMinChangeRatio,
  watchPostActionCooldownMs: T.watchPostActionCooldownMs,
  activeStreamMinIntervalMs: T.activeStreamMinIntervalMs,
  activeStreamMinChangeRatio: T.activeStreamMinChangeRatio,
  thinkFrameIntervalMs: T.thinkFrameIntervalMs,
  thinkFrameMinIntervalMs: 180,
  motionSampleMaxFrames: 3,
  liveFrameQueueCap: 24,
  liveNoteCap: 8,
  visionJoinMaxWaitMs: 85,

  speculativeMinChars: T.earlyActionMinChars,
  speculativeMinDeltaChars: 4,
  speculativeMaxPerUtterance: T.earlyActionMaxPerUtterance,
  speculativeClickPolicy: "safe_click",

  slowShellTimeoutMs: T.slowShellTimeoutMs,
  slowMaxToolRounds: T.slowMaxToolRounds,

  waitMinMs: 50,
  waitMaxMs: 2500,
  waitFrameCoalesceMs: 180,
  waitStreamingObserveMs: 550,
  waitAudioStreamingObserveMs: 1800,
  waitEventMaxIdleMs: 6000,
  maxPassiveWaitTurnsPerTask: 10,
  maxConsecutiveWaitSteps: 8,
  maxConsecutiveWaitStepsWithMotion: 8,

  finalVoiceFrameReuseMs: 2000,
  finalVoiceFrameReuseMaxDiff: 0.015,
  speculativeFrameReuseMs: 3000,
  thinkRecorderMinDiff: 0.015,

  idleWatchBackoffNoops: 3,
  idleWatchBackoffRatio: 0.15,
  idleWatchBackoffIntervalMs: 6000,
  idleWatchArchiveOnlyNoops: 6,
  idleWatchArchiveOnlyRatio: 0.18,
  idleWatchArchiveOnlyIntervalMs: 5000,

  softPauseAutoResumeMs: 6000,
  cycleWindow: 8,
  staticNoProgressSlowSteps: 4,
  maxConsecutiveStalledBursts: 2,
  maxPostRoiZoomMisses: 2,
  burstProgressMinLumaDiff: 0.008,
  receiptTimeoutMs: T.receiptTimeoutMs,
  continuousControlFrameMaxEdge: 512,
  continuousControlFrameQuality: 55,
  continuousControlCaptureFps: 12,
  continuousControlWaitFreshMs: 85,
  continuousControlMaxTokens: 28,
  continuousControlStaticStallTicks: 5,
  continuousControlMaxTicks: 240,
});

export function validateExecutionLimit(limit: number | null | undefined): void {
  if (limit != null && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError("executionStepLimit must be a positive integer");
  }
}

/** Read rollout flags at construction. Existing sessions keep their policy. */
export function resolveLiveParams(overrides?: Partial<LiveParams>): LiveParams {
  validateExecutionLimit(overrides?.executionStepLimit);
  const defined = Object.entries(overrides ?? {}).filter(
    ([, v]) => v !== undefined,
  );
  const demand = process.env.SKYDIVE_AX_ON_DEMAND;
  const hints = process.env.SKYDIVE_FAST_AX_HINTS;
  return Object.freeze({
    ...LIVE_PARAMS,
    macosAxOnDemand:
      demand === undefined ? LIVE_PARAMS.macosAxOnDemand : demand !== "0",
    fastAxHints:
      hints === "1" || hints === "0" ? hints === "1" : LIVE_PARAMS.fastAxHints,
    ...(Object.fromEntries(defined) as Partial<LiveParams>),
  });
}

export function clampWaitMs(
  ms: number,
  params: LiveParams = LIVE_PARAMS,
): number {
  if (!Number.isFinite(ms)) return params.waitMinMs;
  return Math.min(params.waitMaxMs, Math.max(params.waitMinMs, Math.round(ms)));
}
