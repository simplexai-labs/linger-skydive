/**
 * Interface contracts shared by the live runtime modules (spec §17).
 *
 * Owned by the live loop track. Changes after the first commit must be
 * additive only so the perception/model and host/executor tracks can code
 * against these shapes in parallel.
 */

import type {
  DisplayInfo,
  OtherDisplayWindowInfo,
  VisionShmDescriptor,
} from "../protocol/types.js";
import type { SafetyVerdict } from "../safety/safety-gate.js";

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

export interface LiveFrame {
  /** Monotonically increasing live sequence assigned at ingest. */
  seq: number;
  /** Wall-clock capture timestamp (ms since epoch). */
  ts: number;
  /** Downscaled JPEG bytes (≤1280 px edge, q60) or a motion intermediate. */
  jpeg: Uint8Array;
  width: number;
  height: number;
  companionSeq: number;
  frameGen: number;
  /** Source dimensions, falling back to the encoded image for older companions. */
  sourceWidth?: number;
  sourceHeight?: number;
  /** Encoded image dimensions cannot establish native crop resolution. */
  sourceSizeEstimated?: boolean;
  /** Active display identifier (`meta.display_id`). */
  activeDisplayId?: number;
  /** Active display global bounds `[x, y, width, height]` (`meta.active_display_rect`). */
  activeDisplayRect?: readonly [number, number, number, number];
  /** Connected display descriptors (`meta.displays`). */
  displays?: readonly DisplayInfo[];
  /** Non-protected visible windows on other connected displays (when single-display capture is active). */
  otherDisplayWindows?: readonly OtherDisplayWindowInfo[];
  /** Companion monotonic capture clock; preferred over `ts` for freshness. */
  captureMonotonicMs?: number;
  /** Where the companion drew the last pointer crosshair, frame pixel space. */
  pointerMarker?: [number, number];
  /** Password-field privacy flag: never attach to model turns. */
  secureInput?: boolean;
  frontmostApp?: string;
}

export interface LiveFreshFrameResult {
  frame?: LiveFrame;
  fresh: boolean;
}

