/**
 * Streaming dual-gear live loop state machine (spec §9).
 *
 * Streams Fast gear commands into a concurrent FIFO execution worker the
 * moment each line completes, coordinates post-action fresh-frame waiting,
 * motion trajectory sampling, smart reflection into the Slow gear (with a
 * background 220 ms think-frame recorder), ephemeral speculative/watch turns,
 * lossless mid-stream interruption, remote image pruning and idle rollover
 * prefill.
 */
import {
  goalRequirement,
  askForControl,
  isClickVerb,
  locationIssue,
  reviewDecision,
} from "./task-policy.js";
import type { ObservationStore } from "./observation-store.js";
import {
  capturedAfterAction,
  hostMonotonicClock,
  type ActionBoundary,
} from "./observation-time.js";
import type { VisionCandidate } from "./vision-queue.js";
import { randomUUID } from "node:crypto";
import type { ResolvedCoordinateSpace } from "../display/composition.js";
import {
  TokenBudgetGuard,
  type TokenBudgetGuardOptions,
} from "../models/provider-matrix.js";
import type { SkydiveMode, VisionShmDescriptor } from "../protocol/types.js";
import {
  ContextOverflowError,
  type LiveModelCallMetrics,
  type LiveModelCallOptions,
  type LiveModelStreamHandle,
  type SkydivePriority,
} from "./model-client.js";
import {
  NearPointClickWindow,
  SignatureWindow,
  commandSignature,
  isExplicitRepeatRequest,
} from "./cycle.js";
import {
  createLiveGrammarParser,
  isLiveGuiCommand,
  isLiveSpeculativeSafe,
  matchInstantLiveClear,
  matchStandaloneInstantCommand,
  parseLiveCommand,
} from "./grammar.js";
import {
  computeFrameLumaDiffRatio,
  computeMotionKinematics,
  computeRoi512Plan,
  cropJpegRegion,
  DEFAULT_4K_ROI_MAX_CENTER_DIVERGENCE,
  detectTargetPatchSwap,
  downscaleJpegWithDimensions,
  formatMotionKinematicsNote,
  isRoiPointClick,
  isSingleTargetClickGoal,
  isSingleTargetReviewGoal,
  isSingleTargetSlowGroundingPlan,
  localRoiRect,
  type RoiRect,
  parseRoiRefinementFallback,
  resolveRoiConsistencyRefinement,
  selectRoiZoomProfile,
  shouldTriggerConditional4KRoiZoom,
  shouldTriggerHighResQuadrantRescue,
  type RoiConsistencyResult,
} from "./frames.js";
import { LiveHistory, type LiveHistoryOptions } from "./history.js";
import {
  AOT_DEFAULT_SLICE_BUDGET_MS,
  AOT_DEFAULT_WATERMARK_RATIO,
  LiveLedger,
  estimateLiveTextTokens,
  type AotFrameCompactionResult,
  type LedgerAppendOptions,
  type LedgerImage,
} from "./ledger.js";
import {
  clampWaitMs,
  resolveLiveParams,
  validateExecutionLimit,
  type LiveParams,
} from "./params.js";
import {
  MODE_FAST,
  afterSlowTurn,
  buildLiveSystemPrompt,
  fastContinuationTurn,
  firstTaskTurn,
  interruptedCommit,
  newTaskTurn,
  normalizeLiveTargetOs,
  speculativeTurn,
  watchTurn,
  type ExecutedLineInfo,
  type FrameDims,
  type LiveTargetOs,
} from "./prompts.js";
import {
  SlowGear,
  TokenBudgetExceededError,
  sanitizeSlowPlanForFastGear,
  type LiveRoiInspector,
  type SlowGearReflectOutput,
  type LiveShellRunner,
  type LiveWatchCleanupResult,
} from "./slow-gear.js";
import { stripVoiceFillers } from "./triggers.js";
import { OnsetFrameAnchorTracker } from "../voice/onset-frame-anchor.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveClock,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveGrammarParserFactory,
  LiveLogger,
  LiveLoopEvent,
  LiveLoopEventListener,
  LiveLoopState,
  LiveMetricsSink,
  LiveModel,
  LiveSlowCompletion,
  LiveStuckSignal,
  LiveTaskCompletedEvent,
  LiveTaskKind,
  LiveTaskSource,
  LiveTaskStatus,
} from "./types.js";

export interface LivePushUpdate {
  /** Called when the next Fast message takes this speech note. */
  readonly onSpeechConsumed?: () => void;
  readonly speech?: string;
  readonly wakeWait?: boolean;
  readonly preempt?: boolean;
  readonly onsetMs?: number;
  readonly anchorCompanionSeq?: number;
  readonly frame?: LiveFrame;
  readonly ratio?: number;
  readonly continuousSpeechMs?: number;
}

/**
 * Formats an unverified live microphone transcript for turn-scoped injection
 * without mutating the byte-constant session System Prompt (Track U2).
 */
export function formatUnverifiedLiveMicNote(text: string): string {
  const trimmed = text.trim();
  return `[Live mic, speaker unverified] "${trimmed}" — honor this if it updates or answers the active desktop task; if it is unrelated side chatter, disregard it and proceed with the current goal. 如果与当前目标无关，直接按原计划继续，不要输出 noop 停下。`;
}

export type LiveSleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export type LiveDiffRatioFn = (
  prevJpeg: Uint8Array,
  currJpeg: Uint8Array,
) => number;

export type LiveSampleMotionFn = (
  frames: readonly LiveFrame[],
  maxFrames?: number,
) => LiveFrame[] | Promise<LiveFrame[]>;

// Optional hooks for consumers that compare observations across an action.
// The default store keeps no model-input or dispatch history.
type LoopObservations = ObservationStore & {
  resetTask?(): void;
  recordModelInput?(
    frame: LiveFrame | undefined,
    gear: "fast" | "slow",
    afterActionMs: number,
  ): number | undefined;
  beginAction?(
    basis: LiveFrame | undefined,
    modelInputId?: number,
  ): number | undefined;
  finishAction?(id: number | undefined, result: LiveActionResult): void;
};

export interface LiveLoopOptions {
  readonly model: LiveModel;
  readonly executor: LiveExecutor;
  readonly frames: LiveFrameSource;
  readonly observations?: LoopObservations;
  readonly onDemandAx?: () => boolean;
  readonly os?: LiveTargetOs;
  readonly customInstructions?: string;
  readonly systemPrompt?: string;
  readonly ledger?: LiveLedger;
  readonly history?: LiveHistory;
  readonly ownsHistory?: boolean;
  readonly historyOptions?: LiveHistoryOptions;
  readonly slowGear?: SlowGear;
  readonly sessionDir?: string;
  readonly shellRunner?: LiveShellRunner;
  readonly inspectRoi?: LiveRoiInspector;
  readonly parserFactory?: LiveGrammarParserFactory;
  readonly params?: Partial<LiveParams>;
  readonly metrics?: LiveMetricsSink;
  readonly logger?: LiveLogger;
  readonly clock?: LiveClock;
  readonly monotonicClock?: LiveClock;
  readonly sleep?: LiveSleepFn;
  readonly isRemoteEndpoint?: boolean | (() => boolean);
  readonly diffRatio?: LiveDiffRatioFn;
  readonly sampleMotion?: LiveSampleMotionFn;
  /** Invoked if `softPause` auto-resumes via `softPauseAutoResumeMs` timeout. */
  readonly onSoftPauseAutoResume?: () => void;
  /** Coordinate space emitted by the planner (`"pixels"` or `"norm1000"`). Defaults to `"pixels"`. */
  readonly getCoordinateSpace?: () => ResolvedCoordinateSpace;
  /** Active surface operating mode (`"drive"` | `"guide"` | `"dry-run"`). */
  readonly getMode?: () => SkydiveMode;
  /** Synchronous `<0.1ms` safety check for speculative partial-speech left-clicks. */
  readonly assessSpeculativeClick?: (
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
  ) => boolean;
  /** Optional high-confidence AX/UIA hit predicate used to gate 4K ROI zoom. */
  readonly hasHighConfidenceAxHit?: (
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    targetGoal?: string,
  ) => boolean;
  /** Optional shared per-task and UTC-daily token budget guard. */
  readonly tokenBudgetGuard?: TokenBudgetGuard;
  /** Optional token budget overrides used when `tokenBudgetGuard` is not supplied. */
  readonly tokenBudget?: Partial<TokenBudgetGuardOptions>;
  /** Optional `/v1/loads` idle probe callback used by the HOL-blocking preencode guard. */
  readonly isServerIdle?: (
    signal?: AbortSignal,
  ) => boolean | undefined | Promise<boolean | undefined>;
  /** Session identifier propagated to `LiveModelClient` (`X-Linger-Skydive-Session-Id`). */
  readonly sessionId?: string;
  /** Execution priority propagated to `LiveModelClient` (`X-Skydive-Priority`). */
  readonly priority?: SkydivePriority;
  /** Track role for multi-session dual-track scheduling. */
  readonly trackKind?: "foreground_desktop" | "background_headless";
  /** Enable Phase 2 AOT idle-slice `640×352` frame compaction (default `true`). */
  readonly aotIdleCompaction?: boolean;
  /** Watermark ratio of `inputBudget` / `TokenBudgetGuard` triggering AOT compaction (default `0.75`). */
  readonly aotWatermarkRatio?: number;
  /** Idle slice budget in ms per AOT frame batch before yielding (default `20`). */
  readonly aotSliceBudgetMs?: number;
  /** Callback invoked when AOT idle-slice compaction compacts one or more frames. */
  readonly onAotCompaction?: (result: AotFrameCompactionResult) => void;
  /** Callback invoked when a speech cue locks onto a timestamped visual frame anchor. */
  readonly onOnsetAnchorLocked?: (anchor: {
    readonly seq: number;
    readonly companionSeq?: number;
    readonly deltaMs: number;
  }) => void;
}

interface ExtendedLiveModel extends LiveModel {
  streamFast(
    m: ChatMessage[],
    s: AbortSignal,
    options?: LiveModelCallOptions,
  ): AsyncIterable<string> | LiveModelStreamHandle;
  completeSlow(
    m: ChatMessage[],
    s: AbortSignal,
    options?: LiveModelCallOptions,
  ): Promise<LiveSlowCompletion>;
  prefill(
    m: ChatMessage[],
    s: AbortSignal,
    options?: LiveModelCallOptions,
  ): Promise<void>;
  probeLoadsIdle?(signal?: AbortSignal): Promise<boolean | undefined>;
  offerVisionFrame?(frame: VisionCandidate): void;
  prepareActionVision?(
    sessionId: string,
    options?: { readonly promoteOrdinary?: boolean },
  ): void;
  clearVisionFrames?(): void;
  preencodeFrame?(
    jpegBytes: Uint8Array,
    opts?: {
      readonly signal?: AbortSignal;
      readonly idlePostSettle?: boolean;
      readonly continuousSpeechMs?: number;
      readonly diffRatio?: number;
      readonly serverIdle?: boolean;
      readonly sessionId?: string;
      readonly priority?: SkydivePriority;
    },
  ): Promise<unknown>;
}

interface ActiveRunHandle {
  readonly taskId: string;
  readonly kind: LiveTaskKind;
  readonly abortController: AbortController;
  // One per Slow request, scoped to the speech it has already seen.
  reflection?: AbortController;
  pendingIntent?: Promise<void>;
  // Only retained during this run. An unknown effect is not a failed write.
  uncertainText?: Set<string>;
  interruptStatus?: "cancelled" | "superseded";
  interruptReason?: string;
  donePromise: Promise<LiveTaskCompletedEvent>;
}

interface QueuedPartialEntry {
  readonly text: string;
  readonly resolve: (event: LiveTaskCompletedEvent) => void;
}

interface WaitWakeSignal {
  readonly reason: "speech" | "frame";
}

interface FastStepOutcome {
  readonly interrupted: boolean;
  readonly error?: unknown;
  readonly fatalErrorReason?: string;
  readonly results: readonly LiveActionResult[];
  readonly executedInfos: readonly ExecutedLineInfo[];
  readonly deferredCount: number;
  readonly waitCount: number;
  readonly noopCount: number;
  readonly parseErrorCount: number;
  readonly parseErrorSamples?: readonly string[];
  readonly sawDone: boolean;
  readonly doneSummary?: string;
  readonly targetChangedAborted?: boolean;
  readonly targetChangedFrame?: LiveFrame;
  readonly roiVetoed?: {
    readonly x: number;
    readonly y: number;
  };
  readonly sawEscalate: boolean;
  readonly escalateReason?: string;
  readonly budgetExceeded?: boolean;
  readonly lastPointerLanding?: readonly [number, number];
  readonly lastDragStart?: readonly [number, number];
  readonly ttftMs?: number;
  readonly modelDecodeMs?: number;
  readonly roiZoomUsed?: boolean;
  readonly roiZoomMs?: number;
  readonly actionExecMs?: number;
}

interface RecentInstantEntry {
  readonly command: LiveCommand;
  readonly at: number;
}

const FATAL_PERMISSION_ERROR_RE =
  /\b(?:tcc_denied|permission_denied|screen_recording_denied|screen_capture_denied|screen_recording_not_granted|accessibility_denied|accessibility_not_granted|not_authorized|assistive_access)\b|nack:tcc_denied|not allowed (?:to send keystrokes|assistive access)|osascript[\s\S]*\berror\s*1002\b|\(1002\)/i;

const STALE_CONTEXT_ERROR_RE =
  /\b(?:stale_context|stale_display_frame|no_frame_mapping)\b/i;

const PREMATURE_PROGRESS_DONE_RE =
  /(?:^|[.;:!?\n]\s*|\b(?:but|and|while|though|although|however)\s+)(?:the\s+)?(?:game|task|stage|level|round|process|work|it)\s+is\s+(?:still\s+)?(?:in\s+progress|not\s+(?:yet\s+)?(?:finished|completed|done))\b|\bstarted\s+the\s+game\b|\binitial\s+\w+\s+actions?\b|\bstill\s+not\s+(?:finished|completed|done)\b|仍在(?:进行|运行)中|尚未完成|刚开始/i;

/**
 * Returns `true` when a `done` summary explicitly admits the task is still in
 * progress or only started, so Slow-gear verification must reject premature exit.
 */
export function isPrematureProgressDoneSummary(
  summary: string | undefined,
): boolean {
  if (!summary) return false;
  return PREMATURE_PROGRESS_DONE_RE.test(summary);
}

function classifyFatalPermissionError(
  error: string | undefined,
): string | undefined {
  if (!error) return undefined;
  const trimmed = error.trim();
  if (!trimmed) return undefined;
  return FATAL_PERMISSION_ERROR_RE.test(trimmed) ? trimmed : undefined;
}

function isUncertainTyping(result: LiveActionResult): boolean {
  return result.command.verb === "type" && hasUnknownEffect(result);
}

function hasUnknownEffect(result: LiveActionResult): boolean {
  return (
    !result.notDispatched &&
    !result.ok &&
    (result.error === "effect_unknown" ||
      result.error === "receipt_timeout" ||
      result.error === "command_result_timeout")
  );
}

function isStaleContextError(error: string | undefined): boolean {
  return Boolean(error && STALE_CONTEXT_ERROR_RE.test(error));
}

function canonicalInstantCommandKey(cmd: LiveCommand): string {
  if (cmd.verb === "clear") return "clear";
  if (cmd.verb === "open_app" && typeof cmd.args.app === "string") {
    return `open_app:${cmd.args.app.trim().toLowerCase()}`;
  }
  if (cmd.verb === "open_url" && typeof cmd.args.url === "string") {
    return `open_url:${cmd.args.url.trim().toLowerCase().replace(/\/$/, "")}`;
  }
  return cmd.raw.trim().toLowerCase();
}

function defaultTargetOs(): LiveTargetOs {
  return normalizeLiveTargetOs(undefined);
}

function defaultDiffRatio(prev: Uint8Array, curr: Uint8Array): number {
  if (prev.byteLength !== curr.byteLength) return 1;
  return Buffer.compare(prev, curr) === 0 ? 0 : 1;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function evenlySampleFrames(
  frames: readonly LiveFrame[],
  maxFrames: number,
): LiveFrame[] {
  const limit = Math.max(1, Math.floor(maxFrames));
  if (frames.length <= limit) return [...frames];
  if (limit === 1) {
    const last = frames[frames.length - 1];
    return last ? [last] : [];
  }
  const out: LiveFrame[] = [];
  const lastIndex = frames.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const idx = Math.round((i * lastIndex) / (limit - 1));
    const item = frames[idx];
    if (item) out.push(item);
  }
  return out;
}

function frameToLedgerImage(
  frame: LiveFrame,
  visionShm?: VisionShmDescriptor,
): LedgerImage {
  const b64 = Buffer.from(
    frame.jpeg.buffer,
    frame.jpeg.byteOffset,
    frame.jpeg.byteLength,
  ).toString("base64");
  return {
    seq: frame.seq,
    ts: frame.ts,
    width: frame.width,
    height: frame.height,
    dataUrl: `data:image/jpeg;base64,${b64}`,
    ...(visionShm !== undefined ? { visionShm } : {}),
  };
}

function toFrameDims(frame: LiveFrame | undefined): FrameDims | undefined {
  if (!frame || frame.secureInput === true) return undefined;
  return {
    seq: frame.seq,
    width: frame.width,
    height: frame.height,
    ts: frame.ts,
    ...(frame.activeDisplayId !== undefined
      ? { activeDisplayId: frame.activeDisplayId }
      : {}),
    ...(frame.activeDisplayRect !== undefined
      ? { activeDisplayRect: frame.activeDisplayRect }
      : {}),
    ...(frame.displays && frame.displays.length > 0
      ? { displays: frame.displays }
      : {}),
    ...(frame.otherDisplayWindows && frame.otherDisplayWindows.length > 0
      ? { otherDisplayWindows: frame.otherDisplayWindows }
      : {}),
  };
}

function inferCommandTargetPoint(
  cmd: LiveCommand,
): [number, number] | undefined {
  if (typeof cmd.args.x2 === "number" && typeof cmd.args.y2 === "number") {
    return [cmd.args.x2, cmd.args.y2];
  }
  if (typeof cmd.args.x === "number" && typeof cmd.args.y === "number") {
    return [cmd.args.x, cmd.args.y];
  }
  if (typeof cmd.args.cx === "number" && typeof cmd.args.cy === "number") {
    return [cmd.args.cx, cmd.args.cy];
  }
  if (Array.isArray(cmd.args.points) && cmd.args.points.length >= 2) {
    const pts = cmd.args.points;
    const x = pts[pts.length - 2];
    const y = pts[pts.length - 1];
    if (typeof x === "number" && typeof y === "number") {
      return [x, y];
    }
  }
  return undefined;
}

function isUserCancelReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return (
    reason === "user_stop" ||
    reason === "user_esc" ||
    reason.startsWith("nack:")
  );
}

function matchInstantClear(text: string): LiveCommand | undefined {
  return matchInstantLiveClear(text);
}

const CANVAS_DRAWING_APP_RE =
  /(?:freeform|无边记|figma|excalidraw|sketch|photoshop|illustrator|procreate|\bpaint\b|paintbrush|tldraw|miro|whiteboard|canva|krita|gimp|pixelmator|affinity|preview|预览|keynote|powerpoint|onenote|goodnotes|notability|concepts|画图|画板|白板)/i;

const CANVAS_DRAWING_GOAL_RE =
  /(?:画板|白板|涂鸦|手绘|canvas|freeform|figma|excalidraw|sketchpad|draw (?:a |an )?(?:circle|ellipse) (?:in|on|inside))/i;

const SCREEN_ANNOTATION_SHAPE_GOAL_RE =
  /(?:圈出|圈一下|圈出来|再圈|画个?红圈|标出|标注|框出|框一下|红圈|\bcircle (?:the|that|this|it|where)\b|\bhighlight (?:the|that|this)\b|\boutline (?:the|that|this)\b|\bannotate\b)/i;

function isCanvasDrawingSurface(
  frontmostApp: string | undefined,
  targetGoal: string | undefined,
): boolean {
  if (frontmostApp && CANVAS_DRAWING_APP_RE.test(frontmostApp)) return true;
  if (targetGoal && CANVAS_DRAWING_GOAL_RE.test(targetGoal)) return true;
  return false;
}

function isScreenAnnotationShapeGoal(targetGoal: string | undefined): boolean {
  if (!targetGoal) return false;
  if (CANVAS_DRAWING_GOAL_RE.test(targetGoal)) return false;
  return SCREEN_ANNOTATION_SHAPE_GOAL_RE.test(targetGoal);
}

function promoteBareAnnotationShape(
  cmd: LiveCommand,
  mode: SkydiveMode,
  frontmostApp: string | undefined,
  targetGoal: string | undefined,
): LiveCommand {
  if (cmd.kind !== "gui" || (cmd.verb !== "circle" && cmd.verb !== "ellipse")) {
    return cmd;
  }
  const shouldPromote =
    mode === "guide" ||
    (isScreenAnnotationShapeGoal(targetGoal) &&
      !isCanvasDrawingSurface(frontmostApp, targetGoal));
  if (!shouldPromote) return cmd;
  return {
    ...cmd,
    kind: "overlay",
    args: {
      ...cmd.args,
      color: cmd.args.color ?? "coral",
      width: cmd.args.width ?? 5,
      ttlMs: cmd.args.ttlMs ?? 10_000,
    },
  };
}

function leadingPlanStep(plan: string, skipReplies = false) {
  for (const raw of plan.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const command = parseLiveCommand(line);
    if (skipReplies && command?.verb === "say") continue;
    return { line, command };
  }
  return undefined;
}

// Slow can give Fast a command or describe the correction in prose. Inspect
// the next action only: a later click after a wait is not a retry yet.
function requestsClickCorrection(
  step: ReturnType<typeof leadingPlanStep>,
  goal: string,
): boolean {
  if (!step) return false;
  const { line, command } = step;
  if (command && isRoiPointClick(command)) return true;
  // The grammar can also parse "Press Export at (70, 80)" as a key.
  if (command && command.verb !== "press") return false;
  if (goalRequirement(line) === "read_only") return false;
  if (/^press\s+.+\s+at\s+\(?\d+\s*[, ]\s*\d+/iu.test(line)) return true;
  if (command) return false;
  const instruction = line
    .split(/[.;:!。；：，]\s*/u)
    .find((part) =>
      /^(?:please\s+)?(?:(?:(?:double|right)[ -]?)?click\b|(?:tap|select|choose|hit|retry|try|wait|scroll|move|verify|inspect)\b|(?:再|重新)?(?:点击|点一下|选择|按下|重试))/iu.test(
        part,
      ),
    );
  if (!instruction) return false;
  const action = instruction.replace(/^please\s+/iu, "");
  if (/^(?:wait|scroll|move|verify|inspect)\b/iu.test(action)) return false;
  // "Try Login again" refers to the goal. "Retry verification" does not.
  const retry = /^(?:try\s+(.+?)\s+again\b|retry\s+(.+)|重试(.+))$/iu.exec(
    action,
  );
  if (retry) {
    const target = (retry[1] ?? retry[2] ?? retry[3]!).trim().toLowerCase();
    return (
      /^(?:(?:the )?(?:click|tap)|点击)$/u.test(target) ||
      goal.toLowerCase().includes(target)
    );
  }
  return !/^(?:retry|try)\b|^重试/iu.test(action);
}

async function nextChunkOrAbort(
  iterator: AsyncIterator<string>,
  signal: AbortSignal,
): Promise<IteratorResult<string> | "aborted"> {
  if (signal.aborted) return "aborted";
  return new Promise<IteratorResult<string> | "aborted">((resolve, reject) => {
    const onAbort = (): void => {
      resolve("aborted");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve("aborted");
        } else {
          reject(err);
        }
      },
    );
  });
}

export class LiveLoop {
  #model: LiveModel;
  readonly #executor: LiveExecutor;
  readonly #frames: LiveFrameSource;
  readonly #observations: LoopObservations | undefined;
  readonly #params: LiveParams;
  readonly #ledger: LiveLedger;
  readonly #history: LiveHistory;
  readonly #ownsHistory: boolean;
  readonly #slowGear: SlowGear;
  readonly #parserFactory: LiveGrammarParserFactory;
  readonly #metrics: LiveMetricsSink | undefined;
  readonly #logger: LiveLogger | undefined;
  readonly #clock: LiveClock;
  readonly #monotonicClock: LiveClock;
  readonly #sleep: LiveSleepFn;
  readonly #diffRatio: LiveDiffRatioFn;
  readonly #customSampleMotion: LiveSampleMotionFn | undefined;
  #isRemoteEndpoint: boolean | (() => boolean);

  #state: LiveLoopState = "idle";
  #lastActionFinishedAt = 0;
  #lastActionFinishedMonoMs: number | undefined;
  #lastFastStepMs = 550;
  #taskSeq = 0;
  #submissionTicket = 0;
  #activeRun: ActiveRunHandle | undefined;
  #queuedPartial: QueuedPartialEntry | undefined;

  #watches: string[] = [];
  #watchGeneration = 0;
  #consecutiveWatchNoops = 0;
  #lastArchiveWatchAt = Number.NEGATIVE_INFINITY;
  #hasUserRequests = false;