export interface LiveFrameSource {
  latest(): LiveFrame | undefined;
  waitFresh(
    afterTs: number,
    timeoutMs: number,
    signal?: AbortSignal,
    accept?: (frame: LiveFrame) => boolean,
  ): Promise<LiveFreshFrameResult>;
  capture(): Promise<LiveFrame | undefined>;
  /**
   * Optional signal-aware, low-timeout live frame probe for `t_exec` NOCA
   * pre-click verification. Disables itself automatically after an unanswered
   * timeout on harnesses/companions that do not serve on-demand inspect frames.
   */
  captureForPreflight?(options: {
    readonly signal: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<LiveFrame | undefined>;
  /** Request a capture after input, ignoring queued pre-action frames. */
  captureAfterAction?(options: {
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly accept: (frame: LiveFrame) => boolean;
  }): Promise<LiveFrame | undefined>;
  /** Optional zero-copy loopback SHM descriptor lookup for `frame` (`SKYDIVE_VISION_SHM=1`). */
  getVisionShm?(frame: LiveFrame | undefined): VisionShmDescriptor | undefined;
  /**
   * Optional crisp full-frame JPEG export from the un-downscaled raw capture
   * buffer for stateless single-click grounding (e.g. 1280px Q85 instead of
   * the Q65 streaming watch frame).
   */
  exportPointGroundingFrame?(
    frame: LiveFrame | undefined,
    maxEdge?: number,
    quality?: number,
  ): Uint8Array | undefined;
}

// ---------------------------------------------------------------------------
// Action grammar
// ---------------------------------------------------------------------------

export type LiveCommandKind = "gui" | "overlay" | "reply" | "control";

export type LiveCommandArgValue = string | number | boolean | number[];

export interface LiveCommand {
  verb: string;
  kind: LiveCommandKind;
  args: Record<string, LiveCommandArgValue>;
  /** Local control commands cannot degrade into an unbound coordinate click. */
  readonly exactControl?: {
    readonly tableId: string;
    readonly role: "AXTab" | "AXLink" | "AXRadioButton";
    readonly index: number;
    readonly seq: number;
    readonly pid: number;
  };
  /** The original (normalised) source line. */
  raw: string;
}

export interface LiveParseError {
  raw: string;
  reason: string;
}

/**
 * Incremental grammar parser (implemented in `live/grammar.ts`).
 * `feed` returns every command whose line became complete with this delta.
 * Comment lines (`# …`) and parse errors are not returned as commands;
 * implementations may expose them via the optional drain hooks.
 */
export interface LiveGrammarParser {
  feed(delta: string): LiveCommand[];
  flush(): LiveCommand[];
  drainErrors?(): LiveParseError[];
}

export type LiveGrammarParserFactory = () => LiveGrammarParser;

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface LiveActionResult {
  command: LiveCommand;
  ok: boolean;
  /** True when execution was skipped/preempted by burst cap, speech epoch, or visual change. */
  preempted?: boolean;
  /** Local cancellation before dispatch. Never derived from a companion error. */
  notDispatched?: true;
  error?: string;
  startedAt: number;
  finishedAt: number;
  /** Companion monotonic clock when command arrived (`receipt.received_monotonic_ms`). */
  receivedMonotonicMs?: number;
  /** Companion monotonic clock when OS input began (`receipt.started_monotonic_ms`). */
  startedMonotonicMs?: number;
  /** Companion monotonic clock when OS input completed (`receipt.completed_monotonic_ms`). */
  completedMonotonicMs?: number;
  /** Companion monotonic clock of the visual frame used for dispatch (`receipt.observed_monotonic_ms`). */
  observedMonotonicMs?: number;
  /** Companion frame seq settled by native `ActionSettler` (`receipt.post_state?.settled_frame_seq`). */
  settledFrameSeq?: number;
  /** Native menu-open notification for a successful pointer action. */
  menuOpened?: boolean;
  /** Pointer landing point in the attached frame's pixel space. */
  landing?: [number, number];
  /** Pre-dispatch SafetyGate verdict for acting/GUI commands. */
  verdict?: SafetyVerdict;
}

export interface LiveExecutor {
  /** Optional structural lookup for a single local command, never for a prompt. */
  prepareLocalTable?(
    goal: string,
    frame: LiveFrame,
    signal: AbortSignal,
  ): Promise<void> | undefined;
  freezeActionBasis?(frame: LiveFrame): void;
  discardLocalCommand?(command: LiveCommand): void;
  planExactControl?(
    goal: string,
    frame: LiveFrame,
    permitted?: () => boolean,
  ):
    | {
        command: LiveCommand;
        contextCurrent?(): boolean;
        waitForPostAx: (
          latest: () => LiveFrame | undefined,
          signal: AbortSignal,
        ) => Promise<void>;
        verified: (frame: LiveFrame) => boolean;
      }
    | undefined;
  /** Optional, synchronous, evidence-bound proposal for an explicit wheel gesture. */
  prepareScroll?(
    goal: string,
    frame: LiveFrame,
    permitted?: () => boolean,
  ):
    | {
        command: LiveCommand;
        requestEvidence?(
          after: LiveFrame,
          signal: AbortSignal,
        ): Promise<void> | undefined;
        contextCurrent?(): boolean;
        verified(after: LiveFrame): boolean;
      }
    | undefined;
  execute(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<LiveActionResult>;
  readonly hasActiveHeldInput?: boolean;
  readonly hasHeldInput?: boolean;
  readonly isMouseHeld?: boolean;
  readonly activeLeasedKeys?: readonly string[];
  releaseAll(): Promise<void>;
  beginTask(): void;
  endTask(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface ChatTextPart {
  type: "text";
  text: string;
}

export interface ChatImagePart {
  type: "image_url";
  image_url: { url: string; vision_shm?: VisionShmDescriptor };
}

export type ChatContentPart = ChatTextPart | ChatImagePart;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatContentPart[];
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** `cached_tokens` / `prompt_tokens_details.cached_tokens`. */
  cachedTokens?: number;
}

/** One Slow generation. HTTP compatibility negotiation stays within the same generation. */
export interface SlowGeneration {
  readonly phase: "primary" | "empty_reply" | "gateway_502";
  readonly status: "returned" | "failed" | "aborted";
  readonly elapsedMs: number;
  readonly ttftMs?: number;
  readonly finishReason?: string;
  readonly usage?: Usage;
}

export interface SlowCallOptions {
  /** Settle each generation once, before any recovery request. May throw to enforce a budget. */
  readonly settleGeneration?: (generation: SlowGeneration) => void;
}

export interface LiveSlowCompletion {
  content: string;
  reasoning?: string;
  usage?: Usage;
  elapsedMs: number;
}

export interface LiveControlAction {
  /** Action digit `1..9` (`0` is always reserved for escalation to Arbiter). */
  readonly id: number;
  readonly label: string;
  /** Optional concise trigger condition specifying when this option should be picked. */
  readonly when?: string;
  /** Sustained safe non-modifier keys (`0..2` keys, empty array releases all). */
  readonly keys?: readonly string[];
  /** Optional non-blocking timed pulse key fired alongside `keys`. */
  readonly pulseKey?: string;
  readonly pulseMs?: number;
  /** Optional discrete key press (mutually exclusive with sustained `keys`). */
  readonly pressKey?: string;
}

export interface LiveControlPalette {
  readonly objective: string;
  readonly ttlMs: number;
  readonly frameMaxEdge: number;
  readonly frames: 1 | 2;
  readonly maxTicks: number;
  readonly actions: readonly LiveControlAction[];
}

export interface LiveTypedChoiceResult {
  readonly choiceId: number;
  readonly raw: string;
  readonly elapsedMs: number;
  readonly usage?: Usage;
  /** Optional top1-top2 margin when backend supplies logprobs/PostOpt. */
  readonly margin?: number;
}

export interface LiveModel {
  /** Optional bounded join before the loop freezes a foreground observation. */
  joinVisionFrame?(
    sessionId: string,
    jpeg: Uint8Array,
    signal: AbortSignal,
  ): Promise<boolean | void>;
  /** Optional zero-copy check whether `jpeg` already completed background pre-encoding for `sessionId`. */
  isVisionFramePreencoded?(sessionId: string, jpeg: Uint8Array): boolean;
  streamFast(m: ChatMessage[], s: AbortSignal): AsyncIterable<string>;
  completeSlow(
    m: ChatMessage[],
    s: AbortSignal,
    options?: SlowCallOptions,
  ): Promise<LiveSlowCompletion>;
  /** Single-pass typed discrete decision (`minOptionId..maxOptionId`, `max_tokens: 1`, GBNF-constrained). */
  chooseTypedOption?(
    messages: ChatMessage[],
    maxOptionId: number,
    signal: AbortSignal,
    options?: {
      readonly sessionId?: string;
      readonly minOptionId?: number;
    },
  ): Promise<LiveTypedChoiceResult>;
  prefill(m: ChatMessage[], s: AbortSignal): Promise<void>;
  detectMaxModelLen(): Promise<number | undefined>;
  readonly lastTtftMs?: number;
  readonly lastUsage?: Usage;
  readonly lastFinishReason?: string;
  readonly lastStepPreempted?: boolean;
}

// ---------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------

export type LiveLoopState =
  | "idle"
  | "running"
  | "speculative"
  | "watching"
  | "stopping";

export type LiveTaskSource = "voice" | "text";

export type LiveTaskKind = "task" | "speculative" | "watch";

export type LiveTaskStatus =
  | "completed"
  | "paused"
  | "cancelled"
  | "superseded"
  | "failed"
  | "noop"
  | "max_steps"
  | "stuck";

export type LiveStuckSignal =
  | "action_cycle"
  | "static_no_progress"
  | "no_effect_drag"
  | "post_roi_miss"
  | "slow_stuck"
  | "stall_budget_exhausted";

export interface LiveSlowDecision {
  taskCompleted: boolean;
  shouldContinue: boolean;
  nextActionPlan: string;
  userReply?: string;
  progressMade?: boolean;
  stuck?: boolean;
  controlPalette?: LiveControlPalette;
}

export interface LiveTaskCompletedEvent {
  type: "task.completed";
  taskId: string;
  kind: LiveTaskKind;
  status: LiveTaskStatus;
  steps: number;
  ttftMs?: number;
  totalMs: number;
  firstActionMs?: number;
  cacheHitRatio: number;
  reason?: string;
  stuckSignal?: LiveStuckSignal;
  hadActiveMotion?: boolean;
  hadGuiAttempt?: boolean;
  effectiveGoal?: string;
}

export type LiveLoopEvent =
  | { type: "state"; state: LiveLoopState }
  | {
      type: "task.started";
      taskId: string;
      kind: LiveTaskKind;
      text: string;
      source?: LiveTaskSource;
    }
  | {
      type: "fast_step";
      taskId: string;
      step: number;
      ttftMs?: number;
      actions: number;
      usage?: Usage;
    }
  | {
      type: "slow_decision";
      taskId: string;
      step: number;
      elapsedMs: number;
      decision: LiveSlowDecision;
    }
  | {
      type: "command.dispatched";
      taskId: string;
      command: LiveCommand;
      step: number;
    }
  | { type: "command.result"; taskId: string; result: LiveActionResult }
  | {
      type: "command.deferred";
      taskId: string;
      command: LiveCommand;
      reason: "deferred_until_final_speech";
    }
  | { type: "parse_error"; taskId: string; error: LiveParseError }
  | { type: "watch"; ratio: number; result: "noop" | "acted" | "skipped" }
  | {
      type: "speculative";
      chars: number;
      result: "noop" | "acted" | "superseded" | "queued";
    }
  | { type: "watch_list"; items: string[] }
  | LiveTaskCompletedEvent;

export type LiveLoopEventListener = (event: LiveLoopEvent) => void;

// ---------------------------------------------------------------------------
// Metrics & logging
// ---------------------------------------------------------------------------

export type LiveCounterName =
  | "dualGearTurns"
  | "slowGearCalls"
  | "framesIngested"
  | "motionSamplesRecorded"
  | "proactiveWatchChecks"
  | "speculativePrefetches"
  | "liveFramePushes"
  | "toolRounds"
  | "evictions"
  | "prefills";

export type ObservationEvent =
  | "framesObserved"
  | "axScans"
  | "axTableRequests"
  | "axLateTables"
  | "axTablesConsulted"
  | "axTablesEffective"
  | "axLocalPlans"
  | "axLocalConfirmed"
  | "axTargetSwaps"
  | "axVerified"
  | "axInvalidated"
  | "axHints"
  | "visionOffered"
  | "visionBusy"
  | "visionReady"
  | "visionRejected"
  | "visionJoined";

export interface FastStepTimingSample {
  readonly ttftMs?: number;
  readonly firstCmdMs?: number;
  readonly firstStep?: boolean;
  readonly visionJoined?: boolean;
  readonly visionJoinMs?: number;
  readonly modelDecodeMs?: number;
  readonly roiZoomMs?: number;
  readonly actionExecMs?: number;
  readonly settleWaitMs?: number;
  readonly modelFrameAgeMs?: number;
  readonly executionFrameAgeMs?: number;
}

export type VisualPipelineRateKind = "jpegPublish" | "modelVisionOffer";

export interface LiveMetricsSink {
  recordObservation?(event: ObservationEvent): void;
  increment(counter: LiveCounterName, by?: number): void;
  recordUsage?(usage: Usage): void;
  recordTtft?(ms: number): void;
  recordFastStepTiming?(sample: FastStepTimingSample): void;
  recordVisualPipelineFrame?(kind: VisualPipelineRateKind): void;
  recordCaptureResize?(ms: number): void;
  recordTaskTotal?(ms: number): void;
}

export interface LiveLogger {
  info(event: string, data?: Record<string, unknown>): void;
  warn?(event: string, data?: Record<string, unknown>): void;
}

export type LiveClock = () => number;