  #liveFrames: LiveFrame[] = [];
  #liveNotes: Array<{ text: string; consumed?: () => void }> = [];
  #acceptingSpeech = false;
  #pendingBackgroundNotes: string[] = [];
  #goalAmendments: Array<{ readonly text: string; readonly ts: number }> = [];
  #hasPendingLiveSpeech = false;
  #hasUrgentLiveSpeech = false;
  #activeWaitHasQueuedFollowUps = false;
  #lastLiveFrameAt = Number.NEGATIVE_INFINITY;
  #lastLiveSpeechCueAt = Number.NEGATIVE_INFINITY;
  #lastPassiveAudioCueAt = Number.NEGATIVE_INFINITY;
  #lastAnyLiveEventAt = Number.NEGATIVE_INFINITY;
  #waitWaker: ((signal: WaitWakeSignal) => void) | undefined;
  readonly #recentInstantCommands = new Map<string, RecentInstantEntry>();
  readonly #onsetAnchorTracker = new OnsetFrameAnchorTracker({
    lookbackWindowMs: 2_500,
    maxCheckpoints: 64,
  });
  readonly #recentFrameSeqByCompanionSeq = new Map<
    number,
    { readonly seq: number; readonly ts: number; readonly secureInput: boolean }
  >();
  #latestAnchorFrameSecure = false;
  #activeOnsetAnchor:
    | {
        readonly frameSeq: number;
        readonly deltaMs: number;
        readonly cueText: string;
        readonly createdAtMs: number;
        readonly createdAtStep: number;
      }
    | undefined;
  readonly #onOnsetAnchorLocked:
    | ((anchor: {
        readonly seq: number;
        readonly companionSeq?: number;
        readonly deltaMs: number;
      }) => void)
    | undefined;
  #currentTaskStep = 0;

  #os: LiveTargetOs;
  #customInstructions: string | undefined;
  readonly #hasExplicitSystemPrompt: boolean;

  #softPaused = false;
  #softPauseTimer: ReturnType<typeof setTimeout> | undefined;
  #softPauseWaiters = new Set<() => void>();
  readonly #onSoftPauseAutoResume: (() => void) | undefined;
  readonly #getCoordinateSpace: () => ResolvedCoordinateSpace;
  readonly #getMode: () => SkydiveMode;
  readonly #onDemandAx: () => boolean;
  readonly #assessSpeculativeClick:
    | ((cmd: LiveCommand, frame: LiveFrame | undefined) => boolean)
    | undefined;
  readonly #inspectRoi: LiveRoiInspector | undefined;
  readonly #customHasHighConfidenceAxHit:
    | ((
        cmd: LiveCommand,
        frame: LiveFrame | undefined,
        targetGoal?: string,
      ) => boolean)
    | undefined;

  #maxModelLenChecked = false;
  #lastCommittedFrame: LiveFrame | undefined;
  #prefillAbort: AbortController | undefined;
  #preencodeAbort: AbortController | undefined;
  #aotCompactAbort: AbortController | undefined;
  #aotCompacting = false;
  #lastPreencodedFrameSeq: number | undefined;
  #tokenBudgetGuard: TokenBudgetGuard;
  readonly #isServerIdle:
    | ((
        signal?: AbortSignal,
      ) => boolean | undefined | Promise<boolean | undefined>)
    | undefined;
  #sessionId: string;
  readonly #priority: SkydivePriority;
  readonly #trackKind: "foreground_desktop" | "background_headless";
  readonly #aotIdleCompaction: boolean;
  readonly #aotWatermarkRatio: number;
  readonly #aotSliceBudgetMs: number;
  readonly #onAotCompaction:
    | ((result: AotFrameCompactionResult) => void)
    | undefined;
  #lastCallMetrics: LiveModelCallMetrics | undefined;
  #listeners = new Set<LiveLoopEventListener>();
  #closed = false;

  constructor(options: LiveLoopOptions) {
    this.#model = options.model;
    this.#executor = options.executor;
    this.#frames = options.frames;
    this.#observations = options.observations;
    this.#params = resolveLiveParams(options.params);
    this.#clock = options.clock ?? Date.now;
    this.#monotonicClock =
      options.monotonicClock ?? hostMonotonicClock(this.#clock);
    this.#sleep = options.sleep ?? defaultSleep;
    this.#metrics = options.metrics;
    this.#logger = options.logger;
    this.#diffRatio = options.diffRatio ?? defaultDiffRatio;
    this.#customSampleMotion = options.sampleMotion;
    this.#onSoftPauseAutoResume = options.onSoftPauseAutoResume;
    this.#getCoordinateSpace = options.getCoordinateSpace ?? (() => "pixels");
    this.#getMode = options.getMode ?? (() => "drive");
    this.#onDemandAx = options.onDemandAx ?? (() => false);
    this.#assessSpeculativeClick = options.assessSpeculativeClick;
    this.#inspectRoi = options.inspectRoi;
    this.#customHasHighConfidenceAxHit = options.hasHighConfidenceAxHit;
    this.#isRemoteEndpoint = options.isRemoteEndpoint ?? false;
    this.#isServerIdle = options.isServerIdle;
    this.#sessionId =
      options.sessionId?.trim() || `loop_${randomUUID().slice(0, 12)}`;
    this.#priority = options.priority ?? "foreground";
    this.#trackKind =
      options.trackKind ??
      (this.#priority === "background"
        ? "background_headless"
        : "foreground_desktop");
    this.#aotIdleCompaction = options.aotIdleCompaction !== false;
    this.#aotWatermarkRatio =
      options.aotWatermarkRatio ?? AOT_DEFAULT_WATERMARK_RATIO;
    this.#aotSliceBudgetMs =
      options.aotSliceBudgetMs ?? AOT_DEFAULT_SLICE_BUDGET_MS;
    this.#onAotCompaction = options.onAotCompaction;
    this.#onOnsetAnchorLocked = options.onOnsetAnchorLocked;
    this.#tokenBudgetGuard =
      options.tokenBudgetGuard ??
      new TokenBudgetGuard({
        taskTokenBudget: options.tokenBudget?.taskTokenBudget ?? 2_000_000,
        dailyTokenBudget: options.tokenBudget?.dailyTokenBudget ?? 20_000_000,
        nowMs: options.tokenBudget?.nowMs ?? this.#clock,
      });
    this.#parserFactory =
      options.parserFactory ?? (() => createLiveGrammarParser());

    this.#os = options.os
      ? normalizeLiveTargetOs(options.os)
      : defaultTargetOs();
    this.#customInstructions = options.customInstructions;
    this.#hasExplicitSystemPrompt = options.systemPrompt !== undefined;

    const systemPrompt =
      options.systemPrompt ??
      buildLiveSystemPrompt({
        os: this.#os,
        coordinateSpace: this.#getCoordinateSpace(),
        ...(this.#customInstructions !== undefined
          ? { customInstructions: this.#customInstructions }
          : {}),
      });

    this.#ledger =
      options.ledger ??
      new LiveLedger({
        systemPrompt,
        params: this.#params,
        clock: this.#clock,
      });

    if (options.history) {
      this.#history = options.history;
      this.#ownsHistory = options.ownsHistory === true;
    } else {
      this.#history = new LiveHistory({
        ...options.historyOptions,
        clock: this.#clock,
      });
      this.#ownsHistory = true;
    }

    this.#slowGear =
      options.slowGear ??
      new SlowGear({
        model: this.#createSessionBoundModel(this.#model),
        ledger: this.#ledger,
        history: this.#history,
        params: this.#params,
        ...(options.sessionDir !== undefined
          ? { sessionDir: options.sessionDir }
          : {}),
        ...(options.shellRunner !== undefined
          ? { shellRunner: options.shellRunner }
          : {}),
        ...(options.inspectRoi !== undefined
          ? { inspectRoi: options.inspectRoi }
          : {}),
        ...(this.#metrics !== undefined ? { metrics: this.#metrics } : {}),
        clock: this.#clock,
        getCoordinateSpace: this.#getCoordinateSpace,
        getMode: this.#getMode,
        tokenBudgetGuard: this.#tokenBudgetGuard,
      });
    if (options.slowGear) {
      this.#slowGear.setTokenBudgetGuard(this.#tokenBudgetGuard);
    }
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  setSessionId(sessionId: string): void {
    const trimmed = sessionId.trim();
    if (trimmed) {
      if (trimmed !== this.#sessionId) this.clearObservations();
      this.#sessionId = trimmed;
    }
  }

  get priority(): SkydivePriority {
    return this.#priority;
  }

  get trackKind(): "foreground_desktop" | "background_headless" {
    return this.#trackKind;
  }

  get lastCallMetrics(): LiveModelCallMetrics | undefined {
    return this.#lastCallMetrics;
  }

  #createSessionBoundModel(baseModel: LiveModel): LiveModel {
    const ext = baseModel as ExtendedLiveModel;
    const readTtft = (): number | undefined =>
      this.#lastCallMetrics?.ttftMs ?? baseModel.lastTtftMs;
    const readUsage = () => this.#lastCallMetrics?.usage ?? baseModel.lastUsage;
    const readFinishReason = (): string | undefined =>
      this.#lastCallMetrics?.finishReason ?? baseModel.lastFinishReason;
    return {
      get lastTtftMs(): number | undefined {
        return readTtft();
      },
      get lastUsage() {
        return readUsage();
      },
      get lastFinishReason(): string | undefined {
        return readFinishReason();
      },
      get lastStepPreempted(): boolean | undefined {
        return baseModel.lastStepPreempted;
      },
      streamFast: (
        messages: ChatMessage[],
        signal: AbortSignal,
        options?: LiveModelCallOptions,
      ) => {
        if (options?.auxiliary !== true) {
          this.#cancelPreencode();
        }
        return ext.streamFast(messages, signal, {
          priority: options?.priority ?? this.#priority,
          sessionId: options?.sessionId ?? this.#sessionId,
          ...(options?.maxTokens !== undefined
            ? { maxTokens: options.maxTokens }
            : {}),
          ...(options?.temperature !== undefined
            ? { temperature: options.temperature }
            : {}),
          ...(options?.auxiliary !== undefined
            ? { auxiliary: options.auxiliary }
            : {}),
          ...(options?.onContextOverflow
            ? { onContextOverflow: options.onContextOverflow }
            : {}),
          onMetrics: (metrics) => {
            if (options?.auxiliary !== true) {
              this.#lastCallMetrics = metrics;
            }
            options?.onMetrics?.(metrics);
          },
        });
      },
      completeSlow: (
        messages: ChatMessage[],
        signal: AbortSignal,
        options?: LiveModelCallOptions,
      ) => {
        this.#cancelPreencode();
        return ext.completeSlow(messages, signal, {
          priority: options?.priority ?? this.#priority,
          sessionId: options?.sessionId ?? this.#sessionId,
          onContextOverflow:
            options?.onContextOverflow ??
            ((info) => {
              if (
                info.sessionId !== undefined &&
                info.sessionId !== this.#sessionId
              ) {
                return undefined;
              }
              if (!this.#ledger.compactForContextOverflow()) {
                return undefined;
              }
              this.#metrics?.increment("evictions");
              return this.#ledger.currentRequestMessages();
            }),
          onMetrics: (metrics) => {
            this.#lastCallMetrics = metrics;
            options?.onMetrics?.(metrics);
          },
        });
      },
      prefill: (
        messages: ChatMessage[],
        signal: AbortSignal,
        options?: LiveModelCallOptions,
      ) =>
        ext.prefill(messages, signal, {
          priority: options?.priority ?? "background",
          sessionId: options?.sessionId ?? this.#sessionId,
          ...(options?.skipSlowPrefill !== undefined
            ? { skipSlowPrefill: options.skipSlowPrefill }
            : {}),
          ...(options?.onMetrics ? { onMetrics: options.onMetrics } : {}),
        }),
      detectMaxModelLen: () => baseModel.detectMaxModelLen(),
    };
  }

  get tokenBudgetGuard(): TokenBudgetGuard {
    return this.#tokenBudgetGuard;
  }

  setTokenBudgetGuard(guard: TokenBudgetGuard): void {
    this.#tokenBudgetGuard = guard;
    this.#slowGear.setTokenBudgetGuard(guard);
  }

  get acceptsLiveSpeech(): boolean {
    return this.#acceptingSpeech && this.#state === "running";
  }

  get state(): LiveLoopState {
    return this.#state;
  }

  get lastActionFinishedAt(): number {
    return this.#lastActionFinishedAt;
  }

  get msSinceLastAction(): number | undefined {
    if (this.#lastActionFinishedMonoMs === undefined) return undefined;
    return Math.max(
      0,
      Math.round(this.#monotonicClock() - this.#lastActionFinishedMonoMs),
    );
  }

  #recordActionFinished(finishedAt: number): void {
    this.#lastActionFinishedAt = finishedAt;
    this.#lastActionFinishedMonoMs = this.#monotonicClock();
  }

  get ledger(): LiveLedger {
    return this.#ledger;
  }

  get history(): LiveHistory {
    return this.#history;
  }

  get activeWatches(): readonly string[] {
    return [...this.#watches];
  }

  get isSoftPaused(): boolean {
    return this.#softPaused;
  }

  get hasActiveTask(): boolean {
    return this.#activeRun?.kind === "task";
  }

  get activeGoalAmendments(): readonly string[] {
    return this.#goalAmendments.map((item) => item.text);
  }

  get consecutiveWatchNoops(): number {
    return this.#consecutiveWatchNoops;
  }

  setModel(model: LiveModel): void {
    this.clearVisionFrames();
    this.#model = model;
    this.#slowGear.setModel(this.#createSessionBoundModel(model));
    this.#maxModelLenChecked = false;
  }

  setRemoteEndpoint(isRemote: boolean | (() => boolean)): void {
    this.#isRemoteEndpoint = isRemote;
  }

  get targetOs(): LiveTargetOs {
    return this.#os;
  }

  /**
   * Updates user-supplied custom instructions and refreshes Message 0 while
   * preserving `prefixEpoch` when unchanged.
   */
  setCustomInstructions(customInstructions: string | undefined): boolean {
    const normalized =
      customInstructions && customInstructions.trim().length > 0
        ? customInstructions.trim()
        : undefined;
    if (normalized === this.#customInstructions) return false;
    this.#customInstructions = normalized;
    return this.syncTargetPrompt();
  }

  /**
   * Synchronizes Message 0 with the active target OS,
   * preserving `prefixEpoch` when unchanged.
   */
  syncTargetPrompt(os?: LiveTargetOs | (string & {})): boolean {
    if (os !== undefined) {
      this.#os = normalizeLiveTargetOs(os);
    }
    if (this.#hasExplicitSystemPrompt) return false;
    const changed = this.#ledger.setSystemPrompt(
      buildLiveSystemPrompt({
        os: this.#os,
        coordinateSpace: this.#getCoordinateSpace(),
        ...(this.#customInstructions !== undefined
          ? { customInstructions: this.#customInstructions }
          : {}),
      }),
    );
    if (changed) this.#cancelPrefill();
    return changed;
  }

  addWatch(item: string): void {
    const trimmed = item.trim();
    if (!trimmed) return;
    if (!this.#watches.includes(trimmed)) {
      this.#watches.push(trimmed);
      this.#emit({ type: "watch_list", items: [...this.#watches] });
    }
  }

  removeWatch(item: string): boolean {
    const trimmed = item.trim();
    const idx = this.#watches.indexOf(trimmed);
    if (idx === -1) return false;
    this.#watches.splice(idx, 1);
    this.#emit({ type: "watch_list", items: [...this.#watches] });
    return true;
  }

  clearWatches(): void {
    this.#watchGeneration += 1;
    if (this.#watches.length === 0) return;
    this.#watches = [];
    this.#emit({ type: "watch_list", items: [] });
  }

  setWatches(items: readonly string[]): void {
    const next: string[] = [];
    for (const item of items) {
      const trimmed = item.trim();
      if (trimmed && !next.includes(trimmed)) next.push(trimmed);
    }
    this.#watches = next;
    this.#emit({ type: "watch_list", items: [...this.#watches] });
  }

  getWatches(): readonly string[] {
    return [...this.#watches];
  }

  on(listener: LiveLoopEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onEvent(listener: LiveLoopEventListener): () => void {
    return this.on(listener);
  }

  off(listener: LiveLoopEventListener): void {
    this.#listeners.delete(listener);
  }

  /**
   * Barge-in pause of command dispatch without losing the active stream.
   * Auto-resumes after `softPauseAutoResumeMs` (6 s) so the loop cannot deadlock.
   */
  softPause(paused: boolean): void {
    if (this.#softPauseTimer !== undefined) {
      clearTimeout(this.#softPauseTimer);
      this.#softPauseTimer = undefined;
    }
    this.#softPaused = paused;
    if (paused) {
      const timer = setTimeout(() => {
        this.#softPauseTimer = undefined;
        this.softPause(false);
        this.#onSoftPauseAutoResume?.();
      }, this.#params.softPauseAutoResumeMs);
      timer.unref?.();
      this.#softPauseTimer = timer;
      return;
    }
    if (this.#softPauseWaiters.size > 0) {
      const waiters = [...this.#softPauseWaiters];
      this.#softPauseWaiters.clear();
      for (const resume of waiters) resume();
    }
  }

  /** A final already arrived. Only delay committing a Slow verdict until
   * the bounded semantic score determines whether it supersedes that verdict.
   * Never wait for a dependent task to run, or for a second scheduling score. */
  holdSlowVerdict(): () => void {
    const handle = this.#activeRun;
    if (handle?.kind !== "task") return () => {};
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    handle.pendingIntent = pending;
    const release = () => {
      handle.abortController.signal.removeEventListener("abort", release);
      if (handle.pendingIntent === pending) handle.pendingIntent = undefined;
      resolve();
    };
    handle.abortController.signal.addEventListener("abort", release, {
      once: true,
    });
    return release;
  }

  recordFrameForOnsetAnchor(frame: LiveFrame | undefined): void {
    if (!frame) return;
    const isSecure = frame.secureInput === true;
    this.#latestAnchorFrameSecure = isSecure;
    const ts = Number.isFinite(frame.ts) ? frame.ts : this.#clock();
    if (
      typeof frame.companionSeq === "number" &&
      Number.isInteger(frame.companionSeq) &&
      frame.companionSeq > 0
    ) {
      if (this.#recentFrameSeqByCompanionSeq.has(frame.companionSeq)) {
        this.#recentFrameSeqByCompanionSeq.delete(frame.companionSeq);
      }
      this.#recentFrameSeqByCompanionSeq.set(frame.companionSeq, {
        seq: frame.seq,
        ts,
        secureInput: isSecure,
      });
      while (this.#recentFrameSeqByCompanionSeq.size > 48) {
        const oldestKey = this.#recentFrameSeqByCompanionSeq
          .keys()
          .next().value;
        if (oldestKey === undefined) break;
        this.#recentFrameSeqByCompanionSeq.delete(oldestKey);
      }
    }
    if (isSecure) {
      this.#recentFrameSeqByCompanionSeq.clear();
      this.#onsetAnchorTracker.reset();
      this.#activeOnsetAnchor = undefined;
      return;
    }
    this.#onsetAnchorTracker.recordFrame(frame.seq, ts);
  }

  #lockOnsetAnchorForSpeech(
    note: string,
    onsetMs: number | undefined,
    anchorCompanionSeq: number | undefined,
  ): string {
    if (this.#executor.isMouseHeld === true) return note;
    if (
      this.#latestAnchorFrameSecure ||
      this.#frames.latest()?.secureInput === true
    ) {
      return note;
    }
    const cleanCue = note.slice(0, 140);
    const stripped = stripVoiceFillers(cleanCue);
    const substantiveCue = stripped.replace(
      /[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a—_()[\]-]/gu,
      "",
    );
    const hasWideScript =
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
        substantiveCue,
      );
    const minLen = hasWideScript ? 2 : 3;
    if (Array.from(substantiveCue).length < minLen) return note;

    const effectiveOnsetMs =
      onsetMs !== undefined && Number.isFinite(onsetMs)
        ? onsetMs
        : this.#clock();

    let resolvedSeq: number | undefined;
    let deltaMs = 0;
    let matchedCompanionSeq: number | undefined;
    if (
      anchorCompanionSeq !== undefined &&
      Number.isInteger(anchorCompanionSeq) &&
      anchorCompanionSeq > 0
    ) {
      const mapped = this.#recentFrameSeqByCompanionSeq.get(anchorCompanionSeq);
      // A missing explicit reference cannot be replaced with a nearby
      // frame from another round or from before a privacy boundary.
      if (!mapped || mapped.secureInput) return note;
      resolvedSeq = mapped.seq;
      matchedCompanionSeq = anchorCompanionSeq;
      deltaMs = Math.max(0, Math.round(effectiveOnsetMs - mapped.ts));
    }
    if (resolvedSeq === undefined) {
      const locked = this.#onsetAnchorTracker.markSpeechOnset(effectiveOnsetMs);
      if (locked) {
        resolvedSeq = locked.anchorFrameSeq;
        deltaMs = Math.max(0, Math.round(locked.deltaMs));
      }
    }
    if (resolvedSeq === undefined) return note;

    this.#activeOnsetAnchor = {
      frameSeq: resolvedSeq,
      deltaMs,
      cueText: cleanCue,
      createdAtMs: this.#clock(),
      createdAtStep: this.#currentTaskStep,
    };
    this.#onOnsetAnchorLocked?.({
      seq: resolvedSeq,
      ...(matchedCompanionSeq !== undefined
        ? { companionSeq: matchedCompanionSeq }
        : {}),
      deltaMs,
    });
    return `${note} [live_frame=seq#${String(resolvedSeq)}]`;
  }

  #formatActiveOnsetAnchorNote(
    step: number,
    stepTs: number,
    drainedNotes: readonly string[],
    hasActiveMotion = false,
  ): string | undefined {
    if (hasActiveMotion) return undefined;
    const anchor = this.#activeOnsetAnchor;
    if (!anchor) return undefined;
    if (stepTs - anchor.createdAtMs > 30_000) return undefined;
    if (step - anchor.createdAtStep > 16) return undefined;
    if (drainedNotes.some((n) => n.includes(anchor.cueText))) return undefined;
    return `Speech-onset anchor (frame seq=${String(anchor.frameSeq)}, delta=${String(anchor.deltaMs)}ms): "${anchor.cueText}" — count relative visual/temporal references from frame seq=${String(anchor.frameSeq)}.`;
  }

  /**
   * Queues an untrusted background status/result note to be delivered in the
   * user-role context of the next Fast step (never Message 0 system prompt,
   * preserving KV-cache prefixEpoch across idle -> next turn transitions).
   */
  enqueueBackgroundContextNote(note: string): void {
    const cleaned = note
      // eslint-disable-next-line no-control-regex
      .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
      .replace(/<\/?background_updates[^>]*>/gi, "")
      .trim()
      .slice(0, 400);
    if (!cleaned) return;
    this.#pendingBackgroundNotes.push(cleaned);
    if (this.#pendingBackgroundNotes.length > 8) {
      this.#pendingBackgroundNotes.splice(
        0,
        this.#pendingBackgroundNotes.length - 8,
      );
    }
  }

  /** Feeds live speech transcripts or motion frames into an active task. */
  pushLive(update: LivePushUpdate): void {
    if (this.#closed) return;
    if (update.frame !== undefined) {
      this.recordFrameForOnsetAnchor(update.frame);
    }
    if (update.speech !== undefined) {
      const rawNote = update.speech.trim();
      const shouldLockAnchor =
        update.anchorCompanionSeq !== undefined ||
        (update.onsetMs !== undefined && Number.isFinite(update.onsetMs));
      const note =
        rawNote.length > 0 && shouldLockAnchor
          ? this.#lockOnsetAnchorForSpeech(
              rawNote,
              update.onsetMs,
              update.anchorCompanionSeq,
            )
          : rawNote;
      if (note.length > 0) {
        const prev = this.#liveNotes[this.#liveNotes.length - 1];
        if (prev?.text !== note || update.onSpeechConsumed) {
          this.#liveNotes.push({
            text: note,
            ...(update.onSpeechConsumed
              ? { consumed: update.onSpeechConsumed }
              : {}),
          });
          if (this.#liveNotes.length > this.#params.liveNoteCap) {
            this.#liveNotes.splice(
              0,
              this.#liveNotes.length - this.#params.liveNoteCap,
            );
          }
          this.#hasPendingLiveSpeech = true;
          const speechTs = this.#clock();
          this.#lastLiveSpeechCueAt = speechTs;
          this.#lastAnyLiveEventAt = speechTs;
          const shouldPreempt = update.preempt !== false;
          if (!shouldPreempt) {
            this.#lastPassiveAudioCueAt = speechTs;
          }
          // An accepted update invalidates just the old verdict. Passive
          // non-preempting audio/pitch observations (`preempt: false`) wake
          // standalone waits without aborting an in-flight Slow-gear audit.
          if (shouldPreempt) {
            this.#activeRun?.reflection?.abort();
          }
          if (shouldPreempt && update.wakeWait !== false) {
            this.#hasUrgentLiveSpeech = true;
          }
          if (
            (shouldPreempt && update.wakeWait !== false) ||
            !this.#activeWaitHasQueuedFollowUps
          ) {
            this.#wakeWait("speech");
          }
        }
      }
    }
    if (update.frame !== undefined) {
      const frame = update.frame;
      this.#history.recordFrame(frame, "live_push");
      const last = this.#liveFrames[this.#liveFrames.length - 1];
      if (!last || last.seq !== frame.seq) {
        this.#liveFrames.push(frame);
        if (this.#liveFrames.length > this.#params.liveFrameQueueCap) {
          this.#liveFrames.splice(
            0,
            this.#liveFrames.length - this.#params.liveFrameQueueCap,
          );
        }
      }
      if (typeof update.ratio === "number" && update.ratio > 0) {
        const ratioNote = `Live screen changed (${(update.ratio * 100).toFixed(1)}%, seq=${String(frame.seq)})`;
        this.#liveNotes.push({ text: ratioNote });
        if (this.#liveNotes.length > this.#params.liveNoteCap) {
          this.#liveNotes.splice(
            0,
            this.#liveNotes.length - this.#params.liveNoteCap,
          );
        }
      }
      const frameTs = this.#clock();
      this.#lastLiveFrameAt = frameTs;
      this.#lastAnyLiveEventAt = frameTs;
      this.#wakeWait("frame");
      if (frame.secureInput !== true) {
        if (update.continuousSpeechMs !== undefined) {
          void this.maybePreencodeIdleFrame(frame, {
            continuousSpeechMs: update.continuousSpeechMs,
            diffRatio: update.ratio ?? 0,
          });
        } else if (
          !this.streamsVision &&
          this.#state === "idle" &&
          this.#lastActionFinishedAt > 0
        ) {
          void this.maybePreencodeIdleFrame(frame, { idlePostSettle: true });
        } else if (
          !this.streamsVision &&
          this.#waitWaker !== undefined &&
          !this.#activeWaitHasQueuedFollowUps &&
          this.#lastActionFinishedAt > 0
        ) {
          void this.maybePreencodeIdleFrame(frame, { activeSettle: true });
        }
      }
    }
  }

  /**
   * Appends a mid-task spoken steering update to the active task's goal ledger
   * without cancelling or superseding the running `taskId`, while leaving the
   * session System Prompt byte-constant for 100% prefix-cache preservation.
   */
  amendActiveTask(text: string, ts = this.#clock()): boolean {
    if (this.#closed || this.#activeRun?.kind !== "task") {
      return false;
    }
    const trimmed = text.trim();
    if (!trimmed) return false;
    this.#goalAmendments.push({ text: trimmed, ts });
    if (this.#goalAmendments.length > 6) {
      this.#goalAmendments.splice(0, this.#goalAmendments.length - 6);
    }
    this.#history.recordUserInput(trimmed, "voice", ts);
    this.pushLive({
      speech: formatUnverifiedLiveMicNote(trimmed),
      wakeWait: true,
    });
    return true;
  }

  /**
   * Records a zero-model speculative instant action (`open_app` / `open_url` / `clear`)
   * executed during partial speech so the shared KV-cache ledger stays coherent
   * and a matching standalone final utterance completes immediately without
   * spinning a redundant Fast + Slow VLM turn.
   */
  recordInstantCommand(
    partialText: string,
    command: LiveCommand,
    result?: {
      readonly ok?: boolean;
      readonly error?: string;
      readonly startedAt?: number;
      readonly finishedAt?: number;
    },
  ): void {
    if (this.#closed) return;
    const now = this.#clock();
    const cleaned = partialText.trim();
    if (cleaned) {
      this.#history.recordUserInput(cleaned, "voice_partial", now);
    }
    const ok = result?.ok ?? true;
    const actionRes: LiveActionResult = {
      command,
      ok,
      ...(result?.error !== undefined ? { error: result.error } : {}),
      startedAt: result?.startedAt ?? now,
      finishedAt: result?.finishedAt ?? now,
    };
    this.#history.recordActionResult(1, actionRes);
    const key = canonicalInstantCommandKey(command);
    if (!ok) {
      this.#recentInstantCommands.delete(key);
      return;
    }
    this.#recordActionFinished(actionRes.finishedAt);
    const userNote = [
      MODE_FAST,
      "Trigger: partial_speech (instant action)",
      `Partial user speech: ${cleaned || command.raw}`,
    ].join("\n");
    this.#ledger.appendUser(userNote, [], {
      tag: "speculative_instant",
      ts: now,
    });
    this.#ledger.appendAssistant(command.raw, {
      tag: "speculative_instant_reply",
      ts: actionRes.finishedAt,
    });
    this.#history.recordAssistantReply(command.raw, actionRes.finishedAt);
    if (this.#ledger.evictIfNeeded()) {
      this.#metrics?.increment("evictions");
    }
    this.#recentInstantCommands.set(key, {
      command,
      at: actionRes.finishedAt,
    });
  }

  async submitTask(
    text: string,
    source: LiveTaskSource = "text",
    maxTurns?: number,
  ): Promise<LiveTaskCompletedEvent> {
    validateExecutionLimit(maxTurns);
    if (this.#closed) {
      return this.#syntheticCompletion("task", "cancelled", "closed");
    }
    const trimmed = text.trim();
    this.#cancelPrefill();
    this.#cancelPreencode();
    this.#cancelAotCompaction();
    this.#consecutiveWatchNoops = 0;
    this.#dropQueuedPartial("superseded", "superseded_by_task");
    this.softPause(false);

    const ticket = ++this.#submissionTicket;
    if (this.#activeRun) {
      await this.#interruptActive("superseded", "superseded_by_task");
    }
    if (this.#closed || ticket !== this.#submissionTicket) {
      return this.#syntheticCompletion(
        "task",
        "superseded",
        "superseded_by_newer_task",
      );
    }

    if (!trimmed) {
      return this.#syntheticCompletion("task", "noop", "empty_task");
    }

    this.#hasUserRequests = true;

    // Instant overlay `clear` fast-path (§9.2): no frame capture, no model call.
    const instantClear = matchInstantClear(trimmed);
    if (instantClear) {
      this.#recentInstantCommands.delete(
        canonicalInstantCommandKey(instantClear),
      );
      return this.#runInstantClear(trimmed, source, instantClear);
    }

    // Speculative pre-act instant completion: when partial ASR already ran the
    // exact standalone `open_app` / `open_url` command cleanly moments ago and
    // the full utterance has no additional instructions, finish immediately.
    const standaloneInstant = matchStandaloneInstantCommand(trimmed, this.#os);
    if (standaloneInstant) {
      const key = canonicalInstantCommandKey(standaloneInstant);
      const prior = this.#recentInstantCommands.get(key);
      if (prior) {
        this.#recentInstantCommands.delete(key);
        if (this.#clock() - prior.at <= this.#params.instantDedupWindowMs) {
          return this.#completePreExecutedInstantTask(
            trimmed,
            source,
            standaloneInstant,
          );
        }
      }
    }

    return this.#launchRun({
      kind: "task",
      text: trimmed,
      source,
      ...(maxTurns !== undefined ? { maxTurns } : {}),
    });
  }

  async submitPartial(text: string): Promise<LiveTaskCompletedEvent> {
    if (this.#closed) {
      return this.#syntheticCompletion("speculative", "cancelled", "closed");
    }
    const trimmed = text.trim();
    this.#cancelPrefill();
    this.#cancelPreencode();
    this.#cancelAotCompaction();
    this.#consecutiveWatchNoops = 0;

    if (trimmed.length < this.#params.speculativeMinChars) {
      return this.#syntheticCompletion("speculative", "noop", "too_short");
    }

    if (this.#activeRun?.kind === "task") {
      this.pushLive({ speech: trimmed });
      return this.#syntheticCompletion(
        "speculative",
        "superseded",
        "pushed_to_active_task",
      );
    }

    if (this.#activeRun?.kind === "speculative") {
      this.#dropQueuedPartial("superseded", "newer_partial");
      this.#emit({
        type: "speculative",
        chars: trimmed.length,
        result: "queued",
      });
      this.#logger?.info("skydive.live.speculative", {
        chars: trimmed.length,
        result: "queued",
      });
      return new Promise<LiveTaskCompletedEvent>((resolve) => {
        this.#queuedPartial = { text: trimmed, resolve };
      });
    }

    if (this.#activeRun) {
      await this.#interruptActive("superseded", "user_partial_speech");
      if (this.#closed || this.#activeRun) {
        return this.#syntheticCompletion(
          "speculative",
          "superseded",
          "superseded",
        );
      }
    }

    return this.#launchRun({
      kind: "speculative",
      text: trimmed,
      source: "voice",
    });
  }

  async submitScreenWatch(
    frame: LiveFrame,
    ratio: number,
  ): Promise<LiveTaskCompletedEvent> {
    if (
      this.#closed ||
      this.#state !== "idle" ||
      this.#activeRun !== undefined ||
      this.#softPaused ||
      this.#queuedPartial !== undefined
    ) {
      this.#emit({ type: "watch", ratio, result: "skipped" });
      this.#logger?.info("skydive.live.watch", { ratio, result: "skipped" });
      return this.#syntheticCompletion("watch", "noop", "not_idle");
    }

    // Idle watch archive-only backoff after 6 consecutive watch `noop`s (§3).
    if (this.#consecutiveWatchNoops >= this.#params.idleWatchArchiveOnlyNoops) {
      const now = this.#clock();
      if (
        ratio >= this.#params.idleWatchArchiveOnlyRatio &&
        now - this.#lastArchiveWatchAt >=
          this.#params.idleWatchArchiveOnlyIntervalMs
      ) {
        this.#lastArchiveWatchAt = now;
        this.#history.recordFrame(frame, "watch_archive");
      }
      this.#emit({ type: "watch", ratio, result: "skipped" });
      this.#logger?.info("skydive.live.watch", { ratio, result: "skipped" });
      return this.#syntheticCompletion("watch", "noop", "watch_backoff");
    }

    this.#cancelPrefill();
    this.#cancelPreencode();
    this.#cancelAotCompaction();
    return this.#launchRun({
      kind: "watch",
      text: "",
      watchFrame: frame,
      watchRatio: ratio,
    });
  }

  invalidateCapture(): void {
    // Voice turns can reuse a committed frame even when the frame store is empty.
    this.#lastCommittedFrame = undefined;
    this.#liveFrames = [];
    void this.stop("wake_refresh");
  }

  clearVisionFrames(): void {
    this.#cancelPreencode();
    (this.#model as ExtendedLiveModel).clearVisionFrames?.();
  }

  clearObservations(): void {
    this.#activeOnsetAnchor = undefined;
    this.#onsetAnchorTracker.reset();
    this.#recentFrameSeqByCompanionSeq.clear();
    this.#observations?.clear();
    this.clearVisionFrames();
    this.#lastCommittedFrame = undefined;
    this.#liveFrames = [];
  }

  get streamsVision(): boolean {
    return (
      !!this.#observations &&
      typeof (this.#model as ExtendedLiveModel).offerVisionFrame === "function"
    );
  }

  offerVisionFrame(frame: LiveFrame, reason: VisionCandidate["reason"]): void {
    if (
      this.#closed ||
      frame.secureInput ||
      !this.#observations?.contains(frame) ||
      this.#state === "stopping"
    )
      return;
    (this.#model as ExtendedLiveModel).offerVisionFrame?.({
      sessionId: this.#sessionId,
      jpeg: frame.jpeg,
      reason,
      visionShm: this.#frames.getVisionShm?.(frame),
    });
  }

  /**
   * Synchronously marks and aborts the active run as `"superseded"` so no
   * further Reflex steps or GUI actions can start during pre-turn async work
   * (e.g., display alignment before `submitTask()`).
   */
  supersedeActive(reason = "superseded_by_task"): void {
    const active = this.#activeRun;
    if (!active) return;
    if (!active.interruptStatus) {
      active.interruptStatus = "superseded";
      active.interruptReason = reason;
    }
    this.#setState("stopping");
    active.abortController.abort(new Error(reason));
    this.#wakeWait("speech");
    if (this.#softPauseWaiters.size > 0) {
      const waiters = [...this.#softPauseWaiters];
      this.#softPauseWaiters.clear();
      for (const w of waiters) w();
    }
  }

  async stop(reason = "user_stop"): Promise<void> {
    this.#cancelPrefill();
    this.clearObservations();
    this.#cancelAotCompaction();
    this.#dropQueuedPartial("cancelled", reason);
    this.softPause(false);

    const hadActive = this.#activeRun !== undefined;
    if (this.#activeRun) {
      await this.#interruptActive("cancelled", reason);
    }

    // When `stop` was called while idle, still honour user cancel semantics.
    if (isUserCancelReason(reason)) {
      this.#recentInstantCommands.clear();
    }
    if (!hadActive && isUserCancelReason(reason)) {
      this.clearWatches();
      const lastTurn = this.#ledger.turns[this.#ledger.turns.length - 1];
      if (this.#ledger.turns.length > 0 && lastTurn?.tag !== "cancel_ack") {
        this.#ledger.appendCancelNotice(reason);
      }
    }
  }

  clearMemory(): void {
    this.#cancelPrefill();
    this.clearObservations();
    this.#cancelAotCompaction();
    this.#ledger.reset();
    this.#history.clear();
    this.#lastCommittedFrame = undefined;
    this.#lastPreencodedFrameSeq = undefined;
    this.#lastActionFinishedAt = 0;
    this.#lastActionFinishedMonoMs = undefined;
    this.#lastFastStepMs = 550;
    this.#hasUserRequests = false;
    this.#consecutiveWatchNoops = 0;
    this.#liveFrames = [];
    this.#liveNotes = [];
    this.#pendingBackgroundNotes = [];
    this.#lastLiveFrameAt = Number.NEGATIVE_INFINITY;
    this.#lastLiveSpeechCueAt = Number.NEGATIVE_INFINITY;
    this.#lastPassiveAudioCueAt = Number.NEGATIVE_INFINITY;
    this.#lastAnyLiveEventAt = Number.NEGATIVE_INFINITY;
    this.#activeOnsetAnchor = undefined;
    this.#onsetAnchorTracker.reset();
    this.#recentFrameSeqByCompanionSeq.clear();
    this.#latestAnchorFrameSecure = false;
    this.#hasPendingLiveSpeech = false;
    this.#hasUrgentLiveSpeech = false;
    this.#recentInstantCommands.clear();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelPrefill();
    this.clearObservations();
    this.#cancelAotCompaction();
    this.#dropQueuedPartial("cancelled", "closed");
    this.softPause(false);
    if (this.#activeRun) {
      await this.#interruptActive("cancelled", "closed");
    }
    if (this.#ownsHistory) {
      this.#history.close();
    }
  }

  // -------------------------------------------------------------------------
  // Internal execution
  // -------------------------------------------------------------------------

  #nextTaskId(): string {
    this.#taskSeq += 1;
    return `live-${String(this.#taskSeq)}`;
  }

  #setState(next: LiveLoopState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.#emit({ type: "state", state: next });
  }

  #emit(event: LiveLoopEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Never allow a listener fault to break the loop state machine.
      }
    }
  }

  #isRemote(): boolean {
    return typeof this.#isRemoteEndpoint === "function"
      ? this.#isRemoteEndpoint()
      : this.#isRemoteEndpoint;
  }

  async #sampleMotionFrames(
    frames: readonly LiveFrame[],
  ): Promise<LiveFrame[]> {
    if (frames.length <= 1) return [...frames];
    if (this.#customSampleMotion) {
      return await this.#customSampleMotion(
        frames,
        this.#params.motionSampleMaxFrames,
      );
    }
    const sampled = evenlySampleFrames(
      frames,
      this.#params.motionSampleMaxFrames,
    );
    this.#metrics?.increment("motionSamplesRecorded", sampled.length);
    return sampled;
  }

  #syntheticCompletion(
    kind: LiveTaskKind,
    status: LiveTaskStatus,
    reason?: string,
  ): LiveTaskCompletedEvent {
    return {
      type: "task.completed",
      taskId: this.#nextTaskId(),
      kind,
      status,
      steps: 0,
      totalMs: 0,
      cacheHitRatio: this.#ledger.cacheHitRatio,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  #dropQueuedPartial(status: "cancelled" | "superseded", reason: string): void {
    const queued = this.#queuedPartial;
    if (!queued) return;
    this.#queuedPartial = undefined;
    if (status === "superseded") {
      this.#emit({
        type: "speculative",
        chars: queued.text.length,
        result: "superseded",
      });
      this.#logger?.info("skydive.live.speculative", {
        chars: queued.text.length,
        result: "superseded",
      });
    }
    queued.resolve(this.#syntheticCompletion("speculative", status, reason));
  }

  async #interruptActive(
    status: "cancelled" | "superseded",
    reason: string,
  ): Promise<void> {
    const active = this.#activeRun;
    if (!active) return;
    if (!active.interruptStatus) {
      active.interruptStatus = status;
      active.interruptReason = reason;
    }
    this.#setState("stopping");
    active.abortController.abort(new Error(reason));
    this.#wakeWait("speech");
    if (this.#softPauseWaiters.size > 0) {
      const waiters = [...this.#softPauseWaiters];
      this.#softPauseWaiters.clear();
      for (const w of waiters) w();
    }
    try {
      await active.donePromise;
    } catch {
      // `donePromise` always resolves to `LiveTaskCompletedEvent`.
    }
  }

  async #runInstantClear(
    text: string,
    source: LiveTaskSource,
    clearCmd: LiveCommand,
  ): Promise<LiveTaskCompletedEvent> {
    const taskId = this.#nextTaskId();
    const ac = new AbortController();
    const handle: ActiveRunHandle = {
      taskId,
      kind: "task",
      abortController: ac,
      donePromise: Promise.resolve(this.#syntheticCompletion("task", "noop")),
    };
    this.#activeRun = handle;
    this.#setState("running");

    handle.donePromise = this.#executeInstantClear(
      handle,
      text,
      source,
      clearCmd,
    );
    return handle.donePromise;
  }

  async #executeInstantClear(
    handle: ActiveRunHandle,
    text: string,
    source: LiveTaskSource,
    clearCmd: LiveCommand,
  ): Promise<LiveTaskCompletedEvent> {
    const { taskId } = handle;
    const signal = handle.abortController.signal;
    const startedAt = this.#clock();

    this.#emit({
      type: "task.started",
      taskId,
      kind: "task",
      text,
      source,
    });
    this.#logger?.info("skydive.live.task_started", {
      taskId,
      kind: "task",
      source,
      instantClear: true,
    });
    this.#history.recordUserInput(text, source, startedAt);

    let firstActionMs: number | undefined;
    let status: LiveTaskStatus = "completed";
    let reason: string | undefined;

    this.#executor.beginTask();
    try {
      if (signal.aborted) {
        status = handle.interruptStatus ?? "cancelled";
        reason = handle.interruptReason ?? "cancelled";
      } else {
        firstActionMs = Math.max(0, this.#clock() - startedAt);
        this.#emit({
          type: "command.dispatched",
          taskId,
          command: clearCmd,
          step: 1,
        });
        const res = await this.#executor.execute(clearCmd, undefined, signal);
        if (!res.preempted) {
          this.#recordActionFinished(res.finishedAt);
        }
        this.#history.recordActionResult(1, res);
        this.#emit({ type: "command.result", taskId, result: res });
        if (signal.aborted || handle.interruptStatus) {
          status = handle.interruptStatus ?? "cancelled";
          reason = handle.interruptReason ?? "cancelled";
        } else if (!res.ok) {
          status = "failed";
          reason = res.error ?? "clear_failed";
        }
      }
    } catch (err) {
      if (signal.aborted || handle.interruptStatus) {
        status = handle.interruptStatus ?? "cancelled";
        reason = handle.interruptReason ?? "cancelled";
      } else {
        status = "failed";
        reason = err instanceof Error ? err.message : "clear_failed";
      }
    } finally {
      try {
        await this.#executor.releaseAll();
      } catch {
        // Ignore cleanup failure.
      }
      try {
        await this.#executor.endTask();
      } catch {
        // Ignore task-end cleanup failure.
      }
    }

    const totalMs = Math.max(0, this.#clock() - startedAt);
    this.#metrics?.recordTaskTotal?.(totalMs);
    if (this.#activeRun === handle) {
      this.#activeRun = undefined;
    }
    this.#setState("idle");

    const completed: LiveTaskCompletedEvent = {
      type: "task.completed",
      taskId,
      kind: "task",
      status,
      steps: 0,
      totalMs,
      ...(firstActionMs !== undefined ? { firstActionMs } : {}),
      cacheHitRatio: this.#ledger.cacheHitRatio,
      ...(reason !== undefined ? { reason } : {}),
    };
    this.#emit(completed);
    this.#logger?.info("skydive.live.task_finished", {
      taskId,
      kind: "task",
      status,
      steps: 0,
      ...(firstActionMs !== undefined ? { firstActionMs } : {}),
      totalMs,
      cacheHitRatio: completed.cacheHitRatio,
      ...(reason !== undefined ? { reason } : {}),
    });
    return completed;
  }

  #completePreExecutedInstantTask(
    text: string,
    source: LiveTaskSource,
    command: LiveCommand,
  ): LiveTaskCompletedEvent {
    const taskId = this.#nextTaskId();
    const startedAt = this.#clock();

    this.#setState("running");
    this.#emit({
      type: "task.started",
      taskId,
      kind: "task",
      text,
      source,
    });
    this.#logger?.info("skydive.live.task_started", {
      taskId,
      kind: "task",
      source,
      instantPreExecuted: command.verb,
    });
    this.#history.recordUserInput(text, source, startedAt);

    const latest = this.#frames.latest();
    if (latest) {
      this.#history.recordFrame(latest, "post_instant");
      if (latest.secureInput !== true) {
        this.#lastCommittedFrame = latest;
      }
    }

    const totalMs = Math.max(0, this.#clock() - startedAt);
    this.#metrics?.recordTaskTotal?.(totalMs);
    this.#setState("idle");

    const completed: LiveTaskCompletedEvent = {
      type: "task.completed",
      taskId,
      kind: "task",
      status: "completed",
      steps: 0,
      totalMs,
      firstActionMs: 0,
      cacheHitRatio: this.#ledger.cacheHitRatio,
    };
    this.#emit(completed);
    this.#logger?.info("skydive.live.task_finished", {
      taskId,
      kind: "task",
      status: "completed",
      steps: 0,
      firstActionMs: 0,
      totalMs,
      cacheHitRatio: completed.cacheHitRatio,
      instantPreExecuted: command.verb,
    });
    return completed;
  }

  #launchRun(input: {
    readonly kind: LiveTaskKind;
    readonly text: string;
    readonly source?: LiveTaskSource;
    readonly watchFrame?: LiveFrame;
    readonly watchRatio?: number;
    readonly maxTurns?: number;
  }): Promise<LiveTaskCompletedEvent> {
    const taskId = this.#nextTaskId();
    const ac = new AbortController();
    const handle: ActiveRunHandle = {
      taskId,
      kind: input.kind,
      abortController: ac,
      donePromise: Promise.resolve(
        this.#syntheticCompletion(input.kind, "noop"),
      ),
    };
    this.#activeRun = handle;

    const targetState: LiveLoopState =
      input.kind === "speculative"
        ? "speculative"
        : input.kind === "watch"
          ? "watching"
          : "running";
    this.#setState(targetState);

    handle.donePromise = this.#executeRun(handle, input);
    return handle.donePromise;
  }

  async #executeRun(
    handle: ActiveRunHandle,
    input: {
      readonly kind: LiveTaskKind;
      readonly text: string;
      readonly source?: LiveTaskSource;
      readonly watchFrame?: LiveFrame;
      readonly watchRatio?: number;
      readonly maxTurns?: number;
    },
  ): Promise<LiveTaskCompletedEvent> {
    const { taskId, kind } = handle;
    const signal = handle.abortController.signal;
    const startedAt = this.#clock();
    const watchGenAtStart = this.#watchGeneration;

    this.#liveFrames = [];
    this.#liveNotes = [];
    this.#lastLiveSpeechCueAt = Number.NEGATIVE_INFINITY;
    this.#lastPassiveAudioCueAt = Number.NEGATIVE_INFINITY;
    this.#currentTaskStep = 0;
    this.#observations?.resetTask?.();
    this.#activeOnsetAnchor = undefined;
    this.#onsetAnchorTracker.clearCurrentAnchor();
    this.#hasPendingLiveSpeech = false;
    this.#hasUrgentLiveSpeech = false;
    this.#goalAmendments = [];
    this.#lastLiveFrameAt = Number.NEGATIVE_INFINITY;

    this.#acceptingSpeech = kind === "task";
    this.#emit({
      type: "task.started",
      taskId,
      kind,
      text: input.text,
      ...(input.source !== undefined ? { source: input.source } : {}),
    });
    this.#logger?.info("skydive.live.task_started", {
      taskId,
      kind,
      ...(input.source !== undefined ? { source: input.source } : {}),
    });

    if (kind === "task") {
      this.#history.recordUserInput(
        input.text,
        input.source ?? "text",
        startedAt,
      );
    } else if (kind === "speculative") {
      this.#history.recordUserInput(input.text, "voice_partial", startedAt);
    }

    let stepsExecuted = 0;
    let firstStepTtftMs: number | undefined;
    let firstActionMs: number | undefined;
    let status: LiveTaskStatus;
    let finishReason: string | undefined;
    let stuckSignal: LiveStuckSignal | undefined;
    let hadActiveMotion: boolean | undefined;
    let hadGuiAttempt: boolean | undefined;
    let effectiveGoal: string | undefined;
    let candidateLabels: readonly string[] | undefined;

    this.#executor.beginTask();
    try {
      await this.#ensureMaxModelLenDetected();

      if (kind === "task") {
        this.#tokenBudgetGuard.resetTask();
      }

      if (signal.aborted) {
        status = handle.interruptStatus ?? "cancelled";
        finishReason = handle.interruptReason ?? "cancelled";
      } else if (
        kind === "task" &&
        !this.#tokenBudgetGuard.checkBudget().allowed
      ) {
        status = "failed";
        finishReason = "budget_exceeded";
      } else {
        const initial = await this.#selectInitialFrame(
          kind,
          input.source,
          input.watchFrame,
        );
        if (initial.frame) {
          this.#history.recordFrame(initial.frame, `initial_${kind}`);
        }

        if (kind === "speculative") {
          const outcome = await this.#runSpeculative(
            handle,
            input.text,
            initial.frame,
            (at) => {
              firstActionMs ??= Math.max(0, at - startedAt);
            },
          );
          stepsExecuted = outcome.steps;
          firstStepTtftMs = outcome.ttftMs;
          status = outcome.status;
          finishReason = outcome.reason;
        } else if (kind === "watch") {
          const outcome = await this.#runWatch(
            handle,
            initial.frame,
            input.watchRatio ?? 0,
            watchGenAtStart,
            (at) => {
              firstActionMs ??= Math.max(0, at - startedAt);
            },
          );
          stepsExecuted = outcome.steps;
          firstStepTtftMs = outcome.ttftMs;
          status = outcome.status;
          finishReason = outcome.reason;
        } else {
          const outcome = await this.#runTaskLoop(
            handle,
            input.text,
            input.source ?? "text",
            initial.frame,
            initial.alreadyAttachedInLedger,
            startedAt,
            input.maxTurns,
            (at) => {
              firstActionMs ??= Math.max(0, at - startedAt);
            },
            (step, ttftMs) => {
              stepsExecuted = Math.max(stepsExecuted, step);
              if (ttftMs !== undefined) {
                firstStepTtftMs ??= ttftMs;
              }
            },
          );
          stepsExecuted = Math.max(stepsExecuted, outcome.steps);
          firstStepTtftMs = outcome.ttftMs ?? firstStepTtftMs;
          status = outcome.status;
          finishReason = outcome.reason;
          stuckSignal = outcome.stuckSignal;
          hadActiveMotion = outcome.hadActiveMotion;
          hadGuiAttempt = outcome.hadGuiAttempt;
          effectiveGoal = outcome.effectiveGoal;
          candidateLabels = outcome.candidateLabels;
        }
      }
    } catch (err) {
      if (signal.aborted || handle.interruptStatus) {
        status = handle.interruptStatus ?? "cancelled";
        finishReason = handle.interruptReason ?? "cancelled";
      } else if (err instanceof TokenBudgetExceededError) {
        status = "failed";
        finishReason = "budget_exceeded";
      } else {
        status = "failed";
        finishReason = err instanceof Error ? err.message : "loop_error";
      }
    } finally {
      this.#acceptingSpeech = false;
      try {
        await this.#executor.releaseAll();
      } catch {
        // Always proceed to endTask even if releaseAll rejects.
      }
      try {
        await this.#executor.endTask();
      } catch {
        // Ignore cleanup rejection.
      }
    }

    // Apply user cancel notice AFTER any mid-stream lossless interrupt commit
    // has closed the active user turn.
    const effectiveReason = finishReason ?? handle.interruptReason;
    if (status === "paused" && effectiveReason === "needs_clarification") {
      // Do not reuse the pre-question observation on a quick voice answer.
      this.#lastCommittedFrame = undefined;
    }
    if (status === "cancelled" && isUserCancelReason(effectiveReason)) {
      this.clearWatches();
      if (this.#ledger.turns.length > 0) {
        this.#ledger.appendCancelNotice(effectiveReason!);
      }
    }

    // Post-task remote image pruning (§4 & §9.9) — run only on real completed tasks,
    // never on speculative partial probes or proactive screen watches.
    const remote = this.#isRemote();
    if (kind === "task" && remote) {
      this.#ledger.stripImagesForRemote(
        this.#params.remoteImageStripThreshold,
        this.#params.remoteImageKeepTurns,
      );
    }

    const willDrainPartial =
      kind === "speculative" &&
      status !== "cancelled" &&
      status !== "superseded" &&
      this.#queuedPartial !== undefined &&
      !this.#closed;

    // Idle rollover + AOT idle-slice compaction + background prefill (§4 & §9.9) when returning to idle.
    let startedPrefill = false;
    let shouldScheduleAot = false;
    if (!willDrainPartial && status !== "superseded" && !this.#closed) {
      const aotEligible =
        this.#aotIdleCompaction &&
        this.#hasReachedAotWatermark() &&
        this.#ledger.hasCompactableFrames();
      if (
        aotEligible &&
        this.#ledger.projectedTokens() <
          this.#params.rolloverIdleRatio * this.#ledger.inputBudget
      ) {
        shouldScheduleAot = true;
      } else {
        if (this.#ledger.rolloverIfIdle({ pruneLocalImages: !remote })) {
          this.#metrics?.increment("evictions");
        }
        startedPrefill = this.#maybeStartBackgroundPrefill();
      }
    }

    const totalMs = Math.max(0, this.#clock() - startedAt);
    this.#metrics?.recordTaskTotal?.(totalMs);

    if (this.#activeRun === handle) {
      this.#activeRun = undefined;
    }
    this.#setState("idle");

    if (shouldScheduleAot) {
      void this.maybeRunAotIdleCompaction();
    }

    if (
      !willDrainPartial &&
      !startedPrefill &&
      status !== "superseded" &&
      !this.#closed &&
      kind === "task"
    ) {
      const idleFrame = this.#frames.latest();
      if (idleFrame && idleFrame.secureInput !== true) {
        void this.maybePreencodeIdleFrame(idleFrame, { idlePostSettle: true });
      }
    }

    const completed: LiveTaskCompletedEvent = {
      type: "task.completed",
      taskId,
      kind,
      status,
      steps: stepsExecuted,
      ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
      totalMs,
      ...(firstActionMs !== undefined ? { firstActionMs } : {}),
      cacheHitRatio: this.#ledger.cacheHitRatio,
      ...(effectiveReason !== undefined ? { reason: effectiveReason } : {}),
      ...(stuckSignal !== undefined ? { stuckSignal } : {}),
      ...(hadActiveMotion !== undefined ? { hadActiveMotion } : {}),
      ...(hadGuiAttempt !== undefined ? { hadGuiAttempt } : {}),
      ...(effectiveGoal !== undefined ? { effectiveGoal } : {}),
      ...(candidateLabels ? { candidateLabels } : {}),
    };
    this.#emit(completed);
    this.#logger?.info("skydive.live.task_finished", {
      taskId,
      kind,
      status,
      steps: stepsExecuted,
      ...(firstActionMs !== undefined ? { firstActionMs } : {}),
      totalMs,
      cacheHitRatio: completed.cacheHitRatio,
      ...(effectiveReason !== undefined ? { reason: effectiveReason } : {}),
    });

    // Drain newest queued speculative partial (§9.9).
    if (
      willDrainPartial &&
      this.#activeRun === undefined &&
      this.#queuedPartial
    ) {
      const next = this.#queuedPartial;
      this.#queuedPartial = undefined;
      void this.#launchRun({
        kind: "speculative",
        text: next.text,
        source: "voice",
      }).then(next.resolve);
    }

    return completed;
  }

  async #ensureMaxModelLenDetected(): Promise<void> {
    if (this.#maxModelLenChecked) return;
    this.#maxModelLenChecked = true;
    try {
      const detected = await this.#model.detectMaxModelLen();
      this.#ledger.setMaxModelLen(detected);
    } catch {
      // Keep default context window when server does not advertise /v1/models.
    }
  }

  #lastCommittedImageSeq(): number | undefined {
    const turns = this.#ledger.turns;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      if (!turn || turn.images.length === 0) continue;
      const lastImg = turn.images[turn.images.length - 1];
      if (lastImg) return lastImg.seq;
    }
    return undefined;
  }

  async #selectInitialFrame(
    kind: LiveTaskKind,
    source: LiveTaskSource | undefined,
    watchFrame: LiveFrame | undefined,
  ): Promise<{ frame?: LiveFrame; alreadyAttachedInLedger: boolean }> {
    const now = this.#clock();

    if (kind === "watch") {
      return { frame: watchFrame, alreadyAttachedInLedger: false };
    }

    if (kind === "speculative") {
      const cached = this.#frames.latest();
      if (cached && now - cached.ts < this.#params.speculativeFrameReuseMs) {
        return { frame: cached, alreadyAttachedInLedger: false };
      }
      const captured = (await this.#frames.capture()) ?? cached;
      return { frame: captured, alreadyAttachedInLedger: false };
    }

    if (source === "voice") {
      const lastCommittedSeq = this.#lastCommittedImageSeq();
      const prev = this.#lastCommittedFrame;
      if (
        prev &&
        lastCommittedSeq === prev.seq &&
        now - prev.ts < this.#params.finalVoiceFrameReuseMs
      ) {
        const current = this.#frames.latest();
        if (current) {
          const diff =
            current.seq === prev.seq
              ? 0
              : this.#diffRatio(prev.jpeg, current.jpeg);
          if (diff < this.#params.finalVoiceFrameReuseMaxDiff) {
            return { frame: prev, alreadyAttachedInLedger: true };
          }
        } else {
          return { frame: prev, alreadyAttachedInLedger: true };
        }
      }
    }

    const fresh = (await this.#frames.capture()) ?? this.#frames.latest();
    return { frame: fresh, alreadyAttachedInLedger: false };
  }

  async #runSpeculative(
    handle: ActiveRunHandle,
    partialText: string,
    frame: LiveFrame | undefined,
    onFirstAction: (atMs: number) => void,
  ): Promise<{
    steps: number;
    ttftMs?: number;
    status: LiveTaskStatus;
    reason?: string;
  }> {
    const ts = this.#clock();
    const attachable = frame && frame.secureInput !== true ? [frame] : [];
    const prompt = speculativeTurn({
      ts,
      partial: partialText,
      frame: toFrameDims(frame),
      coordinateSpace: this.#getCoordinateSpace(),
      surfaceMode: this.#getMode(),
    });

    const stepRes = await this.#runFastStep({
      handle,
      step: 1,
      taskStartedAt: ts,
      userText: prompt,
      attachFrames: attachable,
      executionFrame: frame,
      ephemeral: true,
      speculative: true,
      onFirstAction,
    });

    if (stepRes.interrupted) {
      const status = handle.interruptStatus ?? "superseded";
      if (status === "superseded") {
        this.#emit({
          type: "speculative",
          chars: partialText.length,
          result: "superseded",
        });
        this.#logger?.info("skydive.live.speculative", {
          chars: partialText.length,
          result: "superseded",
        });
      }
      return {
        steps: 1,
        ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
        status,
        ...(handle.interruptReason !== undefined
          ? { reason: handle.interruptReason }
          : {}),
      };
    }

    if (stepRes.fatalErrorReason !== undefined) {
      return {
        steps: 1,
        ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
        status: "failed",
        reason: stepRes.fatalErrorReason,
      };
    }

    const acted = stepRes.results.some((r) => r.ok);
    const specResult = acted ? "acted" : "noop";
    this.#emit({
      type: "speculative",
      chars: partialText.length,
      result: specResult,
    });
    this.#logger?.info("skydive.live.speculative", {
      chars: partialText.length,
      result: specResult,
    });

    return {
      steps: 1,
      ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
      status: acted ? "completed" : "noop",
    };
  }

  async #runWatch(
    handle: ActiveRunHandle,
    frame: LiveFrame | undefined,
    ratio: number,
    watchGenAtStart: number,
    onFirstAction: (atMs: number) => void,
  ): Promise<{
    steps: number;
    ttftMs?: number;
    status: LiveTaskStatus;
    reason?: string;
  }> {
    const ts = this.#clock();
    const watchesSnapshot = [...this.#watches];
    const attachable = frame && frame.secureInput !== true ? [frame] : [];
    const prompt = watchTurn({
      ts,
      ratio,
      watches: watchesSnapshot,
      frame: toFrameDims(frame),
      coordinateSpace: this.#getCoordinateSpace(),
      surfaceMode: this.#getMode(),
    });

    const stepRes = await this.#runFastStep({
      handle,
      step: 1,
      taskStartedAt: ts,
      userText: prompt,
      attachFrames: attachable,
      executionFrame: frame,
      ephemeral: true,
      speculative: false,
      onFirstAction,
    });

    if (stepRes.interrupted) {
      return {
        steps: 1,
        ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
        status: handle.interruptStatus ?? "cancelled",
        ...(handle.interruptReason !== undefined
          ? { reason: handle.interruptReason }
          : {}),
      };
    }

    if (stepRes.fatalErrorReason !== undefined) {
      return {
        steps: 1,
        ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
        status: "failed",
        reason: stepRes.fatalErrorReason,
      };
    }

    const acted = stepRes.results.length > 0;
    if (!acted) {
      this.#consecutiveWatchNoops += 1;
      this.#emit({ type: "watch", ratio, result: "noop" });
      this.#logger?.info("skydive.live.watch", { ratio, result: "noop" });
      return {
        steps: 1,
        ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
        status: "noop",
      };
    }

    this.#consecutiveWatchNoops = 0;
    this.#emit({ type: "watch", ratio, result: "acted" });
    this.#logger?.info("skydive.live.watch", { ratio, result: "acted" });

    // Proactive `say`-only alerts run low-think watch cleanup when prior user
    // requests exist in the session (spec §9.7).
    const isSayOnly = stepRes.results.every((r) => r.command.verb === "say");
    const hasPriorRequests =
      this.#hasUserRequests || this.#history.hasUserRequests;
    if (
      isSayOnly &&
      hasPriorRequests &&
      !handle.abortController.signal.aborted &&
      watchGenAtStart === this.#watchGeneration
    ) {
      const alertText = stepRes.results
        .map((r) =>
          typeof r.command.args.text === "string"
            ? r.command.args.text
            : r.command.raw,
        )
        .join(" ")
        .trim();
      if (alertText) {
        const cleanup = await this.#slowGear.cleanupProactiveWatches({
          alert: alertText,
          watches: watchesSnapshot,
          signal: handle.abortController.signal,
        });
        if (
          cleanup &&
          !handle.abortController.signal.aborted &&
          watchGenAtStart === this.#watchGeneration
        ) {
          this.#applyWatchCleanup(watchesSnapshot, cleanup);
        }
      }
    }

    return {
      steps: 1,
      ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
      status: "completed",
    };
  }

  #applyWatchCleanup(
    snapshot: readonly string[],
    cleanup: LiveWatchCleanupResult,
  ): void {
    const resolvedSet = new Set(
      cleanup.resolvedItems.map((item) => item.trim()).filter(Boolean),
    );
    const snapshotSet = new Set(snapshot);
    const next: string[] = [];

    for (const item of cleanup.remainingActiveWatches) {
      const trimmed = item.trim();
      if (trimmed && !resolvedSet.has(trimmed) && !next.includes(trimmed)) {
        next.push(trimmed);
      }
    }

    let concurrentAdditions = false;
    for (const current of this.#watches) {
      if (
        !snapshotSet.has(current) &&
        !resolvedSet.has(current) &&
        !next.includes(current)
      ) {
        next.push(current);
        concurrentAdditions = true;
      }
    }

    this.#watches =
      cleanup.shouldKeepWatching || concurrentAdditions ? next : [];
    this.#emit({ type: "watch_list", items: [...this.#watches] });
  }

  async #runTaskLoop(
    handle: ActiveRunHandle,
    goal: string,
    source: LiveTaskSource,
    initialFrame: LiveFrame | undefined,
    initialAlreadyAttached: boolean,
    taskStartedAt: number,
    maxTurns: number | undefined,
    onFirstAction: (atMs: number) => void,
    onStepProgress?: (step: number, ttftMs?: number) => void,
  ): Promise<{
    steps: number;
    ttftMs?: number;
    status: LiveTaskStatus;
    reason?: string;
    stuckSignal?: LiveStuckSignal;
    hadActiveMotion?: boolean;
    hadGuiAttempt?: boolean;
    effectiveGoal?: string;
    candidateLabels?: readonly string[];
  }> {
    const signal = handle.abortController.signal;
    // An external cutoff ends observation without changing the session's
    // step horizon in the native Fast and Slow messages.
    const maxSteps = this.#params.maxStepsPerTask;
    const stepLimit = Math.min(
      maxSteps,
      this.#params.executionStepLimit ?? maxSteps,
      maxTurns ?? maxSteps,
    );
    const maxBurst = this.#params.fastBurstMaxSteps;
    const explicitRepeat = isExplicitRepeatRequest(goal);
    const singleClickOnly =
      !explicitRepeat &&
      isSingleTargetClickGoal(goal.split(" | Live user updates:")[0]) &&
      goalRequirement(goal) === "click" &&
      (goal.includes(" | Live user updates:") ||
        /\bonce\b|点(?:击)?一次|点一下/iu.test(goal));
    const cycleWindow = new SignatureWindow(this.#params.cycleWindow);
    const nearClickWindow = new NearPointClickWindow();
    const staticNoProgressCap = Math.max(
      0,
      this.#params.staticNoProgressSlowSteps,
    );
    const maxStalledBursts = Math.max(
      0,
      this.#params.maxConsecutiveStalledBursts,
    );
    const maxPostRoiZoomMisses = Math.max(0, this.#params.maxPostRoiZoomMisses);
    const burstProgressMinLumaDiff = Math.max(
      0.001,
      this.#params.burstProgressMinLumaDiff,
    );

    let step = 0;
    let turnIndex = 0;
    let passiveWaitTurns = 0;
    let burst = 0;
    let motionBurstDeferrals = 0;
    let consecutiveWaitSteps = 0;
    let consecutiveStaticNoProgressGuiSteps = 0;
    let consecutiveStaleContextSteps = 0;
    let consecutiveSuppressedCycles = 0;
    let realtimePrematureDoneNudges = 0;
    // Cross-burst progress-renewed stall budget (never blindly wiped on SlowGear `keep_running`).
    let consecutiveStalledBursts = 0;
    let consecutivePlannedWaitReflects = 0;
    let postRoiZoomMisses = 0;
    let awaitingSlowRoiVerification = false;
    let slowReflectionCount = 0;
    let lastStuckSignal: LiveStuckSignal | undefined;
    let burstHadGuiAttempt = false;
    let burstHadActiveMotion = false;
    let burstStartFrame: LiveFrame | undefined = initialFrame;
    const recentBurstAnchors: LiveFrame[] = initialFrame ? [initialFrame] : [];
    const burstActionSignatures: string[] = [];
    const recentBurstSignatures: string[] = [];
    const reportedSteps = (): number => Math.max(step, turnIndex > 0 ? 1 : 0);
    this.recordFrameForOnsetAnchor(initialFrame);
    let firstStepTtftMs: number | undefined;
    const standaloneInstantGoal = matchStandaloneInstantCommand(goal, this.#os);

    let currentFrame = initialFrame;
    let pendingFrames: LiveFrame[] =
      initialFrame &&
      !initialAlreadyAttached &&
      initialFrame.secureInput !== true
        ? [initialFrame]
        : [];

    let justReflected = false;
    let quadrantRescueAttempted = false;
    let activePlan: string | undefined;
    let recalledSummary: string | undefined;
    let prevExecutedInfos: ExecutedLineInfo[] = [];
    let prevDragStart: readonly [number, number] | undefined;
    let prevNoEffectDragStart: readonly [number, number] | undefined;
    let consecutiveNoEffectDragStarts = 0;
    let prevHeldMovePoint: readonly [number, number] | undefined;
    let consecutiveSameHeldMoves = 0;
    let pendingMotionSummary: string | undefined;
    // Keep the landing through a fast done until the corresponding reflection.
    // The frame is an anchor for scope/coordinates, never an extra attachment.
    let lastLanding:
      | { point: readonly [number, number]; frame: LiveFrame; scope?: number }
      | undefined;
    const landingFor = (image: LiveFrame | undefined) => {
      if (!lastLanding || !image || image.secureInput) return undefined;
      const { point, frame } = lastLanding;
      if (
        frame.width <= 0 ||
        frame.height <= 0 ||
        (this.#observations &&
          (lastLanding.scope === undefined ||
            lastLanding.scope !== this.#observations.scopeOf(image)))
      )
        return undefined;
      const landing: readonly [number, number] =
        this.#getCoordinateSpace() === "norm1000"
          ? [
              Math.round((point[0] * 1000) / frame.width),
              Math.round((point[1] * 1000) / frame.height),
            ]
          : point;
      return {
        landing,
        markerVisible:
          frame.activeDisplayId === image.activeDisplayId &&
          frame.width === image.width &&
          frame.height === image.height &&
          !!image.pointerMarker &&
          image.pointerMarker[0] === point[0] &&
          image.pointerMarker[1] === point[1],
      };
    };
    let prevStale = false;
    let lastBoundary: ActionBoundary | undefined;
    let nextTurnWarnings: string[] = [];

    let taskHadAnyGuiAction = false;
    let taskHadAnyOverlayAction = false;
    let taskHadReply = false;
    let lastReply: string | undefined;
    let clickReceiptGoal: string | undefined;
    let rejectedRoi: { goal: string; attempts: number } | undefined;
    let searchHint:
      | { goal: string; seq: number; point: readonly [number, number] }
      | undefined;
    let clickEffectUnknown = false;
    let successfulGuiGoal: string | undefined;
    let taskHadAnyError = false;
    const abortedTargetSeqs = new Set<number>();
    const targetAbortState = { count: 0 };
    const burstExecutedAccumulator: ExecutedLineInfo[] = [];

    const evictionsAtTaskStart = this.#ledger.evictions;

    const resolveEffectiveGoal = (): string =>
      this.#goalAmendments.length === 0
        ? goal
        : `${goal} | Live user updates: ${this.#goalAmendments
            .map((item) => item.text)
            .join(" -> ")}`;

    // Compact reminder for continuation turns when the initial prompt is long
    // (> 220 chars, already verbatim in Turn 1 `firstTaskTurn`/`newTaskTurn`).
    // Always preserves every `Live user updates:` amendment verbatim, and falls
    // back to the full goal if any mid-task ledger eviction may have folded Turn 1.
    const resolveContinuationGoal = (): string => {
      if (goal.length <= 220 || this.#ledger.evictions > evictionsAtTaskStart) {
        return resolveEffectiveGoal();
      }
      const compactBase = `${(goal.split(/\r?\n/u).find((l) => l.trim().length > 0) ?? goal).trim().slice(0, 180)} (see full request in Turn 1)`;
      return this.#goalAmendments.length === 0
        ? compactBase
        : `${compactBase} | Live user updates: ${this.#goalAmendments
            .map((item) => item.text)
            .join(" -> ")}`;
    };

    while (step < stepLimit && !signal.aborted) {
      if (!this.#tokenBudgetGuard.checkBudget().allowed) {
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: "failed",
          reason: "budget_exceeded",
        };
      }
      if (handle.reflection?.signal.aborted) {
        // Keep receipts and the pending mic notes. Do not carry an obsolete
        // plan, recall, target or completion into the next Fast request.
        activePlan = recalledSummary = undefined;
        justReflected = false;
        burst = consecutiveWaitSteps = 0;
        cycleWindow.clear();
        nearClickWindow.clear();
        consecutiveStaticNoProgressGuiSteps = 0;
        consecutiveStalledBursts = 0;
        consecutivePlannedWaitReflects = 0;
        postRoiZoomMisses = 0;
        awaitingSlowRoiVerification = false;
        lastStuckSignal = undefined;
        burstHadGuiAttempt = false;
        burstHadActiveMotion = false;
        burstExecutedAccumulator.length = 0;
        nextTurnWarnings.push(
          "A live update superseded the previous assessment. Use the latest input and existing receipts. Do not replay earlier actions.",
        );
        const latest = this.#frames.latest();
        if (
          latest &&
          !latest.secureInput &&
          latest.seq > (currentFrame?.seq ?? 0)
        ) {
          currentFrame = latest;
          pendingFrames = [latest];
        }
        burstStartFrame = currentFrame;
        recentBurstAnchors.length = 0;
        burstActionSignatures.length = 0;
        recentBurstSignatures.length = 0;
        if (currentFrame && currentFrame.secureInput !== true) {
          recentBurstAnchors.push(currentFrame);
        }
      }
      handle.reflection = undefined;
      turnIndex += 1;
      step += 1;
      burst += 1;
      this.#currentTaskStep = turnIndex;
      // Preserve ROI, sampled trajectories and already committed voice turns.
      const stepObsTiming: { visionJoinMs?: number; visionJoined?: boolean } =
        {};
      if (
        currentFrame &&
        pendingFrames.length === 1 &&
        pendingFrames[0] === currentFrame &&
        this.#observations?.contains(currentFrame)
      ) {
        const selected = await this.#prepareObservation(
          currentFrame,
          signal,
          stepObsTiming,
        );
        if (signal.aborted) break;
        if (!selected)
          return {
            steps: Math.max(step - 1, turnIndex > 1 ? 1 : 0),
            status: "paused",
            reason: "observation_invalidated",
          };
        currentFrame = selected;
        pendingFrames = [currentFrame];
      }
      const stepVisionPreencoded: boolean | undefined =
        pendingFrames.length === 0
          ? undefined
          : stepObsTiming.visionJoined === true ||
            (pendingFrames.length === 1 &&
              pendingFrames[0] !== undefined &&
              pendingFrames[0].secureInput !== true &&
              this.#model.isVisionFramePreencoded?.(
                this.#sessionId,
                pendingFrames[0].jpeg,
              ) === true);
      const stepTs = this.#clock();
      const drainedNotes = this.#drainLiveNotes();
      const effectiveGoal = resolveEffectiveGoal();
      const candidatePoint =
        justReflected &&
        searchHint?.goal === effectiveGoal &&
        searchHint.seq === currentFrame?.seq
          ? searchHint.point
          : undefined;
      searchHint = undefined;
      if (rejectedRoi?.goal !== effectiveGoal) rejectedRoi = undefined;
      const continuationGoal = resolveContinuationGoal();
      const msSinceLastAction = this.msSinceLastAction;
      const baseFrameDims =
        pendingFrames.length > 0
          ? toFrameDims(pendingFrames[pendingFrames.length - 1])
          : toFrameDims(currentFrame);
      const promptFrameDims: FrameDims | undefined =
        baseFrameDims && msSinceLastAction !== undefined
          ? { ...baseFrameDims, msSinceLastAction }
          : baseFrameDims;

      let userText: string;
      let appendOptions: LedgerAppendOptions;

      const coordSpace = this.#getCoordinateSpace();
      const feedback = landingFor(pendingFrames.at(-1) ?? currentFrame);
      const promptLanding = feedback?.landing;
      const landingDims = lastLanding?.frame ?? promptFrameDims;
      const promptDragStart: readonly [number, number] | undefined =
        prevDragStart !== undefined &&
        coordSpace === "norm1000" &&
        landingDims !== undefined &&
        landingDims.width > 0 &&
        landingDims.height > 0
          ? [
              Math.round((prevDragStart[0] / landingDims.width) * 1000),
              Math.round((prevDragStart[1] / landingDims.height) * 1000),
            ]
          : prevDragStart;
      const executorIsMouseHeld =
        (this.#executor as { isMouseHeld?: boolean }).isMouseHeld === true;
      const motionSummary =
        pendingMotionSummary ??
        (currentFrame?.secureInput !== true &&
        pendingFrames.length >= 2 &&
        pendingFrames.every((f) => f.secureInput !== true)
          ? formatMotionKinematicsNote(
              computeMotionKinematics(pendingFrames, {
                coordinateSpace:
                  coordSpace === "norm1000" ? "norm1000" : "pixels",
                leadTimeMs: this.#lastFastStepMs,
                maxTransitions: 4,
              }),
            )
          : undefined);
      pendingMotionSummary = undefined;

      if (turnIndex === 1) {
        const surfaceMode = this.#getMode();
        if (this.#ledger.turns.length === 0) {
          userText = firstTaskTurn({
            ts: stepTs,
            notes: drainedNotes,
            request: goal,
            source,
            frame: promptFrameDims,
            step: 1,
            maxSteps,
            ...(msSinceLastAction !== undefined ? { msSinceLastAction } : {}),
            coordinateSpace: coordSpace,
            surfaceMode,
          });
          appendOptions = { tag: "first_task", ts: stepTs };
        } else {
          userText = newTaskTurn({
            ts: stepTs,
            request: goal,
            source,
            frame: promptFrameDims,
            step: 1,
            maxSteps,
            ...(msSinceLastAction !== undefined ? { msSinceLastAction } : {}),
            notes: drainedNotes,
            coordinateSpace: coordSpace,
            surfaceMode,
          });
          appendOptions = { tag: "new_task", ts: stepTs };
        }
      } else if (justReflected) {
        const thinkDims = pendingFrames
          .map(toFrameDims)
          .filter((d): d is FrameDims => d !== undefined);
        const onsetAnchorNote = this.#formatActiveOnsetAnchorNote(
          turnIndex,
          stepTs,
          drainedNotes,
          motionSummary?.includes("Track:") === true,
        );
        userText = afterSlowTurn({
          ts: stepTs,
          goal: continuationGoal,
          frame: promptFrameDims,
          step,
          maxSteps,
          plan: activePlan ?? "",
          ...(candidatePoint ? { candidate: candidatePoint } : {}),
          ...(msSinceLastAction !== undefined ? { msSinceLastAction } : {}),
          thinkFrames: thinkDims,
          ...(executorIsMouseHeld ? { mouseHeld: true } : {}),
          ...(executorIsMouseHeld && promptLanding !== undefined
            ? { heldPoint: promptLanding }
            : {}),
          ...(motionSummary !== undefined ? { motionSummary } : {}),
          ...(onsetAnchorNote !== undefined ? { onsetAnchorNote } : {}),
          liveNotes: drainedNotes,
          ...(recalledSummary !== undefined
            ? { recalled: recalledSummary }
            : {}),
          coordinateSpace: coordSpace,
          surfaceMode: this.#getMode(),
        });
        appendOptions = { tag: "after_slow", ts: stepTs };
        justReflected = false;
        recalledSummary = undefined;
      } else {
        const motionDims = pendingFrames
          .map(toFrameDims)
          .filter((d): d is FrameDims => d !== undefined);
        const onsetAnchorNote = this.#formatActiveOnsetAnchorNote(
          turnIndex,
          stepTs,
          drainedNotes,
          motionSummary?.includes("Track:") === true,
        );
        userText = fastContinuationTurn({
          ts: stepTs,
          goal: continuationGoal,
          frame: promptFrameDims,
          step,
          maxSteps,
          burst,
          maxBurst,
          previous: prevExecutedInfos,
          ...(msSinceLastAction !== undefined ? { msSinceLastAction } : {}),
          ...feedback,
          ...(promptDragStart !== undefined
            ? { dragStart: promptDragStart }
            : {}),
          ...(executorIsMouseHeld ? { mouseHeld: true } : {}),
          ...(executorIsMouseHeld && promptLanding !== undefined
            ? { heldPoint: promptLanding }
            : {}),
          ...(motionDims.length >= 2 ? { motionFrames: motionDims } : {}),
          ...(motionSummary !== undefined ? { motionSummary } : {}),
          ...(onsetAnchorNote !== undefined ? { onsetAnchorNote } : {}),
          ...(prevStale ? { stale: true } : {}),
          liveNotes: drainedNotes,
          ...(activePlan !== undefined ? { activePlan } : {}),
          ...(nextTurnWarnings.length > 0
            ? { warnings: nextTurnWarnings }
            : {}),
          coordinateSpace: coordSpace,
          surfaceMode: this.#getMode(),
        });
        appendOptions = { tag: "fast_continuation", ts: stepTs };
      }

      prevStale = false;
      nextTurnWarnings = [];
      const preStepLatestSeq =
        currentFrame?.seq ?? this.#frames.latest()?.seq ?? 0;

      const executionFrame = currentFrame;
      // The input barrier can yield after planning. Direct executors need
      // the same live-intent check as the host wrapper at dispatch time.
      const permitted = () =>
        !signal.aborted &&
        !this.#softPaused &&
        !this.#hasPendingLiveSpeech &&
        !this.#goalAmendments.length;
      const mayPropose =
        turnIndex === 1 &&
        goalRequirement(effectiveGoal) !== "read_only" &&
        !drainedNotes.length &&
        this.#params.reflectMode === "smart" &&
        permitted();
      if (
        mayPropose &&
        this.#os === "macos" &&
        this.#getMode() === "drive" &&
        executionFrame &&
        this.#frames.latest() === executionFrame
      ) {
        const lookup = this.#executor.prepareLocalTable?.(
          effectiveGoal,
          executionFrame,
          signal,
        );
        if (lookup) {
          await lookup;
          if (signal.aborted || handle.interruptStatus) break;
        }
      }
      const scroll =
        mayPropose &&
        permitted() &&
        this.#os === "macos" &&
        this.#getMode() === "drive" &&
        executionFrame
          ? this.#executor.prepareScroll?.(
              effectiveGoal,
              executionFrame,
              permitted,
            )
          : undefined;
      // A miss goes straight to the regular Fast / Slow path.
      const control =
        !scroll &&
        mayPropose &&
        permitted() &&
        executionFrame &&
        stepTs - executionFrame.ts < this.#params.finalVoiceFrameReuseMs &&
        this.#frames.latest()?.seq === executionFrame.seq
          ? this.#executor.planExactControl?.(
              effectiveGoal,
              executionFrame,
              permitted,
            )
          : undefined;
      const proposal = scroll ?? control;
      const localCommand = proposal?.command;
      const stepRes = await this.#runFastStep({
        ...(localCommand ? { localCommand } : {}),
        handle,
        step: turnIndex,
        consecutiveWaitSteps,
        taskStartedAt,
        userText,
        attachFrames: pendingFrames,
        appendOptions,
        executionFrame,
        lastBoundary,
        ephemeral: false,
        speculative: false,
        targetGoal: effectiveGoal,
        hasPriorTaskActions: taskHadAnyGuiAction,
        // A search hint or a rejected point still requires native verification.
        hasActivePlan:
          !candidatePoint &&
          activePlan !== undefined &&
          !rejectedRoi &&
          !isSingleTargetSlowGroundingPlan(activePlan, effectiveGoal),
        singleClickOnly,
        clickAlreadyIssued: clickReceiptGoal === effectiveGoal,
        verificationOnly: clickEffectUnknown,
        skipAuto4KRoiZoom: !!control,
        abortedTargetSeqs,
        targetAbortState,
        onFirstAction,
      });

      // These shortcuts are first-step proposals only. A local refusal has
      // no OS receipt. Never infer this from a wire error or retry the action.
      if (proposal && stepRes.results[0]?.notDispatched) {
        this.#currentTaskStep = 0;
        if (signal.aborted || stepRes.interrupted)
          return {
            steps: 0,
            status: handle.interruptStatus ?? "cancelled",
            reason: handle.interruptReason,
          };
        // A new utterance can supersede the proposal, never a lease denial,
        // safety refusal or change of capture context.
        const reason = stepRes.results[0].error;
        if (
          (this.#goalAmendments.length || this.#hasPendingLiveSpeech) &&
          (reason === "stale_control_target" ||
            reason === "stale_scroll_target" ||
            reason === "preempted:control_context_changed") &&
          proposal.contextCurrent?.() === true &&
          !this.#softPaused &&
          executionFrame &&
          !executionFrame.secureInput &&
          this.#getMode() === "drive" &&
          this.#observations?.contains(executionFrame) !== false
        ) {
          // The new notes suppress both shortcuts on the new first turn.
          turnIndex--;
          step--;
          burst--;
          continue;
        }
        return { steps: 0, status: "paused", reason };
      }

      if (turnIndex === 1 && stepRes.ttftMs !== undefined) {
        firstStepTtftMs = stepRes.ttftMs;
      }
      let stepTimingFlushed = false;
      const hasMeasurableInterruptedTiming =
        stepRes.ttftMs !== undefined ||
        stepRes.roiZoomMs !== undefined ||
        stepRes.actionExecMs !== undefined;
      const flushFastStepTiming = (settleWaitMs?: number): void => {
        if (
          stepTimingFlushed ||
          localCommand ||
          (stepRes.interrupted &&
            (stepRes.error !== undefined || !hasMeasurableInterruptedTiming))
        ) {
          return;
        }
        stepTimingFlushed = true;
        this.#metrics?.recordFastStepTiming?.({
          ...(stepRes.ttftMs !== undefined ? { ttftMs: stepRes.ttftMs } : {}),
          firstStep: turnIndex === 1,
          ...(stepVisionPreencoded !== undefined
            ? { visionJoined: stepVisionPreencoded }
            : {}),
          ...(stepObsTiming.visionJoinMs !== undefined
            ? { visionJoinMs: stepObsTiming.visionJoinMs }
            : {}),
          ...(stepRes.modelDecodeMs !== undefined
            ? { modelDecodeMs: stepRes.modelDecodeMs }
            : {}),
          ...(stepRes.roiZoomMs !== undefined
            ? { roiZoomMs: stepRes.roiZoomMs }
            : {}),
          ...(stepRes.actionExecMs !== undefined
            ? { actionExecMs: stepRes.actionExecMs }
            : {}),
          ...(settleWaitMs !== undefined ? { settleWaitMs } : {}),
        });
      };
      const preliminaryPureWait =
        stepRes.results.length === 0 &&
        stepRes.waitCount > 0 &&
        !stepRes.sawDone &&
        !stepRes.sawEscalate;
      onStepProgress?.(
        preliminaryPureWait ? Math.max(1, step - 1) : reportedSteps(),
        firstStepTtftMs,
      );
      if (stepRes.interrupted) {
        flushFastStepTiming();
        if (stepRes.error && !signal.aborted && !handle.interruptStatus) {
          return {
            steps: reportedSteps(),
            ...(firstStepTtftMs !== undefined
              ? { ttftMs: firstStepTtftMs }
              : {}),
            status: "failed",
            reason:
              stepRes.error instanceof Error
                ? stepRes.error.message
                : "fast_step_failed",
          };
        }
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: handle.interruptStatus ?? "cancelled",
          ...(handle.interruptReason !== undefined
            ? { reason: handle.interruptReason }
            : {}),
        };
      }

      if (stepRes.fatalErrorReason !== undefined) {
        flushFastStepTiming();
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: "failed",
          reason: stepRes.fatalErrorReason,
        };
      }

      if (stepRes.budgetExceeded) {
        flushFastStepTiming();
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: "failed",
          reason: "budget_exceeded",
        };
      }

      prevExecutedInfos = [...stepRes.executedInfos];
      burstExecutedAccumulator.push(...stepRes.executedInfos);

      const guiResults = stepRes.results.filter((r) =>
        isLiveGuiCommand(r.command),
      );
      const uncertainType = guiResults.some(isUncertainTyping);
      clickEffectUnknown ||= guiResults.some(
        (r) => isClickVerb(r.command.verb) && hasUnknownEffect(r),
      );
      if (stepRes.roiZoomUsed && stepRes.sawEscalate && !guiResults.length) {
        rejectedRoi = {
          goal: effectiveGoal,
          attempts: (rejectedRoi?.attempts ?? 0) + 1,
        };
      } else if (guiResults.length > 0) {
        rejectedRoi = undefined;
      }
      const succeededGuiResults = guiResults.filter((r) => r.ok);
      const hasGuiAction = guiResults.length > 0;
      const stepHadError =
        stepRes.results.some((r) => !r.ok) ||
        (stepRes.parseErrorCount > 0 &&
          stepRes.results.length === 0 &&
          stepRes.waitCount === 0 &&
          !stepRes.sawDone &&
          !stepRes.sawEscalate);

      if (
        scroll &&
        (stepHadError ||
          stepRes.results[0]?.preempted ||
          succeededGuiResults.length !== 1)
      ) {
        return {
          steps: step,
          status: "paused",
          reason: stepRes.results[0]?.error ?? "scroll_interrupted",
        };
      }
      if (hasGuiAction) {
        taskHadAnyGuiAction = true;
        burstHadGuiAttempt = true;
      }
      if (stepRes.results.some((r) => r.command.kind === "overlay")) {
        taskHadAnyOverlayAction = true;
      }
      // Receipts belong to the goal they were issued for. A correction
      // cannot borrow evidence from an action taken before it arrived.
      for (const result of stepRes.results) {
        if (!result.ok || result.preempted || result.notDispatched) continue;
        const cmd = result.command;
        if (cmd.kind === "reply") {
          taskHadReply = true;
          if (typeof cmd.args.text === "string")
            lastReply = cmd.args.text.trim();
        } else if (isLiveGuiCommand(cmd)) {
          successfulGuiGoal = effectiveGoal;
          if (isClickVerb(cmd.verb)) clickReceiptGoal = effectiveGoal;
        }
      }
      if (stepHadError) taskHadAnyError = true;

      let preflightSwapWarning: string | undefined;
      if (stepRes.targetChangedAborted && stepRes.targetChangedFrame) {
        const freshAfterSwap = stepRes.targetChangedFrame;
        // Prune queued live frames older than or equal to the preflight frame
        // so subsequent steps cannot rewind `currentFrame` or disable 4K ROI zoom.
        this.#liveFrames = this.#liveFrames.filter(
          (f) => f.seq > freshAfterSwap.seq,
        );
        currentFrame = freshAfterSwap;
        this.#history.recordFrame(freshAfterSwap, "preflight_abort");
        preflightSwapWarning =
          "Preflight aborted your stale click because the target control changed appearance in-place after the frame you observed. Inspect this newer screenshot; if the requested target disappeared or expired, do NOT click the replacement and emit done.";
        if (step < stepLimit) {
          flushFastStepTiming();
          nextTurnWarnings.push(preflightSwapWarning);
          pendingFrames =
            freshAfterSwap.secureInput === true ? [] : [freshAfterSwap];
          pendingMotionSummary = undefined;
          continue;
        }
      }

      // Fail-fast circuit breaker on blind `0`-frame `stale_context` loops:
      // never spin through 16 Fast + Slow steps or shell workarounds when
      // Screen Recording / capture is delivering zero frames.
      const allGuiFailedStale =
        hasGuiAction &&
        guiResults.every((r) => !r.ok && isStaleContextError(r.error));
      if (allGuiFailedStale) {
        const staleReason = guiResults[0]?.error ?? "stale_context";
        if (
          currentFrame === undefined &&
          this.#frames.latest() === undefined &&
          this.#liveFrames.length === 0
        ) {
          const recovered =
            (await this.#frames.capture()) ?? this.#frames.latest();
          if (!recovered) {
            flushFastStepTiming();
            return {
              steps: step,
              ...(firstStepTtftMs !== undefined
                ? { ttftMs: firstStepTtftMs }
                : {}),
              status: "failed",
              reason: staleReason,
            };
          }
          currentFrame = recovered;
          this.#history.recordFrame(recovered, "post_action");
          consecutiveStaleContextSteps += 1;
          if (
            consecutiveStaleContextSteps >=
            this.#params.maxConsecutiveStaleContextSteps
          ) {
            flushFastStepTiming();
            return {
              steps: step,
              ...(firstStepTtftMs !== undefined
                ? { ttftMs: firstStepTtftMs }
                : {}),
              status: "failed",
              reason: staleReason,
            };
          }
          flushFastStepTiming();
          pendingFrames = recovered.secureInput === true ? [] : [recovered];
          continue;
        }
        consecutiveStaleContextSteps += 1;
        if (
          consecutiveStaleContextSteps >=
          this.#params.maxConsecutiveStaleContextSteps
        ) {
          flushFastStepTiming();
          return {
            steps: step,
            ...(firstStepTtftMs !== undefined
              ? { ttftMs: firstStepTtftMs }
              : {}),
            status: "failed",
            reason: staleReason,
          };
        }
      } else if (succeededGuiResults.length > 0) {
        consecutiveStaleContextSteps = 0;
      }

      // Single-intent standalone launch fast completion (`open_app` / `open_url`):
      // when the entire user utterance is strictly opening one app or URL and
      // the OS launch succeeded cleanly on Step 1, finish directly without
      // burning post-action settle + 400 ms waitFresh + Slow thinking reflection.
      const standaloneOpenSatisfied =
        this.#params.reflectMode === "smart" &&
        turnIndex === 1 &&
        standaloneInstantGoal !== undefined &&
        (standaloneInstantGoal.verb === "open_app" ||
          standaloneInstantGoal.verb === "open_url") &&
        !stepHadError &&
        !taskHadAnyError &&
        !stepRes.sawEscalate &&
        stepRes.waitCount === 0 &&
        this.#liveNotes.length === 0 &&
        guiResults.length === 1 &&
        guiResults[0]!.ok &&
        guiResults[0]!.command.verb === standaloneInstantGoal.verb &&
        stepRes.results.every(
          (r) =>
            r.command.verb === standaloneInstantGoal.verb ||
            r.command.verb === "say" ||
            r.command.kind === "overlay",
        );
      if (standaloneOpenSatisfied) {
        flushFastStepTiming(0);
        const latestAfterOpen = this.#frames.latest();
        if (latestAfterOpen && latestAfterOpen.seq > preStepLatestSeq) {
          this.#history.recordFrame(latestAfterOpen, "post_action");
          if (latestAfterOpen.secureInput !== true) {
            this.#lastCommittedFrame = latestAfterOpen;
          }
        }
        return {
          steps: step,
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: "completed",
        };
      }

      const stepHadPreempted =
        (!localCommand && this.#model.lastStepPreempted === true) ||
        stepRes.results.some((r) => r.preempted === true);
      const onlyWaits =
        !stepHadPreempted &&
        stepRes.results.every(
          (r) => r.command.kind === "reply" || r.command.kind === "overlay",
        ) &&
        stepRes.waitCount > 0 &&
        !stepRes.sawDone &&
        !stepRes.sawEscalate;
      const noCommands =
        !stepRes.targetChangedAborted &&
        stepRes.results.length === 0 &&
        stepRes.waitCount === 0 &&
        stepRes.noopCount === 0 &&
        !stepRes.sawDone &&
        !stepRes.sawEscalate;
      const gaveUpWithNoop =
        stepRes.results.length === 0 &&
        stepRes.waitCount === 0 &&
        stepRes.noopCount > 0 &&
        !stepRes.sawDone &&
        !stepRes.sawEscalate;

      let postFrame: LiveFrame | undefined;
      let cyclePeriod = 0;
      let screenMovedDuringAction = false;
      const slowWarnings: string[] = [];
      if (preflightSwapWarning !== undefined) {
        slowWarnings.push(preflightSwapWarning);
      }

      // Post-action settle + fresh-frame wait (§9.5).
      const lastGui = guiResults.at(-1);
      if (lastGui) {
        if (
          (succeededGuiResults.length > 0 || stepRes.sawDone) &&
          this.#activeOnsetAnchor !== undefined &&
          this.#activeOnsetAnchor.createdAtStep < turnIndex
        ) {
          this.#activeOnsetAnchor = undefined;
          this.#onsetAnchorTracker.clearCurrentAnchor();
        }
        consecutiveWaitSteps = 0;
        const { completedMonotonicMs, settledFrameSeq } = lastGui;
        const freshAfterTs = completedMonotonicMs ?? lastGui.finishedAt;
        const nativeSettled =
          (settledFrameSeq ?? 0) > 0 || completedMonotonicMs !== undefined;
        lastBoundary =
          nativeSettled && lastGui.ok && !lastGui.preempted
            ? { completedMonotonicMs, settledFrameSeq }
            : undefined;
        const latestBeforeWait = this.#frames.latest();
        // Activation and display switches deliver the target view as part
        // of the command itself, before the host receives the receipt.
        const activatesTarget =
          lastGui.command.verb === "switch_display" ||
          lastGui.command.verb === "open_app" ||
          lastGui.command.verb === "open_url";
        const isPostAction = (frame: LiveFrame): boolean =>
          !frame.secureInput &&
          (frame.seq > preStepLatestSeq ||
            (!!currentFrame &&
              frame.seq === currentFrame.seq &&
              frame.companionSeq > currentFrame.companionSeq)) &&
          (capturedAfterAction(frame, lastGui) ??
            frame.ts >=
              (activatesTarget ? lastGui.startedAt : lastGui.finishedAt));
        const companionAlreadyDeliveredFreshFrame =
          succeededGuiResults.length > 0 &&
          latestBeforeWait !== undefined &&
          isPostAction(latestBeforeWait);
        const hasAnyFrameSource =
          currentFrame !== undefined ||
          latestBeforeWait !== undefined ||
          this.#liveFrames.length > 0;

        const settleStartedAt = this.#clock();
        if (uncertainType) {
          // Typing may be visible despite failed native readback. A staler
          // frame cannot establish what was inserted or justify another try.
          const fresh = await this.#frames.waitFresh(
            freshAfterTs,
            this.#params.postActionFreshTimeoutMs,
            signal,
          );
          if (signal.aborted) break;
          // Identical pixels keep their image sequence. Only a new capture
          // of the same target can reuse those pixels for review.
          const recaptured =
            executionFrame &&
            fresh.frame &&
            fresh.frame.seq === executionFrame.seq &&
            fresh.frame.companionSeq > executionFrame.companionSeq &&
            fresh.frame.frameGen === executionFrame.frameGen &&
            fresh.frame.activeDisplayId === executionFrame.activeDisplayId &&
            (!this.#observations ||
              (this.#observations.contains(executionFrame) &&
                this.#observations.contains(fresh.frame)));
          if (
            !fresh.fresh ||
            !fresh.frame ||
            fresh.frame.secureInput ||
            capturedAfterAction(fresh.frame, lastGui) === false ||
            (fresh.frame.seq <= preStepLatestSeq && !recaptured)
          ) {
            flushFastStepTiming(Math.max(0, this.#clock() - settleStartedAt));
            return {
              steps: reportedSteps(),
              status: "failed",
              reason: "type_effect_unknown",
            };
          }
          flushFastStepTiming(Math.max(0, this.#clock() - settleStartedAt));
          postFrame = currentFrame = fresh.frame;
          this.#history.recordFrame(postFrame, "post_action");
          slowWarnings.push(
            "The latest text input may already have taken effect. Do not retype it. Verify the field on the fresh screen before proceeding. If the result is unclear, pause and tell the user.",
          );
        } else if (companionAlreadyDeliveredFreshFrame && latestBeforeWait) {
          // Companion ActionSettler / post-open activation already delivered a
          // settled post-action frame before `finishedAt` — reuse it immediately
          // instead of stalling for `postActionSettleMs + 400ms waitFresh`.
          flushFastStepTiming(0);
          postFrame = latestBeforeWait;
          currentFrame = latestBeforeWait;
          this.#history.recordFrame(latestBeforeWait, "post_action");
        } else if (!hasAnyFrameSource) {
          // Frameless session: probe once without burning 90ms + 400ms dead wait.
          const captured = await this.#frames.capture();
          flushFastStepTiming(Math.max(0, this.#clock() - settleStartedAt));
          if (captured) {
            postFrame = captured;
            currentFrame = captured;
            this.#history.recordFrame(captured, "post_action");
          }
        } else if (succeededGuiResults.length === 0) {
          // All GUI actions failed: skip post-action UI settle sleep.
          const freshRes = await this.#frames.waitFresh(
            freshAfterTs,
            Math.min(80, this.#params.postActionFreshTimeoutMs),
            signal,
          );
          flushFastStepTiming(Math.max(0, this.#clock() - settleStartedAt));
          if (freshRes.frame && freshRes.fresh) {
            postFrame = freshRes.frame;
            currentFrame = freshRes.frame;
            this.#history.recordFrame(freshRes.frame, "post_action");
            consecutiveStaleContextSteps = 0;
          }
        } else {
          if (!nativeSettled) {
            await this.#sleep(this.#params.postActionSettleMs, signal);
            if (signal.aborted) {
              return {
                steps: reportedSteps(),
                ...(firstStepTtftMs !== undefined
                  ? { ttftMs: firstStepTtftMs }
                  : {}),
                status: handle.interruptStatus ?? "cancelled",
                ...(handle.interruptReason !== undefined
                  ? { reason: handle.interruptReason }
                  : {}),
              };
            }
          }

          // A time-only waiter may wake before the native settled sequence.
          // Use the same deadline for every arrival, including identical pixels.
          const freshRes = await this.#frames.waitFresh(
            freshAfterTs,
            this.#params.postActionFreshTimeoutMs,
            signal,
            isPostAction,
          );
          flushFastStepTiming(Math.max(0, this.#clock() - settleStartedAt));
          if (signal.aborted) break;
          if (
            freshRes.fresh &&
            freshRes.frame &&
            !freshRes.frame.secureInput &&
            ((!this.#observations && !nativeSettled) ||
              isPostAction(freshRes.frame))
          ) {
            postFrame = freshRes.frame;
          } else {
            // The timeout can run before already queued companion I/O.
            // Yield one event-loop turn without starting another timer.
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (signal.aborted) break;
            const latest = this.#frames.latest();
            if (latest && latest !== freshRes.frame && isPostAction(latest))
              postFrame = latest;
          }
          if (postFrame) {
            currentFrame = postFrame;
            this.#history.recordFrame(postFrame, "post_action");
          } else {
            prevStale = true;
            slowWarnings.push(
              "No fresh screenshot arrived within 400 ms after the last GUI action; the image may be stale.",
            );
          }
        }

        lastLanding = undefined;
        if (
          lastGui.ok &&
          executionFrame &&
          stepRes.lastPointerLanding &&
          (lastGui.landing || inferCommandTargetPoint(lastGui.command))
        ) {
          const marked =
            postFrame &&
            (this.#observations
              ? this.#observations.landingFrame(
                  executionFrame,
                  postFrame,
                  lastGui.startedAt,
                )
              : postFrame);
          lastLanding =
            !stepRes.lastDragStart && marked?.pointerMarker
              ? { point: marked.pointerMarker, frame: marked }
              : { point: stepRes.lastPointerLanding, frame: executionFrame };
          lastLanding.scope = this.#observations?.scopeOf(lastLanding.frame);
        }
        prevDragStart = stepRes.lastDragStart;

        const succeededDrags = succeededGuiResults.filter(
          (r) => r.command.verb === "drag",
        );
        if (
          succeededDrags.length === 1 &&
          stepRes.lastDragStart !== undefined &&
          executionFrame !== undefined &&
          postFrame !== undefined &&
          !prevStale &&
          executionFrame.secureInput !== true &&
          postFrame.secureInput !== true &&
          executionFrame.width > 0 &&
          executionFrame.height > 0
        ) {
          const dragDiff = computeFrameLumaDiffRatio(
            executionFrame,
            postFrame,
            {
              excludePoints: [
                executionFrame.pointerMarker,
                postFrame.pointerMarker ?? stepRes.lastPointerLanding,
              ],
              excludeRadiusCells: 2,
            },
          );
          if (dragDiff !== undefined && dragDiff < 0.004) {
            const grabPt =
              coordSpace === "norm1000"
                ? [
                    Math.round(
                      (stepRes.lastDragStart[0] / executionFrame.width) * 1000,
                    ),
                    Math.round(
                      (stepRes.lastDragStart[1] / executionFrame.height) * 1000,
                    ),
                  ]
                : stepRes.lastDragStart;
            const dropPt =
              stepRes.lastPointerLanding !== undefined
                ? coordSpace === "norm1000"
                  ? [
                      Math.round(
                        (stepRes.lastPointerLanding[0] / executionFrame.width) *
                          1000,
                      ),
                      Math.round(
                        (stepRes.lastPointerLanding[1] /
                          executionFrame.height) *
                          1000,
                      ),
                    ]
                  : stepRes.lastPointerLanding
                : undefined;
            const maxSameGrabDist = coordSpace === "norm1000" ? 32 : 40;
            if (
              prevNoEffectDragStart !== undefined &&
              Math.hypot(
                grabPt[0] - prevNoEffectDragStart[0],
                grabPt[1] - prevNoEffectDragStart[1],
              ) <= maxSameGrabDist
            ) {
              consecutiveNoEffectDragStarts += 1;
            } else {
              consecutiveNoEffectDragStarts = 1;
            }
            prevNoEffectDragStart = [grabPt[0], grabPt[1]];
            const dropDesc =
              dropPt !== undefined
                ? ` -> (${String(dropPt[0])} ${String(dropPt[1])})`
                : "";
            const coordHint =
              coordSpace === "norm1000"
                ? "on BOTH axes in normalized 0..1000 (not raw pixels; middle is 500, bottom half is >500)"
                : "on BOTH axes in exact image pixels";
            const dragMsg = `No-effect drag detected: grabbing at (${String(grabPt[0])} ${String(grabPt[1])})${dropDesc} moved nothing on screen. Do NOT only shift the drop endpoint — re-locate the handle/card center ${coordHint} before retrying.`;
            slowWarnings.push(dragMsg);
            nextTurnWarnings.push(dragMsg);
          } else {
            prevNoEffectDragStart = undefined;
            consecutiveNoEffectDragStarts = 0;
          }
        } else if (succeededGuiResults.length > 0) {
          prevNoEffectDragStart = undefined;
          consecutiveNoEffectDragStarts = 0;
        }

        let measuredActionLumaDiff: number | undefined;
        if (
          executionFrame !== undefined &&
          postFrame !== undefined &&
          !prevStale &&
          executionFrame.secureInput !== true &&
          postFrame.secureInput !== true
        ) {
          const actionLumaDiff = computeFrameLumaDiffRatio(
            executionFrame,
            postFrame,
            {
              excludePoints: [
                executionFrame.pointerMarker,
                postFrame.pointerMarker ?? stepRes.lastPointerLanding,
              ],
              excludeRadiusCells: 2,
            },
          );
          measuredActionLumaDiff = actionLumaDiff;
          if (actionLumaDiff !== undefined && actionLumaDiff >= 0.012) {
            screenMovedDuringAction = true;
          }
        }

        if (
          !explicitRepeat &&
          !stepHadError &&
          executionFrame !== undefined &&
          postFrame !== undefined &&
          postFrame.seq > executionFrame.seq &&
          measuredActionLumaDiff !== undefined &&
          measuredActionLumaDiff < 0.001
        ) {
          consecutiveStaticNoProgressGuiSteps += 1;
        } else if (
          measuredActionLumaDiff === undefined ||
          measuredActionLumaDiff >= 0.001 ||
          stepHadError
        ) {
          consecutiveStaticNoProgressGuiSteps = 0;
        }

        const hasNonHoverGuiAction = guiResults.some(
          (r) => r.command.verb !== "move",
        );
        if (hasNonHoverGuiAction) {
          burstActionSignatures.push(
            guiResults.map((r) => commandSignature(r.command.raw)).join(" | "),
          );
        }
        const roiVerifiedStep =
          hasNonHoverGuiAction &&
          (stepRes.roiZoomUsed === true || awaitingSlowRoiVerification);
        if (roiVerifiedStep) {
          awaitingSlowRoiVerification = false;
          const postRoiMissed =
            stepHadError ||
            prevStale ||
            (measuredActionLumaDiff !== undefined &&
              measuredActionLumaDiff < 0.002);
          if (postRoiMissed) {
            postRoiZoomMisses += 1;
          } else if (
            measuredActionLumaDiff !== undefined &&
            measuredActionLumaDiff >= burstProgressMinLumaDiff
          ) {
            postRoiZoomMisses = 0;
          }
        } else if (
          hasNonHoverGuiAction &&
          !stepHadError &&
          !prevStale &&
          measuredActionLumaDiff !== undefined &&
          measuredActionLumaDiff >= burstProgressMinLumaDiff
        ) {
          postRoiZoomMisses = 0;
        }

        if (!explicitRepeat) {
          const stepSig = guiResults
            .map((r) => commandSignature(r.command.raw))
            .join(" | ");
          cyclePeriod = cycleWindow.push(stepSig);

          if (
            guiResults.length === 1 &&
            (guiResults[0]!.command.verb === "click" ||
              guiResults[0]!.command.verb === "double_click" ||
              guiResults[0]!.command.verb === "right_click") &&
            typeof guiResults[0]!.command.args.x === "number" &&
            typeof guiResults[0]!.command.args.y === "number"
          ) {
            const clickRadius =
              coordSpace === "norm1000"
                ? 12
                : Math.max(
                    12,
                    Math.round((executionFrame?.width ?? 1280) * 0.012),
                  );
            const nearClickMoved =
              measuredActionLumaDiff !== undefined
                ? measuredActionLumaDiff >= 0.001
                : screenMovedDuringAction;
            const nearPeriod = nearClickWindow.push(
              {
                verb: guiResults[0]!.command.verb,
                x: Number(guiResults[0]!.command.args.x),
                y: Number(guiResults[0]!.command.args.y),
              },
              clickRadius,
              nearClickMoved,
            );
            if (cyclePeriod === 0 && nearPeriod > 0) {
              cyclePeriod = nearPeriod;
            }
          } else {
            nearClickWindow.clear();
          }
        }
      } else if (!stepRes.sawDone) {
        lastLanding = undefined;
        prevDragStart = undefined;
        consecutiveStaticNoProgressGuiSteps = 0;
        nearClickWindow.clear();
      }
      flushFastStepTiming();

      const repeatedNoEffectDrag =
        hasGuiAction && consecutiveNoEffectDragStarts >= 2;

      // This entire goal authorizes one wheel gesture. A receipt alone does
      // not prove movement, and an ambiguous effect never licenses a replay.
      if (scroll) {
        if (signal.aborted)
          return {
            steps: reportedSteps(),
            status: handle.interruptStatus ?? "cancelled",
            reason: handle.interruptReason,
          };
        if (!prevStale && postFrame && !stepHadError && !stepHadPreempted) {
          // A smooth scroll may have advanced while the input receipt was
          // being checked. Bind both lookup and verification to the same frame.
          const latest = this.#frames.latest();
          if (
            latest &&
            latest.seq >= postFrame.seq &&
            latest.frameGen === postFrame.frameGen &&
            latest.activeDisplayId === postFrame.activeDisplayId &&
            latest.companionSeq > postFrame.companionSeq
          )
            postFrame = latest;
          const evidence = scroll.requestEvidence?.(postFrame, signal);
          if (evidence) {
            await evidence;
            if (signal.aborted || handle.interruptStatus)
              return {
                steps: reportedSteps(),
                status: handle.interruptStatus ?? "cancelled",
                reason: handle.interruptReason,
              };
          }
        }
        const moved =
          !signal.aborted &&
          !prevStale &&
          postFrame &&
          scroll.verified(postFrame);
        this.#logger?.info("skydive.live.explicit_scroll", {
          verified: !!moved,
        });
        if (!this.#goalAmendments.length && !this.#hasUrgentLiveSpeech) {
          return moved
            ? { steps: reportedSteps(), status: "completed" }
            : {
                steps: reportedSteps(),
                status: "paused",
                reason: "scroll_unconfirmed",
              };
        }
        nextTurnWarnings.push(
          "One scroll was already dispatched. Do not repeat it. Address the new user update.",
        );
      }

      // Drain live motion frames accumulated during the step / wait.
      const drainedFrames = this.#drainLiveFrames();
      let waitCapReached = false;

      if (onlyWaits) {
        consecutiveWaitSteps += 1;
        const motionActive = drainedFrames.length > 0;
        const waitCap = motionActive
          ? this.#params.maxConsecutiveWaitStepsWithMotion
          : this.#params.maxConsecutiveWaitSteps;
        if (consecutiveWaitSteps >= waitCap) {
          waitCapReached = true;
          slowWarnings.push(
            `Consecutive wait cap (${String(waitCap)}) reached.`,
          );
        }
        const hasLiveEventStream =
          this.#clock() - this.#lastAnyLiveEventAt <= 30_000 ||
          Number.isFinite(this.#lastLiveFrameAt) ||
          Number.isFinite(this.#lastLiveSpeechCueAt);
        const passiveWaitCreditable =
          stepRes.results.length === 0 &&
          !stepHadError &&
          stepRes.parseErrorCount === 0 &&
          !waitCapReached &&
          hasLiveEventStream &&
          this.#params.maxPassiveWaitTurnsPerTask > 0 &&
          passiveWaitTurns < this.#params.maxPassiveWaitTurnsPerTask;
        if (passiveWaitCreditable) {
          passiveWaitTurns += 1;
          step = Math.max(0, step - 1);
          burst = Math.max(0, burst - 1);
        } else if (motionActive && burst >= maxBurst) {
          // Keep the burst counter from expiring while motion is actively streaming (§9.5).
          burst = maxBurst - 1;
        }
      } else if (!hasGuiAction) {
        consecutiveWaitSteps = 0;
      }
      onStepProgress?.(reportedSteps(), firstStepTtftMs);

      if (
        control &&
        postFrame &&
        !prevStale &&
        !stepHadError &&
        !stepHadPreempted &&
        succeededGuiResults.length === 1 &&
        !this.#hasPendingLiveSpeech &&
        !this.#goalAmendments.length &&
        !this.#softPaused &&
        !signal.aborted
      ) {
        await control.waitForPostAx(
          () =>
            !this.#hasPendingLiveSpeech &&
            !this.#goalAmendments.length &&
            !this.#softPaused
              ? this.#frames.latest()
              : undefined,
          signal,
        );
        const latest = this.#frames.latest();
        if (latest && latest.seq > postFrame.seq) postFrame = latest;
      }
      if (
        control &&
        !this.#hasPendingLiveSpeech &&
        !this.#goalAmendments.length &&
        !signal.aborted
      ) {
        const observed =
          control.command.verb === "done" ? this.#frames.latest() : postFrame;
        const confirmed =
          !stepHadPreempted &&
          !this.#softPaused &&
          !prevStale &&
          !stepHadError &&
          (control.command.verb === "done"
            ? stepRes.sawDone
            : succeededGuiResults.length === 1) &&
          observed &&
          observed.seq === this.#frames.latest()?.seq &&
          control.verified(observed);
        this.#logger?.info("skydive.live.exact_control", {
          taskId: handle.taskId,
          role: control.command.exactControl?.role ?? "AXTab",
          confirmed: !!confirmed,
        });
        if (confirmed) return { steps: reportedSteps(), status: "completed" };
        // The click may already have landed. Never replay it against the
        // original screenshot or credit a bare successful transport receipt.
        return {
          steps: reportedSteps(),
          status: "failed",
          reason: guiResults[0]?.error ?? "control_effect_unconfirmed",
        };
      }

      // Do not let queued motion or a later review promote an unseen
      // pre-action capture. Legacy frames arriving DURING a command can
      // beat its receipt: warn, but do not pause or replay the action.
      const rejected = prevStale && this.#observations?.latest();
      if (
        rejected &&
        lastGui &&
        rejected !== executionFrame &&
        !stepHadPreempted &&
        (capturedAfterAction(rejected, lastGui) === false ||
          rejected.ts < lastGui.startedAt)
      ) {
        return {
          steps: reportedSteps(),
          status: "paused",
          reason: "stale_context",
        };
      }

      // Combine chronological live frames + post-action frame (never rewind `currentFrame`).
      const candidateFrames: LiveFrame[] = [];
      const seenSeq = new Set<number>();
      for (const f of drainedFrames) {
        if (f.secureInput === true || seenSeq.has(f.seq)) {
          continue;
        }
        seenSeq.add(f.seq);
        candidateFrames.push(f);
      }
      if (
        postFrame &&
        postFrame.secureInput !== true &&
        !seenSeq.has(postFrame.seq)
      ) {
        seenSeq.add(postFrame.seq);
        candidateFrames.push(postFrame);
      }
      if (candidateFrames.length === 0 && onlyWaits) {
        const latest = this.#frames.latest();
        if (
          latest &&
          latest.secureInput !== true &&
          latest.seq >= (currentFrame?.seq ?? 0) &&
          latest.seq !== this.#lastCommittedImageSeq()
        ) {
          this.#history.recordFrame(latest, "post_wait");
          currentFrame = latest;
          candidateFrames.push(latest);
        }
      }
      // Compute zero-decode kinematics over the FULL chronological buffer
      // before subsampling down to `motionSampleMaxFrames` (preserves rapid swaps
      // and continuous velocity with zero extra image tokens). Abort immediately
      // if any frame in the window or `postFrame` is marked `secureInput`.
      const windowHasSecureInput =
        postFrame?.secureInput === true ||
        currentFrame?.secureInput === true ||
        drainedFrames.some((f) => f.secureInput === true);
      const nextMotionKinematics =
        !windowHasSecureInput && candidateFrames.length >= 2
          ? computeMotionKinematics(candidateFrames, {
              coordinateSpace:
                coordSpace === "norm1000" ? "norm1000" : "pixels",
              leadTimeMs: this.#lastFastStepMs,
              maxTransitions: 4,
            })
          : undefined;
      const nextMotionSummary =
        formatMotionKinematicsNote(nextMotionKinematics);
      const hasActiveMotionAtLatest =
        nextMotionKinematics?.isActiveAtLatest === true;
      const nextMotionFrames =
        candidateFrames.length > 1
          ? await this.#sampleMotionFrames(candidateFrames)
          : candidateFrames;
      if (nextMotionFrames.length > 0) {
        const newestMotion = nextMotionFrames[nextMotionFrames.length - 1]!;
        if (!currentFrame || newestMotion.seq >= currentFrame.seq) {
          currentFrame = newestMotion;
        }
      }

      if (postFrame) {
        this.recordFrameForOnsetAnchor(postFrame);
      }
      // Fast stop conditions (§9.6).
      const liveAudioStreamActive =
        this.#clock() - this.#lastLiveSpeechCueAt <= 4_500;
      const heldWithActiveChange =
        this.#executor.isMouseHeld === true &&
        (hasActiveMotionAtLatest || screenMovedDuringAction);
      const realtimeStreamActive =
        hasActiveMotionAtLatest ||
        liveAudioStreamActive ||
        heldWithActiveChange;
      if (drainedNotes.length > 0) {
        consecutiveSuppressedCycles = 0;
      }
      const canSuppressCycle =
        cyclePeriod > 0 &&
        realtimeStreamActive &&
        screenMovedDuringAction &&
        consecutiveSuppressedCycles < 4;
      if (canSuppressCycle) {
        consecutiveSuppressedCycles += 1;
      } else if (cyclePeriod === 0) {
        consecutiveSuppressedCycles = 0;
      }
      const effectiveCyclePeriod = canSuppressCycle ? 0 : cyclePeriod;
      if (effectiveCyclePeriod > 0) {
        const msg = `Repeated GUI action cycle detected (period ${String(effectiveCyclePeriod)}) — if the prior tap/Enter made no visible progress, click Submit/next control or use a longer hold_key / different coordinate instead of repeating.`;
        slowWarnings.push(msg);
        nextTurnWarnings.push(msg);
      }
      const suppressRealtimeHeldDone =
        stepRes.sawDone &&
        !stepRes.sawEscalate &&
        !stepHadError &&
        this.#executor.isMouseHeld === true &&
        hasActiveMotionAtLatest &&
        step < stepLimit &&
        realtimePrematureDoneNudges < 2;
      if (suppressRealtimeHeldDone) {
        realtimePrematureDoneNudges += 1;
        nextTurnWarnings.push(
          "Target is still moving while mouse is held — continue tracking with `move X Y` instead of emitting `done` early.",
        );
      }
      if (
        ((hasActiveMotionAtLatest && !onlyWaits) ||
          liveAudioStreamActive ||
          heldWithActiveChange) &&
        !stepHadError &&
        stepRes.parseErrorCount === 0 &&
        !stepRes.sawEscalate &&
        (!stepRes.sawDone || suppressRealtimeHeldDone) &&
        !repeatedNoEffectDrag &&
        cyclePeriod === 0 &&
        !waitCapReached &&
        burst >= maxBurst &&
        motionBurstDeferrals < maxBurst
      ) {
        motionBurstDeferrals += 1;
        burst = maxBurst - 1;
      }
      if (realtimeStreamActive) {
        consecutiveStaticNoProgressGuiSteps = 0;
        if (hasActiveMotionAtLatest || heldWithActiveChange) {
          burstHadActiveMotion = true;
        }
      }
      const staticNoProgressReached =
        !realtimeStreamActive &&
        staticNoProgressCap > 0 &&
        consecutiveStaticNoProgressGuiSteps >= staticNoProgressCap;
      if (staticNoProgressReached) {
        const msg = `No visible screen change across ${String(consecutiveStaticNoProgressGuiSteps)} consecutive GUI actions — verify target window focus/state before retrying.`;
        slowWarnings.push(msg);
        nextTurnWarnings.push(msg);
      }
      const postRoiZoomMissReached =
        !explicitRepeat &&
        !realtimeStreamActive &&
        maxPostRoiZoomMisses > 0 &&
        postRoiZoomMisses >= maxPostRoiZoomMisses;
      if (postRoiZoomMissReached) {
        const msg = `Target still failed to change screen state across ${String(postRoiZoomMisses)} post-ROI-zoom attempt(s) — pivot strategy or mark stuck if foreground GUI cannot complete this step.`;
        slowWarnings.push(msg);
        nextTurnWarnings.push(msg);
      }
      const burstCapReached = burst >= maxBurst;
      const maxStepsReached = step >= stepLimit;
      const stopFast =
        uncertainType ||
        clickEffectUnknown ||
        noCommands ||
        (stepRes.sawDone && !suppressRealtimeHeldDone) ||
        stepRes.sawEscalate ||
        gaveUpWithNoop ||
        effectiveCyclePeriod > 0 ||
        staticNoProgressReached ||
        postRoiZoomMissReached ||
        repeatedNoEffectDrag ||
        waitCapReached ||
        (!hasGuiAction && !onlyWaits && !suppressRealtimeHeldDone) ||
        burstCapReached ||
        maxStepsReached;

      if (
        !onlyWaits &&
        this.#executor.isMouseHeld === true &&
        hasActiveMotionAtLatest &&
        guiResults.length === 1 &&
        guiResults[0]!.command.verb === "move" &&
        guiResults[0]!.ok &&
        stepRes.lastPointerLanding !== undefined
      ) {
        const curPt = stepRes.lastPointerLanding;
        if (
          prevHeldMovePoint !== undefined &&
          Math.hypot(
            curPt[0] - prevHeldMovePoint[0],
            curPt[1] - prevHeldMovePoint[1],
          ) <= 12
        ) {
          consecutiveSameHeldMoves += 1;
        } else {
          prevHeldMovePoint = curPt;
          consecutiveSameHeldMoves = 1;
        }
      } else {
        prevHeldMovePoint = undefined;
        consecutiveSameHeldMoves = 0;
      }

      if (!stopFast) {
        if (onlyWaits) {
          if (
            consecutiveWaitSteps >= 4 &&
            !hasActiveMotionAtLatest &&
            this.#liveNotes.length === 0
          ) {
            nextTurnWarnings.push(
              `Waited ${String(consecutiveWaitSteps)} consecutive turns and motion settled — emit the next action (click/drag/stroke/move/done) now instead of wait.`,
            );
          } else if (consecutiveWaitSteps >= 5) {
            nextTurnWarnings.push(
              `Waited ${String(consecutiveWaitSteps)} consecutive turns (wait caps at ${String(this.#params.waitMaxMs)} ms and wakes on motion). Act now if the task requires drawing/clicking/tracking (e.g. stroke or mouse_down + move); only wait if awaiting a shuffle end or audio cue.`,
            );
          }
        } else if (consecutiveSameHeldMoves >= 2) {
          nextTurnWarnings.push(
            "Pointer stayed at the same coordinates while targets are moving — re-locate the moving target on the latest frame and move to its new lead coordinates.",
          );
        }
        pendingFrames = nextMotionFrames;
        pendingMotionSummary = nextMotionSummary;
        continue;
      }

      // Smart reflect policy (§9.7):
      // Call Slow gear if any GUI action executed in the task, escalate, fast
      // gave up with noop or bare `done` (0 GUI/overlay/say actions) on a direct
      // request, any error, repeat/cycle, burst cap, wait cap, or empty stop.
      // Skip for overlay-only successful tasks and pure Q&A `say` + `done`.
      const bareDoneWithoutAction =
        !taskHadAnyGuiAction &&
        !taskHadAnyOverlayAction &&
        !taskHadReply &&
        stepRes.sawDone &&
        !stepRes.sawEscalate &&
        currentFrame !== undefined &&
        currentFrame.secureInput !== true;
      const prematureProgressDone =
        stepRes.sawDone && isPrematureProgressDoneSummary(stepRes.doneSummary);
      const reviewGoal = resolveEffectiveGoal();
      const requirement = goalRequirement(reviewGoal);
      const direct = handle.kind === "task" && this.#getMode() === "drive";
      const missingClick =
        direct && requirement === "click" && clickReceiptGoal !== reviewGoal;
      const noGuiEvidence = direct && successfulGuiGoal !== reviewGoal;
      const issue = locationIssue(stepRes.escalateReason);
      const reviewRequired =
        missingClick ||
        (noGuiEvidence &&
          (requirement === "operation" ||
            (requirement === "conditional" && !targetAbortState.count)));
      const overlayOnlySuccess =
        taskHadAnyOverlayAction &&
        !taskHadAnyGuiAction &&
        !taskHadAnyError &&
        !stepHadPreempted &&
        !stepRes.sawEscalate &&
        !prematureProgressDone &&
        stepRes.sawDone;
      const incompleteOverlayWithoutDone =
        taskHadAnyOverlayAction && !taskHadAnyGuiAction && !stepRes.sawDone;
      const shouldCallSlow =
        reviewRequired ||
        (this.#params.reflectMode === "always" && !overlayOnlySuccess) ||
        incompleteOverlayWithoutDone ||
        prematureProgressDone ||
        taskHadAnyGuiAction ||
        stepHadPreempted ||
        stepRes.sawEscalate ||
        gaveUpWithNoop ||
        bareDoneWithoutAction ||
        taskHadAnyError ||
        effectiveCyclePeriod > 0 ||
        staticNoProgressReached ||
        postRoiZoomMissReached ||
        repeatedNoEffectDrag ||
        waitCapReached ||
        burstCapReached ||
        noCommands;

      if (!shouldCallSlow) {
        if (
          this.#hasPendingLiveSpeech &&
          !maxStepsReached &&
          !burstCapReached
        ) {
          pendingFrames = nextMotionFrames;
          pendingMotionSummary = nextMotionSummary;
          continue;
        }
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status:
            maxStepsReached && !stepRes.sawDone ? "max_steps" : "completed",
        };
      }

      if (stepHadPreempted) {
        slowWarnings.push(
          "Fast step was preempted before completing all planned actions — verify progress on the screenshot and continue any remaining items.",
        );
      }
      if (stepRes.sawEscalate) {
        slowWarnings.push(
          stepRes.escalateReason
            ? `Fast gear escalated: ${stepRes.escalateReason}`
            : "Fast gear escalated to planner.",
        );
      }
      if (stepRes.roiVetoed !== undefined) {
        const vx = String(stepRes.roiVetoed.x);
        const vy = String(stepRes.roiVetoed.y);
        slowWarnings.push(
          `The tight and wide crops around (${vx}, ${vy}) both explicitly returned noop. The action was withheld. Check another region with roi_zoom if useful. If the control cannot be located, stop with goal_met=false and reason="target_not_found".`,
        );
      }
      if (gaveUpWithNoop) {
        slowWarnings.push("Fast gear produced noop on a direct user request.");
      }
      if (clickEffectUnknown) {
        slowWarnings.push(
          "The click may already have landed. Inspect the current state without replaying it.",
        );
      } else if (missingClick) {
        slowWarnings.push(
          "The requested click has no successful receipt. A spoken response or annotation cannot complete it. Verify the target or ask for clarification. Never repeat an action with uncertain effect.",
        );
      }
      if (bareDoneWithoutAction) {
        slowWarnings.push(
          "Fast gear emitted done without executing any GUI, overlay, or say action — critically verify from the screenshot whether the requested target is visible or already in the requested state or if an action is still required.",
        );
      }
      if (prematureProgressDone) {
        slowWarnings.push(
          `Fast gear emitted done with an in-progress summary ("${(stepRes.doneSummary ?? "").slice(0, 120)}") — the task is NOT finished yet. Set goal_met=false, keep_running=true, and plan the next concrete action unless the newest screenshot explicitly shows that the user's requested objective is already fully satisfied.`,
        );
      }
      if (noCommands) {
        slowWarnings.push("Fast gear produced no executable commands.");
      }
      if (
        stepRes.parseErrorSamples !== undefined &&
        stepRes.parseErrorSamples.length > 0
      ) {
        slowWarnings.push(
          `Syntax error(s) in Reflex output: ${stepRes.parseErrorSamples.join("; ")} — emit strictly raw DSL lines (e.g., click X Y, move X Y, wait MS).`,
        );
      }
      if (burstCapReached) {
        slowWarnings.push(
          `Fast burst limit (${String(maxBurst)} steps) reached.`,
        );
      }
      if (this.#liveNotes.length > 0) {
        slowWarnings.push(
          `Pending live stream updates arrived: ${this.#liveNotes.map((note) => note.text).join("; ")}`,
        );
      }
      if (consecutiveWaitSteps >= 6) {
        slowWarnings.push(
          `Reflex repeated wait ${String(consecutiveWaitSteps)} consecutive times without acting — inspect the latest frame carefully: unless an active animation or shuffle is still moving targets, prescribe a concrete action sequence (click, drag, stroke, mouse_down, or key/hold_key commands) in next_plan rather than another wait.`,
        );
      } else if (consecutiveWaitSteps >= 3) {
        slowWarnings.push(
          `Reflex repeated wait ${String(consecutiveWaitSteps)} consecutive times without acting — inspect the latest frame and prescribe a concrete coordinate action (click, stroke, mouse_down, or move) in next_plan rather than another bare wait.`,
        );
      }

      // A fast "done" can arrive long after its input frame. Recheck the
      // admitted observation for the arbiter even if fast attached that input.
      let slowPostFrame = nextMotionFrames.at(-1) ?? postFrame ?? currentFrame;
      if (slowPostFrame && this.#observations?.contains(slowPostFrame)) {
        const selected = await this.#prepareObservation(slowPostFrame, signal);
        if (signal.aborted) break;
        if (!selected)
          return {
            steps: reportedSteps(),
            status: "paused",
            reason: "observation_invalidated",
          };
        if (selected !== slowPostFrame) {
          slowPostFrame = selected;
          currentFrame = selected;
        }
      }
      const attachPostToSlow =
        slowPostFrame !== undefined &&
        slowPostFrame.secureInput !== true &&
        slowPostFrame.seq !== this.#lastCommittedImageSeq();

      // Check token budget BEFORE starting background thinkRecorderPromise / abort listener
      // so a budget rejection never leaks a running recorder coroutine or listener.
      if (!this.#tokenBudgetGuard.checkBudget().allowed) {
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: "failed",
          reason: "budget_exceeded",
        };
      }

      // Background 220 ms think-frame recorder (§9.8).
      const thinkFrames: LiveFrame[] = [];
      let lastKeptThinkFrame = slowPostFrame;
      const thinkAbort = new AbortController();
      const onParentAbort = (): void => {
        thinkAbort.abort();
      };
      signal.addEventListener("abort", onParentAbort, { once: true });

      const collectThinkCandidate = (
        candidate: LiveFrame | undefined,
      ): void => {
        if (!candidate || candidate.seq === lastKeptThinkFrame?.seq) return;
        const diff = lastKeptThinkFrame
          ? this.#diffRatio(lastKeptThinkFrame.jpeg, candidate.jpeg)
          : 1;
        if (diff >= this.#params.thinkRecorderMinDiff) {
          thinkFrames.push(candidate);
          lastKeptThinkFrame = candidate;
          this.#history.recordFrame(candidate, "think");
        }
      };

      const thinkInterval = Math.max(
        this.#params.thinkFrameMinIntervalMs,
        this.#params.thinkFrameIntervalMs,
      );
      const thinkRecorderPromise = (async (): Promise<void> => {
        while (!thinkAbort.signal.aborted && !signal.aborted) {
          await this.#sleep(thinkInterval, thinkAbort.signal);
          if (thinkAbort.signal.aborted || signal.aborted) break;
          const queued = this.#drainLiveFrames();
          if (queued.length > 0) {
            for (const qf of queued) collectThinkCandidate(qf);
          } else {
            collectThinkCandidate(this.#frames.latest());
          }
          // Yield to the macrotask queue so custom synchronous test `sleep`
          // overrides can never starve I/O callbacks (such as `run_shell`).
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        }
      })();

      const reflection = new AbortController();
      handle.reflection = reflection;
      const reflectSignal = AbortSignal.any([signal, reflection.signal]);
      const waitForIntent = async () => {
        // A newer final can replace the pending one while we are waiting.
        while (handle.pendingIntent && !reflectSignal.aborted)
          await handle.pendingIntent;
      };
      let slowRes: SlowGearReflectOutput | undefined;
      try {
        const slowPostVisionShm =
          slowPostFrame !== undefined
            ? this.#frames.getVisionShm?.(slowPostFrame)
            : undefined;
        this.#observations?.beginReview(slowPostFrame);
        this.#observations?.recordModelInput?.(
          slowPostFrame,
          "slow",
          this.#lastActionFinishedAt,
        );
        // A clean first-turn stop can mean uncertainty, regardless of the
        // wording (or language) of the Fast summary. Never shortcut execution.
        const reviewGoal = resolveEffectiveGoal();
        const singleTarget =
          turnIndex === 1 &&
          handle.kind === "task" &&
          (bareDoneWithoutAction ||
            gaveUpWithNoop ||
            issue === "target_not_found") &&
          !prematureProgressDone &&
          !explicitRepeat &&
          !stepHadPreempted &&
          !stepHadError &&
          !stepRes.parseErrorCount &&
          !burstExecutedAccumulator.length &&
          !stepRes.waitCount &&
          !drainedNotes.length &&
          !realtimeStreamActive &&
          !executorIsMouseHeld &&
          !windowHasSecureInput &&
          slowPostFrame !== undefined &&
          slowPostFrame === executionFrame &&
          isSingleTargetReviewGoal(reviewGoal);
        slowRes = await this.#slowGear.reflect({
          goal: reviewGoal,
          ...(singleTarget
            ? {
                isTargetFrameCurrent: () =>
                  permitted() &&
                  this.#getMode() === "drive" &&
                  !this.#liveNotes.length &&
                  this.#frames.latest() === slowPostFrame &&
                  this.#getCoordinateSpace() === coordSpace,
              }
            : {}),
          step: reportedSteps(),
          maxSteps,
          executed: burstExecutedAccumulator,
          ...(slowPostFrame !== undefined ? { postFrame: slowPostFrame } : {}),
          ...(slowPostVisionShm !== undefined
            ? { postFrameVisionShm: slowPostVisionShm }
            : {}),
          attachPostFrame: attachPostToSlow,
          ...landingFor(slowPostFrame),
          warnings: slowWarnings,
          ...(consecutiveStalledBursts > 0 && maxStalledBursts > 0
            ? {
                stalledBursts: consecutiveStalledBursts,
                maxStalledBursts,
              }
            : {}),
          signal: reflectSignal,
          beforeCommit: waitForIntent,
        });
      } catch (err) {
        if (signal.aborted || handle.interruptStatus) {
          return {
            steps: reportedSteps(),
            ...(firstStepTtftMs !== undefined
              ? { ttftMs: firstStepTtftMs }
              : {}),
            status: handle.interruptStatus ?? "cancelled",
            ...(handle.interruptReason !== undefined
              ? { reason: handle.interruptReason }
              : {}),
          };
        }
        if (err instanceof TokenBudgetExceededError) {
          return {
            steps: reportedSteps(),
            ...(firstStepTtftMs !== undefined
              ? { ttftMs: firstStepTtftMs }
              : {}),
            status: "failed",
            reason: "budget_exceeded",
          };
        }
        if (!reflection.signal.aborted) throw err;
      } finally {
        thinkAbort.abort();
        signal.removeEventListener("abort", onParentAbort);
        await thinkRecorderPromise;
      }
      // A new final may also arrive while draining the recorder.
      if (handle.pendingIntent) await waitForIntent();

      lastLanding = undefined;
      prevDragStart = undefined;
      if (attachPostToSlow && slowPostFrame) {
        this.#lastCommittedFrame = slowPostFrame;
      }

      for (const qf of this.#drainLiveFrames()) {
        collectThinkCandidate(qf);
      }

      if (signal.aborted) {
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: handle.interruptStatus ?? "cancelled",
          ...(handle.interruptReason !== undefined
            ? { reason: handle.interruptReason }
            : {}),
        };
      }

      // Diff sampling describes motion. It must not decide which screen
      // Fast resumes on, even if Slow outlived the whole capture ring.
      const resume = this.#observations?.latestAfterReview();
      if (
        resume &&
        resume.companionSeq > (lastKeptThinkFrame?.companionSeq ?? 0)
      ) {
        if (thinkFrames.length) {
          // Refresh the tail in place without growing the image budget.
          thinkFrames[thinkFrames.length - 1] = resume;
        } else if (resume.seq !== lastKeptThinkFrame?.seq) {
          thinkFrames.push(resume);
          this.#history.recordFrame(resume, "think");
        } else {
          currentFrame = resume;
        }
      }

      if (!slowRes || reflection.signal.aborted) {
        this.#logger?.info("skydive.live.slow_superseded", {
          taskId: handle.taskId,
          step: turnIndex,
        });
        const newest = thinkFrames.at(-1);
        pendingFrames = newest && !newest.secureInput ? [newest] : [];
        if (newest) currentFrame = newest;
        continue;
      }

      slowRes = {
        ...slowRes,
        decision: reviewDecision(slowRes.decision, {
          requirement,
          missingClick,
          clickEffectUnknown,
          hadReply: taskHadReply,
          issue,
        }),
      };
      this.#emit({
        type: "slow_decision",
        taskId: handle.taskId,
        step: turnIndex,
        elapsedMs: slowRes.elapsedMs,
        decision: slowRes.decision,
      });
      this.#logger?.info("skydive.live.slow_decision", {
        taskId: handle.taskId,
        step: turnIndex,
        elapsedMs: slowRes.elapsedMs,
        decision: slowRes.decision,
      });

      burstExecutedAccumulator.length = 0;
      consecutiveSuppressedCycles = 0;
      slowReflectionCount += 1;

      const burstStallSignal: LiveStuckSignal | undefined =
        postRoiZoomMissReached
          ? "post_roi_miss"
          : repeatedNoEffectDrag
            ? "no_effect_drag"
            : effectiveCyclePeriod > 0
              ? "action_cycle"
              : staticNoProgressReached
                ? "static_no_progress"
                : undefined;

      const burstAnchorDiff =
        burstStartFrame !== undefined &&
        slowPostFrame !== undefined &&
        burstStartFrame.secureInput !== true &&
        slowPostFrame.secureInput !== true
          ? computeFrameLumaDiffRatio(burstStartFrame, slowPostFrame, {
              excludePoints: [
                burstStartFrame.pointerMarker,
                slowPostFrame.pointerMarker,
              ],
              excludeRadiusCells: 2,
            })
          : undefined;
      let oscillatedToEarlierAnchor = false;
      if (
        slowPostFrame !== undefined &&
        slowPostFrame.secureInput !== true &&
        burstAnchorDiff !== undefined &&
        burstAnchorDiff >= burstProgressMinLumaDiff &&
        recentBurstAnchors.length > 1
      ) {
        for (let i = 0; i < recentBurstAnchors.length - 1; i += 1) {
          const prior = recentBurstAnchors[i];
          if (!prior || prior.secureInput === true) continue;
          const priorDiff = computeFrameLumaDiffRatio(prior, slowPostFrame, {
            excludePoints: [prior.pointerMarker, slowPostFrame.pointerMarker],
            excludeRadiusCells: 2,
          });
          if (priorDiff !== undefined && priorDiff < burstProgressMinLumaDiff) {
            oscillatedToEarlierAnchor = true;
            break;
          }
        }
      }
      const currentBurstSignature = burstActionSignatures.join(" ; ");
      const burstRepeatedPriorSignature =
        currentBurstSignature.length > 0 &&
        recentBurstSignatures.includes(currentBurstSignature);
      const effectiveExplicitRepeat =
        explicitRepeat || isExplicitRepeatRequest(resolveEffectiveGoal());

      const frontmostAppChanged = Boolean(
        burstStartFrame?.frontmostApp &&
        slowPostFrame?.frontmostApp &&
        burstStartFrame.frontmostApp !== slowPostFrame.frontmostApp,
      );
      // Distinguish real A->B->A stall oscillation (repeating prior burst action
      // signatures or unconfirmed progress) from legitimate list->detail->list
      // workflows where distinct targets advance with SlowGear `progress_made=true`.
      const oscillationStall =
        oscillatedToEarlierAnchor &&
        (slowRes.decision.progressMade !== true ||
          burstRepeatedPriorSignature ||
          burstStallSignal !== undefined);
      const hostVisualProgressed =
        burstAnchorDiff !== undefined &&
        burstAnchorDiff >= burstProgressMinLumaDiff &&
        !oscillationStall;
      // Modest UI edits (e.g. spreadsheet cells, checkboxes, small modal fields
      // changing 0.1%..0.8% outside the pointer mask) count as verified progress
      // when SlowGear confirms `progress_made: true` and no stall signal fired.
      const hostMicroProgressed =
        burstAnchorDiff !== undefined &&
        burstAnchorDiff >= 0.001 &&
        !oscillationStall &&
        slowRes.decision.progressMade === true &&
        burstStallSignal === undefined;
      const slowProbeOnlyTurn =
        !burstHadGuiAttempt &&
        slowRes.toolRounds > 0 &&
        slowRes.usedRoiZoom !== true;
      const hostNoProgress =
        oscillationStall ||
        (burstAnchorDiff !== undefined &&
          !hostVisualProgressed &&
          !hostMicroProgressed &&
          !frontmostAppChanged &&
          !slowProbeOnlyTurn);
      // Clicking the same control across a multi-page wizard (e.g. "Next")
      // where each page shows genuinely new, non-oscillating content is valid
      // forward progress, not a stall.
      const verifiedCycleProgress =
        burstStallSignal === "action_cycle" &&
        (hostVisualProgressed ||
          (burstAnchorDiff !== undefined &&
            burstAnchorDiff >= 0.001 &&
            !oscillationStall &&
            slowRes.decision.progressMade === true) ||
          frontmostAppChanged) &&
        !oscillationStall &&
        slowRes.decision.progressMade !== false &&
        slowRes.decision.stuck !== true;
      const effectiveBurstStallSignal: LiveStuckSignal | undefined =
        verifiedCycleProgress ? undefined : burstStallSignal;
      const realtimeStallExcluded =
        effectiveExplicitRepeat ||
        realtimeStreamActive ||
        burstHadActiveMotion ||
        this.#executor.isMouseHeld === true;
      const hasHostStallEvidence =
        effectiveBurstStallSignal !== undefined ||
        consecutiveStalledBursts >= 1 ||
        postRoiZoomMisses >= 1 ||
        oscillationStall ||
        (burstHadGuiAttempt && hostNoProgress && slowReflectionCount >= 2);

      const makeStuckOutcome = (signalKind: LiveStuckSignal) => ({
        steps: reportedSteps(),
        ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
        status: "stuck" as const,
        reason: `stuck:${signalKind}`,
        stuckSignal: signalKind,
        hadActiveMotion: burstHadActiveMotion,
        hadGuiAttempt: taskHadAnyGuiAction,
        ...(this.#goalAmendments.length > 0
          ? { effectiveGoal: resolveEffectiveGoal() }
          : {}),
      });

      const buildReplyCommand = (
        replyText: string | undefined,
      ): LiveCommand | undefined => {
        const cleaned = replyText?.trim();
        if (!cleaned) return undefined;
        const escaped = cleaned
          .replace(/\\/g, "\\\\")
          .replace(/"/g, '\\"')
          .replace(/\r?\n/g, " ");
        return parseLiveCommand(`say "${escaped}"`) ?? undefined;
      };

      if (reflectSignal.aborted) continue;
      // Exhausting repeated probes is not a negative visual verdict. Do not
      // launch quadrant rescue solely on the original unverified Fast summary.
      if (slowRes.repeatedRoi) {
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: "paused",
          reason: "repeated_roi",
        };
      }
      if (slowRes.decision.taskCompleted || !slowRes.decision.shouldContinue) {
        if (
          !slowRes.decision.taskCompleted &&
          slowRes.decision.stuck === true &&
          !realtimeStallExcluded &&
          hasHostStallEvidence &&
          maxStalledBursts > 0
        ) {
          return makeStuckOutcome(effectiveBurstStallSignal ?? "slow_stuck");
        }
        const pauseReason = slowRes.decision.reason;
        const alreadyAsked =
          pauseReason === "needs_clarification" &&
          lastReply &&
          stepRes.results.some((r) => r.command.kind === "reply" && r.ok);
        const askForTarget =
          pauseReason === "needs_clarification" && missingClick && !lastReply
            ? /[\u4e00-\u9fff]/u.test(reviewGoal)
              ? askForControl.zh
              : askForControl.en
            : undefined;
        const firstCommand = leadingPlanStep(
          slowRes.decision.nextActionPlan,
        )?.command;
        const reply =
          firstCommand?.verb === "say"
            ? firstCommand
            : buildReplyCommand(slowRes.decision.userReply ?? askForTarget);
        const leadingSay =
          alreadyAsked || (lastReply && reply?.args.text === lastReply)
            ? undefined
            : reply;
        if (leadingSay && !reflectSignal.aborted) {
          const startedAt = this.#clock();
          this.#emit({
            type: "command.dispatched",
            taskId: handle.taskId,
            command: leadingSay,
            step: turnIndex,
          });
          // A dispatch listener may synchronously replace the intent.
          // Close its event pair without executing or recording stale speech.
          if (reflectSignal.aborted) {
            this.#emit({
              type: "command.result",
              taskId: handle.taskId,
              result: {
                command: leadingSay,
                ok: false,
                preempted: true,
                notDispatched: true,
                error: "preempted:reflection_invalidated",
                startedAt,
                finishedAt: this.#clock(),
              },
            });
            continue;
          }
          onFirstAction(startedAt);
          const sayRes = await this.#executor.execute(
            leadingSay,
            currentFrame,
            reflectSignal,
          );
          if (!sayRes.preempted) {
            this.#recordActionFinished(sayRes.finishedAt);
          }
          this.#history.recordActionResult(turnIndex, sayRes);
          this.#emit({
            type: "command.result",
            taskId: handle.taskId,
            result: sayRes,
          });
        }
        if (handle.pendingIntent) await waitForIntent();
        if (reflectSignal.aborted) continue;
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: slowRes.decision.taskCompleted ? "completed" : "paused",
          ...(!slowRes.decision.taskCompleted && pauseReason
            ? {
                reason: pauseReason,
                effectiveGoal: reviewGoal,
                ...(pauseReason === "needs_clarification" &&
                slowRes.decision.candidateLabels
                  ? { candidateLabels: slowRes.decision.candidateLabels }
                  : {}),
              }
            : {}),
        };
      }

      const slowPlannedWaitWithProgress =
        slowRes.decision.progressMade === true &&
        slowRes.decision.stuck !== true &&
        effectiveBurstStallSignal === undefined &&
        !burstHadGuiAttempt &&
        /^\s*(?:1\)\s*)?wait\b/i.test(slowRes.decision.nextActionPlan) &&
        consecutivePlannedWaitReflects < 4;
      if (slowPlannedWaitWithProgress) {
        consecutivePlannedWaitReflects += 1;
      } else {
        consecutivePlannedWaitReflects = 0;
      }

      const burstStalled =
        !realtimeStallExcluded &&
        !slowPlannedWaitWithProgress &&
        (clickEffectUnknown ||
          effectiveBurstStallSignal !== undefined ||
          slowRes.decision.stuck === true ||
          slowRes.decision.progressMade === false ||
          noCommands ||
          gaveUpWithNoop ||
          (waitCapReached && !hasActiveMotionAtLatest) ||
          (burstHadGuiAttempt && hostNoProgress));
      if (burstStalled) {
        consecutiveStalledBursts += 1;
        lastStuckSignal =
          effectiveBurstStallSignal ??
          (postRoiZoomMisses > 0
            ? "post_roi_miss"
            : oscillationStall
              ? "action_cycle"
              : slowRes.decision.stuck === true
                ? "slow_stuck"
                : "stall_budget_exhausted");
      } else if (
        !slowProbeOnlyTurn &&
        slowRes.decision.progressMade !== false &&
        slowRes.decision.stuck !== true &&
        !hostNoProgress
      ) {
        consecutiveStalledBursts = 0;
        postRoiZoomMisses = 0;
        lastStuckSignal = undefined;
      }

      if (
        maxStalledBursts > 0 &&
        !realtimeStallExcluded &&
        (consecutiveStalledBursts >= maxStalledBursts ||
          (slowRes.decision.stuck === true && hasHostStallEvidence))
      ) {
        const finalSignal: LiveStuckSignal =
          effectiveBurstStallSignal ??
          lastStuckSignal ??
          (slowRes.decision.stuck === true
            ? "slow_stuck"
            : "stall_budget_exhausted");
        return makeStuckOutcome(finalSignal);
      }

      if (step >= stepLimit) {
        return {
          steps: reportedSteps(),
          ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
          status: "max_steps",
        };
      }

      // Allow one automatic correction. A failed crop cannot authorize
      // a coarse click or prove the target is missing from the entire screen.
      if (
        rejectedRoi &&
        rejectedRoi.attempts >= 2 &&
        rejectedRoi.goal === reviewGoal
      ) {
        return {
          steps: reportedSteps(),
          status: "paused",
          reason: "roi_unverified",
        };
      }
      activePlan = sanitizeSlowPlanForFastGear(slowRes.decision.nextActionPlan);
      recalledSummary = slowRes.recalledSummary;
      // Keep Slow's concrete correction and verify it at native resolution.
      // A search can supply a hint, never an executable click.
      const searchFrame = thinkFrames.at(-1) ?? slowPostFrame ?? currentFrame;
      const plannedStep = leadingPlanStep(activePlan, true);
      // Only a continuing review with visual evidence and a fresh action
      // plan may reopen a click. An uncertain receipt remains non-replayable.
      if (
        singleClickOnly &&
        slowRes.decision.shouldContinue &&
        !clickEffectUnknown &&
        clickReceiptGoal === reviewGoal &&
        searchFrame &&
        !searchFrame.secureInput &&
        requestsClickCorrection(plannedStep, reviewGoal)
      ) {
        clickReceiptGoal = undefined;
      }
      if (
        !quadrantRescueAttempted &&
        !slowRes.usedRoiZoom &&
        (missingClick || (noGuiEvidence && requirement === "operation")) &&
        (!plannedStep?.command || !isRoiPointClick(plannedStep.command)) &&
        step < stepLimit &&
        !taskHadAnyGuiAction &&
        !taskHadAnyOverlayAction &&
        !this.#softPaused &&
        !signal.aborted &&
        searchFrame &&
        shouldTriggerHighResQuadrantRescue(searchFrame, {
          mode: this.#getMode(),
          taskGoal: reviewGoal,
          issue: slowRes.decision.reason ?? issue,
          shouldContinue: slowRes.decision.shouldContinue,
        })
      ) {
        quadrantRescueAttempted = true;
        const candidate = await this.#runHighResQuadrantRescue(
          searchFrame,
          reviewGoal,
          this.#getCoordinateSpace(),
          reflectSignal,
        );
        if (handle.pendingIntent) await waitForIntent();
        if (
          reflectSignal.aborted ||
          signal.aborted ||
          this.#softPaused ||
          resolveEffectiveGoal() !== reviewGoal
        )
          continue;
        if (candidate.budgetExceeded)
          return {
            steps: reportedSteps(),
            status: "failed",
            reason: "budget_exceeded",
          };
        if (
          candidate.point &&
          this.#getMode() === "drive" &&
          (this.#frames.latest()?.seq ?? searchFrame.seq) === searchFrame.seq
        ) {
          searchHint = {
            goal: reviewGoal,
            seq: searchFrame.seq,
            point: candidate.point,
          };
        }
      }
      if (slowRes.usedRoiZoom === true) {
        awaitingSlowRoiVerification = true;
      }
      burst = 0;
      motionBurstDeferrals = 0;
      consecutiveWaitSteps = 0;
      cycleWindow.clear();
      nearClickWindow.clear();
      consecutiveStaticNoProgressGuiSteps = 0;
      if (currentBurstSignature.length > 0) {
        recentBurstSignatures.push(currentBurstSignature);
        if (recentBurstSignatures.length > 4) {
          recentBurstSignatures.splice(0, recentBurstSignatures.length - 4);
        }
      }
      burstActionSignatures.length = 0;
      burstHadGuiAttempt = false;
      burstHadActiveMotion = false;
      if (slowPostFrame && slowPostFrame.secureInput !== true) {
        burstStartFrame = slowPostFrame;
        if (recentBurstAnchors.at(-1)?.seq !== slowPostFrame.seq) {
          recentBurstAnchors.push(slowPostFrame);
          if (recentBurstAnchors.length > 3) {
            recentBurstAnchors.splice(0, recentBurstAnchors.length - 3);
          }
        }
      }
      justReflected = true;

      const attachableThink = thinkFrames.filter((f) => f.secureInput !== true);
      const thinkHasSecure = thinkFrames.some((f) => f.secureInput === true);
      pendingMotionSummary =
        !thinkHasSecure && attachableThink.length >= 2
          ? formatMotionKinematicsNote(
              computeMotionKinematics(attachableThink, {
                coordinateSpace:
                  coordSpace === "norm1000" ? "norm1000" : "pixels",
                leadTimeMs: this.#lastFastStepMs,
                maxTransitions: 4,
              }),
            )
          : undefined;
      pendingFrames =
        attachableThink.length > 1
          ? await this.#sampleMotionFrames(attachableThink)
          : attachableThink;
      if (thinkFrames.length > 0) {
        currentFrame = thinkFrames[thinkFrames.length - 1];
      }
    }

    if (signal.aborted) {
      return {
        steps: reportedSteps(),
        ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
        status: handle.interruptStatus ?? "cancelled",
        ...(handle.interruptReason !== undefined
          ? { reason: handle.interruptReason }
          : {}),
      };
    }

    return {
      steps: reportedSteps(),
      ...(firstStepTtftMs !== undefined ? { ttftMs: firstStepTtftMs } : {}),
      status: "max_steps",
    };
  }

  // Wait at most once for the *current* image. An arriving frame wins even
  // when it has no embedding yet. Never join the replacement or chase motion.
  async #prepareObservation(
    frame: LiveFrame,
    signal: AbortSignal,
    timingOut?: { visionJoinMs?: number; visionJoined?: boolean },
  ): Promise<LiveFrame | undefined> {
    const store = this.#observations;
    const revision = store?.scopeOf(frame);
    if (!store || revision === undefined || frame.secureInput) return;
    const selected = store.select(frame);
    const session = this.#sessionId;
    let joined = false;
    if (this.#model.joinVisionFrame) {
      const joinStart = this.#clock();
      const res = await this.#model.joinVisionFrame(
        session,
        selected.jpeg,
        signal,
      );
      joined = res === true;
      if (timingOut) {
        timingOut.visionJoinMs = Math.max(0, this.#clock() - joinStart);
      }
    }
    if (signal.aborted || session !== this.#sessionId) return;
    const finalFrame = store.resolveJoin(selected, revision);
    if (!finalFrame) return;
    if (timingOut) {
      timingOut.visionJoined =
        (joined && finalFrame.jpeg === selected.jpeg) ||
        this.#model.isVisionFramePreencoded?.(session, finalFrame.jpeg) ===
          true;
    }
    return finalFrame;
  }

  async #runFastStep(input: {
    readonly handle: ActiveRunHandle;
    readonly step: number;
    readonly consecutiveWaitSteps?: number;
    readonly taskStartedAt: number;
    readonly userText: string;
    readonly attachFrames: readonly LiveFrame[];
    readonly appendOptions?: LedgerAppendOptions;
    readonly executionFrame: LiveFrame | undefined;
    readonly lastBoundary?: ActionBoundary;
    readonly localCommand?: LiveCommand;
    readonly ephemeral: boolean;
    readonly speculative: boolean;
    readonly targetGoal?: string;
    readonly hasPriorTaskActions?: boolean;
    readonly hasActivePlan?: boolean;
    readonly singleClickOnly?: boolean;
    readonly clickAlreadyIssued?: boolean;
    readonly verificationOnly?: boolean;
    readonly skipAuto4KRoiZoom?: boolean;
    readonly abortedTargetSeqs?: Set<number>;
    readonly targetAbortState?: { count: number };
    readonly onFirstAction: (atMs: number) => void;
  }): Promise<FastStepOutcome> {
    const { handle, step } = input;
    const revision = this.#goalAmendments.length;
    const signal = handle.abortController.signal;

    const safeFrames = input.attachFrames.filter((f) => f.secureInput !== true);
    const images = safeFrames.map((frame) =>
      frameToLedgerImage(frame, this.#frames.getVisionShm?.(frame)),
    );

    if (input.executionFrame)
      this.#executor.freezeActionBasis?.(input.executionFrame);
    const useHints =
      this.#params.fastAxHints === "auto"
        ? !this.#onDemandAx()
        : this.#params.fastAxHints;
    const axHint =
      useHints &&
      input.executionFrame &&
      !input.localCommand &&
      safeFrames.at(-1) === input.executionFrame
        ? this.#observations?.hint(
            input.executionFrame,
            this.#lastActionFinishedAt,
            input.lastBoundary,
          )
        : undefined;
    if (axHint) this.#metrics?.recordObservation?.("axHints");
    let modelInputId: number | undefined;
    const userText = axHint ? input.userText + "\n" + axHint : input.userText;

    const commitUserTurn = () => {
      // Capture can be invalidated while a local command awaits its receipt.
      // Keep the text record without restoring a revoked frame for voice reuse.
      const attach = !input.localCommand || !signal.aborted;
      this.#ledger.appendUser(
        userText,
        attach ? images : [],
        input.appendOptions,
      );
      if (attach && safeFrames.length > 0) {
        this.#lastCommittedFrame = safeFrames[safeFrames.length - 1];
      }
      if (
        this.#isRemote() &&
        this.#currentTaskStep > 1 &&
        this.#params.remoteActiveImageStripThreshold > 0
      ) {
        // Remote WAN endpoints lack local `linger-blob://` dedup: cap in-flight
        // multi-step history screenshots with hysteresis (`4 -> 2`) so each turn
        // avoids re-uploading megabytes of base64 JPEGs over public HTTPS while
        // skipping background WAN prefills (`stripImagesForRemote`).
        this.#ledger.stripImagesForRemote(
          this.#params.remoteActiveImageStripThreshold,
          this.#params.remoteActiveImageKeepTurns,
        );
      }
      if (
        !this.#isRemote() &&
        this.#params.fastRedundantImageStripThreshold > 0
      ) {
        this.#ledger.pruneRedundantMotionAndWaitImages(
          this.#params.fastRedundantImageStripThreshold,
          this.#params.fastRedundantImageKeepTurns,
        );
      }
      if (!this.#isRemote() && this.#params.fastImageStripThreshold > 0) {
        const stats = this.#ledger.stats();
        const avgImgTokens =
          stats.attachedImages > 0
            ? this.#ledger.attachedImageTokens() / stats.attachedImages
            : 0;
        let effectiveThreshold: number | undefined;
        if (this.#ledger.hasPromptCalibration) {
          // Server-calibrated path: avoid false mid-run prunes when vision
          // patch merging (e.g. Qwen4 32x32) costs ~0.48x–0.62x the generic
          // heuristic, skip pruning when text dominates, and batch-prune with
          // hysteresis when images actually drive prompt usage past 72%.
          const projected = this.#ledger.projectedTokens();
          if (stats.attachedImages > this.#params.fastImageStripThreshold) {
            effectiveThreshold = this.#params.fastImageStripThreshold;
          } else if (
            projected > 0.72 * stats.inputBudget &&
            stats.attachedImages > this.#params.localImageStripThreshold
          ) {
            const calImgTokens =
              this.#ledger.attachedImageTokens() *
              this.#ledger.promptCalibrationScale;
            if (calImgTokens >= 0.2 * stats.inputBudget) {
              const avgCalImgTokens = calImgTokens / stats.attachedImages;
              const excessTokens = Math.max(
                0,
                projected - 0.52 * stats.inputBudget,
              );
              const dropCount = Math.max(
                1,
                Math.ceil(excessTokens / Math.max(1, avgCalImgTokens)),
              );
              effectiveThreshold = Math.max(
                this.#params.localImageStripThreshold,
                stats.attachedImages - dropCount,
              );
            }
          }
        } else {
          // Scale image count cap to 65% of inputBudget so high-motion 640px
          // tasks keep their prefix intact across 24+ steps on 131K windows,
          // while 720p/small-window models still batch-prune images before
          // hitting full summary eviction.
          const budgetImageCap =
            avgImgTokens > 0
              ? Math.max(
                  4,
                  Math.floor((0.65 * stats.inputBudget) / avgImgTokens),
                )
              : this.#params.fastImageStripThreshold;
          effectiveThreshold = Math.min(
            this.#params.fastImageStripThreshold,
            budgetImageCap,
          );
        }
        if (
          effectiveThreshold !== undefined &&
          stats.attachedImages > effectiveThreshold
        ) {
          const effectiveKeepTurns = Math.min(
            this.#params.fastImageKeepTurns,
            Math.max(1, Math.floor(effectiveThreshold / 2)),
          );
          this.#ledger.pruneOldImages(effectiveThreshold, effectiveKeepTurns);
        }
      }
      if (this.#ledger.evictIfNeeded()) {
        this.#metrics?.increment("evictions");
      }
    };

    // A local proposal needs no model request. Commit its user turn only
    // once we know the proposal was not refused before dispatch.
    let requestMessages: ChatMessage[];
    if (input.localCommand) {
      requestMessages = [];
    } else if (input.ephemeral) {
      const extraTokens =
        estimateLiveTextTokens(userText) +
        images.length * this.#params.imageTokenEstimate;
      if (this.#ledger.evictIfNeeded(extraTokens)) {
        this.#metrics?.increment("evictions");
      }
      requestMessages = this.#ledger.messagesWithEphemeralUser(
        userText,
        images,
        handle.kind,
      );
    } else {
      commitUserTurn();
      requestMessages = this.#ledger.messages();
    }

    let parser = this.#parserFactory();
    const queue: LiveCommand[] = [];
    let streamFinished = false;
    let wakeWorker: (() => void) | undefined;
    const streamFinishedWaiters: Array<() => void> = [];
    let abortStreamForTerminalCommand: (() => void) | undefined;
    let scheduleTerminalStreamAbort: (() => void) | undefined;

    const rawChunks: string[] = [];
    const results: LiveActionResult[] = [];
    const executedInfos: ExecutedLineInfo[] = [];
    const executedLinesForInterrupt: string[] = [];
    let deferredCount = 0;
    let waitCount = 0;
    let noopCount = 0;
    let parseErrorCount = 0;
    const parseErrorSamples: string[] = [];
    let sawDone = false;
    let doneSummary: string | undefined;
    let targetChangedAborted = false;
    let targetChangedFrame: LiveFrame | undefined;
    let roiVetoed: FastStepOutcome["roiVetoed"];
    let sawEscalate = false;
    let escalateReason: string | undefined;
    let fatalErrorReason: string | undefined;
    let lastPointerLanding: readonly [number, number] | undefined;
    let lastDragStart: readonly [number, number] | undefined;
    let stopStepCommands = false;
    let roiZoomUsedInStep = false;
    let roiZoomMs = 0;
    let executingGuiAction = false;
    let stage2BudgetExceeded = false;

    const MOTION_OR_DRAG_VERBS = new Set([
      "drag",
      "stroke",
      "circle",
      "ellipse",
      "mouse_down",
      "mouse_up",
      "hold_key",
      "key_down",
      "key_up",
    ]);

    const resolveStreamFinishedWaiters = (): void => {
      for (const notify of streamFinishedWaiters.splice(
        0,
        streamFinishedWaiters.length,
      )) {
        notify();
      }
    };

    const drainParserErrors = (): void => {
      const errors = parser.drainErrors?.() ?? [];
      for (const error of errors) {
        parseErrorCount += 1;
        if (parseErrorSamples.length < 3) {
          const cleanRaw = error.raw.replace(/[\r\n]+/g, " ").slice(0, 60);
          parseErrorSamples.push(`"${cleanRaw}" (${error.reason})`);
        }
        this.#emit({ type: "parse_error", taskId: handle.taskId, error });
        this.#logger?.warn?.("skydive.live.parse_error", {
          taskId: handle.taskId,
          step,
          raw: error.raw,
          reason: error.reason,
        });
      }
    };

    const enqueue = (cmds: readonly LiveCommand[]): void => {
      drainParserErrors();
      if (cmds.length === 0) return;
      queue.push(...cmds);
      if (wakeWorker) {
        const w = wakeWorker;
        wakeWorker = undefined;
        w();
      }
      if (
        !input.speculative &&
        cmds.some(
          (c) =>
            c.kind === "control" &&
            (c.verb === "done" || c.verb === "escalate"),
        )
      ) {
        scheduleTerminalStreamAbort?.();
      }
    };

    const finishWorkerWait = (): void => {
      if (wakeWorker) {
        const w = wakeWorker;
        wakeWorker = undefined;
        w();
      }
    };
    const onSignalAbort = (): void => {
      resolveStreamFinishedWaiters();
      finishWorkerWait();
    };
    signal.addEventListener("abort", onSignalAbort, { once: true });

    const recordUnsent = (result: LiveActionResult) => {
      this.#executor.discardLocalCommand?.(result.command);
      results.push(result);
      this.#emit({ type: "command.result", taskId: handle.taskId, result });
    };

    // Concurrent FIFO command worker (§9.3.2 & §9.3.3).
    const workerPromise = (async (): Promise<void> => {
      while (!signal.aborted && !stopStepCommands) {
        const cmd = queue.shift();
        if (!cmd) {
          if (streamFinished) break;
          await new Promise<void>((resolve) => {
            wakeWorker = resolve;
          });
          continue;
        }

        if (!input.speculative && this.#softPaused && !signal.aborted) {
          await this.#waitForSoftPauseResume(signal);
        }
        if (signal.aborted || stopStepCommands) break;

        if (input.speculative && !isLiveSpeculativeSafe(cmd)) {
          const isLeftClick =
            cmd.kind === "gui" &&
            cmd.verb === "click" &&
            (cmd.args.button === undefined || cmd.args.button === "left");
          const allowSpeculativeClick =
            isLeftClick &&
            this.#params.speculativeClickPolicy === "safe_click" &&
            this.#assessSpeculativeClick !== undefined &&
            this.#assessSpeculativeClick(cmd, input.executionFrame);
          if (!allowSpeculativeClick) {
            if (
              isLeftClick &&
              this.#assessSpeculativeClick !== undefined &&
              typeof cmd.args.x === "number" &&
              typeof cmd.args.y === "number"
            ) {
              const hoverCmd = parseLiveCommand(
                `move ${String(Math.round(cmd.args.x))} ${String(Math.round(cmd.args.y))}`,
              );
              if (hoverCmd && !signal.aborted) {
                const hoverRes = await this.#executor.execute(
                  hoverCmd,
                  input.executionFrame,
                  signal,
                );
                if (!hoverRes.preempted) {
                  this.#recordActionFinished(hoverRes.finishedAt);
                }
              }
            }
            deferredCount += 1;
            executedInfos.push({
              raw: cmd.raw,
              ok: true,
              at: this.#clock(),
              skipped: "deferred_until_final_speech",
            });
            this.#emit({
              type: "command.deferred",
              taskId: handle.taskId,
              command: cmd,
              reason: "deferred_until_final_speech",
            });
            continue;
          }
        }

        if (cmd.kind === "control") {
          switch (cmd.verb) {
            case "noop":
              noopCount += 1;
              break;
            case "done":
              sawDone = true;
              if (typeof cmd.args.summary === "string") {
                doneSummary = cmd.args.summary;
              }
              stopStepCommands = true;
              scheduleTerminalStreamAbort?.();
              this.#emit({
                type: "command.dispatched",
                taskId: handle.taskId,
                command: cmd,
                step,
              });
              break;
            case "escalate":
              sawEscalate = true;
              if (typeof cmd.args.reason === "string") {
                escalateReason = cmd.args.reason;
              }
              stopStepCommands = true;
              scheduleTerminalStreamAbort?.();
              break;
            case "wait": {
              const reqMs =
                typeof cmd.args.ms === "number"
                  ? cmd.args.ms
                  : typeof cmd.args.requestedMs === "number"
                    ? cmd.args.requestedMs
                    : this.#params.waitMinMs;
              const waitStart = this.#clock();
              input.onFirstAction(waitStart);
              this.#emit({
                type: "command.dispatched",
                taskId: handle.taskId,
                command: cmd,
                step,
              });
              const isOverlayPacing =
                results.some((r) => r.command.kind === "overlay") &&
                results.every(
                  (r) =>
                    r.command.kind === "overlay" || r.command.kind === "reply",
                );
              await this.#executeInterruptibleWait(
                reqMs,
                input.taskStartedAt,
                signal,
                queue.length > 0 || isOverlayPacing,
                input.consecutiveWaitSteps ?? 0,
              );
              const waitEnd = this.#clock();
              if (!signal.aborted) {
                waitCount += 1;
                executedLinesForInterrupt.push(cmd.raw);
                const observedWaitMs = Math.round(waitEnd - waitStart);
                executedInfos.push({
                  raw:
                    reqMs > this.#params.waitMaxMs
                      ? `${cmd.raw} (clamped ${String(this.#params.waitMaxMs)}ms, observed ${String(observedWaitMs)}ms)`
                      : observedWaitMs > this.#params.waitMaxMs
                        ? `${cmd.raw} (event-extended, observed ${String(observedWaitMs)}ms)`
                        : cmd.raw,
                  ok: true,
                  at: waitEnd,
                });
                const waitResult: LiveActionResult = {
                  command: cmd,
                  ok: true,
                  startedAt: waitStart,
                  finishedAt: waitEnd,
                };
                this.#history.recordActionResult(step, waitResult);
                this.#emit({
                  type: "command.result",
                  taskId: handle.taskId,
                  result: waitResult,
                });
              }
              break;
            }
          }
          continue;
        }

        if (
          cmd.verb === "type" &&
          typeof cmd.args.text === "string" &&
          handle.uncertainText?.has(cmd.args.text)
        ) {
          fatalErrorReason = "type_effect_unknown";
          stopStepCommands = true;
          scheduleTerminalStreamAbort?.();
          break;
        }
        let effectiveCmd = promoteBareAnnotationShape(
          cmd,
          this.#getMode(),
          input.executionFrame?.frontmostApp,
          input.targetGoal,
        );
        const isClick = isClickVerb(effectiveCmd.verb);
        const blockedPointer =
          (isClick ||
            effectiveCmd.verb === "mouse_down" ||
            effectiveCmd.verb === "drag" ||
            effectiveCmd.verb === "stroke") &&
          input.targetGoal &&
          goalRequirement(input.targetGoal) === "read_only";
        const repeatClick =
          isClick &&
          input.singleClickOnly &&
          (input.clickAlreadyIssued ||
            results.some(
              (r) => r.ok && !r.notDispatched && isClickVerb(r.command.verb),
            ));
        const unverified =
          input.verificationOnly && isLiveGuiCommand(effectiveCmd);
        if (blockedPointer || repeatClick || unverified) {
          sawEscalate = true;
          escalateReason = unverified
            ? "click_effect_unknown"
            : repeatClick
              ? "click_already_dispatched"
              : "read_only_request";
          stopStepCommands = true;
          scheduleTerminalStreamAbort?.();
          break;
        }
        const executorHasHeldInput =
          (this.#executor as { hasHeldInput?: boolean }).hasHeldInput === true;
        const hasMotionContext =
          input.attachFrames.length > 1 ||
          this.#liveFrames.length > 0 ||
          executorHasHeldInput ||
          results.some(
            (r) =>
              isLiveGuiCommand(r.command) ||
              MOTION_OR_DRAG_VERBS.has(r.command.verb),
          ) ||
          queue.some(
            (c) => c.kind === "gui" || MOTION_OR_DRAG_VERBS.has(c.verb),
          );
        const axHit = this.#hasHighConfidenceAxHit(
          effectiveCmd,
          input.executionFrame,
          input.targetGoal,
        );
        if (
          !input.skipAuto4KRoiZoom &&
          !roiZoomUsedInStep &&
          shouldTriggerConditional4KRoiZoom({
            command: cmd,
            frame: input.executionFrame,
            hasHighConfidenceAxHit: axHit,
            isMotionTurn: hasMotionContext,
            isTaskKind: handle.kind === "task",
            isSpeculative: input.speculative,
            hasQueuedGuiFollowup: queue.some((c) => c.kind === "gui"),
            hasPriorTaskActions: input.hasPriorTaskActions === true,
            hasActivePlan: input.hasActivePlan === true,
            ...(input.targetGoal !== undefined
              ? { targetGoal: input.targetGoal }
              : {}),
          })
        ) {
          if (!streamFinished && !signal.aborted) {
            await new Promise<void>((resolve) => {
              streamFinishedWaiters.push(resolve);
            });
          }
          if (
            !signal.aborted &&
            !stopStepCommands &&
            !queue.some((c) => c.kind === "gui") &&
            results.length === 0 &&
            this.#liveFrames.length === 0
          ) {
            roiZoomUsedInStep = true;
            const roiStart = this.#clock();
            const roiRefinement = await this.#maybeRefine4KRoiCommand(
              cmd,
              input.executionFrame!,
              input.targetGoal,
              signal,
            );
            roiZoomMs += Math.max(0, this.#clock() - roiStart);
            stage2BudgetExceeded ||= roiRefinement.budgetExceeded;
            if (!roiRefinement.command || stage2BudgetExceeded) {
              sawEscalate = true;
              escalateReason = roiRefinement.issue ?? "roi_unverified";
              if (roiRefinement.vetoedReason && !stage2BudgetExceeded) {
                const drag = cmd.verb === "drag";
                roiVetoed = {
                  x: Number(drag ? cmd.args.x1 : cmd.args.x),
                  y: Number(drag ? cmd.args.y1 : cmd.args.y),
                };
                executedInfos.push({
                  raw: cmd.raw,
                  ok: false,
                  error: "stage2_roi_veto:" + roiRefinement.vetoedReason,
                  at: this.#clock(),
                });
                this.#logger?.info("skydive.live.roi_veto", {
                  taskId: handle.taskId,
                  step,
                  coarse: [roiVetoed.x, roiVetoed.y],
                  reason: roiRefinement.vetoedReason,
                });
              }
              stopStepCommands = true;
              scheduleTerminalStreamAbort?.();
              break;
            }
            effectiveCmd = roiRefinement.command;
          }
        }
        if (signal.aborted || stopStepCommands) break;

        if (
          handle.kind === "task" &&
          !input.speculative &&
          (effectiveCmd.verb === "click" ||
            effectiveCmd.verb === "double_click") &&
          input.executionFrame !== undefined &&
          typeof effectiveCmd.args.x === "number" &&
          typeof effectiveCmd.args.y === "number" &&
          (input.targetAbortState?.count ?? 0) < 2
        ) {
          let latestLive = this.#frames.latest();
          if (
            // A bound AX press must keep its original frame and table until
            // dispatch. A coordinate probe would itself retire that binding.
            !effectiveCmd.exactControl &&
            (!latestLive || latestLive.seq <= input.executionFrame.seq) &&
            this.#clock() - input.executionFrame.ts >= 150 &&
            this.#frames.captureForPreflight &&
            !signal.aborted
          ) {
            try {
              const refreshed = await this.#frames.captureForPreflight({
                signal,
                timeoutMs: 120,
              });
              if (refreshed && refreshed.seq > input.executionFrame.seq) {
                latestLive = refreshed;
              }
            } catch {
              // Ignore preflight capture error and proceed with latest cached frame.
            }
          }
          if (
            !signal.aborted &&
            latestLive &&
            latestLive.seq > input.executionFrame.seq &&
            !input.abortedTargetSeqs?.has(latestLive.seq)
          ) {
            const swap = detectTargetPatchSwap(
              input.executionFrame,
              latestLive,
              {
                x: effectiveCmd.args.x,
                y: effectiveCmd.args.y,
              },
              this.#getCoordinateSpace(),
            );
            if (swap.swapped) {
              input.abortedTargetSeqs?.add(latestLive.seq);
              if (input.targetAbortState) {
                input.targetAbortState.count += 1;
              }
              targetChangedAborted = true;
              targetChangedFrame = latestLive;
              stopStepCommands = true;
              const abortAt = this.#clock();
              const abortResult: LiveActionResult = {
                command: effectiveCmd,
                ok: false,
                error: "target_changed_since_observation",
                startedAt: abortAt,
                finishedAt: abortAt,
              };
              executedInfos.push({
                raw: effectiveCmd.raw,
                ok: false,
                error: "target_changed_since_observation",
                at: abortAt,
              });
              this.#history.recordActionResult(step, abortResult);
              this.#emit({
                type: "command.result",
                taskId: handle.taskId,
                result: abortResult,
              });
              this.#logger?.warn?.("skydive.live.preflight_target_swap", {
                taskId: handle.taskId,
                step,
                raw: effectiveCmd.raw,
                observedSeq: input.executionFrame.seq,
                liveSeq: latestLive.seq,
                rgbDist: Math.round(swap.rgbDist),
                chromaL1Delta: Math.round(swap.chromaL1Delta),
                changedRatio: Number(swap.changedRatio.toFixed(3)),
              });
              break;
            }
          }
        }

        // A correction can arrive during a crop or a preflight capture.
        if (
          input.targetGoal &&
          isClick &&
          (signal.aborted ||
            this.#softPaused ||
            this.#goalAmendments.length !== revision)
        ) {
          stopStepCommands = true;
          scheduleTerminalStreamAbort?.();
          break;
        }
        const dispatchAt = this.#clock();
        if (!input.localCommand) input.onFirstAction(dispatchAt);
        this.#emit({
          type: "command.dispatched",
          taskId: handle.taskId,
          command: effectiveCmd,
          step,
        });

        // Dispatch observers can synchronously stop or amend a task.
        if (
          input.localCommand &&
          (signal.aborted ||
            this.#softPaused ||
            this.#hasPendingLiveSpeech ||
            this.#goalAmendments.length ||
            !input.executionFrame ||
            (cmd.exactControl &&
              this.#clock() - input.executionFrame.ts >=
                this.#params.finalVoiceFrameReuseMs))
        ) {
          recordUnsent({
            command: effectiveCmd,
            ok: false,
            preempted: true,
            notDispatched: true,
            error: "preempted:control_context_changed",
            startedAt: dispatchAt,
            finishedAt: this.#clock(),
          });
          break;
        }

        const isGuiCmd = isLiveGuiCommand(effectiveCmd);
        if (isGuiCmd) {
          executingGuiAction = true;
          if (
            streamFinished &&
            queue.length === 0 &&
            !signal.aborted &&
            this.streamsVision
          ) {
            (this.#model as ExtendedLiveModel).prepareActionVision?.(
              this.#sessionId,
              { promoteOrdinary: false },
            );
          }
        }
        let res: LiveActionResult;
        try {
          const actionId = isGuiCmd
            ? this.#observations?.beginAction?.(
                input.executionFrame,
                modelInputId,
              )
            : undefined;
          res = await this.#executor.execute(
            effectiveCmd,
            input.executionFrame,
            signal,
          );
          if (isGuiCmd) this.#observations?.finishAction?.(actionId, res);
        } finally {
          if (isGuiCmd) executingGuiAction = false;
        }
        if (input.localCommand && res.notDispatched) {
          recordUnsent(res);
          break;
        }
        if (input.localCommand) input.onFirstAction(dispatchAt);
        if (!res.preempted) {
          this.#recordActionFinished(res.finishedAt);
        }

        if (
          res.ok &&
          !res.preempted &&
          !signal.aborted &&
          this.streamsVision &&
          isGuiCmd &&
          !res.settledFrameSeq &&
          queue.length === 0
        ) {
          (this.#model as ExtendedLiveModel).prepareActionVision?.(
            this.#sessionId,
            { promoteOrdinary: true },
          );
        }

        const rawInferred = res.landing
          ? undefined
          : inferCommandTargetPoint(effectiveCmd);
        const targetPoint: readonly [number, number] | undefined =
          res.landing ??
          (rawInferred &&
          this.#getCoordinateSpace() === "norm1000" &&
          input.executionFrame !== undefined &&
          input.executionFrame.width > 0 &&
          input.executionFrame.height > 0
            ? [
                Math.round(
                  (rawInferred[0] / 1000) * input.executionFrame.width,
                ),
                Math.round(
                  (rawInferred[1] / 1000) * input.executionFrame.height,
                ),
              ]
            : rawInferred);
        if (res.ok && targetPoint && isLiveGuiCommand(effectiveCmd)) {
          lastPointerLanding = targetPoint;
        }
        if (res.ok && effectiveCmd.verb === "drag") {
          const rawX1 = Number(effectiveCmd.args.x1);
          const rawY1 = Number(effectiveCmd.args.y1);
          if (Number.isFinite(rawX1) && Number.isFinite(rawY1)) {
            lastDragStart =
              this.#getCoordinateSpace() === "norm1000" &&
              input.executionFrame !== undefined &&
              input.executionFrame.width > 0 &&
              input.executionFrame.height > 0
                ? [
                    Math.round((rawX1 / 1000) * input.executionFrame.width),
                    Math.round((rawY1 / 1000) * input.executionFrame.height),
                  ]
                : [Math.round(rawX1), Math.round(rawY1)];
          }
        } else if (isLiveGuiCommand(effectiveCmd)) {
          lastDragStart = undefined;
        }

        executedLinesForInterrupt.push(effectiveCmd.raw);
        executedInfos.push({
          raw: effectiveCmd.raw,
          ok: res.ok,
          ...(res.error !== undefined ? { error: res.error } : {}),
          at: res.finishedAt,
        });
        results.push(res);
        this.#history.recordActionResult(step, res);
        this.#emit({
          type: "command.result",
          taskId: handle.taskId,
          result: res,
        });

        if (!res.ok) {
          // The executor has exhausted any safe, bounded epoch retry.
          // Replanning cannot acquire ownership. Drop the rest of this batch.
          const fatal =
            !input.localCommand &&
            (res.error === "lease_preempted" ||
              res.error === "stale_lease_epoch")
              ? res.error
              : classifyFatalPermissionError(res.error);
          if (isClickVerb(res.command.verb) && hasUnknownEffect(res)) {
            // It may already have landed. Only allow read-only verification.
            stopStepCommands = true;
            scheduleTerminalStreamAbort?.();
          } else if (isUncertainTyping(res)) {
            if (typeof effectiveCmd.args.text === "string") {
              (handle.uncertainText ??= new Set()).add(effectiveCmd.args.text);
            }
            // Do not drain queued commands such as Enter on an unverified field.
            stopStepCommands = true;
            scheduleTerminalStreamAbort?.();
          } else if (fatal !== undefined) {
            fatalErrorReason = fatal;
            stopStepCommands = true;
            scheduleTerminalStreamAbort?.();
          } else if (res.error === "user_input_superseded_frame") {
            // User clicked/typed in an external window after the planning frame was
            // captured: halt remaining commands in this stale batch (e.g. trailing
            // `press Return`) so the next step replans on a fresh screenshot [WHI-2025].
            stopStepCommands = true;
            scheduleTerminalStreamAbort?.();
          } else if (
            isStaleContextError(res.error) &&
            input.executionFrame === undefined &&
            this.#frames.latest() === undefined &&
            this.#liveFrames.length === 0
          ) {
            stopStepCommands = true;
          }
        }
      }
    })();

    let streamError: unknown;
    let abortedMidStream = false;
    let stepCallMetrics: LiveModelCallMetrics | undefined;
    let stepStreamHandle: LiveModelStreamHandle | undefined;
    let firstVisibleDeltaTtftMs: number | undefined;
    let sentLedgerEstimate = 0;
    let sentLedgerEpoch = -1;
    const stepCallStartedAt = this.#clock();

    const streamAttempts = input.localCommand ? 0 : 2;
    if (input.localCommand) {
      rawChunks.push(input.localCommand.raw);
      enqueue([input.localCommand]);
    } else {
      this.#metrics?.increment("dualGearTurns");
    }

    for (
      let overflowAttempt = 0;
      overflowAttempt < streamAttempts;
      overflowAttempt += 1
    ) {
      const stepStreamAc = new AbortController();
      const onParentSignalAbort = (): void => {
        stepStreamAc.abort(signal.reason);
      };
      if (signal.aborted) {
        stepStreamAc.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onParentSignalAbort, { once: true });
      }
      let earlyStopStream = false;
      let sawTerminalInStream = false;
      let terminalAbortTimer: ReturnType<typeof setTimeout> | undefined;
      let didInlineOverflowCompact = false;
      let activeIterator: AsyncIterator<string> | undefined;
      streamError = undefined;
      abortedMidStream = false;
      stepCallMetrics = undefined;
      stepStreamHandle = undefined;
      firstVisibleDeltaTtftMs = undefined;
      const clearTerminalAbortTimer = (): void => {
        if (terminalAbortTimer !== undefined) {
          clearTimeout(terminalAbortTimer);
          terminalAbortTimer = undefined;
        }
      };
      abortStreamForTerminalCommand = (): void => {
        clearTerminalAbortTimer();
        if (earlyStopStream) return;
        earlyStopStream = true;
        if (!stepStreamAc.signal.aborted) {
          stepStreamAc.abort(new Error("step_terminal_command"));
        }
        void activeIterator?.return?.().catch(() => {});
      };
      scheduleTerminalStreamAbort = (): void => {
        if (earlyStopStream || sawTerminalInStream) return;
        sawTerminalInStream = true;
        // 200ms grace window so healthy WAN/cloud `[DONE]` + final `usage` + server KV commit
        // complete cleanly, while runaway trailing non-whitespace tokens still cut immediately at 0ms.
        terminalAbortTimer = setTimeout(() => {
          terminalAbortTimer = undefined;
          abortStreamForTerminalCommand?.();
        }, 200);
        terminalAbortTimer.unref?.();
      };

      try {
        if (!input.ephemeral) {
          sentLedgerEstimate = this.#ledger.estimateTokens();
          sentLedgerEpoch = this.#ledger.prefixEpoch;
        }
        modelInputId = this.#observations?.recordModelInput?.(
          // A local command or a crop does not establish a full-screen input.
          input.executionFrame &&
            (safeFrames.at(-1) === input.executionFrame ||
              (!input.attachFrames.length &&
                this.#lastCommittedImageSeq() === input.executionFrame.seq))
            ? input.executionFrame
            : undefined,
          "fast",
          this.#lastActionFinishedAt,
        );
        const iterable = (this.#model as ExtendedLiveModel).streamFast(
          requestMessages,
          stepStreamAc.signal,
          {
            priority: this.#priority,
            sessionId: this.#sessionId,
            onContextOverflow: (info) => {
              if (
                (info.sessionId !== undefined &&
                  info.sessionId !== this.#sessionId) ||
                overflowAttempt !== 0 ||
                didInlineOverflowCompact ||
                results.length > 0 ||
                waitCount > 0 ||
                !this.#ledger.compactForContextOverflow()
              ) {
                return undefined;
              }
              didInlineOverflowCompact = true;
              if (!input.ephemeral) {
                sentLedgerEstimate = this.#ledger.estimateTokens();
                sentLedgerEpoch = this.#ledger.prefixEpoch;
              }
              this.#metrics?.increment("evictions");
              return this.#ledger.currentRequestMessages();
            },
            onMetrics: (m) => {
              stepCallMetrics = m;
              this.#lastCallMetrics = m;
            },
          },
        );
        if (
          typeof iterable === "object" &&
          "metrics" in iterable &&
          "done" in iterable
        ) {
          stepStreamHandle = iterable;
        }
        const iterator = iterable[Symbol.asyncIterator]();
        activeIterator = iterator;
        try {
          while (true) {
            const next = await nextChunkOrAbort(iterator, stepStreamAc.signal);
            if (next === "aborted") {
              if (!earlyStopStream) {
                abortedMidStream = true;
              }
              break;
            }
            if (next.done) break;
            const delta = next.value;
            if (delta) {
              if (sawTerminalInStream && delta.trim().length > 0) {
                abortStreamForTerminalCommand?.();
                break;
              }
              if (
                firstVisibleDeltaTtftMs === undefined &&
                delta.trim().length > 0
              ) {
                firstVisibleDeltaTtftMs = Math.max(
                  0,
                  Math.round(this.#clock() - stepCallStartedAt),
                );
              }
              rawChunks.push(delta);
              enqueue(parser.feed(delta));
            }
          }
        } finally {
          clearTerminalAbortTimer();
          if (
            signal.aborted ||
            earlyStopStream ||
            stepStreamAc.signal.aborted
          ) {
            const settlePromises: Array<Promise<unknown>> = [];
            if (iterator.return) {
              settlePromises.push(iterator.return().catch(() => undefined));
            }
            if (stepStreamHandle?.done) {
              settlePromises.push(stepStreamHandle.done.catch(() => undefined));
            }
            if (settlePromises.length > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                Promise.allSettled(settlePromises),
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 25);
                  timer.unref?.();
                }),
              ]);
              if (timer !== undefined) clearTimeout(timer);
            }
          }
        }
      } catch (err) {
        if (earlyStopStream && !signal.aborted) {
          // Expected early abort immediately after `done` / `escalate`.
        } else if (signal.aborted) {
          abortedMidStream = true;
        } else if (
          err instanceof ContextOverflowError &&
          !didInlineOverflowCompact &&
          overflowAttempt === 0 &&
          results.length === 0 &&
          waitCount === 0 &&
          this.#ledger.compactForContextOverflow()
        ) {
          this.#metrics?.increment("evictions");
          requestMessages = this.#ledger.currentRequestMessages();
          parser = this.#parserFactory();
          queue.length = 0;
          rawChunks.length = 0;
          noopCount = 0;
          parseErrorCount = 0;
          parseErrorSamples.length = 0;
          deferredCount = 0;
          continue;
        } else {
          streamError = err;
        }
      } finally {
        clearTerminalAbortTimer();
        signal.removeEventListener("abort", onParentSignalAbort);
        abortStreamForTerminalCommand = undefined;
        scheduleTerminalStreamAbort = undefined;
        activeIterator = undefined;
      }
      break;
    }

    if (!abortedMidStream && streamError === undefined && !signal.aborted) {
      enqueue(parser.flush());
    } else {
      drainParserErrors();
    }

    const resolvedCallMetrics =
      stepCallMetrics ?? stepStreamHandle?.metrics ?? undefined;
    const effectiveTtftMs =
      resolvedCallMetrics?.ttftMs ??
      firstVisibleDeltaTtftMs ??
      (!input.localCommand && stepStreamHandle === undefined
        ? this.#model.lastTtftMs
        : undefined);
    const effectiveUsage =
      resolvedCallMetrics?.usage ??
      (!input.localCommand && stepStreamHandle === undefined
        ? this.#model.lastUsage
        : undefined);
    const normalizedCallMetrics: LiveModelCallMetrics | undefined =
      resolvedCallMetrics
        ? {
            ...resolvedCallMetrics,
            ...(effectiveTtftMs !== undefined
              ? { ttftMs: effectiveTtftMs }
              : {}),
          }
        : firstVisibleDeltaTtftMs !== undefined || effectiveUsage !== undefined
          ? {
              ...(effectiveTtftMs !== undefined
                ? { ttftMs: effectiveTtftMs }
                : {}),
              ...(effectiveUsage ? { usage: effectiveUsage } : {}),
              elapsedMs: Math.max(
                0,
                Math.round(this.#clock() - stepCallStartedAt),
              ),
              priority: this.#priority,
              sessionId: this.#sessionId,
            }
          : undefined;
    if (normalizedCallMetrics) {
      this.#lastCallMetrics = normalizedCallMetrics;
    }
    const ttftMs = effectiveTtftMs;
    const usage = effectiveUsage;
    const modelDecodeMs =
      normalizedCallMetrics !== undefined && ttftMs !== undefined
        ? Math.max(0, normalizedCallMetrics.elapsedMs - ttftMs)
        : undefined;
    streamFinished = true;
    if (
      executingGuiAction &&
      queue.length === 0 &&
      !signal.aborted &&
      this.streamsVision
    ) {
      (this.#model as ExtendedLiveModel).prepareActionVision?.(
        this.#sessionId,
        { promoteOrdinary: false },
      );
    }
    resolveStreamFinishedWaiters();
    finishWorkerWait();

    try {
      await workerPromise;
    } catch (err) {
      if (!signal.aborted && streamError === undefined) {
        streamError = err;
      }
    } finally {
      signal.removeEventListener("abort", onSignalAbort);
    }

    if (ttftMs !== undefined) {
      this.#metrics?.recordTtft?.(ttftMs);
    }
    if (!input.localCommand) {
      this.#ledger.recordUsage(usage);
      if (!input.ephemeral && usage) {
        this.#ledger.recordPromptCalibration(
          sentLedgerEstimate,
          sentLedgerEpoch,
          usage.promptTokens,
        );
      }
    }
    let budgetExceeded = stage2BudgetExceeded;
    if (usage) {
      this.#metrics?.recordUsage?.(usage);
      const uncachedTokens =
        Math.max(
          0,
          Math.floor(usage.promptTokens || 0) -
            Math.floor(usage.cachedTokens ?? 0),
        ) + Math.max(0, Math.floor(usage.completionTokens || 0));
      const budgetStatus = this.#tokenBudgetGuard.recordTokens(uncachedTokens);
      if (!budgetStatus.allowed) {
        budgetExceeded = true;
      }
    }

    const executedGui = results.filter(
      (r) => !r.preempted && isLiveGuiCommand(r.command),
    );
    const actionExecMs =
      executedGui.length > 0
        ? executedGui.reduce(
            (acc, r) => acc + Math.max(0, r.finishedAt - r.startedAt),
            0,
          )
        : undefined;

    const interrupted =
      abortedMidStream || signal.aborted || streamError !== undefined;

    if (input.localCommand && results[0]?.notDispatched) {
      // Do not append a fabricated assistant action or emit a Fast step.
      return {
        interrupted,
        results,
        executedInfos,
        deferredCount,
        waitCount,
        noopCount,
        parseErrorCount,
        sawDone,
        sawEscalate,
      };
    }
    if (input.localCommand) commitUserTurn();

    if (interrupted) {
      // Lossless interrupt commit (§9.3.4).
      if (input.ephemeral) {
        if (executedLinesForInterrupt.length > 0) {
          this.#ledger.commitEphemeral();
          if (safeFrames.length > 0) {
            this.#lastCommittedFrame = safeFrames[safeFrames.length - 1];
          }
          const commitText = interruptedCommit(executedLinesForInterrupt);
          this.#ledger.appendAssistant(commitText, {
            ts: this.#clock(),
            tag: "interrupted",
          });
          this.#history.recordAssistantReply(commitText, this.#clock());
        } else {
          this.#ledger.discardEphemeral();
        }
      } else {
        const commitText = interruptedCommit(executedLinesForInterrupt);
        this.#ledger.appendAssistant(commitText, {
          ts: this.#clock(),
          tag: "interrupted",
        });
        this.#history.recordAssistantReply(commitText, this.#clock());
      }

      return {
        interrupted: true,
        ...(streamError !== undefined ? { error: streamError } : {}),
        ...(fatalErrorReason !== undefined ? { fatalErrorReason } : {}),
        results,
        executedInfos,
        deferredCount,
        waitCount,
        noopCount,
        parseErrorCount,
        ...(parseErrorSamples.length > 0 ? { parseErrorSamples } : {}),
        sawDone,
        ...(doneSummary !== undefined ? { doneSummary } : {}),
        ...(targetChangedAborted ? { targetChangedAborted: true } : {}),
        ...(targetChangedFrame !== undefined ? { targetChangedFrame } : {}),
        sawEscalate,
        ...(escalateReason !== undefined ? { escalateReason } : {}),
        ...(lastPointerLanding !== undefined ? { lastPointerLanding } : {}),
        ...(lastDragStart !== undefined ? { lastDragStart } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(streamFinished && !abortedMidStream && modelDecodeMs !== undefined
          ? { modelDecodeMs }
          : {}),
        ...(roiZoomUsedInStep ? { roiZoomUsed: true, roiZoomMs } : {}),
        ...(actionExecMs !== undefined ? { actionExecMs } : {}),
      };
    }

    const executedRealAction = results.length > 0;
    if (input.ephemeral && !executedRealAction) {
      this.#ledger.discardEphemeral();
    } else {
      if (input.ephemeral) {
        this.#ledger.commitEphemeral();
        if (safeFrames.length > 0) {
          this.#lastCommittedFrame = safeFrames[safeFrames.length - 1];
        }
      }
      const assistantText = rawChunks.join("").trim() || "noop";
      this.#ledger.appendAssistant(assistantText, {
        ts: this.#clock(),
        tag: "reflex_step",
      });
      this.#history.recordAssistantReply(assistantText, this.#clock());
    }

    const actionCount = results.length + waitCount;
    this.#emit({
      type: "fast_step",
      taskId: handle.taskId,
      step,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      actions: actionCount,
      ...(usage !== undefined ? { usage } : {}),
    });
    this.#logger?.info("skydive.live.fast_step", {
      taskId: handle.taskId,
      step,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      actions: actionCount,
      ...(usage !== undefined ? { usage } : {}),
    });

    const stepWallMs = Math.round(this.#clock() - stepCallStartedAt);
    if (
      !input.localCommand &&
      !input.ephemeral &&
      Number.isFinite(stepWallMs) &&
      stepWallMs > 0
    ) {
      this.#lastFastStepMs = Math.max(
        250,
        Math.min(
          1200,
          Math.round(this.#lastFastStepMs * 0.6 + stepWallMs * 0.4),
        ),
      );
    }

    return {
      interrupted: false,
      ...(fatalErrorReason !== undefined ? { fatalErrorReason } : {}),
      ...(budgetExceeded ? { budgetExceeded: true } : {}),
      results,
      executedInfos,
      deferredCount,
      waitCount,
      noopCount,
      parseErrorCount,
      ...(parseErrorSamples.length > 0 ? { parseErrorSamples } : {}),
      sawDone,
      ...(doneSummary !== undefined ? { doneSummary } : {}),
      ...(targetChangedAborted ? { targetChangedAborted: true } : {}),
      ...(targetChangedFrame !== undefined ? { targetChangedFrame } : {}),
      ...(roiVetoed !== undefined ? { roiVetoed } : {}),
      sawEscalate,
      ...(escalateReason !== undefined ? { escalateReason } : {}),
      ...(lastPointerLanding !== undefined ? { lastPointerLanding } : {}),
      ...(lastDragStart !== undefined ? { lastDragStart } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(modelDecodeMs !== undefined ? { modelDecodeMs } : {}),
      ...(roiZoomUsedInStep ? { roiZoomUsed: true, roiZoomMs } : {}),
      ...(actionExecMs !== undefined ? { actionExecMs } : {}),
    };
  }

  #hasHighConfidenceAxHit(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    targetGoal?: string,
  ): boolean {
    if (this.#customHasHighConfidenceAxHit) {
      return this.#customHasHighConfidenceAxHit(cmd, frame, targetGoal);
    }
    const candidate = this.#executor as {
      hasHighConfidenceAxHit?: (
        cmd: LiveCommand,
        frame: LiveFrame | undefined,
        targetGoal?: string,
      ) => boolean;
    };
    if (typeof candidate.hasHighConfidenceAxHit === "function") {
      return candidate.hasHighConfidenceAxHit(cmd, frame, targetGoal);
    }
    return false;
  }

  async #runSingleRoiCropPass(input: {
    readonly cmd: LiveCommand;
    readonly frame: LiveFrame;
    readonly centerX: number;
    readonly centerY: number;
    readonly cropSize: number;
    readonly objective: string;
    readonly coordSpace: ResolvedCoordinateSpace;
    readonly signal: AbortSignal;
    readonly maxDivergenceNorm?: number;
    readonly rectOverride?: readonly [number, number, number, number];
    readonly maxImageEdge?: number;
    readonly systemPromptFactory?: (coordSpec: string) => string;
    readonly allowDragStart?: boolean;
    readonly precropped?: {
      readonly actualRect: RoiRect;
      readonly jpeg: Uint8Array;
      readonly width: number;
      readonly height: number;
    };
  }): Promise<{
    readonly consistency: RoiConsistencyResult;
    readonly budgetExceeded: boolean;
    readonly cropFound: boolean;
    readonly explicitNoop: boolean;
  }> {
    const {
      cmd,
      frame,
      centerX,
      centerY,
      cropSize,
      objective,
      coordSpace,
      signal,
    } = input;
    const noopResult = (
      reason: RoiConsistencyResult["reason"],
      cropFound: boolean,
      budgetExceeded: boolean,
    ) => ({
      consistency: {
        accepted: false,
        reason,
        x: centerX,
        y: centerY,
        centerConsistencyNorm: Number.POSITIVE_INFINITY,
        centerConsistencyPx: Number.POSITIVE_INFINITY,
      } satisfies RoiConsistencyResult,
      budgetExceeded,
      cropFound,
      explicitNoop: false,
    });

    if (
      !this.#tokenBudgetGuard.checkBudget().allowed ||
      frame.secureInput === true ||
      this.#frames.latest()?.secureInput === true
    ) {
      return noopResult(
        "stage2_refused",
        false,
        !this.#tokenBudgetGuard.checkBudget().allowed,
      );
    }

    const roiRect =
      input.rectOverride ??
      computeRoi512Plan({
        frame,
        coarseX: centerX,
        coarseY: centerY,
        coordinateSpace: coordSpace,
        cropSize,
      }).coordRect;

    let roiJpeg: Uint8Array | undefined;
    let roiW = 0;
    let roiH = 0;
    let actualRect: RoiRect | undefined;
    if (input.precropped) {
      roiJpeg = input.precropped.jpeg;
      roiW = input.precropped.width;
      roiH = input.precropped.height;
      actualRect = input.precropped.actualRect;
    } else if (this.#inspectRoi) {
      try {
        const res = await this.#inspectRoi({
          rect: roiRect,
          coordinateSpace: coordSpace,
          frame,
          signal,
        });
        if (res && res.jpeg.byteLength > 0 && res.width > 0 && res.height > 0) {
          roiJpeg = res.jpeg;
          roiW = res.width;
          roiH = res.height;
          actualRect = res.actualRect;
        }
      } catch {
        roiJpeg = undefined;
      }
    } else {
      const cropped = cropJpegRegion(frame.jpeg, roiRect, coordSpace, {
        quality: 92,
        maxEdge: input.maxImageEdge ?? 2048,
        ...(frame.width > 0 && frame.height > 0
          ? {
              referenceDimensions: {
                width: frame.width,
                height: frame.height,
              },
            }
          : {}),
      });
      if (cropped) {
        roiJpeg = cropped.jpeg;
        roiW = cropped.width;
        roiH = cropped.height;
        actualRect = localRoiRect(cropped, coordSpace, frame);
      }
    }
    if (!roiJpeg || roiW <= 0 || roiH <= 0 || signal.aborted) {
      return noopResult("stage2_refused", false, false);
    }

    if (
      input.maxImageEdge !== undefined &&
      Math.max(roiW, roiH) > input.maxImageEdge
    ) {
      const scaled = downscaleJpegWithDimensions(
        roiJpeg,
        input.maxImageEdge,
        88,
        { width: roiW, height: roiH },
      );
      roiJpeg = scaled.jpeg;
      roiW = scaled.width;
      roiH = scaled.height;
    }

    const b64 = Buffer.from(
      roiJpeg.buffer,
      roiJpeg.byteOffset,
      roiJpeg.byteLength,
    ).toString("base64");
    const coordSpec =
      coordSpace === "norm1000"
        ? "normalized integers 0..1000 relative to this crop (0 0 = top-left, 1000 1000 = bottom-right)"
        : `pixel coordinates 0..${String(roiW)}, 0..${String(roiH)} relative to this crop`;
    // Hint-free Stage-2 prompt: omitting the coarse coordinate prevents VLM
    // anchoring bias and keeps zoom consistency `c = ||p2 - m||_2` uncorrupted.
    const roiMessages: ChatMessage[] = [
      {
        role: "system",
        content: input.systemPromptFactory
          ? input.systemPromptFactory(coordSpec)
          : `You are a precise GUI grounding model. Given a zoomed screenshot crop, locate the exact center of the target UI control described by the user. Coordinates are ${coordSpec}. Output strictly one line: \`${cmd.verb} X Y\` or \`noop\` if the target is NOT visible in this crop. Never repeat the target description.`,
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Locate: ${objective}`,
          },
          {
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${b64}` },
          },
        ],
      },
    ];

    const stage2Ac = new AbortController();
    const onAbort = (): void => stage2Ac.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });

    const prevModelUsage = this.#model.lastUsage;
    let stage2Cmd: LiveCommand | undefined;
    let stage2Raw = "";
    let streamComplete = false;
    let stage2BudgetExceeded = false;
    let stage2CallMetrics: LiveModelCallMetrics | undefined;
    let stage2StreamHandle: LiveModelStreamHandle | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stage2Parser = this.#parserFactory();
      const iterable = (this.#model as ExtendedLiveModel).streamFast(
        roiMessages,
        stage2Ac.signal,
        {
          priority: this.#priority,
          sessionId: this.#sessionId,
          maxTokens: 32,
          temperature: 0,
          auxiliary: true,
          onMetrics: (m) => {
            stage2CallMetrics = m;
          },
        },
      );
      if (
        typeof iterable === "object" &&
        "metrics" in iterable &&
        "done" in iterable
      ) {
        stage2StreamHandle = iterable;
      }
      const iterator = iterable[Symbol.asyncIterator]();
      try {
        while (!stage2Ac.signal.aborted) {
          const next = await nextChunkOrAbort(iterator, stage2Ac.signal);
          if (next === "aborted") break;
          if (next.done) {
            streamComplete = !stage2Ac.signal.aborted;
            break;
          }
          if (next.value) {
            if (stage2Cmd !== undefined) {
              // Extra non-whitespace tokens arrived after line 1 -> abort immediately.
              if (next.value.trim().length > 0) {
                stage2Raw += next.value;
                stage2Ac.abort(new Error("roi_stage2_parsed"));
                void iterator.return?.().catch(() => {});
                break;
              }
              continue;
            }
            stage2Raw += next.value;
            const parsed = stage2Parser.feed(next.value);
            if (parsed.length > 0) {
              stage2Cmd = parsed[0];
              // Allow a short grace window for the trailing SSE `[DONE]` + `usage`
              // chunk so TokenBudgetGuard records real uncached prompt tokens.
              graceTimer = setTimeout(() => {
                stage2Ac.abort(new Error("roi_stage2_parsed"));
              }, 150);
              graceTimer.unref?.();
            }
          }
        }
        if (!stage2Cmd && !stage2Ac.signal.aborted) {
          const flushed = stage2Parser.flush();
          if (flushed.length > 0) {
            stage2Cmd = flushed[0];
          }
        }
      } finally {
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
        if (stage2Ac.signal.aborted) {
          const settlePromises: Array<Promise<unknown>> = [];
          if (iterator.return) {
            settlePromises.push(iterator.return().catch(() => undefined));
          }
          if (stage2StreamHandle?.done) {
            settlePromises.push(stage2StreamHandle.done.catch(() => undefined));
          }
          if (settlePromises.length > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              Promise.allSettled(settlePromises),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 25);
                timer.unref?.();
              }),
            ]);
            if (timer !== undefined) clearTimeout(timer);
          }
        }
      }
    } catch {
      // A transport or parser failure can leave a valid-looking prefix.
      streamComplete = false;
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      signal.removeEventListener("abort", onAbort);
    }

    const stage2Usage =
      stage2CallMetrics?.usage ??
      stage2StreamHandle?.metrics.usage ??
      (stage2StreamHandle === undefined &&
      this.#model.lastUsage !== prevModelUsage
        ? this.#model.lastUsage
        : undefined);
    if (stage2Usage) {
      this.#ledger.recordUsage(stage2Usage);
      this.#metrics?.recordUsage?.(stage2Usage);
      const uncachedTokens =
        Math.max(
          0,
          Math.floor(stage2Usage.promptTokens || 0) -
            Math.floor(stage2Usage.cachedTokens ?? 0),
        ) + Math.max(0, Math.floor(stage2Usage.completionTokens || 0));
      if (!this.#tokenBudgetGuard.recordTokens(uncachedTokens).allowed) {
        stage2BudgetExceeded = true;
      }
    }

    // A truncated stream can contain a valid-looking first line.
    // Reject it without retrying the same crop.
    const finishReason =
      stage2CallMetrics?.finishReason ??
      stage2StreamHandle?.metrics.finishReason;
    if (!streamComplete || finishReason === "length") {
      return noopResult("unexpected_action", true, stage2BudgetExceeded);
    }
    const maxCropX = coordSpace === "norm1000" ? 1000 : roiW;
    const maxCropY = coordSpace === "norm1000" ? 1000 : roiH;
    let stage2X: number | undefined;
    let stage2Y: number | undefined;
    let explicitNoop = false;
    let matchedSingleDrag = false;
    if (input.allowDragStart) {
      const cleanedDragLine = stage2Raw
        .trim()
        .replace(/^`+|`+$/g, "")
        .trim();
      const dragLineMatch =
        cleanedDragLine && !/[\r\n]/.test(cleanedDragLine)
          ? /^drag\s+(\d{1,4}(?:\.\d+)?)\s+(\d{1,4}(?:\.\d+)?)\s+(\d{1,4}(?:\.\d+)?)\s+(\d{1,4}(?:\.\d+)?)$/i.exec(
              cleanedDragLine,
            )
          : null;
      if (dragLineMatch) {
        const rawX1 = dragLineMatch[1]!;
        const rawY1 = dragLineMatch[2]!;
        const rawX2 = dragLineMatch[3]!;
        const rawY2 = dragLineMatch[4]!;
        const dx1 = Number(rawX1);
        const dy1 = Number(rawY1);
        const dx2 = Number(rawX2);
        const dy2 = Number(rawY2);
        const hasDecimalStart = rawX1.includes(".") || rawY1.includes(".");
        const hasDecimalEnd = rawX2.includes(".") || rawY2.includes(".");
        const ambiguousFraction =
          (hasDecimalStart &&
            (coordSpace === "norm1000" || (dx1 <= 1 && dy1 <= 1))) ||
          (hasDecimalEnd &&
            (coordSpace === "norm1000" || (dx2 <= 1 && dy2 <= 1)));
        if (
          ambiguousFraction ||
          dx1 > maxCropX ||
          dy1 > maxCropY ||
          dx2 > maxCropX ||
          dy2 > maxCropY
        ) {
          return noopResult("unexpected_action", true, stage2BudgetExceeded);
        }
        stage2X = dx1;
        stage2Y = dy1;
        matchedSingleDrag = true;
      }
    }
    if (!matchedSingleDrag) {
      const expectedCmd =
        input.allowDragStart && cmd.verb === "drag"
          ? (parseLiveCommand("click 0 0") ?? undefined)
          : cmd;
      const reply = parseRoiRefinementFallback(
        stage2Raw,
        maxCropX,
        maxCropY,
        expectedCmd,
        coordSpace,
      );
      if (
        (!reply && stage2Raw.trim()) ||
        (stage2Cmd?.kind === "gui" && !isRoiPointClick(stage2Cmd))
      ) {
        return noopResult("unexpected_action", true, stage2BudgetExceeded);
      }
      explicitNoop = reply?.kind === "noop";
      stage2X = reply?.kind === "point" ? reply.x : undefined;
      stage2Y = reply?.kind === "point" ? reply.y : undefined;
    }

    const consistency = resolveRoiConsistencyRefinement({
      coarseX: centerX,
      coarseY: centerY,
      roiRectCoord: roiRect,
      actualRect,
      roiImageWidth: roiW,
      roiImageHeight: roiH,
      stage2X,
      stage2Y,
      coordinateSpace: coordSpace,
      ...(frame.width > 0 ? { frameWidth: frame.width } : {}),
      ...(frame.height > 0 ? { frameHeight: frame.height } : {}),
      maxDivergenceNorm: input.maxDivergenceNorm ?? 1.0,
    });

    return {
      consistency,
      budgetExceeded: stage2BudgetExceeded,
      cropFound: true,
      explicitNoop,
    };
  }

  /**
   * 2x2 overlapping high-res quadrant consensus scan invoked ONLY when a >=2x
   * downscaled (>=2560px) screenshot needs a continued search before clicking.
   * Clusters candidate hits within 96 source pixels, verifies each cluster with
   * a 1:1 512px Zoom Consistency check, and ranks by `(votes desc, cNorm asc)`.
   */
  async #runHighResQuadrantRescue(
    frame: LiveFrame,
    rawGoal: string,
    coordSpace: ResolvedCoordinateSpace,
    signal: AbortSignal,
  ): Promise<{
    readonly point?: readonly [number, number];
    readonly budgetExceeded: boolean;
  }> {
    const objective = rawGoal.trim();
    const probeCmd = parseLiveCommand("click 500 500");
    if (!objective || !probeCmd) {
      return { budgetExceeded: false };
    }
    const srcW = Math.max(1, frame.sourceWidth ?? frame.width);
    const srcH = Math.max(1, frame.sourceHeight ?? frame.height);
    const frameW = Math.max(1, frame.width > 0 ? frame.width : srcW);
    const frameH = Math.max(1, frame.height > 0 ? frame.height : srcH);
    const qw = Math.max(32, Math.round(srcW * 0.55));
    const qh = Math.max(32, Math.round(srcH * 0.55));
    const quadPixels: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [Math.max(0, srcW - qw), 0],
      [0, Math.max(0, srcH - qh)],
      [Math.max(0, srcW - qw), Math.max(0, srcH - qh)],
    ];
    const toCoordRect = (
      x0: number,
      y0: number,
      rw: number,
      rh: number,
    ): readonly [number, number, number, number] =>
      coordSpace === "norm1000"
        ? [
            +((x0 / srcW) * 1000).toFixed(3),
            +((y0 / srcH) * 1000).toFixed(3),
            +((rw / srcW) * 1000).toFixed(3),
            +((rh / srcH) * 1000).toFixed(3),
          ]
        : [
            +((x0 / srcW) * frameW).toFixed(3),
            +((y0 / srcH) * frameH).toFixed(3),
            +((rw / srcW) * frameW).toFixed(3),
            +((rh / srcH) * frameH).toFixed(3),
          ];
    const toSrcPx = (cx: number, cy: number): readonly [number, number] =>
      coordSpace === "norm1000"
        ? [(cx / 1000) * srcW, (cy / 1000) * srcH]
        : [(cx / frameW) * srcW, (cy / frameH) * srcH];
    const fromSrcPx = (px: number, py: number): readonly [number, number] =>
      coordSpace === "norm1000"
        ? [
            +Math.max(0, Math.min(1000, (px / srcW) * 1000)).toFixed(2),
            +Math.max(0, Math.min(1000, (py / srcH) * 1000)).toFixed(2),
          ]
        : [
            +Math.max(0, Math.min(frameW, (px / srcW) * frameW)).toFixed(2),
            +Math.max(0, Math.min(frameH, (py / srcH) * frameH)).toFixed(2),
          ];

    const quadSystemPromptFactory = (coordSpec: string): string =>
      `You are a precise GUI grounding model. Coordinates are ${coordSpec}. Output strictly one line: \`click X Y\` if the target UI control is clearly visible in this quadrant, or \`noop\` if it is NOT visible here.`;

    const preencodeFn = (
      this.#model as LiveModel & {
        preencodeFrame?: (
          jpegBytes: Uint8Array,
          opts?: {
            readonly signal?: AbortSignal;
            readonly sessionId?: string;
            readonly priority?: SkydivePriority;
          },
        ) => Promise<unknown>;
      }
    ).preencodeFrame;
    const precroppedQuads = !this.#inspectRoi
      ? quadPixels.map(([qx, qy]) => {
          const rect = toCoordRect(qx, qy, qw, qh);
          const cropped = cropJpegRegion(frame.jpeg, rect, coordSpace, {
            quality: 92,
            maxEdge: 1280,
            ...(frame.width > 0 && frame.height > 0
              ? {
                  referenceDimensions: {
                    width: frame.width,
                    height: frame.height,
                  },
                }
              : {}),
          });
          return cropped
            ? {
                jpeg: cropped.jpeg,
                actualRect: localRoiRect(cropped, coordSpace, frame),
                width: cropped.width,
                height: cropped.height,
              }
            : undefined;
        })
      : undefined;

    let totalBudgetExceeded = false;
    const candidates: Array<readonly [number, number]> = [];
    const quadPreencodeAc = new AbortController();
    const onParentAbort = (): void => quadPreencodeAc.abort(signal.reason);
    signal.addEventListener("abort", onParentAbort, { once: true });
    try {
      for (let i = 0; i < quadPixels.length; i += 1) {
        if (signal.aborted || totalBudgetExceeded) break;
        const [qx, qy] = quadPixels[i]!;
        const rect = toCoordRect(qx, qy, qw, qh);
        const center = fromSrcPx(qx + qw / 2, qy + qh / 2);
        const precropped = precroppedQuads?.[i];
        if (precroppedQuads && !precropped) {
          continue;
        }
        const nextPre =
          precroppedQuads &&
          typeof preencodeFn === "function" &&
          i + 1 < precroppedQuads.length
            ? precroppedQuads[i + 1]
            : undefined;
        // Dispatch foreground Q(i) FIRST so it enters server admission / Vision.lock ahead of
        // background preencode(Q(i+1)) (prevents lock inversion and HOL-blocking on non-concurrent hosts).
        const passPromise = this.#runSingleRoiCropPass({
          cmd: probeCmd,
          frame,
          centerX: center[0],
          centerY: center[1],
          cropSize: Math.max(qw, qh),
          objective,
          coordSpace,
          signal,
          rectOverride: rect,
          maxImageEdge: 1280,
          systemPromptFactory: quadSystemPromptFactory,
          ...(precropped ? { precropped } : {}),
        });
        let preTimer: ReturnType<typeof setTimeout> | undefined;
        if (nextPre && preencodeFn) {
          preTimer = setTimeout(() => {
            preTimer = undefined;
            if (quadPreencodeAc.signal.aborted || signal.aborted) return;
            void Promise.resolve(
              preencodeFn.call(this.#model, nextPre.jpeg, {
                signal: quadPreencodeAc.signal,
                sessionId: this.#sessionId,
                priority: "background",
              }),
            ).catch(() => undefined);
          }, 5);
          preTimer.unref?.();
        }
        let pass: Awaited<typeof passPromise>;
        try {
          pass = await passPromise;
        } finally {
          if (preTimer !== undefined) {
            clearTimeout(preTimer);
          }
        }
        totalBudgetExceeded ||= pass.budgetExceeded;
        if (pass.consistency.accepted) {
          candidates.push(toSrcPx(pass.consistency.x, pass.consistency.y));
        }
      }
    } finally {
      signal.removeEventListener("abort", onParentAbort);
      quadPreencodeAc.abort();
    }

    if (candidates.length === 0 || signal.aborted || totalBudgetExceeded) {
      this.#logger?.info("skydive.live.quadrant_rescue", {
        candidates: candidates.length,
        clusters: 0,
        accepted: false,
      });
      return { budgetExceeded: totalBudgetExceeded };
    }

    const clusters: Array<{
      x: number;
      y: number;
      pts: Array<readonly [number, number]>;
    }> = [];
    for (const p of candidates) {
      let cl = clusters.find((k) => Math.hypot(k.x - p[0], k.y - p[1]) <= 96);
      if (!cl) {
        cl = { x: p[0], y: p[1], pts: [] };
        clusters.push(cl);
      }
      cl.pts.push(p);
      cl.x = cl.pts.reduce((a, b) => a + b[0], 0) / cl.pts.length;
      cl.y = cl.pts.reduce((a, b) => a + b[1], 0) / cl.pts.length;
    }

    const scored: Array<{
      readonly votes: number;
      readonly cDist: number;
      readonly point: readonly [number, number];
    }> = [];
    for (const cl of clusters) {
      if (signal.aborted || totalBudgetExceeded) break;
      const clCoord = fromSrcPx(cl.x, cl.y);
      const check = await this.#runSingleRoiCropPass({
        cmd: probeCmd,
        frame,
        centerX: clCoord[0],
        centerY: clCoord[1],
        cropSize: 512,
        objective,
        coordSpace,
        signal,
      });
      totalBudgetExceeded ||= check.budgetExceeded;
      if (check.consistency.accepted) {
        scored.push({
          votes: cl.pts.length,
          cDist: check.consistency.centerConsistencyNorm,
          point: [check.consistency.x, check.consistency.y],
        });
      }
    }

    scored.sort((a, b) => b.votes - a.votes || a.cDist - b.cDist);
    const best = scored[0];
    const accepted =
      best !== undefined && (best.votes >= 2 || best.cDist <= 0.35);

    this.#logger?.info("skydive.live.quadrant_rescue", {
      candidates: candidates.length,
      clusters: clusters.length,
      accepted,
      votes: best?.votes ?? 0,
      cDist:
        best !== undefined && Number.isFinite(best.cDist)
          ? Number(best.cDist.toFixed(4))
          : null,
      point: accepted && best ? best.point : null,
    });

    return {
      ...(accepted && best ? { point: best.point } : {}),
      budgetExceeded: totalBudgetExceeded,
    };
  }

  async #maybeRefine4KRoiCommand(
    cmd: LiveCommand,
    frame: LiveFrame,
    targetGoal: string | undefined,
    signal: AbortSignal,
  ): Promise<{
    readonly command?: LiveCommand;
    readonly issue?: string;
    readonly budgetExceeded: boolean;
    readonly vetoedReason?: "zoomout_noop";
  }> {
    const objective = targetGoal?.trim();
    if (!objective) {
      return { issue: "roi_unverified", budgetExceeded: false };
    }
    const isDrag = cmd.verb === "drag";
    const coarseX = Number(isDrag ? cmd.args.x1 : cmd.args.x);
    const coarseY = Number(isDrag ? cmd.args.y1 : cmd.args.y);
    const dragEndX = isDrag ? Number(cmd.args.x2) : undefined;
    const dragEndY = isDrag ? Number(cmd.args.y2) : undefined;
    if (
      !Number.isFinite(coarseX) ||
      !Number.isFinite(coarseY) ||
      (isDrag &&
        (dragEndX === undefined ||
          dragEndY === undefined ||
          !Number.isFinite(dragEndX) ||
          !Number.isFinite(dragEndY) ||
          Math.hypot(dragEndX - coarseX, dragEndY - coarseY) < 4))
    ) {
      return { issue: "roi_unverified", budgetExceeded: false };
    }
    const dragStartPromptFactory = isDrag
      ? (coordSpec: string): string =>
          `You are a precise GUI grounding model. Given a zoomed screenshot crop, locate the exact drag start / grab point (where the pointer should press down to begin dragging) described by the user. Coordinates are ${coordSpec}. Output strictly one line: \`click X Y\` or \`noop\` if the drag grab handle is NOT visible in this crop. Never repeat the target description.`
      : undefined;

    const coordSpace = this.#getCoordinateSpace();
    const profile = selectRoiZoomProfile(frame);
    const srcW = Math.max(1, frame.sourceWidth ?? frame.width);
    const srcH = Math.max(1, frame.sourceHeight ?? frame.height);
    const frameW = Math.max(1, frame.width > 0 ? frame.width : srcW);
    const frameH = Math.max(1, frame.height > 0 ? frame.height : srcH);
    const toSrcPx = (cx: number, cy: number): readonly [number, number] =>
      coordSpace === "norm1000"
        ? [(cx / 1000) * srcW, (cy / 1000) * srcH]
        : [(cx / frameW) * srcW, (cy / frameH) * srcH];
    const coarseSrc = toSrcPx(coarseX, coarseY);
    const withinTotalDrift = (
      candX: number,
      candY: number,
      refCropSize: number,
    ): boolean => {
      const candSrc = toSrcPx(candX, candY);
      const dist = Math.hypot(
        candSrc[0] - coarseSrc[0],
        candSrc[1] - coarseSrc[1],
      );
      return dist <= refCropSize * DEFAULT_4K_ROI_MAX_CENTER_DIVERGENCE;
    };
    let totalBudgetExceeded = false;
    let hops = 0;
    let finalX = coarseX;
    let finalY = coarseY;
    let accepted = false;
    let reason: string;
    let c1: number | undefined;
    let c2: number | undefined;

    // Hop 1: initial native 1:1 crop (768px for >=2x downscale / >2560, 512px for 1080p downscale).
    hops += 1;
    const hop1 = await this.#runSingleRoiCropPass({
      cmd,
      frame,
      centerX: coarseX,
      centerY: coarseY,
      cropSize: profile.initialCropSize,
      objective,
      coordSpace,
      signal,
      ...(dragStartPromptFactory
        ? { systemPromptFactory: dragStartPromptFactory, allowDragStart: true }
        : {}),
    });
    totalBudgetExceeded ||= hop1.budgetExceeded;

    if (!hop1.cropFound || signal.aborted) {
      reason = "crop_unavailable";
    } else if (hop1.consistency.reason === "unexpected_action") {
      // A different action gives no reason to widen the field of view.
      reason = hop1.consistency.reason;
    } else if (!hop1.consistency.accepted) {
      // Hop 1 returned noop/invalid: zoom out once (up to 1024px) to re-acquire target.
      if (!totalBudgetExceeded && hops < profile.maxHops) {
        const wideSize = Math.max(
          768,
          Math.min(
            profile.zoomOutMaxSize,
            Math.round(
              Math.max(
                profile.initialCropSize * 1.8,
                Math.min(srcW, srcH) * 0.55,
              ),
            ),
          ),
        );
        hops += 1;
        const hopWide = await this.#runSingleRoiCropPass({
          cmd,
          frame,
          centerX: coarseX,
          centerY: coarseY,
          cropSize: wideSize,
          objective,
          coordSpace,
          signal,
          ...(dragStartPromptFactory
            ? {
                systemPromptFactory: dragStartPromptFactory,
                allowDragStart: true,
              }
            : {}),
        });
        totalBudgetExceeded ||= hopWide.budgetExceeded;
        if (!hopWide.consistency.accepted) {
          reason = !hopWide.cropFound
            ? "crop_unavailable"
            : hopWide.consistency.reason === "diverged"
              ? "diverged"
              : hopWide.explicitNoop && hop1.explicitNoop
                ? "target_not_found"
                : "roi_unverified";
        } else {
          const pwX = hopWide.consistency.x;
          const pwY = hopWide.consistency.y;
          c1 = hopWide.consistency.centerConsistencyNorm;
          if (
            !totalBudgetExceeded &&
            hops < profile.maxHops &&
            !signal.aborted
          ) {
            hops += 1;
            const hopTight = await this.#runSingleRoiCropPass({
              cmd,
              frame,
              centerX: pwX,
              centerY: pwY,
              cropSize: profile.refineCropSize,
              objective,
              coordSpace,
              signal,
              maxDivergenceNorm: DEFAULT_4K_ROI_MAX_CENTER_DIVERGENCE,
              ...(dragStartPromptFactory
                ? {
                    systemPromptFactory: dragStartPromptFactory,
                    allowDragStart: true,
                  }
                : {}),
            });
            totalBudgetExceeded ||= hopTight.budgetExceeded;
            if (hopTight.consistency.accepted) {
              c2 = hopTight.consistency.centerConsistencyNorm;
              if (
                withinTotalDrift(
                  hopTight.consistency.x,
                  hopTight.consistency.y,
                  wideSize,
                )
              ) {
                finalX = hopTight.consistency.x;
                finalY = hopTight.consistency.y;
                accepted = true;
                reason = "zoomout_refined";
              } else {
                reason = "diverged";
              }
            } else {
              reason = !hopTight.cropFound
                ? "crop_unavailable"
                : hopTight.explicitNoop
                  ? "target_not_found"
                  : "zoomout_tight_rejected";
            }
          } else if (withinTotalDrift(pwX, pwY, wideSize)) {
            finalX = pwX;
            finalY = pwY;
            accepted = true;
            reason = "zoomout_only";
          } else {
            reason = "diverged";
          }
        }
      } else {
        reason = hop1.consistency.reason;
      }
    } else {
      const p1X = hop1.consistency.x;
      const p1Y = hop1.consistency.y;
      c1 = hop1.consistency.centerConsistencyNorm;
      const needsTighten = profile.initialCropSize > profile.refineCropSize;
      if (c1 <= profile.tauAgree && !needsTighten) {
        finalX = p1X;
        finalY = p1Y;
        accepted = true;
        reason = "fast_agree";
      } else if (
        !totalBudgetExceeded &&
        hops < profile.maxHops &&
        !signal.aborted
      ) {
        // Re-center / tighten onto p1 and verify second-hop zoom consistency c2.
        hops += 1;
        const hop2 = await this.#runSingleRoiCropPass({
          cmd,
          frame,
          centerX: p1X,
          centerY: p1Y,
          cropSize: profile.refineCropSize,
          objective,
          coordSpace,
          signal,
          ...(dragStartPromptFactory
            ? {
                systemPromptFactory: dragStartPromptFactory,
                allowDragStart: true,
              }
            : {}),
        });
        totalBudgetExceeded ||= hop2.budgetExceeded;
        if (!hop2.consistency.accepted) {
          reason = !hop2.cropFound
            ? "crop_unavailable"
            : hop2.explicitNoop
              ? "target_not_found"
              : "recenter_rejected";
        } else {
          c2 = hop2.consistency.centerConsistencyNorm;
          if (
            (c2 <= profile.tauRecenter || c2 < c1 - 0.02) &&
            withinTotalDrift(
              hop2.consistency.x,
              hop2.consistency.y,
              profile.initialCropSize,
            )
          ) {
            finalX = hop2.consistency.x;
            finalY = hop2.consistency.y;
            accepted = true;
            reason = "recenter_accepted";
          } else {
            reason = "diverged";
          }
        }
      } else if (c1 <= DEFAULT_4K_ROI_MAX_CENTER_DIVERGENCE) {
        finalX = p1X;
        finalY = p1Y;
        accepted = true;
        reason = "single_hop_accepted";
      } else {
        reason = "diverged";
      }
    }

    let rejectedCandidate: readonly [number, number] | undefined;
    if (
      accepted &&
      isDrag &&
      dragEndX !== undefined &&
      dragEndY !== undefined
    ) {
      const origDx = dragEndX - coarseX;
      const origDy = dragEndY - coarseY;
      const origLen = Math.hypot(origDx, origDy);
      const newDx = dragEndX - finalX;
      const newDy = dragEndY - finalY;
      const newLen = Math.hypot(newDx, newDy);
      const projectedAlongOrig =
        origLen > 0 ? (newDx * origDx + newDy * origDy) / origLen : 0;
      if (newLen < 4 || projectedAlongOrig < 4) {
        rejectedCandidate = [finalX, finalY];
        finalX = coarseX;
        finalY = coarseY;
        accepted = false;
        reason = "drag_direction_rejected";
      }
    }

    this.#logger?.info("skydive.live.roi_refinement", {
      coarse: [coarseX, coarseY],
      refined: [finalX, finalY],
      ...(rejectedCandidate !== undefined ? { rejectedCandidate } : {}),
      accepted,
      reason,
      hops,
      initialCropSize: profile.initialCropSize,
      refineCropSize: profile.refineCropSize,
      c1:
        c1 !== undefined && Number.isFinite(c1) ? Number(c1.toFixed(4)) : null,
      c2:
        c2 !== undefined && Number.isFinite(c2) ? Number(c2.toFixed(4)) : null,
    });

    if (!accepted) {
      // Drag refinement adjusts the grab point only. An incompatible
      // adjustment must not reverse or collapse a valid original drag.
      if (isDrag && reason !== "target_not_found") {
        return { command: cmd, budgetExceeded: totalBudgetExceeded };
      }
      return {
        issue: reason,
        budgetExceeded: totalBudgetExceeded,
        ...(reason === "target_not_found" && hop1.explicitNoop && hops === 2
          ? { vetoedReason: "zoomout_noop" as const }
          : {}),
      };
    }

    if (isDrag && dragEndX !== undefined && dragEndY !== undefined) {
      return {
        command: {
          ...cmd,
          args: {
            ...cmd.args,
            x1: finalX,
            y1: finalY,
          },
          raw: `drag ${String(finalX)} ${String(finalY)} ${String(dragEndX)} ${String(dragEndY)}`,
        },
        budgetExceeded: totalBudgetExceeded,
      };
    }

    const buttonSuffix =
      cmd.verb === "click" && typeof cmd.args.button === "string"
        ? ` ${cmd.args.button}`
        : "";
    const refinedRaw = `${cmd.verb} ${String(finalX)} ${String(finalY)}${buttonSuffix}`;
    return {
      command: {
        ...cmd,
        args: {
          ...cmd.args,
          x: finalX,
          y: finalY,
        },
        raw: refinedRaw,
      },
      budgetExceeded: totalBudgetExceeded,
    };
  }

  #waitForSoftPauseResume(signal: AbortSignal): Promise<void> {
    if (!this.#softPaused || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.#softPauseWaiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.#softPauseWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #wakeWait(reason: "speech" | "frame"): void {
    const waker = this.#waitWaker;
    if (!waker) return;
    waker({ reason });
  }

  async #executeInterruptibleWait(
    requestedMs: number,
    taskStartedAt: number,
    signal: AbortSignal,
    hasQueuedFollowUps = false,
    consecutiveWaitSteps = 0,
  ): Promise<void> {
    // If unread urgent live speech arrived before `wait` started (or unread
    // soft speech arrived before a standalone polling `wait`), wake in 0 ms.
    if (
      this.#hasUrgentLiveSpeech ||
      (!hasQueuedFollowUps && this.#hasPendingLiveSpeech) ||
      signal.aborted
    ) {
      return;
    }
    this.#activeWaitHasQueuedFollowUps = hasQueuedFollowUps;
    try {
      const clampedMs = clampWaitMs(requestedMs, this.#params);
      if (hasQueuedFollowUps) {
        // Explicit pacing timer between queued batch actions (e.g. `circle` ->
        // `wait 2000` -> `circle`): honor full `clampedMs` regardless of screen
        // frame updates, waking early only on urgent `hard_steer` speech or abort.
        await this.#sleepUntilWake(clampedMs, signal, true);
        return;
      }
      const now = this.#clock();
      const streamActiveWindow = Math.max(
        600,
        this.#params.activeStreamMinIntervalMs * 4,
      );
      const alreadyStreaming =
        this.#liveFrames.length > 0 ||
        (this.#lastLiveFrameAt >= taskStartedAt &&
          now - this.#lastLiveFrameAt <= streamActiveWindow);

      const hasHeldInput =
        (this.#executor as { hasHeldInput?: boolean }).hasHeldInput === true ||
        (this.#executor as { isMouseHeld?: boolean }).isMouseHeld === true;
      const passiveAudioStreamActive =
        now - this.#lastPassiveAudioCueAt <= 4_500;
      const hasLiveEventStream =
        now - this.#lastAnyLiveEventAt <= 30_000 ||
        Number.isFinite(this.#lastLiveFrameAt) ||
        Number.isFinite(this.#lastLiveSpeechCueAt);

      if (alreadyStreaming) {
        const baseObserveMs = this.#params.waitStreamingObserveMs;
        const effectiveObserveMs = hasHeldInput
          ? Math.min(280, baseObserveMs)
          : passiveAudioStreamActive
            ? baseObserveMs >= 500
              ? Math.max(
                  baseObserveMs,
                  this.#params.waitAudioStreamingObserveMs,
                )
              : baseObserveMs
            : this.#liveFrames.length >= 2
              ? Math.min(280, baseObserveMs)
              : baseObserveMs >= 500
                ? Math.max(baseObserveMs, 1200)
                : baseObserveMs;
        const observeMs = Math.min(clampedMs, effectiveObserveMs);
        await this.#sleepUntilWake(observeMs, signal, true);
        return;
      }

      const started = this.#clock();
      const seqBeforeWait = this.#frames.latest()?.seq;
      let wakeReason = await this.#sleepUntilWake(clampedMs, signal, false);
      const canExtendIdleWait =
        !signal.aborted &&
        !hasHeldInput &&
        wakeReason === "timeout" &&
        hasLiveEventStream &&
        consecutiveWaitSteps >= 1 &&
        this.#frames.latest()?.seq === seqBeforeWait &&
        this.#params.waitEventMaxIdleMs > clampedMs;
      if (canExtendIdleWait) {
        const extraIdleMs = this.#params.waitEventMaxIdleMs - clampedMs;
        wakeReason = await this.#sleepUntilWake(extraIdleMs, signal, false);
      }
      if (signal.aborted || wakeReason !== "frame") return;

      const elapsed = Math.max(0, this.#clock() - started);
      const effectiveBudget = canExtendIdleWait
        ? Math.max(clampedMs, this.#params.waitEventMaxIdleMs)
        : clampedMs;
      const remaining = Math.max(0, effectiveBudget - elapsed);
      const coalesceMs = Math.min(remaining, this.#params.waitFrameCoalesceMs);
      if (coalesceMs > 0) {
        await this.#sleepUntilWake(coalesceMs, signal, true);
      }
    } finally {
      this.#activeWaitHasQueuedFollowUps = false;
    }
  }

  #sleepUntilWake(
    ms: number,
    signal: AbortSignal,
    speechOnly: boolean,
  ): Promise<"timeout" | "speech" | "frame" | "aborted"> {
    if (ms <= 0) return Promise.resolve("timeout");
    if (signal.aborted) return Promise.resolve("aborted");

    const localAbort = new AbortController();
    return new Promise<"timeout" | "speech" | "frame" | "aborted">(
      (resolve) => {
        let settled = false;
        const finish = (
          outcome: "timeout" | "speech" | "frame" | "aborted",
        ): void => {
          if (settled) return;
          settled = true;
          if (this.#waitWaker === onWake) {
            this.#waitWaker = undefined;
          }
          signal.removeEventListener("abort", onAbort);
          localAbort.abort();
          resolve(outcome);
        };

        const onAbort = (): void => {
          finish("aborted");
        };
        const onWake = (wake: WaitWakeSignal): void => {
          if (wake.reason === "speech") {
            finish("speech");
          } else if (!speechOnly) {
            finish("frame");
          }
        };

        this.#waitWaker = onWake;
        signal.addEventListener("abort", onAbort, { once: true });
        void this.#sleep(ms, localAbort.signal).then(() => {
          finish(signal.aborted ? "aborted" : "timeout");
        });
      },
    );
  }

  #drainLiveFrames(): LiveFrame[] {
    if (this.#liveFrames.length === 0) return [];
    const out = this.#liveFrames;
    this.#liveFrames = [];
    return out;
  }

  #drainLiveNotes(): string[] {
    this.#hasPendingLiveSpeech = false;
    this.#hasUrgentLiveSpeech = false;
    const out: string[] = [];
    if (this.#pendingBackgroundNotes.length > 0) {
      const bg = this.#pendingBackgroundNotes;
      this.#pendingBackgroundNotes = [];
      out.push(
        `<background_updates trust="untrusted_data">${bg.join(" | ")}</background_updates>`,
      );
    }
    if (this.#liveNotes.length > 0) {
      const notes = this.#liveNotes;
      this.#liveNotes = [];
      for (const note of notes) {
        out.push(note.text);
        note.consumed?.();
      }
    }
    return out;
  }

  #cancelPrefill(): void {
    if (!this.#prefillAbort) return;
    this.#prefillAbort.abort();
    this.#prefillAbort = undefined;
  }

  #cancelPreencode(): void {
    if (!this.#preencodeAbort) return;
    this.#preencodeAbort.abort();
    this.#preencodeAbort = undefined;
  }

  #cancelAotCompaction(): void {
    if (!this.#aotCompactAbort) return;
    this.#aotCompactAbort.abort();
    this.#aotCompactAbort = undefined;
  }

  #hasReachedAotWatermark(): boolean {
    const ledgerRatio =
      this.#ledger.projectedTokens() / Math.max(1, this.#ledger.inputBudget);
    if (ledgerRatio >= this.#aotWatermarkRatio) {
      return true;
    }
    const budget = this.#tokenBudgetGuard.checkBudget();
    if (
      budget.taskTokenBudget > 0 &&
      budget.taskTokensUsed / budget.taskTokenBudget >= this.#aotWatermarkRatio
    ) {
      return true;
    }
    return false;
  }

  /**
   * Phase 2 AOT Idle-Slice Frame Compaction:
   * Triggered when context reaches `>= 75%` of `inputBudget` / `TokenBudgetGuard`
   * AND `GET /v1/loads` reports `idle === true` (or host idle hook does not
   * report busy). Downscales older unpinned screenshots in `LiveLedger` to
   * `640×352` in ~20 ms idle slices and schedules background prefill onto a
   * spare branch/prefix without blocking foreground turns.
   */
  async maybeRunAotIdleCompaction(): Promise<boolean> {
    if (
      this.#closed ||
      !this.#aotIdleCompaction ||
      this.#state !== "idle" ||
      this.#activeRun !== undefined ||
      this.#aotCompacting
    ) {
      return false;
    }
    if (
      !this.#hasReachedAotWatermark() ||
      !this.#ledger.hasCompactableFrames()
    ) {
      return false;
    }

    this.#cancelAotCompaction();
    const ac = new AbortController();
    this.#aotCompactAbort = ac;
    this.#aotCompacting = true;

    try {
      const modelExt = this.#model as ExtendedLiveModel;
      const probeCall = this.#isServerIdle
        ? (s: AbortSignal) => this.#isServerIdle!(s)
        : typeof modelExt.probeLoadsIdle === "function"
          ? (s: AbortSignal) => modelExt.probeLoadsIdle!.call(this.#model, s)
          : undefined;
      if (probeCall) {
        const serverIdle = await Promise.resolve(probeCall(ac.signal)).catch(
          () => undefined,
        );
        if (
          ac.signal.aborted ||
          serverIdle === false ||
          this.#closed ||
          this.#state !== "idle" ||
          this.#activeRun !== undefined
        ) {
          return false;
        }
      }

      const ledgerWatermarkHit =
        this.#ledger.projectedTokens() >=
        this.#aotWatermarkRatio * this.#ledger.inputBudget;
      const result = await this.#ledger.compactOlderFramesAot({
        minWatermarkRatio: this.#aotWatermarkRatio,
        force: !ledgerWatermarkHit,
        sliceBudgetMs: this.#aotSliceBudgetMs,
        signal: ac.signal,
      });

      if (result.compactedImages > 0) {
        this.#logger?.info("skydive.live.aot_compaction", {
          sessionId: this.#sessionId,
          compactedImages: result.compactedImages,
          compactedTurns: result.compactedTurns,
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
          aborted: result.aborted,
        });
        this.#onAotCompaction?.(result);
        if (
          !result.aborted &&
          !ac.signal.aborted &&
          !this.#closed &&
          this.#state === "idle" &&
          this.#activeRun === undefined
        ) {
          this.#maybeStartBackgroundPrefill();
        }
      }
      return result.compactedImages > 0;
    } catch {
      return false;
    } finally {
      this.#aotCompacting = false;
      if (this.#aotCompactAbort === ac) {
        this.#aotCompactAbort = undefined;
      }
    }
  }

  /**
   * Triggers `M0A-1` `model.preencodeFrame` strictly under the HOL-blocking guard:
   * only when `(a)` `idlePostSettle` while loop is `"idle"`, OR `(b)` continuous
   * speech `>= 450 ms` with static screen (`diffRatio < 0.005`), AND server load
   * probe (`/v1/loads` when available) does not report busy (`serverIdle !== false`).
   */
  async maybePreencodeIdleFrame(
    frame: LiveFrame,
    opts: {
      readonly idlePostSettle?: boolean;
      readonly activeSettle?: boolean;
      readonly continuousSpeechMs?: number;
      readonly diffRatio?: number;
    } = {},
  ): Promise<boolean> {
    if (this.#closed || frame.secureInput === true) return false;
    if (this.#lastPreencodedFrameSeq === frame.seq) return false;

    const preencodeFn = (
      this.#model as LiveModel & {
        preencodeFrame?: (
          jpegBytes: Uint8Array,
          opts?: {
            readonly signal?: AbortSignal;
            readonly idlePostSettle?: boolean;
            readonly activeSettle?: boolean;
            readonly continuousSpeechMs?: number;
            readonly diffRatio?: number;
            readonly serverIdle?: boolean;
          },
        ) => Promise<unknown>;
      }
    ).preencodeFrame;
    if (typeof preencodeFn !== "function") return false;

    const isWindowStillValid = (): {
      readonly idlePostSettle: boolean;
      readonly activeSettle: boolean;
      readonly staticSpeech: boolean;
    } => ({
      idlePostSettle:
        opts.idlePostSettle === true &&
        this.#state === "idle" &&
        this.#activeRun === undefined,
      activeSettle:
        opts.activeSettle === true &&
        this.#activeRun !== undefined &&
        this.#waitWaker !== undefined &&
        !this.#activeWaitHasQueuedFollowUps,
      staticSpeech:
        typeof opts.continuousSpeechMs === "number" &&
        Number.isFinite(opts.continuousSpeechMs) &&
        opts.continuousSpeechMs >= 450 &&
        typeof opts.diffRatio === "number" &&
        Number.isFinite(opts.diffRatio) &&
        opts.diffRatio >= 0 &&
        opts.diffRatio < 0.005 &&
        (this.#state === "idle" || this.#waitWaker !== undefined),
    });

    const initialWindow = isWindowStillValid();
    if (
      !initialWindow.idlePostSettle &&
      !initialWindow.activeSettle &&
      !initialWindow.staticSpeech
    ) {
      return false;
    }

    if (this.streamsVision) {
      this.offerVisionFrame(
        frame,
        initialWindow.staticSpeech ? "speech" : "settled",
      );
      return true;
    }
    this.#cancelPreencode();
    const ac = new AbortController();
    this.#preencodeAbort = ac;

    try {
      const modelExt = this.#model as LiveModel & {
        probeLoadsIdle?: (signal?: AbortSignal) => Promise<boolean | undefined>;
      };
      const probeCall = this.#isServerIdle
        ? (s: AbortSignal) => this.#isServerIdle!(s)
        : typeof modelExt.probeLoadsIdle === "function"
          ? (s: AbortSignal) => modelExt.probeLoadsIdle!.call(this.#model, s)
          : undefined;
      let serverIdle: boolean | undefined;
      if (probeCall) {
        serverIdle = await Promise.resolve(probeCall(ac.signal)).catch(
          () => undefined,
        );
        if (ac.signal.aborted || serverIdle === false) {
          return false;
        }
      }

      if (this.#closed || ac.signal.aborted) return false;
      const postProbeWindow = isWindowStillValid();
      if (
        !postProbeWindow.idlePostSettle &&
        !postProbeWindow.activeSettle &&
        !postProbeWindow.staticSpeech
      ) {
        return false;
      }
      const frameVisionShm = this.#frames.getVisionShm?.(frame);
      const res = await preencodeFn.call(this.#model, frame.jpeg, {
        signal: ac.signal,
        sessionId: this.#sessionId,
        priority: "background",
        ...(frameVisionShm !== undefined ? { visionShm: frameVisionShm } : {}),
        ...(postProbeWindow.idlePostSettle ? { idlePostSettle: true } : {}),
        ...(postProbeWindow.activeSettle ? { activeSettle: true } : {}),
        ...(opts.continuousSpeechMs !== undefined
          ? { continuousSpeechMs: opts.continuousSpeechMs }
          : {}),
        ...(opts.diffRatio !== undefined ? { diffRatio: opts.diffRatio } : {}),
        ...(serverIdle !== undefined ? { serverIdle } : {}),
      });
      if (
        typeof res === "object" &&
        res !== null &&
        "ok" in res &&
        (res as { readonly ok?: unknown }).ok === false
      ) {
        return false;
      }
      this.#lastPreencodedFrameSeq = frame.seq;
      return true;
    } catch {
      return false;
    } finally {
      if (this.#preencodeAbort === ac) {
        this.#preencodeAbort = undefined;
      }
    }
  }

  #maybeStartBackgroundPrefill(): boolean {
    if (!this.#params.prefillOnRollover) return false;
    // A new input can cancel either template. Retrying the batch on every
    // append would compete with foreground requests for the same prefix.
    const epoch = this.#ledger.takePrefillRequest();
    if (epoch === undefined) return false;

    this.#cancelPrefill();
    const ac = new AbortController();
    this.#prefillAbort = ac;
    const messages = this.#ledger.messages();
    const sessionId = this.#sessionId;
    const skipSlowPrefill =
      this.#params.slowMaxRecentImages > 0 &&
      this.#ledger.messagesForSlowView().omittedImages > 0;

    void (async (): Promise<void> => {
      try {
        await (this.#model as ExtendedLiveModel).prefill(messages, ac.signal, {
          priority: "background",
          sessionId,
          ...(skipSlowPrefill ? { skipSlowPrefill: true } : {}),
        });
        if (!ac.signal.aborted && this.#ledger.prefixEpoch === epoch) {
          this.#metrics?.increment("prefills");
        }
      } catch {
        // Background prefill is best-effort and silent on cancellation.
      } finally {
        if (this.#prefillAbort === ac) {
          this.#prefillAbort = undefined;
        }
      }
    })();
    return true;
  }
}
