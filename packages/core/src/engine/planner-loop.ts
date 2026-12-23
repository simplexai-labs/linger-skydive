import { createHash, randomUUID } from "node:crypto";
import {
  DisplayFrameFence,
  FrameRing,
  isPressTarget,
  isInActiveImage,
  MultiDisplayComposition,
  activeImageExtent,
  thumbnailAt,
  resolveEffectiveCoordinateSpace,
  type CompleteFrame,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import {
  RoiGroundingCache,
  refinePointWithRoiCrop,
  shouldRefineCoordinateWithRoi,
  type RoiGroundingCacheMetrics,
  type RoiGroundingCacheMode,
  type RoiGroundingCacheOptions,
  type RoiGroundingInvalidationReason,
} from "../display/grounding-refine.js";
import { AXTreeDiffer } from "../display/ax-differ.js";
import {
  AXCandidateSelector,
  verifyCandidateBinding,
  type AxCandidateSelectionResult,
  type AxCandidateSelectorConfig,
  type AxCandidateSelectorMetricsSnapshot,
  type AxCandidateSelectorMode,
} from "./ax-candidate-selector.js";
import {
  assertVisionSupport,
  CanvasReplacement,
  CodexCliModelAdapter,
  InvalidReasoningBoundary,
  formatAxElementLine,
  isPokeSurvivorTask,
  requestedChessMove,
  chessSquares,
  fitsChessDrag,
  keypadLookup,
  MAX_PROMPT_AX_ELEMENTS,
  resolveModelCapabilities,
  type DualSessionArbiterMode,
  type MidTurnSteerPolicy,
  type ModelAdapter,
  type ModelTurnUsage,
  type PlannerTurnInput,
  type SkydiveSessionHistoryEntry,
} from "../models/adapters.js";
import {
  CodexUpdateUnavailable,
  type CodexSteerDegradationReason,
} from "../models/codex-app-server.js";
import { LineParser, type ParsedCommand } from "../parser/line-parser.js";
import {
  FieldEntry,
  formatSpokenField,
  requestsFieldEntry,
  requestsSingleDrag,
  requestedPixelScroll,
  collectionLimit,
  requestsWebSearchOnly,
  activationRequest,
  sameActivation,
  singleActivation,
  singleClickIssue,
  type Activation,
} from "./single-activation.js";
import { requestedKeyHold, timeKeyCommand } from "./timed-key.js";
import { sameCaptureTarget, type Tier0LabelRead } from "./tier0-resolver.js";
import {
  CONFIRM_COUNTDOWN_SECONDS,
  createNoopLogger,
  isProtectedBundleId,
  getStrippedSecureIndices,
  sanitizeAxElements,
  type AxElementEntry,
  type AxElementsData,
  type ComputerCommandItem,
  type ComputerCommandsData,
  type ComputerCommandResultsData,
  type ComputerHoldData,
  type ComputerInspectRequestData,
  type ConfirmResponseData,
  type GuardianBinding,
  type GuardianOutcome,
  type InkDrawData,
  type MediaFrameMetaData,
  type SkydiveBuddyState,
  type SkydiveCoordinateSpace,
  type SkydiveLogger,
  type SkydiveMode,
  type StreamingCommandUpdate,
} from "../protocol/index.js";
import {
  SafetyGate,
  hasVerifiedTarget,
  isControlActivation,
  isMailBundle,
  isMailDeletion,
  requiresCurrentTarget,
  TurnExecutionQueue,
  verifyTargetLumaPatch,
  type ConfirmPromptOutcome,
  type SafetyContext,
  type SafetyVerdict,
  type TargetLumaPatch,
  type VerifyTargetLumaPatchOptions,
} from "../safety/index.js";
import type { SkydiveActionProvenance } from "../safety/fast-decider.js";
import type { AppNotesStore } from "../settings/app-notes.js";
import {
  advancesFollow,
  bindPath,
  buttonPanel,
  currentBinding,
  drawingSurface,
  findVisualMatch,
  hasMixedChoices,
  hasPathLabels,
  type DrawingSurface,
  type ElementMatch,
  type VisualMatch,
  findFollowMatch,
  sameFollowTarget,
  type ActiveFollow,
  type FollowMatch,
} from "./follow.js";
import {
  browserLaunchQuery,
  isActionRecap,
  requestedAppLaunch,
  requestsConversationalAnswer,
} from "./instant-commands.js";
import { AppLaunchObservation } from "./app-launch.js";
import { ItemEditor } from "./item-editor.js";
import { calculationRequest, verifiedCalculation } from "./calculation.js";
import {
  TaskContextState,
  type CarriedUIProgressScope,
  type CompactionPolicy,
} from "./context-compactor.js";
import {
  CHANGE_MODALITY,
  UIProgress,
  parseExplicitRequestedRepeatCount,
} from "./ui-progress.js";
import { StreamingCommandEmitter } from "./streaming-emitter.js";

export interface ConfirmTokenBinding extends GuardianBinding {
  readonly sessionId?: string;
  readonly turnId: string;
  readonly actionId: string;
  readonly expiresAtMs: number;
}

export interface PlannerDispatchSink {
  sendLabelUpdated(
    state: SkydiveBuddyState,
    label: string,
    detail?: string,
    axTableId?: string,
    frameSeq?: number,
    prepareLabels?: DrawingSurface["area"],
  ): void;
  sendSafetyStarted(cmdId: string, checkId: string): void;
  sendSafetyFinished(
    cmdId: string,
    verdict: SafetyVerdict,
    checkId: string,
    outcome: GuardianOutcome,
  ): void;
  sendCommands(
    data: ComputerCommandsData,
    mouseHeld?: boolean,
    receiptDeadline?: number,
  ): boolean | void;
  sendTurnCancel?(reason: string): void;
  sendHold?(data: ComputerHoldData): boolean | void;
  sendInspectRequest?(data: ComputerInspectRequestData): boolean | void;
  sendConfirmRequest(
    confirmId: string,
    cmdId: string,
    summary: string,
    countdownS: number,
    binding: ConfirmTokenBinding,
  ): void;
  sendSay(text: string, speak: boolean): void;
  onResume?(): void;
  recordNote?(text: string): void;
  runMemoryCommand?(
    verb: "task" | "files",
    args: readonly (string | number)[],
  ): string;
  sendInkDraw(data: InkDrawData): void;
  sendInkClear(): void;
}

export interface ExecutedCommandRecord {
  readonly cmdId: string;
  readonly command: ParsedCommand;
  readonly verdict: SafetyVerdict;
  readonly executed: boolean;
  readonly globalCommand?: ComputerCommandItem;
  readonly commandResult?: ComputerCommandResultsData;
}

export type MonotonicClockDomain =
  | "engine_monotonic_ms"
  | "companion_monotonic_ms";

export type AppLaunchTimeoutClassification =
  | "app_not_launched"
  | "screenshot_timeout"
  | "target_mismatch";

export interface StepTiming {
  source?: "model" | "instant" | "follow";
  clockDomain?: MonotonicClockDomain;
  followLimit?: number;
  labelReadMs?: number;
  actionFrameSeq?: number;
  readonly frameSeq: number;
  stepStartMonoMs?: number;
  screenReadyMonoMs?: number;
  modelFirstChunkMonoMs?: number;
  candidateSelectedMonoMs?: number;
  nativeDispatchMonoMs?: number;
  receiptMonoMs?: number;
  uiEffectConfirmedMonoMs?: number;
  companionClockDomain?: "companion_monotonic_ms";
  companionFrameCaptureMonoMs?: number;
  companionReceivedMonoMs?: number;
  companionStartedMonoMs?: number;
  companionCompletedMonoMs?: number;
  frameAgeAtDispatchMs?: number;
  frameAgeClockDomain?: MonotonicClockDomain;
  launchTimeoutClassification?: AppLaunchTimeoutClassification;
  refreshFrameOnly?: boolean;
  connectionCold?: boolean;
  inputReadyMs?: number;
  firstDeltaMs?: number;
  finishReason?: ModelTurnUsage["finishReason"];
  rawResponsePresent?: boolean;
  rawFirstDeltaMs?: number;
  reasoningExtractionCount?: number;
  deltaCount?: number;
  maxDeltaGapMs?: number;
  captureToQueueMs?: number;
  firstLineMs?: number;
  firstDispatchMs?: number;
  firstAckMs?: number;
  modelMs?: number;
  settleMs?: number;
  postFrameSeq?: number;
  screenUnchangedAfterAction?: boolean;
  unchangedSteps?: number;
  alternativeRequired?: boolean;
  captureAfterAckMs?: number;
  axWaitMs?: number;
  axFrameSeq?: number;
  replacedByFrameSeq?: number;
  roiRefined?: boolean;
}

interface StepObservation {
  readonly mailRescanned?: boolean;
  /** Compare snapshots before display filtering. Only ax supplies handles. */
  readonly mailSource?: AxElementsData;
  readonly visualLabels?: MediaFrameMetaData["visual_labels"];
  readonly frameMeta?: MediaFrameMetaData;
  readonly canvasOwner?: string;
  readonly composition: MultiDisplayComposition;
  readonly ax?: AxElementsData;
}

export interface TurnTelemetry {
  readonly clockDomain?: MonotonicClockDomain;
  readonly speechStoppedMonoMs?: number;
  readonly finalTranscriptMonoMs?: number;
  readonly planStartMonoMs?: number;
  readonly screenReadyMonoMs?: number;
  readonly modelFirstChunkMonoMs?: number;
  readonly candidateSelectedMonoMs?: number;
  readonly nativeDispatchMonoMs?: number;
  readonly receiptMonoMs?: number;
  readonly uiEffectConfirmedMonoMs?: number;
  readonly uiEffectConfirmedMs?: number;
  readonly firstCorrectCommandMs?: number;
  readonly pageHitMs?: number;
  readonly frameAgeAtDispatchMs?: number;
  readonly frameAgeClockDomain?: MonotonicClockDomain;
  readonly companionSubmittedMonoMs?: number;
  readonly launchTimeoutClassification?: AppLaunchTimeoutClassification;
  readonly refreshFrameOnly?: boolean;
  readonly connectionCold?: boolean;
  readonly rateLimited?: boolean;
  readonly steps?: readonly StepTiming[];
  readonly turnsUsed: number;
  readonly ttftMs?: number;
  readonly firstOutputMs?: number;
  readonly ttfaMs?: number;
  readonly totalMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly parseErrorCount: number;
  readonly emptyActionCount: number;
  readonly validationRetryCount: number;
  readonly compactionWindowIndex?: number;
  readonly compactions?: readonly { step: number; window: number }[];
  readonly compactionPolicy?: CompactionPolicy;
  readonly inputTokensReported?: boolean;
  readonly sideEffectEpoch?: number;
  readonly instantFastPath?: boolean;
  readonly roiRefinedCount?: number;
  readonly roiCacheHitCount?: number;
  readonly roiShadowHitCount?: number;
  readonly axCandidateSelection?: {
    readonly mode: AxCandidateSelectorMode;
    readonly modelMode: AxCandidateSelectionResult["modelMode"];
    readonly status: AxCandidateSelectionResult["status"];
    readonly selectedSlot?: number;
    readonly selectedElementN?: number;
    readonly probability?: number;
    readonly orderShuffleTested: boolean;
    readonly orderShuffleConsistent?: boolean;
    readonly twinDisambiguated: boolean;
    readonly staleRereadCount: number;
    readonly preDispatchInvalidationReason?: string;
    readonly overheadMs: number;
    readonly fromSpeculativePreselect?: boolean;
  };
}

/**
 * Detects repeating action cycles of period k = 1, 2, or 3 at the tail of
 * normalized turn signatures (`A->A`, `A->B->A->B`, `A->B->C->A->B->C`).
 * Returns the smallest matching cycle period (1..3), or 0 when no cycle exists.
 */
export function detectActionCycle(signatures: readonly string[]): number {
  const len = signatures.length;
  for (let k = 1; k <= 3; k += 1) {
    if (len < 2 * k) continue;
    let match = true;
    for (let i = 0; i < k; i += 1) {
      if (signatures[len - k + i] !== signatures[len - 2 * k + i]) {
        match = false;
        break;
      }
    }
    if (match) return k;
  }
  return 0;
}

export interface TurnRunResult {
  readonly turnId: string;
  readonly ok: boolean;
  readonly cancelledReason?: string;
  readonly error?: string;
  readonly errorCode?: string;
  readonly doneSummary?: string;
  readonly telemetry?: TurnTelemetry;
  readonly records: readonly ExecutedCommandRecord[];
  readonly parseErrors: readonly {
    readonly line: string;
    readonly code: string;
    readonly error: string;
  }[];
}

export type TargetPatchSamplePhase =
  | "plan"
  | "before_confirm"
  | "after_approve"
  | "before_mouse_down";

export interface DualSessionProposal {
  readonly proposalId: string;
  readonly lane: "A" | "B";
  readonly modelId: string;
  readonly modelName: string;
  readonly taskId: number | string;
  readonly turnId: string;
  readonly frameSeq: number;
  readonly displayGen: number;
  readonly windowId: string;
  readonly sideEffectEpoch: number;
  readonly lines: readonly string[];
  readonly commands: readonly ParsedCommand[];
  readonly proposedAtMonoMs: number;
  readonly frameCaptureMonoMs: number | undefined;
  readonly frameAgeAtProposalMs: number | undefined;
  readonly usage: ModelTurnUsage;
}

export type DualSessionRejectionReason =
  | "arbiter_epoch_invalidated"
  | "task_mismatch"
  | "stale_frame_seq"
  | "display_gen_mismatch"
  | "window_mismatch"
  | "side_effect_epoch_mismatch"
  | "turn_cancelled_or_takeover"
  | "duplicate_sibling_epoch"
  | "empty_or_invalid_proposal";

export interface DualSessionShadowComparisonRecord {
  readonly turnId: string;
  readonly taskId: number | string;
  readonly frameSeq: number;
  readonly sideEffectEpoch: number;
  readonly firstValidCandidateLane: "A" | "B" | "none";
  readonly laneAProposalMs?: number;
  readonly laneBProposalMs?: number;
  readonly laneAFrameAgeMs?: number;
  readonly laneBFrameAgeMs?: number;
  readonly laneACommandLine?: string;
  readonly laneBCommandLine?: string;
  readonly duplicateProposal: boolean;
  readonly shadowInjectedCount: 0;
  readonly laneAUsage?: ModelTurnUsage;
  readonly laneBUsage?: ModelTurnUsage;
}

export interface DualSessionArbiterMetricsSnapshot {
  readonly mode: DualSessionArbiterMode;
  readonly arbiterGeneration: number;
  readonly laneBSpawnedCount: number;
  readonly proposalsEvaluatedCount: number;
  readonly admittedLaneACount: number;
  readonly admittedLaneBCount: number;
  readonly duplicateSiblingsDiscardedCount: number;
  readonly staleProposalsRejectedCount: number;
  readonly shadowComparisonsCount: number;
  readonly shadowLaneBFasterCount: number;
  readonly shadowInjectedCount: number;
  readonly rejectionsByReason: Readonly<
    Record<DualSessionRejectionReason, number>
  >;
  readonly laneBInputTokens: number;
  readonly laneBCachedInputTokens: number;
  readonly laneBOutputTokens: number;
}

function createEmptyDualSessionRejections(): Record<
  DualSessionRejectionReason,
  number
> {
  return {
    arbiter_epoch_invalidated: 0,
    task_mismatch: 0,
    stale_frame_seq: 0,
    display_gen_mismatch: 0,
    window_mismatch: 0,
    side_effect_epoch_mismatch: 0,
    turn_cancelled_or_takeover: 0,
    duplicate_sibling_epoch: 0,
    empty_or_invalid_proposal: 0,
  };
}

/**
 * Pure proposal-only lane collector for Experiment 07.
 * Holds ZERO reference to PlannerDispatchSink, TurnExecutionQueue, SafetyGate,
 * or any native actuator/device handle.
 */
async function collectIsolatedLaneProposal(params: {
  readonly proposalId: string;
  readonly lane: "A" | "B";
  readonly adapter: ModelAdapter;
  readonly input: PlannerTurnInput;
  readonly taskId: number | string;
  readonly turnId: string;
  readonly frameSeq: number;
  readonly displayGen: number;
  readonly windowId: string;
  readonly sideEffectEpoch: number;
  readonly frameCaptureMonoMs: number | undefined;
  readonly coordinateSpace: ResolvedCoordinateSpace;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly allowExtendedAnnotationAliases: boolean;
  readonly nowMs: () => number;
  readonly signal: AbortSignal;
  readonly taskSignal?: AbortSignal;
}): Promise<{
  readonly proposal?: DualSessionProposal;
  readonly error?: unknown;
  readonly usage: ModelTurnUsage;
}> {
  let usage: ModelTurnUsage = {};
  const effectiveTaskSignal = params.taskSignal ?? params.signal;
  const laneInput: PlannerTurnInput = {
    ...params.input,
    taskSignal: effectiveTaskSignal,
    generationSignal: params.signal,
    canvasReplacement:
      params.lane === "B" ? undefined : params.input.canvasReplacement,
    midTurnSteerPolicy:
      params.lane === "B" ? undefined : params.input.midTurnSteerPolicy,
    onUsage: (u) => {
      usage = u;
      params.input.onUsage?.(u);
    },
  };
  const parser = new LineParser({
    coordinateSpace: params.coordinateSpace,
    maxWidth: params.maxWidth,
    maxHeight: params.maxHeight,
    allowExtendedAnnotationAliases: params.allowExtendedAnnotationAliases,
  });
  const commands: ParsedCommand[] = [];
  let sawParseError = false;
  try {
    for await (const chunk of params.adapter.planStream(
      laneInput,
      effectiveTaskSignal,
    )) {
      if (params.signal.aborted) break;
      for (const out of parser.push(chunk)) {
        const repaired = parser.repairDone(out);
        if (!repaired.ok) {
          sawParseError = true;
          break;
        }
        commands.push(repaired.command);
      }
      if (sawParseError) break;
    }
    if (!params.signal.aborted && !sawParseError) {
      for (const out of parser.flush()) {
        const repaired = parser.repairDone(out);
        if (!repaired.ok) {
          sawParseError = true;
          break;
        }
        commands.push(repaired.command);
      }
    }
  } catch (error) {
    return { proposal: undefined, error, usage };
  }
  if (params.signal.aborted || sawParseError || commands.length === 0) {
    return { proposal: undefined, usage };
  }
  const proposedAtMonoMs = params.nowMs();
  const frameAgeAtProposalMs =
    params.frameCaptureMonoMs !== undefined
      ? Math.max(0, proposedAtMonoMs - params.frameCaptureMonoMs)
      : undefined;
  return {
    proposal: {
      proposalId: params.proposalId,
      lane: params.lane,
      modelId: params.adapter.id,
      modelName: params.adapter.model,
      taskId: params.taskId,
      turnId: params.turnId,
      frameSeq: params.frameSeq,
      displayGen: params.displayGen,
      windowId: params.windowId,
      sideEffectEpoch: params.sideEffectEpoch,
      lines: commands.map((c) => c.line),
      commands,
      proposedAtMonoMs,
      frameCaptureMonoMs: params.frameCaptureMonoMs,
      frameAgeAtProposalMs,
      usage,
    },
    usage,
  };
}

export interface MidTurnSteerMetricsSnapshot {
  readonly policy: MidTurnSteerPolicy;
  readonly midTurnReplacementsDetected: number;
  readonly steerAttemptCount: number;
  readonly steerAcceptedCount: number;
  readonly steerImageEchoedCount: number;
  readonly steerRejectedCount: number;
  readonly turnAlreadyEndedCount: number;
  readonly turnIdMismatchCount: number;
  readonly revisedAnswerInvalidCount: number;
  readonly prewarmedStandbyPromotedCount: number;
  readonly cancelReopenCount: number;
  readonly oldCommandsSealedCount: number;
}

export type InterruptionTimelineEventKind =
  | "fence_closed"
  | "queue_invalidated"
  | "release_dispatched"
  | "confirm_cancelled"
  | "model_aborted"
  | "fresh_reobserved";

export interface InterruptionTimelineEntry {
  readonly event: InterruptionTimelineEventKind;
  readonly revision: number;
  readonly monoMs: number;
  readonly reason?: string;
  readonly frameSeq?: number;
}

function truncateActionLabelInline(raw: string, maxLen = 22): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}\u2026`;
}

/**
 * Formats a concise human-readable action progress caption for the bottom
 * floating `WorkingPill` (Port C `command-dispatcher.ts` parity).
 */
export function formatActionProgressLabel(
  command: ParsedCommand,
  ax?: AxElementsData,
): string | undefined {
  const el =
    command.elementIndex !== undefined
      ? ax?.elements.find((e) => e.n === command.elementIndex)
      : undefined;
  const elName = el?.name?.trim();
  switch (command.verb) {
    case "open": {
      const target =
        typeof command.args[0] === "string"
          ? command.args[0].trim()
          : command.text?.trim();
      return target
        ? `Opening ${truncateActionLabelInline(target, 20)}`
        : "Opening app";
    }
    case "type":
    case "set_value": {
      if (el?.role === "AXSecureTextField") return "Typing";
      const text = command.text?.trim();
      return text
        ? `Typing "${truncateActionLabelInline(text, 16)}"`
        : "Typing";
    }
    case "press": {
      if (elName) return `Pressing "${truncateActionLabelInline(elName, 16)}"`;
      const combo = command.keys?.join("+");
      return combo
        ? `Pressing ${truncateActionLabelInline(combo, 18)}`
        : "Pressing key";
    }
    case "click":
      return elName
        ? `Clicking "${truncateActionLabelInline(elName, 16)}"`
        : "Clicking";
    case "double":
      return elName
        ? `Double-clicking "${truncateActionLabelInline(elName, 12)}"`
        : "Double-clicking";
    case "focus":
      return elName
        ? `Focusing "${truncateActionLabelInline(elName, 16)}"`
        : "Focusing";
    case "drag":
      return "Dragging";
    case "scroll":
    case "scroll_to":
      return "Scrolling";
    case "move":
      return "Moving pointer";
    case "inspect":
      return "Inspecting screen";
    case "menu": {
      const item = command.text?.trim();
      return item
        ? `Menu ${truncateActionLabelInline(item, 20)}`
        : "Opening menu";
    }
    case "wait":
      return "Waiting";
    default:
      return undefined;
  }
}

export interface TargetPatchSampleRequest {
  readonly phase: TargetPatchSamplePhase;
  readonly frameSeq: number;
  readonly point: { readonly x: number; readonly y: number };
  readonly endpoint: "start" | "end";
  readonly command: ParsedCommand;
  readonly frameMeta?: MediaFrameMetaData;
  readonly ax?: AxElementsData;
}

export interface PlannerLoopOptions {
  readonly model: ModelAdapter;
  readonly safetyGate: SafetyGate;
  readonly composition: MultiDisplayComposition;
  readonly fence: DisplayFrameFence;
  readonly frameRing: FrameRing;
  readonly sink: PlannerDispatchSink;
  readonly logger?: SkydiveLogger;
  readonly appNotes?: AppNotesStore;
  readonly turnTimeoutMs?: number;
  readonly awaitCommandResults?: boolean;
  readonly commandResultTimeoutMs?: number;
  readonly maxTurns?: number;
  readonly settleTimeoutMs?: number;
  readonly getCompanionCapabilities?: () => ReadonlySet<string>;
  readonly getSessionId?: () => string | undefined;
  readonly enableTwoStageRoiRefinement?: boolean;
  readonly cropRoi?: (
    roiRect: readonly [number, number, number, number],
    frame: CompleteFrame,
  ) => Promise<Uint8Array | undefined> | Uint8Array | undefined;
  readonly onSecurityBlocked?: (event: {
    readonly code: string;
    readonly line: string;
    readonly turnId: string;
  }) => void;
  readonly unrestrictedExecution?: boolean;
  readonly defaultMaxOutputTokens?: number;
  readonly defaultEnableThinking?: boolean;
  readonly defaultReasoningEffort?: string;
  readonly nowMs?: () => number;
  /** One-click rollback switch (defaults to false): reverts 01A/04/05/09 to baseline off/false. */
  readonly disableDefaultOptimizations?: boolean;
  /** Opt-in connection warm-up toggle (Exp 01; defaults to false for instant rollback). */
  readonly connectionWarmupEnabled?: boolean;
  /** Exp 04 flag (defaults to true; rollback via disableDefaultOptimizations or false): unblock 4th+ click only on explicit >3 repeat request with verified semantic value progression. */
  readonly allowVerifiedRequestedRepeat?: boolean;
  /** Exp 04 flag (defaults to true; rollback via disableDefaultOptimizations or false): carry UIProgress snapshot across consecutive turns of the same task/window/display until switch or takeover. */
  readonly carryProgressAcrossTaskTurns?: boolean;
  /** Exp 05 flag (defaults to true; rollback via disableDefaultOptimizations or false): enforce strict 3-phase target-swap and 16x16 luma-patch verification before confirm, after approve, and before mouseDown. */
  readonly enforceTargetSwapPreDownGuard?: boolean;
  readonly sampleTargetLumaPatch?: (
    request: TargetPatchSampleRequest,
  ) => TargetLumaPatch | undefined;
  readonly targetPatchVerifyOptions?: VerifyTargetLumaPatchOptions;
  /** Port B rollback flag (defaults to true): enable extended annotation aliases & named colors in LineParser. */
  readonly allowExtendedAnnotationAliases?: boolean;
  /** Port C overlay rollback flag (defaults to true): emit human-readable action captions (`Opening ...`, `Clicking ...`) instead of raw DSL verbs. */
  readonly formatActionLabels?: boolean;
  /** Port C interruption rollback flag (defaults to true): enforce fence-first cancel ordering (`fence -> queue -> release -> confirm -> abort`) and post-interrupt fresh re-observation request. */
  readonly enforceStrictInterruptionReleaseFence?: boolean;
  /** Optional strict post-interrupt fresh-frame requirement (defaults to false for static 1-frame mocks; true rejects pre-interrupt frame_seq on resume). */
  readonly requirePostInterruptFreshFrame?: boolean;
  /** Port D cross-display rollback flag (defaults to true): halt current step, drop old-display commands, wait for fresh new-display frame, and replan on mid-turn display switch (`false` rolls back to `stale_display_frame` turn cancellation). */
  readonly replanOnMidTurnDisplaySwitch?: boolean;
  /** Exp 01A rollback flag (defaults to "off"): Skyfall 51+none AX candidate selector mode. */
  readonly axCandidateSelectorMode?: AxCandidateSelectorMode;
  readonly axCandidateSelectorOptions?: AxCandidateSelectorConfig;
  /** Exp 02 rollback flag (defaults to "baseline_12_to_6"): cross-turn history compaction policy. */
  readonly compactionPolicy?: CompactionPolicy;
  readonly getHasPendingMemoryActions?: () => boolean;
  /** Exp 09 rollback flag (defaults to "off"): byte-verified per-task ROI localization cache mode. */
  readonly roiGroundingCacheMode?: RoiGroundingCacheMode;
  readonly roiGroundingCacheOptions?: RoiGroundingCacheOptions;
  /** Exp 06 rollback flag (defaults to "off"): mid-turn target-swap steer policy. */
  readonly midTurnSteerPolicy?: MidTurnSteerPolicy;
  /** Exp 07 rollback flag (MUST default to "off"): dual-session proposal arbiter mode. */
  readonly dualSessionArbiterMode?: DualSessionArbiterMode;
  /** Exp 07 optional isolated secondary ModelAdapter instance for Lane B (holds zero device/sink handle). */
  readonly secondaryLaneModel?: ModelAdapter;
}

interface PendingConfirm {
  readonly checkId: string;
  readonly confirmId: string;
  readonly cmdId: string;
  readonly sessionId?: string;
  readonly turnId: string;
  readonly actionId: string;
  readonly requiresStrictBinding: boolean;
  readonly expiresAtMs: number;
  readonly expiresAtMonoMs: number;
  readonly resolve: (outcome: ConfirmPromptOutcome) => void;
  timer: NodeJS.Timeout | undefined;
}

interface PendingCommandResult {
  readonly cmdId: string;
  readonly resolve: (result: ComputerCommandResultsData) => void;
  timer: NodeJS.Timeout;
}

const textEntryFeedback: Readonly<Record<string, string>> = {
  entry_not_requested:
    "Only activate the requested controls. Do not type or send keyboard shortcuts. Verify the result and finish if complete.",
  single_click_required:
    "The request allows one click. A multiple click was blocked. Use one click on the requested control.",
  single_click_complete:
    "The requested single click already succeeded. Check its result and finish without another activation.",
  wrong_activation_target:
    "The selected control does not match the requested name. Check its label before clicking.",
  primary_click_required:
    "Use one left click or press the named button. Do not drag or use a context menu.",
  save_complete:
    "Save already succeeded. Check the result and finish without saving again.",
  text_already_entered:
    "This text was entered successfully. Check the result and advance without typing again.",
  field_not_focused:
    "Text was not entered. Click the requested input field first or type using its element number.",
  wrong_entry_field:
    "This is not the requested field. Locate the named field again before editing.",
  replace_before_save:
    "The requested text has not been entered. Write the field before saving or submitting.",
  replace_entire_field:
    "Replace all existing text. Use set_value on the requested field if supported, or focus it and select all its contents first.",
  move_does_not_focus:
    "Text was not entered. Moving the pointer does not focus a field. Click the intended field or type using its element number.",
};

interface PressReceipt {
  readonly safeToRepeat: boolean;
  readonly dispatchedAtSeq: number;
  readonly result?: ComputerCommandResultsData;
}

function lowRiskPress(verdict: SafetyVerdict): boolean {
  return (
    verdict.outcome === "allow" &&
    (verdict.riskClass === "INTERACTIVE_STANDARD" ||
      verdict.riskClass === "PROVABLY_SAFE_READONLY")
  );
}

// A control label or number alone cannot establish the containing window.
function controlSurface(
  table: AxElementsData,
  stableIds = false,
  includeScrollAreas = false,
): string {
  return JSON.stringify(
    table.elements
      .filter(
        (el) =>
          el.role === "AXWindow" ||
          (includeScrollAreas && el.role === "AXScrollArea") ||
          el.role === "AXWebArea" ||
          el.role === "AXSheet" ||
          el.role === "AXDialog" ||
          el.role === "AXMenu",
      )
      .map((el) => [
        el.role,
        el.name,
        el.role === "AXScrollArea" ? undefined : el.value,
        el.ax_identifier,
        el.bounds,
        stableIds ? el.n : undefined,
      ]),
  );
}

// Never transfer a repeated press to a look-alike control in another
// window, page or sheet. The planner can re-observe a changed surface.
function sameNamedTarget(
  before: AxElementsData,
  after: AxElementsData,
  button: AxElementEntry,
): boolean {
  if (
    before.truncated ||
    after.truncated ||
    button.in_dialog ||
    !button.name.trim() ||
    before.target_pid !== after.target_pid ||
    before.target_bundle_id !== after.target_bundle_id ||
    after.table_id === before.table_id
  )
    return false;
  function unique(table: AxElementsData): boolean {
    const targets = table.elements.filter(
      (el) =>
        el.role === button.role &&
        el.name === button.name &&
        el.ax_identifier === button.ax_identifier,
    );
    const next = targets[0];
    return (
      targets.length === 1 &&
      !!next &&
      !next.in_dialog &&
      next.enabled !== false &&
      next.bounds.every((value, i) => value === button.bounds[i])
    );
  }
  return (
    unique(before) &&
    unique(after) &&
    controlSurface(before) === controlSurface(after)
  );
}

// AXStableIDMapper does not reuse retired numbers within a chain. A new
// draft can have the same title, controls and bounds as the preceding one.
function sameMailSnapshot(
  before: AxElementsData,
  after: AxElementsData,
): boolean {
  return (
    !!before.chain_id?.trim() &&
    before.chain_id === after.chain_id &&
    !before.truncated &&
    !after.truncated &&
    !AXTreeDiffer.materiallyChanged(before, after) &&
    before.elements.every((el, i) => {
      const next = after.elements[i]!;
      return el.n === next.n && el.bounds.every((v, j) => next.bounds[j] === v);
    })
  );
}

function isPostPressFrame(
  frame: CompleteFrame | undefined,
  press: PressReceipt,
): boolean {
  const { result, dispatchedAtSeq } = press;
  if (
    !press.safeToRepeat ||
    !frame ||
    !result ||
    !commandSucceeded(result) ||
    (result.code && result.code !== "ok")
  )
    return false;
  const post = result.post_state;
  if (
    post?.focus_changed ||
    post?.app_activated ||
    post?.window_opened ||
    post?.menu_invoked
  )
    return false;
  const completed = result.completed_monotonic_ms;
  const settled = result.post_state?.settled_frame_seq;
  return (
    frame.seq > dispatchedAtSeq &&
    frame.meta.tile_budget_tier !== "inspect" &&
    (completed !== undefined || settled !== undefined) &&
    (completed === undefined ||
      (frame.meta.capture_monotonic_ms ?? -1) >= completed) &&
    (settled === undefined || frame.seq >= settled)
  );
}

interface HeldInputOwner {
  readonly mode: "drive" | "background";
  readonly targetBundleId?: string;
  readonly awaitCommandResults: boolean;
}

interface PendingInputRelease {
  readonly owner: HeldInputOwner;
  readonly cmdId: string;
  readonly receipt: Promise<ComputerCommandResultsData>;
  settled?: Promise<boolean>;
  retry?: boolean;
}

interface ActiveTurnState {
  readonly turnId: string;
  readonly userText: string;
  readonly abort: AbortController;
  readonly timeout: PausableTimeout;
  frameGen: number;
  readonly screenFreeReply: boolean;
  readonly readScreen: boolean;
  haltStepOnDisplayTransition?: () => void;
  speechSeq?: number;
  launch?: AppLaunchObservation;
  peek?: { readonly displayId: number; readonly requestId: string };
  bundleId: string | undefined;
  cancelledReason: string | undefined;
  held?: HeldInputOwner;
  /** A speech resume must re-observe even when no keys were held. */
  refreshAfterSpeech?: boolean;
  /** A pointer move alone never establishes a keyboard target. */
  hoverWithoutFocus?: boolean;
  /** The native placement is still checked independently at the actual cursor. */
  pointerPlacement?: {
    readonly target: NonNullable<ComputerCommandItem["target"]>;
    readonly frameGen: number;
    readonly pid?: number;
  };
  fieldEntry?: FieldEntry;
  itemEditor?: ItemEditor;
  readonly activation: ReturnType<typeof activationRequest>;
  activationStatus?: "sent" | "completed";
}

const REPLY_VERBS = new Set(["answer", "say", "done"]);

const CAPABILITY_GATED_VERBS = new Set([
  "menu",
  "set_value",
  "select",
  "scroll_to",
]);

const HOLD_STALE_REPLAN_MS = 800;

function matchesOpenTarget(
  requested: string,
  activated: string | undefined,
): boolean {
  if (!activated) return false;
  const req = requested
    .trim()
    .toLowerCase()
    .replace(/\.app$/, "");
  const act = activated
    .trim()
    .toLowerCase()
    .replace(/\.app$/, "");
  if (!req || !act) return false;
  if (act === req) return true;
  const lastSegment = act.split(".").at(-1);
  return lastSegment === req;
}

export function classifyAppLaunchTimeout(options: {
  readonly expectedBundleId?: string;
  readonly expectedApp?: string;
  readonly receipt?: ComputerCommandResultsData;
  readonly observedFrameMeta?: MediaFrameMetaData;
  readonly liveFrontmostBundleId?: string;
  readonly liveCapturePid?: number;
}): AppLaunchTimeoutClassification {
  const {
    expectedBundleId,
    expectedApp,
    receipt,
    observedFrameMeta,
    liveFrontmostBundleId,
    liveCapturePid,
  } = options;
  if (
    !receipt ||
    !commandSucceeded(receipt) ||
    receipt.aborted_at !== undefined
  ) {
    const wrongOpen =
      (expectedBundleId &&
        receipt?.observed?.open &&
        receipt.observed.open !== expectedBundleId) ||
      (expectedBundleId &&
        receipt?.post_state?.app_activated &&
        receipt.post_state.app_activated !== expectedBundleId);
    return wrongOpen ? "target_mismatch" : "app_not_launched";
  }
  const openBundle = receipt.observed?.open;
  const activated = receipt.post_state?.app_activated;
  if (expectedBundleId) {
    const pid = Number(receipt.observed?.open_pid);
    if (
      (openBundle !== undefined && openBundle !== expectedBundleId) ||
      (activated !== undefined && activated !== expectedBundleId)
    ) {
      return "target_mismatch";
    }
    if (
      openBundle === undefined ||
      activated === undefined ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      String(pid) !== receipt.observed?.open_pid
    ) {
      return "app_not_launched";
    }
    if (!observedFrameMeta) {
      return "screenshot_timeout";
    }
    if (
      observedFrameMeta.capture_pid !== pid ||
      observedFrameMeta.capture_bundle_id !== expectedBundleId ||
      observedFrameMeta.frontmost_bundle_id !== expectedBundleId ||
      (liveFrontmostBundleId !== undefined &&
        liveFrontmostBundleId !== expectedBundleId) ||
      (liveCapturePid !== undefined && liveCapturePid !== pid)
    ) {
      return "target_mismatch";
    }
    return "screenshot_timeout";
  }
  if (expectedApp) {
    if (activated !== undefined && !matchesOpenTarget(expectedApp, activated)) {
      return "target_mismatch";
    }
    if (!observedFrameMeta) {
      return "screenshot_timeout";
    }
    const frontMatch =
      matchesOpenTarget(expectedApp, observedFrameMeta.frontmost_bundle_id) ||
      matchesOpenTarget(expectedApp, observedFrameMeta.frontmost_app) ||
      matchesOpenTarget(expectedApp, observedFrameMeta.capture_bundle_id);
    if (!frontMatch) {
      return "target_mismatch";
    }
  }
  return "screenshot_timeout";
}

export function canAcceptDoneLocally(options: {
  readonly step: number;
  readonly singleActionConfirmed: boolean;
  readonly actingResults: readonly {
    readonly command: ParsedCommand;
    readonly result: ComputerCommandResultsData | undefined;
  }[];
  readonly aborted: boolean;
  readonly sawAnswerVerb: boolean;
}): boolean {
  if (options.step !== 1 || options.actingResults.length !== 1) return false;
  if (!options.singleActionConfirmed) return false;
  if (options.aborted || options.sawAnswerVerb) return false;
  const entry = options.actingResults[0]!;
  const result = entry.result;
  if (
    !result ||
    !commandSucceeded(result) ||
    result.aborted_at !== undefined ||
    !result.post_state
  ) {
    return false;
  }
  const ps = result.post_state;
  if (entry.command.verb === "open" && entry.command.text) {
    return matchesOpenTarget(entry.command.text, ps.app_activated);
  }
  if (entry.command.verb === "set_value" && entry.command.text !== undefined) {
    return (
      ps.value_changed === true && ps.value_readback === entry.command.text
    );
  }
  if (entry.command.verb === "menu") {
    return ps.menu_invoked === true;
  }
  // `click` and `press`/`key` are never eligible for local done acceptance (P0.4).
  return false;
}

function commandSucceeded(result: ComputerCommandResultsData): boolean {
  return result.ok && result.status !== "skipped" && result.status !== "error";
}

class PausableTimeout {
  #remainingMs: number;
  #startedAtMs: number | undefined;
  #timer: NodeJS.Timeout | undefined;
  #paused = false;
  #fired = false;
  readonly #onTimeout: () => void;

  constructor(durationMs: number, onTimeout: () => void) {
    this.#remainingMs = Math.max(0, durationMs);
    this.#onTimeout = onTimeout;
    this.#schedule();
  }

  get isPaused(): boolean {
    return this.#paused;
  }

  pause(): void {
    if (this.#paused || this.#fired) return;
    this.#paused = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#startedAtMs !== undefined) {
      const elapsed = Date.now() - this.#startedAtMs;
      this.#remainingMs = Math.max(0, this.#remainingMs - elapsed);
      this.#startedAtMs = undefined;
    }
  }

  resume(): void {
    if (!this.#paused || this.#fired) return;
    this.#paused = false;
    this.#schedule();
  }

  clear(): void {
    this.#fired = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  #schedule(): void {
    if (this.#fired || this.#paused) return;
    this.#startedAtMs = Date.now();
    this.#timer = setTimeout(() => {
      this.#fired = true;
      this.#timer = undefined;
      this.#onTimeout();
    }, this.#remainingMs);
    this.#timer.unref();
  }
}

export class PlannerLoop {
  #model: ModelAdapter;
  #safetyGate: SafetyGate;
  readonly #composition: MultiDisplayComposition;
  readonly #fence: DisplayFrameFence;
  readonly #frameRing: FrameRing;
  readonly #sink: PlannerDispatchSink;
  readonly #logger: SkydiveLogger;
  readonly #appNotes?: AppNotesStore;
  readonly #turnTimeoutMs: number;
  readonly #awaitCommandResults: boolean;
  readonly #commandResultTimeoutMs: number;
  readonly #defaultMaxTurns: number | undefined;
  readonly #settleTimeoutMs: number;
  readonly #getCompanionCapabilities: (() => ReadonlySet<string>) | undefined;
  readonly #getSessionId: (() => string | undefined) | undefined;
  readonly #enableTwoStageRoiRefinement: boolean;
  readonly #cropRoi:
    | ((
        roiRect: readonly [number, number, number, number],
        frame: CompleteFrame,
      ) => Promise<Uint8Array | undefined> | Uint8Array | undefined)
    | undefined;
  readonly #onSecurityBlocked:
    | ((event: {
        readonly code: string;
        readonly line: string;
        readonly turnId: string;
      }) => void)
    | undefined;
  readonly #unrestrictedExecution: boolean;
  readonly #defaultMaxOutputTokens?: number;
  readonly #defaultEnableThinking?: boolean;
  readonly #defaultReasoningEffort?: string;
  readonly #nowMs: () => number;
  readonly #connectionWarmupEnabled: boolean;
  #allowVerifiedRequestedRepeat: boolean;
  #carryProgressAcrossTaskTurns: boolean;
  #enforceTargetSwapPreDownGuard: boolean;
  readonly #sampleTargetLumaPatch?: (
    request: TargetPatchSampleRequest,
  ) => TargetLumaPatch | undefined;
  readonly #targetPatchVerifyOptions?: VerifyTargetLumaPatchOptions;
  readonly #allowExtendedAnnotationAliases: boolean;
  readonly #formatActionLabels: boolean;
  readonly #enforceStrictInterruptionReleaseFence: boolean;
  readonly #requirePostInterruptFreshFrame: boolean;
  readonly #replanOnMidTurnDisplaySwitch: boolean;
  #axCandidateSelectorMode: AxCandidateSelectorMode;
  readonly #axCandidateSelector: AXCandidateSelector;
  #compactionPolicy: CompactionPolicy;
  readonly #getHasPendingMemoryActions?: () => boolean;
  #roiGroundingCacheMode: RoiGroundingCacheMode;
  readonly #roiGroundingCache: RoiGroundingCache;
  #midTurnSteerPolicy: MidTurnSteerPolicy;
  #midTurnReplacementsDetected = 0;
  #steerAttemptCount = 0;
  #steerAcceptedCount = 0;
  #steerImageEchoedCount = 0;
  #steerRejectedCount = 0;
  #turnAlreadyEndedCount = 0;
  #turnIdMismatchCount = 0;
  #revisedAnswerInvalidCount = 0;
  #cancelReopenCount = 0;
  #oldCommandsSealedCount = 0;
  #dualSessionArbiterMode: DualSessionArbiterMode;
  #secondaryLaneModel?: ModelAdapter;
  #autoSecondaryLaneModel?: ModelAdapter;
  #arbiterGeneration = 0;
  #proposalCounter = 0;
  #laneBSpawnedCount = 0;
  #proposalsEvaluatedCount = 0;
  #admittedLaneACount = 0;
  #admittedLaneBCount = 0;
  #duplicateSiblingsDiscardedCount = 0;
  #staleProposalsRejectedCount = 0;
  #shadowComparisonsCount = 0;
  #shadowLaneBFasterCount = 0;
  readonly #shadowInjectedCount = 0;
  #dualSessionRejections = createEmptyDualSessionRejections();
  #laneBInputTokens = 0;
  #laneBCachedInputTokens = 0;
  #laneBOutputTokens = 0;
  readonly #shadowComparisonLog: DualSessionShadowComparisonRecord[] = [];
  readonly #activeLaneBAborts = new Set<AbortController>();
  readonly #activeLaneBCleanups = new Set<Promise<unknown>>();
  #ephemeralRoiTaskCounter = 0;
  #interruptionRevision = 0;
  #pendingPostCancelReobserveSeq = 0;
  readonly #interruptionTimeline: InterruptionTimelineEntry[] = [];
  readonly #queue = new TurnExecutionQueue();

  #turnCounter = 0;
  #cmdCounter = 0;
  #actionCounter = 0;
  #batchSeq = 0;
  #inspectCounter = 0;
  #confirmCounter = 0;
  readonly #consumedConfirmTokens = new Set<string>();
  #holdEpoch = 0;
  #holdStartedAtMs = 0;
  #holdFrameSeq = 0;
  #holdAxTableId: string | undefined;
  #holdStaleInvalidated = false;
  #lastInterruptMonotonicMs = 0;
  #activeTurn: ActiveTurnState | undefined;
  #taskContext?: TaskContextState;

  resetTaskContext(nextTaskId?: number): void {
    const prevTaskId = this.#taskContext?.taskId;
    if (nextTaskId === undefined || nextTaskId !== prevTaskId) {
      this.#invalidateActiveLaneBRuns();
      if (prevTaskId !== undefined) {
        this.#roiGroundingCache.invalidateTask(prevTaskId, "task_switch");
      } else {
        this.#roiGroundingCache.invalidateAll("task_switch");
      }
      this.#taskContext = undefined;
    }
  }
  #pendingConfirm: PendingConfirm | undefined;
  #pendingResults = new Map<string, PendingCommandResult>();
  #pendingRelease: PendingInputRelease | undefined;
  #speechHeld = false;
  #speechHoldResolvers: Array<() => void> = [];
  #idleResolvers: Array<() => void> = [];
  #commandDrainResolvers: Array<() => void> = [];
  #userInteractionYielded = false;
  #takeoverRevision?: number;
  #takeoverEpoch = 0;
  #lastUserInteractionAtMs = 0;
  #lastUserInteractionScope = "all";

  constructor(options: PlannerLoopOptions) {
    this.#model = options.model;
    this.#safetyGate = options.safetyGate;
    this.#composition = options.composition;
    this.#fence = options.fence;
    this.#frameRing = options.frameRing;
    this.#sink = options.sink;
    this.#logger = options.logger ?? createNoopLogger();
    this.#appNotes = options.appNotes;
    this.#turnTimeoutMs = options.turnTimeoutMs ?? 60_000;
    this.#awaitCommandResults = options.awaitCommandResults ?? false;
    this.#commandResultTimeoutMs = options.commandResultTimeoutMs ?? 10_000;
    this.#defaultMaxTurns = options.maxTurns;
    this.#settleTimeoutMs = options.settleTimeoutMs ?? 1_000;
    this.#getCompanionCapabilities = options.getCompanionCapabilities;
    this.#getSessionId = options.getSessionId;
    this.#enableTwoStageRoiRefinement =
      options.enableTwoStageRoiRefinement ?? true;
    this.#cropRoi = options.cropRoi;
    this.#onSecurityBlocked = options.onSecurityBlocked;
    this.#unrestrictedExecution = options.unrestrictedExecution ?? false;
    this.#defaultMaxOutputTokens = options.defaultMaxOutputTokens;
    this.#defaultEnableThinking = options.defaultEnableThinking;
    this.#defaultReasoningEffort = options.defaultReasoningEffort;
    const enableVerifiedDefaults =
      options.disableDefaultOptimizations === false &&
      options.model.provider !== "fake";
    this.#nowMs = options.nowMs ?? (() => performance.now());
    this.#connectionWarmupEnabled = options.connectionWarmupEnabled ?? false;
    this.#allowVerifiedRequestedRepeat =
      options.allowVerifiedRequestedRepeat ?? enableVerifiedDefaults;
    this.#carryProgressAcrossTaskTurns =
      options.carryProgressAcrossTaskTurns ?? enableVerifiedDefaults;
    this.#enforceTargetSwapPreDownGuard =
      options.enforceTargetSwapPreDownGuard ?? enableVerifiedDefaults;
    this.#sampleTargetLumaPatch = options.sampleTargetLumaPatch;
    this.#targetPatchVerifyOptions = options.targetPatchVerifyOptions;
    this.#allowExtendedAnnotationAliases =
      options.allowExtendedAnnotationAliases ?? true;
    this.#formatActionLabels = options.formatActionLabels ?? true;
    this.#enforceStrictInterruptionReleaseFence =
      options.enforceStrictInterruptionReleaseFence ?? true;
    this.#requirePostInterruptFreshFrame =
      options.requirePostInterruptFreshFrame ?? false;
    this.#replanOnMidTurnDisplaySwitch =
      options.replanOnMidTurnDisplaySwitch ?? true;
    this.#axCandidateSelectorMode =
      options.axCandidateSelectorMode ??
      (enableVerifiedDefaults ? "active" : "off");
    this.#axCandidateSelector = new AXCandidateSelector({
      ...options.axCandidateSelectorOptions,
      nowMs: options.axCandidateSelectorOptions?.nowMs ?? this.#nowMs,
    });
    this.#compactionPolicy = options.compactionPolicy ?? "baseline_12_to_6";
    this.#getHasPendingMemoryActions = options.getHasPendingMemoryActions;
    this.#roiGroundingCacheMode =
      options.roiGroundingCacheMode ??
      (enableVerifiedDefaults ? "active" : "off");
    this.#roiGroundingCache = new RoiGroundingCache(
      options.roiGroundingCacheOptions,
    );
    this.#midTurnSteerPolicy = options.midTurnSteerPolicy ?? "off";
    this.#dualSessionArbiterMode = options.dualSessionArbiterMode ?? "off";
    if (
      options.secondaryLaneModel &&
      options.secondaryLaneModel === options.model
    ) {
      throw new Error(
        "Dual-session Lane B requires an isolated ModelAdapter instance distinct from primary Lane A",
      );
    }
    this.#secondaryLaneModel = options.secondaryLaneModel;
    this.#frameRing.setClock(this.#nowMs);
    this.#frameRing.onClearSensitive(() => {
      this.#roiGroundingCache.invalidateAll("clear_sensitive");
    });
  }

  get roiGroundingCacheMode(): RoiGroundingCacheMode {
    return this.#roiGroundingCacheMode;
  }

  setRoiGroundingCacheMode(mode: RoiGroundingCacheMode): void {
    this.#roiGroundingCacheMode = mode;
    if (mode === "off") {
      this.#roiGroundingCache.invalidateAll("manual");
    }
  }

  setVerifiedGuardsEnabled(enabled: boolean): void {
    this.#allowVerifiedRequestedRepeat = enabled;
    this.#carryProgressAcrossTaskTurns = enabled;
    this.#enforceTargetSwapPreDownGuard = enabled;
  }

  getRoiGroundingCache(): RoiGroundingCache {
    return this.#roiGroundingCache;
  }

  getRoiGroundingCacheMetrics(): RoiGroundingCacheMetrics {
    return this.#roiGroundingCache.getMetrics();
  }

  invalidateRoiGroundingCache(reason: RoiGroundingInvalidationReason): void {
    this.#roiGroundingCache.invalidateAll(reason);
  }

  get midTurnSteerPolicy(): MidTurnSteerPolicy {
    return this.#midTurnSteerPolicy;
  }

  setMidTurnSteerPolicy(policy: MidTurnSteerPolicy): void {
    this.#midTurnSteerPolicy = policy;
  }

  getMidTurnSteerMetrics(): MidTurnSteerMetricsSnapshot {
    const standbyPromotedCount =
      this.#model instanceof CodexCliModelAdapter
        ? this.#model.getAdapterSteerMetrics().standbyPromotedCount
        : 0;
    return {
      policy: this.#midTurnSteerPolicy,
      midTurnReplacementsDetected: this.#midTurnReplacementsDetected,
      steerAttemptCount: this.#steerAttemptCount,
      steerAcceptedCount: this.#steerAcceptedCount,
      steerImageEchoedCount: this.#steerImageEchoedCount,
      steerRejectedCount: this.#steerRejectedCount,
      turnAlreadyEndedCount: this.#turnAlreadyEndedCount,
      turnIdMismatchCount: this.#turnIdMismatchCount,
      revisedAnswerInvalidCount: this.#revisedAnswerInvalidCount,
      prewarmedStandbyPromotedCount: standbyPromotedCount,
      cancelReopenCount: this.#cancelReopenCount,
      oldCommandsSealedCount: this.#oldCommandsSealedCount,
    };
  }

  resetMidTurnSteerMetrics(): void {
    this.#midTurnReplacementsDetected = 0;
    this.#steerAttemptCount = 0;
    this.#steerAcceptedCount = 0;
    this.#steerImageEchoedCount = 0;
    this.#steerRejectedCount = 0;
    this.#turnAlreadyEndedCount = 0;
    this.#turnIdMismatchCount = 0;
    this.#revisedAnswerInvalidCount = 0;
    this.#cancelReopenCount = 0;
    this.#oldCommandsSealedCount = 0;
  }

  get dualSessionArbiterMode(): DualSessionArbiterMode {
    return this.#dualSessionArbiterMode;
  }

  setDualSessionArbiterMode(mode: DualSessionArbiterMode): void {
    this.#dualSessionArbiterMode = mode;
    if (mode === "off") {
      this.#invalidateActiveLaneBRuns();
    }
  }

  setSecondaryLaneModel(adapter: ModelAdapter | undefined): void {
    if (adapter && adapter === this.#model) {
      throw new Error(
        "Dual-session Lane B requires an isolated ModelAdapter instance distinct from primary Lane A",
      );
    }
    this.#invalidateActiveLaneBRuns();
    this.#secondaryLaneModel = adapter;
  }

  async disableDualSessionArbiterAndDrain(): Promise<void> {
    this.#dualSessionArbiterMode = "off";
    this.#invalidateActiveLaneBRuns();
    if (this.#activeLaneBCleanups.size > 0) {
      await Promise.allSettled([...this.#activeLaneBCleanups]);
    }
  }

  #resolveIsolatedSecondaryModel(
    primaryModel: ModelAdapter,
  ): ModelAdapter | undefined {
    if (this.#secondaryLaneModel) {
      if (this.#secondaryLaneModel === primaryModel) {
        throw new Error(
          "Dual-session Lane B cannot share the mutable primary ModelAdapter instance",
        );
      }
      return this.#secondaryLaneModel;
    }
    if (!this.#autoSecondaryLaneModel) {
      const cloned = primaryModel.createIsolatedLaneAdapter?.({
        id: `${primaryModel.id}-lane-b`,
      });
      if (cloned && cloned !== primaryModel) {
        this.#autoSecondaryLaneModel = cloned;
      }
    }
    return this.#autoSecondaryLaneModel;
  }

  #invalidateActiveLaneBRuns(): void {
    this.#arbiterGeneration += 1;
    for (const ctrl of [...this.#activeLaneBAborts]) {
      ctrl.abort(new Error("arbiter_epoch_invalidated"));
      this.#activeLaneBAborts.delete(ctrl);
    }
    this.#secondaryLaneModel?.release?.();
    this.#autoSecondaryLaneModel?.release?.();
  }

  #recordDualSessionRejection(reason: DualSessionRejectionReason): void {
    this.#dualSessionRejections[reason] += 1;
    if (reason === "duplicate_sibling_epoch") {
      this.#duplicateSiblingsDiscardedCount += 1;
    } else if (
      reason === "stale_frame_seq" ||
      reason === "task_mismatch" ||
      reason === "display_gen_mismatch" ||
      reason === "window_mismatch" ||
      reason === "side_effect_epoch_mismatch" ||
      reason === "arbiter_epoch_invalidated"
    ) {
      this.#staleProposalsRejectedCount += 1;
    }
  }

  #recordLaneBUsage(usage: ModelTurnUsage): void {
    if (usage.inputTokens !== undefined) {
      this.#laneBInputTokens += usage.inputTokens;
    }
    if (usage.cachedInputTokens !== undefined) {
      this.#laneBCachedInputTokens += usage.cachedInputTokens;
    }
    if (usage.outputTokens !== undefined) {
      this.#laneBOutputTokens += usage.outputTokens;
    }
  }

  getDualSessionArbiterMetrics(): DualSessionArbiterMetricsSnapshot {
    return {
      mode: this.#dualSessionArbiterMode,
      arbiterGeneration: this.#arbiterGeneration,
      laneBSpawnedCount: this.#laneBSpawnedCount,
      proposalsEvaluatedCount: this.#proposalsEvaluatedCount,
      admittedLaneACount: this.#admittedLaneACount,
      admittedLaneBCount: this.#admittedLaneBCount,
      duplicateSiblingsDiscardedCount: this.#duplicateSiblingsDiscardedCount,
      staleProposalsRejectedCount: this.#staleProposalsRejectedCount,
      shadowComparisonsCount: this.#shadowComparisonsCount,
      shadowLaneBFasterCount: this.#shadowLaneBFasterCount,
      shadowInjectedCount: this.#shadowInjectedCount,
      rejectionsByReason: { ...this.#dualSessionRejections },
      laneBInputTokens: this.#laneBInputTokens,
      laneBCachedInputTokens: this.#laneBCachedInputTokens,
      laneBOutputTokens: this.#laneBOutputTokens,
    };
  }

  getDualSessionShadowComparisons(): readonly DualSessionShadowComparisonRecord[] {
    return [...this.#shadowComparisonLog];
  }

  resetDualSessionArbiterMetrics(): void {
    this.#laneBSpawnedCount = 0;
    this.#proposalsEvaluatedCount = 0;
    this.#admittedLaneACount = 0;
    this.#admittedLaneBCount = 0;
    this.#duplicateSiblingsDiscardedCount = 0;
    this.#staleProposalsRejectedCount = 0;
    this.#shadowComparisonsCount = 0;
    this.#shadowLaneBFasterCount = 0;
    this.#dualSessionRejections = createEmptyDualSessionRejections();
    this.#laneBInputTokens = 0;
    this.#laneBCachedInputTokens = 0;
    this.#laneBOutputTokens = 0;
    this.#shadowComparisonLog.length = 0;
  }

  /**
   * Pre-queue proposal arbiter verification gate before `PlannerLoop.#enqueueParsedCommand`
   * and single `TurnExecutionQueue.enqueue`.
   */
  verifyAndClaimArbiterProposal(
    proposal: DualSessionProposal | undefined,
    expected: {
      readonly stepArbiterGen: number;
      readonly expectedTaskId: number | string;
      readonly expectedTurnId: string;
      readonly expectedDisplayGen: number;
      readonly expectedSideEffectEpoch: number;
      readonly minAcceptedObservationSeq: number;
      readonly initialTakeoverEpoch: number;
      readonly stepEpochKey: string;
      readonly turnCancelled: boolean;
    },
  ): {
    readonly admitted: boolean;
    readonly rejectionReason?: DualSessionRejectionReason;
  } {
    this.#proposalsEvaluatedCount += 1;
    if (!proposal || proposal.commands.length === 0) {
      this.#recordDualSessionRejection("empty_or_invalid_proposal");
      return { admitted: false, rejectionReason: "empty_or_invalid_proposal" };
    }
    if (this.#arbiterGeneration !== expected.stepArbiterGen) {
      this.#recordDualSessionRejection("arbiter_epoch_invalidated");
      return { admitted: false, rejectionReason: "arbiter_epoch_invalidated" };
    }
    if (
      expected.turnCancelled ||
      this.#userInteractionYielded ||
      this.#takeoverEpoch !== expected.initialTakeoverEpoch
    ) {
      this.#recordDualSessionRejection("turn_cancelled_or_takeover");
      return {
        admitted: false,
        rejectionReason: "turn_cancelled_or_takeover",
      };
    }
    if (
      proposal.taskId !== expected.expectedTaskId ||
      proposal.turnId !== expected.expectedTurnId
    ) {
      this.#recordDualSessionRejection("task_mismatch");
      return { admitted: false, rejectionReason: "task_mismatch" };
    }
    const liveFrameSeq =
      this.#frameRing.latestComplete()?.seq ?? this.#composition.frameSeq;
    if (
      proposal.frameSeq < expected.minAcceptedObservationSeq ||
      proposal.frameSeq !== liveFrameSeq
    ) {
      this.#recordDualSessionRejection("stale_frame_seq");
      return { admitted: false, rejectionReason: "stale_frame_seq" };
    }
    if (
      proposal.displayGen !== expected.expectedDisplayGen ||
      proposal.displayGen !== this.#composition.frameGen
    ) {
      this.#recordDualSessionRejection("display_gen_mismatch");
      return { admitted: false, rejectionReason: "display_gen_mismatch" };
    }
    const liveWindowId = this.#frameRing.latestAx?.chain_id ?? "";
    if (
      proposal.windowId &&
      liveWindowId &&
      proposal.windowId !== liveWindowId
    ) {
      this.#recordDualSessionRejection("window_mismatch");
      return { admitted: false, rejectionReason: "window_mismatch" };
    }
    if (proposal.sideEffectEpoch !== expected.expectedSideEffectEpoch) {
      this.#recordDualSessionRejection("side_effect_epoch_mismatch");
      return {
        admitted: false,
        rejectionReason: "side_effect_epoch_mismatch",
      };
    }
    if (!this.#queue.claimProposalEpoch(expected.stepEpochKey, proposal.proposalId)) {
      this.#recordDualSessionRejection("duplicate_sibling_epoch");
      return {
        admitted: false,
        rejectionReason: "duplicate_sibling_epoch",
      };
    }
    if (proposal.lane === "A") {
      this.#admittedLaneACount += 1;
    } else {
      this.#admittedLaneBCount += 1;
    }
    return { admitted: true };
  }

  get compactionPolicy(): CompactionPolicy {
    return this.#compactionPolicy;
  }

  setCompactionPolicy(policy: CompactionPolicy): void {
    this.#compactionPolicy = policy;
    this.#taskContext?.setCompactionPolicy(policy);
  }

  get axCandidateSelectorMode(): AxCandidateSelectorMode {
    return this.#axCandidateSelectorMode;
  }

  setAxCandidateSelectorMode(mode: AxCandidateSelectorMode): void {
    this.#axCandidateSelectorMode = mode;
  }

  getAxCandidateSelector(): AXCandidateSelector {
    return this.#axCandidateSelector;
  }

  getAxCandidateSelectorMetrics(): AxCandidateSelectorMetricsSnapshot {
    return this.#axCandidateSelector.getMetricsSnapshot();
  }

  warmupConnection(context?: {
    readonly mode?: SkydiveMode;
    readonly coordinateSpace?: SkydiveCoordinateSpace;
    readonly systemPrompt?: string;
  }): boolean {
    if (!this.#connectionWarmupEnabled || this.#activeTurn) return false;
    const mode = context?.mode ?? "drive";
    const coordinateSpace = resolveEffectiveCoordinateSpace(
      context?.coordinateSpace ?? "auto",
      this.#model.provider,
      this.#model.model,
    );
    this.#model.prepare?.({
      mode,
      coordinateSpace,
      systemPrompt: context?.systemPrompt,
    });
    return true;
  }

  #rememberConsumedConfirmTokens(...tokens: Array<string | undefined>): void {
    for (const tok of tokens) {
      if (!tok) continue;
      this.#consumedConfirmTokens.delete(tok);
      this.#consumedConfirmTokens.add(tok);
      while (this.#consumedConfirmTokens.size > 256) {
        const oldest = this.#consumedConfirmTokens.values().next().value;
        if (oldest === undefined) break;
        this.#consumedConfirmTokens.delete(oldest);
      }
    }
  }

  get isRunning(): boolean {
    return this.#activeTurn !== undefined;
  }

  get hasHeldInput(): boolean {
    return !!this.#activeTurn?.held || !!this.#pendingRelease;
  }

  /** The issuing process exited and the OS independently confirmed no held
   * input. Retire only its cleanup waiter. Action receipts remain unknown. */
  retireOrphanedRelease(): boolean {
    if (this.#activeTurn) return false;
    const pending = this.#pendingRelease;
    this.#pendingRelease = undefined;
    if (pending)
      this.handleCommandResult({
        cmd_id: pending.cmdId,
        ok: false,
        error: "companion_disconnected",
      });
    return true;
  }

  /** Reuse the turn-final release receipt before handing the device to another
   * actuator. Only retry the cleanup, never the interrupted command. */
  async drainHeldInputs(
    signal: AbortSignal,
    orphan?: HeldInputOwner,
  ): Promise<boolean> {
    if (this.#pendingRelease?.retry)
      this.#requestInputRelease(this.#pendingRelease.owner);
    else if (!this.#pendingRelease && orphan) this.#requestInputRelease(orphan);
    const pending = this.#pendingRelease;
    return pending
      ? this.#waitForRelease(pending, signal)
      : !this.#activeTurn?.held;
  }

  get pendingCommandReceiptCount(): number {
    return this.#pendingResults.size;
  }

  #notifyIfCommandReceiptsDrained(): void {
    if (
      this.#pendingResults.size === 0 &&
      this.#commandDrainResolvers.length > 0
    ) {
      const resolvers = this.#commandDrainResolvers.splice(0);
      for (const r of resolvers) r();
    }
  }

  /**
   * Deterministically waits for any active turn AND all in-flight command
   * receipts (including turn-final `release all` and `ActionSettler` receipts)
   * to settle within `timeoutMs`, never leaving a hanging Promise [D4-08].
   */
  async waitForInFlightDrain(timeoutMs = 1_500): Promise<{
    readonly drained: boolean;
    readonly remainingCommands: number;
    readonly turnActive: boolean;
  }> {
    const budget = Math.max(1, timeoutMs);
    const startedAt = performance.now();
    await this.waitForIdle(budget);
    if (this.#pendingResults.size > 0) {
      const rem = Math.max(1, budget - (performance.now() - startedAt));
      await new Promise<void>((resolve) => {
        let settled = false;
        const onDrained = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const idx = this.#commandDrainResolvers.indexOf(onDrained);
          if (idx >= 0) this.#commandDrainResolvers.splice(idx, 1);
          resolve();
        }, rem);
        timer.unref?.();
        this.#commandDrainResolvers.push(onDrained);
      });
    }
    return {
      drained: !this.#activeTurn && this.#pendingResults.size === 0,
      remainingCommands: this.#pendingResults.size,
      turnActive: this.#activeTurn !== undefined,
    };
  }

  /**
   * Resolves `true` once any active turn finishes unwinding (`#activeTurn === undefined`),
   * or `false` if `timeoutMs` expires first [D2-07].
   */
  async waitForIdle(timeoutMs = 500): Promise<boolean> {
    if (!this.#activeTurn) return true;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const onIdle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(
        () => {
          if (settled) return;
          settled = true;
          const idx = this.#idleResolvers.indexOf(onIdle);
          if (idx >= 0) this.#idleResolvers.splice(idx, 1);
          resolve(!this.#activeTurn);
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();
      this.#idleResolvers.push(onIdle);
    });
  }

  get hasPendingConfirm(): boolean {
    return this.#pendingConfirm !== undefined;
  }

  get isTurnTimeoutPaused(): boolean {
    return this.#activeTurn?.timeout.isPaused ?? false;
  }

  get isHeld(): boolean {
    return this.#speechHeld || this.#queue.isHeld;
  }

  /**
   * Engages Speech Hold: pauses queued command dispatch and next planning
   * steps without cancelling the active turn, pausing the turn timeout while
   * the user finishes speaking. Returns true when an active turn was held.
   */
  #speechSeq?: number;

  acknowledgeSpeech(seq: number): void {
    if (this.#speechHeld) this.#speechSeq = seq;
    this.#sink.sendHold?.({
      hold_epoch: this.#holdEpoch,
      held: this.#speechHeld,
      speech_seq: seq,
    });
  }

  holdExecution(reason = "speech_onset", seq?: number): boolean {
    const turn = this.#activeTurn;
    // A cancelled turn stays present until pending receipts drain. Holding
    // that retiring turn again would strand the next input behind its gate.
    if (!turn || turn.cancelledReason || turn.abort.signal.aborted)
      return false;
    if (this.#speechHeld) {
      if (seq !== undefined) this.acknowledgeSpeech(seq);
      return true;
    }
    this.#speechHeld = true;
    this.#speechSeq = seq;
    this.#holdEpoch += 1;
    this.#holdStartedAtMs = this.#nowMs();
    this.#holdFrameSeq = this.#composition.frameSeq;
    this.#holdAxTableId = this.#frameRing.latestAx?.table_id;
    this.#queue.hold();
    this.#sink.sendHold?.({
      hold_epoch: this.#holdEpoch,
      held: true,
      ...(seq !== undefined ? { speech_seq: seq } : {}),
    });
    if (turn.held) {
      // Native already stopped on the microphone thread. Require the normal
      // owner-scoped release receipt before re-acquiring any keys.
      turn.refreshAfterSpeech = true;
      this.#holdStaleInvalidated = true;
      this.#releaseHeldInputs(turn);
    }
    if (!this.#pendingConfirm) {
      turn.timeout.pause();
    }
    this.#logger.info("skydive.planner.speech_hold", {
      reason,
      hold_epoch: this.#holdEpoch,
    });
    return true;
  }

  releaseHold(requireFreshObservation = false): void {
    const wasHeld = this.#speechHeld || this.#queue.isHeld;
    const holdDurationMs = wasHeld ? this.#nowMs() - this.#holdStartedAtMs : 0;
    this.#speechHeld = false;
    if (wasHeld) {
      this.#sink.sendHold?.({
        hold_epoch: this.#holdEpoch,
        held: false,
        ...(this.#speechSeq !== undefined
          ? { speech_seq: this.#speechSeq }
          : {}),
      });
      this.#speechSeq = undefined;
      if (requireFreshObservation && this.#activeTurn)
        this.#activeTurn.refreshAfterSpeech = true;
      const stale =
        this.#activeTurn?.refreshAfterSpeech ||
        holdDurationMs > HOLD_STALE_REPLAN_MS ||
        this.#composition.frameSeq !== this.#holdFrameSeq ||
        this.#frameRing.latestAx?.table_id !== this.#holdAxTableId;
      if (stale) {
        this.#holdStaleInvalidated = true;
        const dropped = this.#queue.discardPending();
        this.#logger.info("skydive.planner.hold_stale_replan", {
          hold_duration_ms: Math.round(holdDurationMs),
          dropped_pending: dropped,
        });
      }
    }
    this.#queue.releaseHold();
    const resolvers = this.#speechHoldResolvers;
    this.#speechHoldResolvers = [];
    for (const r of resolvers) r();
    if (wasHeld && this.#activeTurn && !this.#pendingConfirm) {
      this.#activeTurn.timeout.resume();
    }
  }

  getModelAdapter(): ModelAdapter {
    return this.#model;
  }

  setModelAdapter(model: ModelAdapter): void {
    if (this.#model !== model) {
      this.cancelActiveTurn("model_changed");
      this.#invalidateActiveLaneBRuns();
      this.#autoSecondaryLaneModel = undefined;
      this.#model.release?.();
      this.#roiGroundingCache.invalidateAll("manual");
      this.#model = model;
    }
  }

  setSafetyGate(gate: SafetyGate): void {
    this.#safetyGate = gate;
  }

  recordPhysicalInterrupt(monotonicMs?: number): void {
    this.#takeoverEpoch += 1;
    this.#invalidateActiveLaneBRuns();
    this.#taskContext?.clearCarriedProgress();
    this.#roiGroundingCache.invalidateAll("user_takeover");
    const at =
      monotonicMs ??
      this.#frameRing.latestComplete()?.meta.capture_monotonic_ms;
    if (at !== undefined && Number.isFinite(at))
      this.#lastInterruptMonotonicMs = Math.max(
        this.#lastInterruptMonotonicMs,
        at,
      );
  }

  /**
   * Cooperative shared-control yield when the user interacts with mouse/keyboard
   * during a physical command batch. Aborts only the conflicting micro-batch;
   * PlannerLoop waits for user quiet, re-inspects the screen, and continues.
   */
  notifyUserInteraction(scope?: string, revision?: number): void {
    this.#takeoverEpoch += 1;
    this.#invalidateActiveLaneBRuns();
    this.#taskContext?.clearCarriedProgress();
    this.#roiGroundingCache.invalidateAll("user_takeover");
    if (!this.#activeTurn) return;
    if (this.#pendingConfirm) {
      this.cancelActiveTurn("user_takeover");
      return;
    }
    this.#takeoverRevision = revision;
    this.#userInteractionYielded = true;
    this.#lastUserInteractionAtMs = this.#nowMs();
    if (scope && scope.trim().length > 0) {
      this.#lastUserInteractionScope = scope;
    }
  }

  handleConfirmResponse(data: ConfirmResponseData): boolean {
    if (
      this.#consumedConfirmTokens.has(data.confirm_id) ||
      (data.action_id !== undefined &&
        this.#consumedConfirmTokens.has(data.action_id))
    ) {
      return false;
    }
    const pending = this.#pendingConfirm;
    if (!pending || pending.confirmId !== data.confirm_id) {
      return false;
    }
    if (
      this.#nowMs() >= pending.expiresAtMonoMs ||
      Date.now() >= pending.expiresAtMs
    ) {
      pending.resolve({ approved: false, cancelReason: "confirm_expired" });
      return false;
    }
    if (
      pending.requiresStrictBinding &&
      (!data.turn_id ||
        !data.action_id ||
        (pending.sessionId !== undefined && !data.session_id))
    ) {
      return false;
    }
    if (
      (data.session_id !== undefined &&
        pending.sessionId !== undefined &&
        data.session_id !== pending.sessionId) ||
      (data.turn_id !== undefined && data.turn_id !== pending.turnId) ||
      (data.action_id !== undefined && data.action_id !== pending.actionId)
    ) {
      return false;
    }
    if (data.code === "stale_context") {
      if (
        data.approved ||
        data.source !== "cancel" ||
        data.check_id !== pending.checkId ||
        data.cmd_id !== pending.cmdId
      )
        return false;
      pending.resolve({ approved: false, cancelReason: "stale_context" });
      return true;
    }
    const approved =
      data.approved &&
      data.source === "tab" &&
      data.check_id === pending.checkId &&
      data.cmd_id === pending.cmdId;
    pending.resolve({ approved });
    return true;
  }

  handleCommandResult(data: ComputerCommandResultsData): boolean {
    const pending = this.#pendingResults.get(data.cmd_id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.#pendingResults.delete(data.cmd_id);
    pending.resolve(data);
    this.#notifyIfCommandReceiptsDrained();
    return true;
  }

  get interruptionRevision(): number {
    return this.#interruptionRevision;
  }

  get turnGeneration(): number {
    return this.#turnCounter;
  }

  get takeoverEpoch(): number {
    return this.#takeoverEpoch;
  }

  get currentSideEffectEpoch(): number {
    return this.#taskContext?.sideEffectEpoch ?? 0;
  }

  releaseHeldInputs(): boolean {
    if (!this.#activeTurn?.held) return false;
    this.#releaseHeldInputs(this.#activeTurn);
    return true;
  }

  getInterruptionTimeline(): readonly InterruptionTimelineEntry[] {
    return [...this.#interruptionTimeline];
  }

  #recordInterruptionEvent(
    event: InterruptionTimelineEventKind,
    revision: number,
    reason?: string,
    frameSeq?: number,
  ): void {
    this.#interruptionTimeline.push({
      event,
      revision,
      monoMs: this.#nowMs(),
      ...(reason !== undefined ? { reason } : {}),
      ...(frameSeq !== undefined ? { frameSeq } : {}),
    });
    while (this.#interruptionTimeline.length > 64) {
      this.#interruptionTimeline.shift();
    }
  }

  cancelActiveTurn(reason: string): void {
    if (
      reason === "user_takeover" ||
      reason === "user_barge_in" ||
      reason === "user_stop"
    ) {
      this.#takeoverEpoch += 1;
      this.#taskContext?.clearCarriedProgress();
    }
    this.releaseHold();
    const turn = this.#activeTurn;
    if (!turn && !this.#queue.isBusy) return;

    const revision = ++this.#interruptionRevision;
    if (this.#enforceStrictInterruptionReleaseFence) {
      const latestSeq = Math.max(
        this.#composition.frameSeq,
        this.#frameRing.latestComplete()?.seq ?? 0,
      );
      if (latestSeq > 0) {
        this.#pendingPostCancelReobserveSeq = Math.max(
          this.#pendingPostCancelReobserveSeq,
          latestSeq,
        );
      }
      const hadPendingConfirm = this.#pendingConfirm !== undefined;
      // 1. Block new actions FIRST: close turn fence & invalidate queued items synchronously
      // before resolving any promises or releasing held inputs.
      if (turn) {
        const alreadyCancelled = !!turn.cancelledReason;
        turn.cancelledReason = reason;
        if (!alreadyCancelled) this.#sink.sendTurnCancel?.(reason);
      }
      this.#recordInterruptionEvent("fence_closed", revision, reason, latestSeq);
      this.#invalidateActiveLaneBRuns();
      this.#queue.cancelAll(reason);
      this.#recordInterruptionEvent("queue_invalidated", revision, reason);
      this.#logger.info("skydive.planner.turn_cancelled", {
        reason,
        interruption_revision: revision,
      });

      // 2. Release held keys & mouse buttons immediately after closing the fence.
      if (turn) {
        turn.timeout.clear();
        const hadHeld = Boolean(turn.held);
        this.#releaseHeldInputs(turn);
        if (hadHeld) {
          this.#recordInterruptionEvent("release_dispatched", revision, reason);
        }
      }

      // 3. Invalidate pending confirmation prompts, receipt waiters, and late model stream replies.
      if (this.#pendingConfirm) {
        this.#pendingConfirm.resolve({ approved: false, cancelReason: reason });
      }
      if (hadPendingConfirm) {
        this.#recordInterruptionEvent("confirm_cancelled", revision, reason);
      }
      for (const [cmdId, entry] of this.#pendingResults.entries()) {
        if (cmdId === this.#pendingRelease?.cmdId) continue;
        clearTimeout(entry.timer);
        this.#pendingResults.delete(cmdId);
        entry.resolve({ cmd_id: cmdId, ok: false, error: reason });
      }
      this.#notifyIfCommandReceiptsDrained();
      if (turn) {
        turn.abort.abort(new Error(reason));
        this.#recordInterruptionEvent("model_aborted", revision, reason);
      }
      return;
    }

    if (turn) {
      // The old native input generation must stop before releasing held keys
      // or handing a new turn to the companion, including internal deadlines.
      const alreadyCancelled = !!turn.cancelledReason;
      turn.cancelledReason = reason;
      if (!alreadyCancelled) this.#sink.sendTurnCancel?.(reason);
    }
    this.#logger.info("skydive.planner.turn_cancelled", { reason });

    if (this.#pendingConfirm) {
      this.#pendingConfirm.resolve({ approved: false, cancelReason: reason });
    }

    for (const [cmdId, entry] of this.#pendingResults.entries()) {
      if (cmdId === this.#pendingRelease?.cmdId) continue;
      clearTimeout(entry.timer);
      this.#pendingResults.delete(cmdId);
      entry.resolve({ cmd_id: cmdId, ok: false, error: reason });
    }
    this.#notifyIfCommandReceiptsDrained();

    this.#invalidateActiveLaneBRuns();
    this.#queue.cancelAll(reason);
    if (turn) {
      turn.timeout.clear();
      this.#releaseHeldInputs(turn);
      turn.abort.abort(new Error(reason));
    }
  }

  onDisplayOrAppStateChanged(
    newFrameGen: number,
    newFrontmostBundleId?: string,
    requestId?: string,
    meta?: MediaFrameMetaData,
    surfaceChanged = true,
  ): void {
    if (surfaceChanged) {
      this.#taskContext?.clearCarriedProgress();
      this.#roiGroundingCache.invalidateAll("display_change");
    }
    const turn = this.#activeTurn;
    if (!turn) return;
    if (turn.launch) {
      if (
        !meta ||
        !turn.launch.observe(meta) ||
        newFrameGen !== meta.frame_gen
      ) {
        this.cancelActiveTurn("capture_target_changed");
        return;
      }
      // No pending input, held key, approval or old coordinate may cross
      // this boundary. Adoption happens after a separate fresh capture.
      if (!turn.launch.ready && !turn.held && !this.#pendingConfirm) return;
    }
    // Closing the composer can change the crop while a text-only reply is
    // streaming. There is no screen observation or input target to invalidate.
    if (
      turn.screenFreeReply &&
      !turn.held &&
      !this.#pendingConfirm &&
      newFrameGen > turn.frameGen
    ) {
      turn.frameGen = newFrameGen;
      return;
    }
    if (turn.frameGen > 0 && newFrameGen > turn.frameGen) {
      // Only a matching host-requested peek may transfer the active observation.
      // An unrelated screen change must still cancel every pending input.
      if (
        turn.peek &&
        !this.#pendingConfirm &&
        requestId === turn.peek.requestId &&
        this.#composition.activeDisplayId === turn.peek.displayId
      ) {
        turn.frameGen = newFrameGen;
        turn.bundleId = newFrontmostBundleId;
        turn.peek = undefined;
        return;
      }
      if (
        this.#replanOnMidTurnDisplaySwitch &&
        !this.#pendingConfirm &&
        !turn.held &&
        !turn.readScreen
      ) {
        turn.haltStepOnDisplayTransition?.();
        this.#queue.cancelAll("stale_display_frame");
        turn.frameGen = newFrameGen;
        if (newFrontmostBundleId) {
          turn.bundleId = newFrontmostBundleId;
        }
        return;
      }
      this.cancelActiveTurn("stale_display_frame");
      return;
    }
    if (
      this.#pendingConfirm &&
      turn.bundleId !== undefined &&
      newFrontmostBundleId !== undefined &&
      newFrontmostBundleId !== turn.bundleId
    ) {
      this.cancelActiveTurn("app_switch");
    }
  }

  async runTurn(params: {
    readonly userText: string;
    readonly fromSpeech?: boolean;
    readonly speechSeq?: number;
    readonly mode: SkydiveMode;
    readonly coordinateSpace: SkydiveCoordinateSpace;
    readonly requiresVision?: boolean;
    readonly systemPrompt?: string;
    readonly sessionContext?: string;
    readonly verifyPreviousAction?: boolean;
    readonly answerOnly?: boolean;
    readonly readScreen?: boolean;
    readonly memoryTaskId?: number;
    readonly compactionPolicy?: CompactionPolicy;
    readonly midTurnSteerPolicy?: MidTurnSteerPolicy;
    readonly dualSessionArbiterMode?: DualSessionArbiterMode;
    readonly sessionHistory?: readonly SkydiveSessionHistoryEntry[];
    readonly provenance?: SkydiveActionProvenance;
    readonly targetBundleId?: string;
    readonly targetPid?: number;
    readonly submittedMonotonicMs?: number;
    readonly speechStoppedMonoMs?: number;
    readonly finalTranscriptMonoMs?: number;
    readonly maxTurns?: number;
    readonly settleTimeoutMs?: number;
    readonly awaitCommandResults?: boolean;
    readonly enableLiveTyping?: boolean;
    readonly singleActionConfirmed?: boolean;
    readonly allowVerifiedRequestedRepeat?: boolean;
    readonly carryProgressAcrossTaskTurns?: boolean;
    readonly scriptedInstantLines?: readonly string[];
    readonly tentativeInstant?: boolean;
    readonly canEscalateInstant?: (
      frameMeta: MediaFrameMetaData | undefined,
      axElements?: AxElementsData,
    ) => boolean;
    readonly readInstantLabels?: Tier0LabelRead;
    readonly resolveInstantLines?: (
      frameMeta: MediaFrameMetaData | undefined,
      axElements?: AxElementsData,
    ) => readonly string[] | undefined;
    readonly preselectedAxCandidate?: AxCandidateSelectionResult;
  }): Promise<TurnRunResult> {
    if (this.#activeTurn) {
      this.cancelActiveTurn("superseded_by_new_turn");
    }

    const planStartMonoMs = this.#nowMs();
    const startedAtMs = planStartMonoMs;
    this.#turnCounter += 1;
    const turnId = `turn-${this.#turnCounter}`;
    this.#safetyGate.beginTurn();
    this.#holdStaleInvalidated = false;
    this.#userInteractionYielded = false;
    this.#takeoverRevision = undefined;
    this.#lastUserInteractionAtMs = 0;
    this.#lastUserInteractionScope = "all";
    const effectiveCompactionPolicy =
      params.compactionPolicy ?? this.#compactionPolicy;
    const effectiveMidTurnSteerPolicy: MidTurnSteerPolicy =
      params.midTurnSteerPolicy ?? this.#midTurnSteerPolicy;
    const effectiveDualSessionMode: DualSessionArbiterMode =
      params.dualSessionArbiterMode ?? this.#dualSessionArbiterMode;
    const midTurnRefreshEnabled =
      effectiveMidTurnSteerPolicy !== "off" ||
      effectiveDualSessionMode !== "off";
    this.resetTaskContext(params.memoryTaskId);
    const taskContext =
      this.#taskContext ??
      new TaskContextState(params.memoryTaskId, effectiveCompactionPolicy);
    taskContext.setCompactionPolicy(effectiveCompactionPolicy);
    if (params.memoryTaskId !== undefined) this.#taskContext = taskContext;
    // The provider's retained AX chain lives only until release(turnSignal).
    // A new request needs a full first table even when text history survives.
    const axDiffer = new AXTreeDiffer();
    let forceKeyframeNext = false;
    let lastExecutedReceipt: string | undefined;
    // The first observation can switch from a desktop to an app crop.
    // Establish its display fence only once that capture is complete.
    const awaitSubmission =
      params.verifyPreviousAction === true ||
      params.submittedMonotonicMs !== undefined ||
      params.targetPid !== undefined;
    const turnFrameGen = awaitSubmission ? 0 : this.#composition.frameGen;
    const turnBundleId =
      params.targetBundleId ?? this.#composition.frontmostBundleId;

    let isInstantFastPath =
      params.resolveInstantLines !== undefined ||
      (params.scriptedInstantLines?.length ?? 0) > 0;
    let effectiveProvenance = params.provenance;
    let effectiveSingleActionConfirmed = params.singleActionConfirmed === true;
    const pixelScroll =
      !params.answerOnly &&
      !params.readScreen &&
      (params.mode === "drive" || params.mode === "background")
        ? requestedPixelScroll(params.userText)
        : undefined;
    const awaitCommandResults =
      !!pixelScroll ||
      (params.awaitCommandResults ?? this.#awaitCommandResults);

    const effectiveSpace = resolveEffectiveCoordinateSpace(
      params.coordinateSpace,
      this.#model.provider,
      this.#model.model,
    );
    const model = this.#model;
    const initialCompanionCaps = this.#getCompanionCapabilities?.();
    const initialModelCaps = resolveModelCapabilities(
      model,
      initialCompanionCaps,
    );
    const observing =
      initialModelCaps.supportsVision &&
      model.provider !== "fake" &&
      (model.provider === "codex-cli" || params.mode !== "dry-run");
    const modelNeedsFrame =
      !params.answerOnly &&
      (params.requiresVision === true ||
        (observing &&
          (params.requiresVision !== false ||
            (model.provider === "openai-compatible" &&
              this.#frameRing.latestComplete() !== undefined))));
    let needsFrame = !isInstantFastPath && modelNeedsFrame;
    let needsVerification =
      needsFrame && (params.mode === "drive" || params.mode === "background");
    const modelActionTurns =
      modelNeedsFrame &&
      (params.mode === "drive" || params.mode === "background")
        ? initialModelCaps.defaultActionTurns
        : undefined;
    const modelMaxTurns = Math.max(
      1,
      params.maxTurns ??
        this.#defaultMaxTurns ??
        modelActionTurns ??
        initialModelCaps.defaultActionTurns,
    );
    // A local instant command can be rejected with stale_context before the
    // native side sends any input. Reserve one bounded re-observation turn so
    // the resolver can bind the same request to the fresh control table.
    let maxTurns = isInstantFastPath ? 2 : modelMaxTurns;
    const turnTimeoutMs = isPokeSurvivorTask(params.userText)
      ? Math.max(this.#turnTimeoutMs, 15 * 60_000)
      : this.#turnTimeoutMs;
    const settleTimeoutMs = params.settleTimeoutMs ?? this.#settleTimeoutMs;

    const records: ExecutedCommandRecord[] = [];
    const parseErrors: Array<{
      readonly line: string;
      readonly code: string;
      readonly error: string;
    }> = [];

    const initialFrame = params.answerOnly
      ? undefined
      : this.#frameRing.latestFrame;
    if (!isInstantFastPath) {
      const probeInput: PlannerTurnInput = {
        turnId,
        userText: params.userText,
        mode: params.mode,
        coordinateSpace: effectiveSpace,
        requiresVision: params.requiresVision,
        frameJpeg: initialFrame?.jpeg,
        frameMeta: initialFrame?.meta,
        axElements: params.answerOnly ? undefined : this.#frameRing.latestAx,
        systemPrompt: params.systemPrompt,
      };

      try {
        assertVisionSupport(this.#model, probeInput);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const code =
          error instanceof Error && "code" in error
            ? String((error as { code: unknown }).code)
            : "MODEL_VISION_UNSUPPORTED";
        this.#sink.sendLabelUpdated("error", "Vision unsupported", msg);
        return {
          turnId,
          ok: false,
          error: msg,
          errorCode: code,
          records,
          parseErrors,
        };
      }
    }

    const turnAbort = new AbortController();
    const turnTimeout = new PausableTimeout(turnTimeoutMs, () => {
      if (this.#activeTurn === turn) {
        this.cancelActiveTurn("turn_timeout");
      }
    });
    const requestedLaunch =
      !isInstantFastPath &&
      !params.verifyPreviousAction &&
      !params.readScreen &&
      params.mode === "drive" &&
      needsVerification &&
      awaitCommandResults &&
      initialCompanionCaps?.has("post_state")
        ? requestedAppLaunch(params.userText, initialCompanionCaps)
        : undefined;
    const launch = requestedLaunch?.remainder ? requestedLaunch : undefined;
    const calculation =
      params.mode === "drive" &&
      !params.readScreen &&
      needsVerification &&
      awaitCommandResults &&
      !params.verifyPreviousAction &&
      !params.answerOnly
        ? calculationRequest(launch?.remainder ?? params.userText)
        : undefined;
    const browserQuery =
      launch?.app === "Google Chrome" || launch?.app === "Safari"
        ? browserLaunchQuery(launch.remainder)
        : undefined;
    const newItem =
      launch?.app === "Calendar" ||
      launch?.app === "Reminders" ||
      launch?.app === "Notes";

    let failedClicks = 0;
    let searchOnly =
      !isInstantFastPath &&
      needsVerification &&
      params.mode === "drive" &&
      (browserQuery !== undefined || requestsWebSearchOnly(params.userText));
    let searchSubmitted = false;
    // A single requested move or drop authorizes one gesture. A new
    // screenshot, including a reset animation, cannot authorize a replay.
    const chessMove = requestedChessMove(params.userText);
    const chess = chessMove?.single === true;
    let singleDrag =
      needsVerification &&
      awaitCommandResults &&
      (chess || requestsSingleDrag(params.userText));
    let dragSent = false;
    let scrollTarget: ((meta?: MediaFrameMetaData) => boolean) | undefined;
    let scrollDispatched = false;
    let scrollConfirmed = false;
    let calculatorEqualsSent = false;
    let calculatorInput = false;
    let localRetry: "open" | "keypad" | undefined;
    let localRetryUsed = false;
    let keypadStep = launch ? 0 : 1;
    let launchAcceptedFrameSeq = 0;
    const turn: ActiveTurnState = {
      turnId,
      activation: activationRequest(params.userText),
      speechSeq:
        params.fromSpeech && params.mode === "drive"
          ? params.speechSeq
          : undefined,
      itemEditor:
        newItem && launch
          ? new ItemEditor(launch.bundleId, launch.remainder)
          : undefined,
      fieldEntry: newItem
        ? undefined
        : searchOnly ||
            (!isInstantFastPath && requestsFieldEntry(params.userText))
          ? new FieldEntry(
              params.userText,
              browserQuery
                ? { browserAddress: true, query: browserQuery }
                : undefined,
            )
          : undefined,
      userText: params.userText,
      abort: turnAbort,
      timeout: turnTimeout,
      frameGen: turnFrameGen,
      screenFreeReply:
        params.answerOnly === true &&
        params.mode === "guide" &&
        params.requiresVision === false &&
        !params.readScreen &&
        !awaitSubmission &&
        !isInstantFastPath,
      readScreen: params.readScreen === true,
      bundleId: turnBundleId,
      cancelledReason: undefined,
    };
    this.#activeTurn = turn;
    const linkOnly =
      turn.activation === "single" &&
      /(?:\blink\b|\u94fe\u63a5)/iu.test(params.userText);

    let collection =
      turn.activation === "controls" && needsVerification && awaitCommandResults
        ? collectionLimit(params.userText)
        : undefined;
    let unitReceipts = 0;
    const confirmed: string[] = [];
    const feedback: string[] = [];
    const { history, compactor, notes } = taskContext;
    const steps: StepTiming[] = [];
    let pendingInspectFrame: CompleteFrame | undefined;
    let recoveryInspectOnly = false;
    let minAxFrame = 0;
    let lastObservedAction: { seq: number; completedAt?: number } | undefined;
    let follow: ActiveFollow | undefined;
    let followUsed = false;
    let incompleteReason: string | undefined;
    let inputFailed = false;
    // A fresh frame, a wait or a successful unrelated command cannot replace
    // the receipt for an explicitly requested single activation, write or save.
    const pendingAction = () =>
      needsVerification &&
      ((turn.activation === "single" &&
        turn.activationStatus !== "completed") ||
        (singleDrag && !dragSent) ||
        (pixelScroll && !scrollConfirmed) ||
        (calculation &&
          (turn.bundleId === "com.apple.calculator" || calculatorEqualsSent) &&
          (!calculatorInput || !calculatorEqualsSent)) ||
        (launch &&
          (!turn.launch?.ready ||
            (launch.app === "Calculator"
              ? !calculatorInput || !calculatorEqualsSent
              : searchOnly
                ? !searchSubmitted
                : turn.itemEditor?.pending))) ||
        turn.fieldEntry?.pending);
    const interrupted = () =>
      this.#userInteractionYielded || this.#holdStaleInvalidated;
    let focusFeedback: string | undefined;
    let lastActivation: Activation | undefined;
    let lastWasTextEntry = false;
    const compactions: { step: number; window: number }[] = [];
    const heldModifiers = new Set<string>();
    const activeSteeringKeys = new Set<string>();
    const timedKey =
      awaitCommandResults &&
      (params.mode === "drive" || params.mode === "background")
        ? requestedKeyHold(params.userText)
        : undefined;
    let timedKeyFinished = false;
    let pendingInspectJpeg: Uint8Array | undefined;
    let pendingInspectRect:
      | readonly [number, number, number, number]
      | undefined;

    let turnsUsed = 0;
    let rateLimited = false;
    let firstTtftMs: number | undefined;
    let firstOutputAtMs: number | undefined;
    let firstActionAtMs: number | undefined;
    let firstScreenReadyMonoMs: number | undefined;
    let firstModelChunkMonoMs: number | undefined;
    let firstCandidateSelectedMonoMs: number | undefined;
    let firstNativeDispatchMonoMs: number | undefined;
    let firstReceiptMonoMs: number | undefined;
    let firstUiEffectConfirmedMonoMs: number | undefined;
    let firstFrameAgeAtDispatchMs: number | undefined;
    let firstFrameAgeClockDomain: MonotonicClockDomain | undefined;
    let turnLaunchTimeoutClassification:
      | AppLaunchTimeoutClassification
      | undefined;
    let turnRefreshFrameOnly: boolean | undefined;
    let turnConnectionCold: boolean | undefined;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedInputTokens = 0;
    let sawInputTokens = false;
    let sawCachedInputTokens = false;
    let missingCachedInputTokens = false;
    let missingInputTokens = false;
    const recordUsage = (usage: ModelTurnUsage) => {
      if (usage.inputTokens === undefined) missingInputTokens = true;
      if (usage.inputTokens !== undefined) {
        totalInputTokens += usage.inputTokens;
        sawInputTokens = true;
        if (usage.cachedInputTokens === undefined)
          missingCachedInputTokens = true;
      }
      if (usage.outputTokens !== undefined)
        totalOutputTokens += usage.outputTokens;
      if (usage.cachedInputTokens !== undefined) {
        totalCachedInputTokens += usage.cachedInputTokens;
        sawCachedInputTokens = true;
      }
    };
    let emptyActionCount = 0;
    let validationRetryCount = 0;
    let roiRefinedCount = 0;
    let roiCacheHitCount = 0;
    let roiShadowHitCount = 0;
    const roiTaskScopeId: number | string =
      params.memoryTaskId ?? `ephemeral-turn-${++this.#ephemeralRoiTaskCounter}`;
    let prevStepAxForRoiCache: AxElementsData | undefined;
    let doneSummary: string | undefined;
    // Persist delivery across model steps. A completion label is status only.
    let turnHasConversationalReply = false;
    let retriedLinkCheck = false;
    let hadActingCommand = false;
    let hadAnnotationCommand = false;
    const recentActionSignatures: string[] = [];
    let cycleHits = 0;
    let cycleCooldownTurns = 0;
    const recentFrameHashes: string[] = [];
    const allowVerifiedRepeat =
      params.allowVerifiedRequestedRepeat ?? this.#allowVerifiedRequestedRepeat;
    const carryAcrossTurns =
      params.carryProgressAcrossTaskTurns ?? this.#carryProgressAcrossTaskTurns;
    if (!carryAcrossTurns) {
      taskContext.clearCarriedProgress();
    }
    const progress = new UIProgress({
      allowVerifiedRequestedRepeat: allowVerifiedRepeat,
      requestedRepeatCount: allowVerifiedRepeat
        ? parseExplicitRequestedRepeatCount(params.userText)
        : undefined,
    });
    let carriedRestoredOnStep1 = false;
    let turnSawTakeover = false;
    const initialTakeoverEpoch = this.#takeoverEpoch;
    let lastCarryScope: CarriedUIProgressScope | undefined;
    const buildCarryScope = (
      meta: MediaFrameMetaData,
      ax: AxElementsData | undefined,
    ): CarriedUIProgressScope | undefined => {
      if (!carryAcrossTurns || params.memoryTaskId === undefined) {
        return undefined;
      }
      return {
        taskId: params.memoryTaskId,
        displayId: meta.display_id,
        frameGen: meta.frame_gen,
        frontmostBundleId: meta.frontmost_bundle_id,
        captureBundleId: meta.capture_bundle_id,
        capturePid: meta.capture_pid,
        windowSignature: ax ? controlSurface(ax) : undefined,
        interruptionRevision: meta.interruption_revision,
        takeoverEpoch: this.#takeoverEpoch,
      };
    };
    let refusedRepeat = false;
    let validationRetryUsed = false;
    let formatRetryStep = 0;
    let rejectedActivations = 0;
    let refreshedBeforeOutput = false;
    let midTurnReplacementCount = 0;
    let minAcceptedObservationSeq = 0;
    let prevStepWindowChainId: string | undefined;
    let pendingCanvas: CanvasReplacement | undefined;
    interface PendingLaneBRun {
      readonly frameSeq: number;
      readonly displayGen: number;
      readonly windowId: string;
      readonly sideEffectEpoch: number;
      readonly stepArbiterGen: number;
      readonly startedAtMonoMs: number;
      readonly abort: AbortController;
      readonly adapter: ModelAdapter;
      readonly promise: Promise<{
        readonly proposal?: DualSessionProposal;
        readonly error?: unknown;
        readonly usage: ModelTurnUsage;
      }>;
    }
    let pendingLaneBRun: PendingLaneBRun | undefined;
    let turnAxSelectionTelemetry: TurnTelemetry["axCandidateSelection"];
    let axStaleRereadCount = 0;

    const buildTelemetry = (): TurnTelemetry => ({
      clockDomain: "engine_monotonic_ms",
      speechStoppedMonoMs: params.speechStoppedMonoMs,
      finalTranscriptMonoMs: params.finalTranscriptMonoMs,
      planStartMonoMs,
      screenReadyMonoMs: firstScreenReadyMonoMs,
      modelFirstChunkMonoMs: firstModelChunkMonoMs,
      candidateSelectedMonoMs: firstCandidateSelectedMonoMs,
      nativeDispatchMonoMs: firstNativeDispatchMonoMs,
      receiptMonoMs: firstReceiptMonoMs,
      uiEffectConfirmedMonoMs: firstUiEffectConfirmedMonoMs,
      uiEffectConfirmedMs:
        firstUiEffectConfirmedMonoMs !== undefined
          ? Math.max(0, firstUiEffectConfirmedMonoMs - planStartMonoMs)
          : undefined,
      firstCorrectCommandMs:
        firstCandidateSelectedMonoMs !== undefined
          ? Math.max(0, firstCandidateSelectedMonoMs - planStartMonoMs)
          : undefined,
      pageHitMs:
        firstUiEffectConfirmedMonoMs !== undefined
          ? Math.max(0, firstUiEffectConfirmedMonoMs - planStartMonoMs)
          : undefined,
      frameAgeAtDispatchMs: firstFrameAgeAtDispatchMs,
      frameAgeClockDomain: firstFrameAgeClockDomain,
      companionSubmittedMonoMs: params.submittedMonotonicMs,
      launchTimeoutClassification: turnLaunchTimeoutClassification,
      refreshFrameOnly: turnRefreshFrameOnly,
      connectionCold: turnConnectionCold,
      steps,
      turnsUsed,
      ttftMs: firstTtftMs,
      rateLimited: rateLimited || undefined,
      firstOutputMs:
        firstOutputAtMs === undefined
          ? undefined
          : Math.max(0, firstOutputAtMs - startedAtMs),
      ttfaMs:
        firstActionAtMs !== undefined
          ? Math.max(0, firstActionAtMs - startedAtMs)
          : undefined,
      totalMs: Math.max(0, this.#nowMs() - startedAtMs),
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      inputTokensReported: sawInputTokens && !missingInputTokens,
      compactions,
      sideEffectEpoch: taskContext.sideEffectEpoch,
      ...(sawCachedInputTokens &&
      !missingCachedInputTokens &&
      !missingInputTokens
        ? { cachedInputTokens: totalCachedInputTokens }
        : {}),
      parseErrorCount: parseErrors.length,
      emptyActionCount,
      validationRetryCount,
      compactionWindowIndex: compactor.windowIndex,
      compactionPolicy: effectiveCompactionPolicy,
      instantFastPath: isInstantFastPath ? true : undefined,
      ...(roiRefinedCount > 0 ? { roiRefinedCount } : {}),
      ...(roiCacheHitCount > 0 ? { roiCacheHitCount } : {}),
      ...(roiShadowHitCount > 0 ? { roiShadowHitCount } : {}),
      ...(turnAxSelectionTelemetry
        ? { axCandidateSelection: turnAxSelectionTelemetry }
        : {}),
    });

    let userYieldCount = 0;
    const failedCancellation = (): TurnRunResult => {
      const reason = turn.cancelledReason;
      if (this.#activeTurn === turn) {
        if (reason === "turn_timeout") {
          const acted = records.some(
            (r) => r.executed && r.command.category === "acting",
          );
          const limited =
            rateLimited && !acted && firstOutputAtMs === undefined;
          this.#sink.sendLabelUpdated(
            "error",
            limited ? "Model rate limit reached" : "Request timed out",
            acted
              ? "Check the last action before continuing."
              : limited
                ? "The provider is busy. Try again later."
                : "The model did not finish in time. Try again.",
          );
        } else {
          this.#sink.sendLabelUpdated(
            reason === "user_takeover" ? "paused" : "idle",
            "Stopped",
          );
        }
      }
      return {
        turnId,
        ok: false,
        cancelledReason: reason,
        telemetry: buildTelemetry(),
        records,
        parseErrors,
      };
    };
    let effectiveMaxTurns = maxTurns;
    const reserveResumeStep = () => {
      if (userYieldCount >= 3) return false;
      userYieldCount += 1;
      effectiveMaxTurns = Math.min(maxTurns + 3, effectiveMaxTurns + 1);
      return true;
    };
    const waitForSpeechDecision = async () => {
      while (
        this.#speechHeld &&
        !turnAbort.signal.aborted &&
        !turn.cancelledReason
      ) {
        await new Promise<void>((resolve) => {
          this.#speechHoldResolvers.push(resolve);
        });
      }
    };
    try {
      // A rejected drain blocks its successor. A later request must retry
      // that same owner's cleanup before it can acquire any new inputs.
      if (this.#pendingRelease) {
        const released = await this.drainHeldInputs(turnAbort.signal);
        if (!released && !turnAbort.signal.aborted && this.#activeTurn === turn)
          this.cancelActiveTurn("input_release_failed");
      }
      for (let step = 1; step <= effectiveMaxTurns; step += 1) {
        if (this.#speechHeld) await waitForSpeechDecision();
        if (turnAbort.signal.aborted || turn.cancelledReason) break;

        turnsUsed = step;
        const stepStarted = this.#nowMs();
        const firstSubmission = step === 1 && awaitSubmission;
        const resumeAfterSpeech = turn.refreshAfterSpeech === true;
        if (resumeAfterSpeech) {
          turn.refreshAfterSpeech = false;
          this.#holdStaleInvalidated = false;
          heldModifiers.clear();
          activeSteeringKeys.clear();
          turn.pointerPlacement = undefined;
          turn.fieldEntry?.clearFocus();
          lastWasTextEntry = false;
          focusFeedback = undefined;
          pendingCanvas = undefined;
          confirmed.length = 0;
          follow = undefined;
          pendingInspectFrame = undefined;
          pendingInspectJpeg = undefined;
          pendingInspectRect = undefined;
          forceKeyframeNext = true;
          if (!(await this.drainHeldInputs(turnAbort.signal))) {
            if (!turnAbort.signal.aborted)
              this.cancelActiveTurn("input_release_failed");
            break;
          }
          feedback.push(
            "Speech interrupted execution. Reassess the fresh screen before acting again.",
          );
        }
        const verify =
          resumeAfterSpeech || (step === 1 && params.verifyPreviousAction);
        const priorSeq = this.#composition.frameSeq;
        const priorCaptureMs = verify
          ? this.#frameRing.latestComplete()?.meta.capture_monotonic_ms
          : undefined;
        if (verify) {
          // Observe only after any previous owner's release has drained.
          const sent = this.#sink.sendInspectRequest?.({
            request_id: "verify-" + ++this.#inspectCounter,
            tier: "standard",
          });
          if (sent === false) {
            incompleteReason = "no_inspect_frame";
            break;
          }
        }
        const activePid = turn.launch?.pid ?? params.targetPid;
        const actionBundle = turn.launch?.ready
          ? turn.launch.bundleId
          : params.targetBundleId;
        let refreshedFrom: CompleteFrame | undefined;
        const matchesFrame = (f: CompleteFrame): boolean =>
          f.meta.tile_budget_tier !== "inspect" &&
          (!refreshedFrom ||
            (f.frameGen === refreshedFrom.frameGen &&
              f.meta.display_id === refreshedFrom.meta.display_id &&
              f.meta.capture_bundle_id ===
                refreshedFrom.meta.capture_bundle_id &&
              !f.meta.secure_input)) &&
          f.frameGen === this.#composition.frameGen &&
          (!resumeAfterSpeech ||
            ((turn.frameGen === 0 || f.frameGen === turn.frameGen) &&
              (activePid === undefined || f.meta.capture_pid === activePid) &&
              (this.#takeoverRevision === undefined ||
                (f.meta.resume_ready === true &&
                  f.meta.interruption_revision === this.#takeoverRevision)))) &&
          (!verify ||
            (f.seq > priorSeq &&
              f.meta.capture_monotonic_ms !== undefined &&
              f.meta.capture_monotonic_ms > (priorCaptureMs ?? -1) &&
              f.meta.capture_monotonic_ms >= this.#lastInterruptMonotonicMs &&
              (!actionBundle ||
                (f.meta.capture_bundle_id ?? f.meta.frontmost_bundle_id) ===
                  actionBundle))) &&
          (!lastObservedAction ||
            (f.seq >= lastObservedAction.seq &&
              (lastObservedAction.completedAt === undefined ||
                (f.meta.capture_monotonic_ms ?? -1) >=
                  lastObservedAction.completedAt))) &&
          (!firstSubmission ||
            ((params.targetPid === undefined ||
              f.meta.capture_pid === params.targetPid) &&
              (params.submittedMonotonicMs === undefined ||
                (f.meta.capture_monotonic_ms ?? -1) >=
                  params.submittedMonotonicMs)));
        const postCancelBarrierSeq =
          this.#enforceStrictInterruptionReleaseFence &&
          step === 1 &&
          needsFrame
            ? this.#pendingPostCancelReobserveSeq
            : 0;
        let latestFrame =
          pendingInspectFrame ??
          (postCancelBarrierSeq > 0
            ? this.#frameRing.latestComplete(
                (f) => f.seq > postCancelBarrierSeq && matchesFrame(f),
              )
            : this.#frameRing.latestComplete(matchesFrame));
        if (postCancelBarrierSeq > 0 && !latestFrame && !turnAbort.signal.aborted) {
          const requestedRefresh =
            this.#sink.sendInspectRequest?.({
              request_id: "post-interrupt-" + ++this.#inspectCounter,
              tier: "standard",
            }) === true;
          if (requestedRefresh || this.#requirePostInterruptFreshFrame) {
            latestFrame = await this.#frameRing.waitForFrame(
              (f) => f.seq > postCancelBarrierSeq && matchesFrame(f),
              this.#requirePostInterruptFreshFrame ? 2_000 : 25,
              turnAbort.signal,
            );
          }
          if (!latestFrame && !this.#requirePostInterruptFreshFrame) {
            latestFrame = this.#frameRing.latestComplete(matchesFrame);
          }
        }
        if (
          postCancelBarrierSeq > 0 &&
          latestFrame &&
          latestFrame.seq > postCancelBarrierSeq
        ) {
          this.#pendingPostCancelReobserveSeq = 0;
          minAxFrame = Math.max(minAxFrame, latestFrame.seq);
          this.#recordInterruptionEvent(
            "fresh_reobserved",
            this.#interruptionRevision,
            undefined,
            latestFrame.seq,
          );
        } else if (
          postCancelBarrierSeq > 0 &&
          this.#requirePostInterruptFreshFrame &&
          !latestFrame
        ) {
          if (turnAbort.signal.aborted) break;
          throw new Error("No fresh post-interrupt screen frame available");
        }
        pendingInspectFrame = undefined;
        if (
          (resumeAfterSpeech ||
            needsFrame ||
            firstSubmission ||
            (step === 1 && params.readInstantLabels)) &&
          !latestFrame
        ) {
          this.#sink.sendLabelUpdated("thinking", "Waiting for screen");
          // A stationary stream may stay silent if the submission still
          // was dropped. Spend the same deadline on one read-only refresh.
          const previous = this.#frameRing.latestComplete();
          const retryStill =
            firstSubmission &&
            !verify &&
            !params.answerOnly &&
            params.mode === "drive" &&
            params.submittedMonotonicMs !== undefined &&
            params.targetPid !== undefined &&
            previous?.meta.capture_pid === params.targetPid &&
            (!params.targetBundleId ||
              previous.meta.capture_bundle_id === params.targetBundleId) &&
            this.#sink.sendInspectRequest;
          const wait = (ms: number) =>
            this.#frameRing.waitForFrame(matchesFrame, ms, turnAbort.signal);
          const deadline = this.#nowMs() + 2_000;
          latestFrame = await wait(retryStill ? 250 : 2_000);
          if (
            retryStill &&
            !latestFrame &&
            !turnAbort.signal.aborted &&
            this.#nowMs() < deadline
          ) {
            if (
              !this.#speechHeld &&
              !this.#queue.isHeld &&
              !this.#userInteractionYielded &&
              this.#activeTurn === turn &&
              !this.#composition.secureInput &&
              this.#composition.frameGen === previous.frameGen &&
              this.#composition.activeDisplayId === previous.meta.display_id &&
              this.#composition.capturePid === params.targetPid &&
              this.#composition.frameSeq === previous.seq &&
              this.#frameRing.latestComplete() === previous
            ) {
              // Only a normal first capture may establish a new display.
              // A refresh remains bound while pixels and AX arrive separately.
              refreshedFrom = previous;
              turn.frameGen = previous.frameGen;
              this.#sink.sendInspectRequest?.({
                request_id: "submission-" + ++this.#inspectCounter,
                tier: "standard",
              });
            }
            const remaining = deadline - this.#nowMs();
            if (remaining > 0) latestFrame = await wait(remaining);
          }
          if (!latestFrame) {
            if (turnAbort.signal.aborted) break;
            throw new Error("No complete screen frame available");
          }
        }
        if (verify && latestFrame) minAxFrame = latestFrame.seq;
        if (step === 1 && turn.frameGen === 0)
          turn.frameGen = this.#composition.frameGen;
        if (firstSubmission && latestFrame && params.targetPid !== undefined) {
          const seq =
            this.#frameRing.earliestComplete(matchesFrame)?.seq ??
            latestFrame.seq;
          minAxFrame = seq;
          await this.#frameRing.waitForAx(
            (ax) => ax.target_pid === params.targetPid && ax.frame_seq >= seq,
            // Large static boards can take longer to scan than the JPEG.
            // Wait on the existing scan, returning as soon as it arrives.
            chess ? 300 : linkOnly ? 150 : 55,
            turnAbort.signal,
          );
          // An unchanged board can suppress duplicate AX tables. Re-read
          // the submitted frame, never borrow a pre-submission board.
          if (chess && !this.#hasCurrentScan())
            await this.#rescan(turnAbort.signal);
          if (turnAbort.signal.aborted) break;
          latestFrame =
            this.#frameRing.latestComplete(matchesFrame) ?? latestFrame;
        }
        if (
          midTurnRefreshEnabled &&
          latestFrame &&
          !params.answerOnly &&
          !params.readScreen &&
          (this.#frameRing.latestAx?.frame_seq ?? 0) < latestFrame.seq
        ) {
          const expectedAxSeq = latestFrame.seq;
          await this.#frameRing.waitForAx(
            (ax) => ax.frame_seq >= expectedAxSeq,
            35,
            turnAbort.signal,
          );
          if (turnAbort.signal.aborted) break;
          latestFrame =
            this.#frameRing.latestComplete(matchesFrame) ?? latestFrame;
        }
        if (pendingCanvas && !this.#hasCurrentScan()) {
          await this.#rescan(turnAbort.signal);
          if (turnAbort.signal.aborted) break;
          latestFrame =
            this.#frameRing.latestComplete(matchesFrame) ?? latestFrame;
        }
        // Resolve a continuation before freezing the step. If it no longer
        // matches, the model must see the newest pixels, not the old cue.
        let visual: VisualMatch | undefined;
        let labelReadMs: number | undefined;
        if (
          step === 1 &&
          params.readInstantLabels &&
          latestFrame &&
          !params.answerOnly &&
          !params.verifyPreviousAction
        ) {
          if (
            this.#composition.frameSeq !== latestFrame.seq ||
            this.#frameRing.latestComplete()?.seq !== latestFrame.seq ||
            (params.targetBundleId &&
              latestFrame.meta.capture_bundle_id !== params.targetBundleId)
          ) {
            incompleteReason = "instant_target_unavailable";
            break;
          }
          const read = params.readInstantLabels(
            latestFrame.meta,
            this.#frameRing.latestAx,
          );
          if (read) {
            const began = this.#nowMs();
            const inspected = await this.#requestLabelFrame(
              read.rect,
              turnAbort.signal,
            );
            // An empty OCR result still has a companion AX snapshot.
            // It may arrive after the image and is subject to the same fence.
            if (
              inspected &&
              (inspected.meta.visual_labels?.length || this.#frameRing.latestAx)
            ) {
              await this.#frameRing.waitForAx(
                (ax) => ax.frame_seq === inspected.seq,
                95,
                turnAbort.signal,
              );
            }
            if (turnAbort.signal.aborted) break;
            if (
              !inspected ||
              !matchesFrame(inspected) ||
              this.#composition.frameSeq !== inspected.seq ||
              this.#frameRing.latestComplete()?.seq !== inspected.seq ||
              !read.accepts(inspected.meta, this.#frameRing.latestAx) ||
              (!params.tentativeInstant &&
                !inspected.meta.visual_labels?.length)
            ) {
              incompleteReason = "instant_target_unavailable";
              break;
            }
            labelReadMs = Math.max(0, this.#nowMs() - began);
            latestFrame = inspected;
            minAxFrame = inspected.seq;
          }
        }
        if (follow?.match.kind === "visual" && latestFrame) {
          const ax = this.#frameRing.latestAx;
          const area =
            ax && ax.frame_seq >= minAxFrame
              ? drawingSurface(ax, latestFrame.meta)
              : undefined;
          if (area && area.owner === follow.match.owner) {
            const began = this.#nowMs();
            visual = await this.#readSurface(
              area,
              turnAbort.signal,
              follow.match,
              follow.recheck,
            );
            labelReadMs = Math.max(0, this.#nowMs() - began);
            if (turnAbort.signal.aborted) break;
            latestFrame =
              this.#frameRing.latestComplete(matchesFrame) ?? latestFrame;
          }
        }
        // The companion can suppress duplicate AX tables while still
        // publishing new pictures. Request matching handles before the model
        // picks an index, never remap an index after the model has picked it.
        const lastScan =
          params.answerOnly || params.readScreen
            ? undefined
            : this.#frameRing.latestAx;
        const mailRescanned = Boolean(
          params.mode === "drive" &&
          latestFrame &&
          lastScan &&
          lastScan.frame_seq < latestFrame.seq &&
          isMailBundle(lastScan.target_bundle_id) &&
          lastScan.target_bundle_id === latestFrame.meta.frontmost_bundle_id &&
          lastScan.target_pid === latestFrame.meta.capture_pid &&
          latestFrame.seq === this.#composition.frameSeq &&
          !latestFrame.meta.secure_input,
        );
        const needsControlScan = Boolean(
          latestFrame &&
          params.mode === "drive" &&
          !params.readScreen &&
          !params.answerOnly &&
          !latestFrame.meta.secure_input &&
          latestFrame.seq === this.#composition.frameSeq &&
          latestFrame.meta.capture_bundle_id ===
            latestFrame.meta.frontmost_bundle_id &&
          (!lastScan || lastScan.frame_seq < latestFrame.seq) &&
          ((calculation &&
            latestFrame.meta.frontmost_bundle_id === "com.apple.calculator") ||
            ((browserQuery || turn.itemEditor) &&
              turn.launch?.ready &&
              latestFrame.meta.frontmost_bundle_id === launch?.bundleId)),
        );
        if (mailRescanned || needsControlScan) {
          await this.#rescan(turnAbort.signal);
          if (turnAbort.signal.aborted) break;
          latestFrame =
            this.#frameRing.latestComplete(matchesFrame) ?? latestFrame;
        }
        if (
          refreshedFrom &&
          (!latestFrame ||
            !matchesFrame(latestFrame) ||
            this.#composition.capturePid !== params.targetPid ||
            this.#composition.activeDisplayId !==
              refreshedFrom.meta.display_id ||
            this.#composition.secureInput ||
            this.#composition.frameSeq !== latestFrame.seq)
        ) {
          incompleteReason = "capture_target_changed";
          break;
        }
        const frame = params.answerOnly
          ? undefined
          : (latestFrame ?? this.#frameRing.latestFrame);
        const stepComposition = new MultiDisplayComposition();
        if (frame?.meta) stepComposition.updateFromMeta(frame.meta);
        const table = params.answerOnly ? undefined : this.#frameRing.latestAx;
        // The active app may own windows on both displays. Do not expose
        // off-display handles, even if the model guesses a previous number.
        const observed = frame?.meta;
        const latestAx =
          table && observed && observed.displays.length > 1
            ? sanitizeAxElements(table, (el) => isInActiveImage(el, observed))
            : table;
        const expectedApp =
          params.mode === "background"
            ? (params.targetBundleId ?? frame?.meta?.capture_bundle_id)
            : frame?.meta?.frontmost_bundle_id;
        if (
          (expectedApp &&
            frame?.meta?.capture_bundle_id &&
            expectedApp !== frame.meta.capture_bundle_id) ||
          (params.mode === "background" &&
            params.targetPid !== undefined &&
            frame?.meta?.capture_pid !== params.targetPid)
        ) {
          incompleteReason = "capture_target_changed";
          break;
        }
        const stepAx =
          latestAx &&
          (!expectedApp || latestAx.target_bundle_id === expectedApp) &&
          (frame?.meta?.capture_pid === undefined ||
            latestAx.target_pid === frame.meta.capture_pid) &&
          latestAx.frame_seq >= minAxFrame &&
          ((!mailRescanned &&
            !needsControlScan &&
            follow?.match.kind !== "element") ||
            latestAx.frame_seq === frame?.seq) &&
          (!frame?.meta || latestAx.frame_seq <= frame.seq)
            ? latestAx
            : undefined;
        const opening = (step === 1 || localRetry === "open") && launch;
        if (
          turn.itemEditor &&
          !this.#getCompanionCapabilities?.()?.has("item_editor_focus_v1")
        ) {
          incompleteReason = "unverified_result";
          break;
        }
        if (
          browserQuery &&
          !this.#getCompanionCapabilities?.()?.has("browser_address_focus_v1")
        ) {
          incompleteReason = "browser_focus_unavailable";
          break;
        }
        // Element numbers are local to the selected observation.
        const instantLines = isInstantFastPath
          ? params.resolveInstantLines
            ? params.resolveInstantLines(frame?.meta, stepAx)
            : params.scriptedInstantLines
          : undefined;
        if (isInstantFastPath && !instantLines?.length) {
          if (
            step === 1 &&
            params.tentativeInstant &&
            params.canEscalateInstant?.(frame?.meta, stepAx)
          ) {
            try {
              assertVisionSupport(this.#model, {
                turnId,
                userText: params.userText,
                mode: params.mode,
                coordinateSpace: effectiveSpace,
                requiresVision: params.requiresVision,
                frameJpeg: frame?.jpeg,
                frameMeta: frame?.meta,
                axElements: stepAx,
                systemPrompt: params.systemPrompt,
              });
            } catch (error) {
              const msg =
                error instanceof Error ? error.message : String(error);
              const code =
                error instanceof Error && "code" in error
                  ? String((error as { code: unknown }).code)
                  : "MODEL_VISION_UNSUPPORTED";
              this.#sink.sendLabelUpdated("error", "Vision unsupported", msg);
              return {
                turnId,
                ok: false,
                error: msg,
                errorCode: code,
                records,
                parseErrors,
              };
            }
            isInstantFastPath = false;
            effectiveProvenance = undefined;
            effectiveSingleActionConfirmed =
              params.singleActionConfirmed === true &&
              params.provenance !== "tier0_resolver";
            needsFrame = modelNeedsFrame;
            needsVerification =
              needsFrame &&
              (params.mode === "drive" || params.mode === "background");
            maxTurns = modelMaxTurns;
            effectiveMaxTurns = modelMaxTurns;
            searchOnly =
              needsVerification &&
              params.mode === "drive" &&
              requestsWebSearchOnly(params.userText);
            singleDrag =
              needsVerification &&
              awaitCommandResults &&
              (chess || requestsSingleDrag(params.userText));
            turn.fieldEntry =
              searchOnly || requestsFieldEntry(params.userText)
                ? new FieldEntry(params.userText)
                : undefined;
            collection =
              turn.activation === "controls" &&
              needsVerification &&
              awaitCommandResults
                ? collectionLimit(params.userText)
                : undefined;
          } else {
            incompleteReason = "instant_target_unavailable";
            break;
          }
        }
        // Leave one observation for the model to verify the result.
        const stepCompanionCaps = this.#getCompanionCapabilities?.();
        const stepModelCaps = resolveModelCapabilities(
          model,
          stepCompanionCaps,
        );
        const limit = Math.min(12, maxTurns - step);
        const allowFollow =
          needsFrame &&
          awaitCommandResults &&
          params.mode === "drive" &&
          stepModelCaps.canFollow &&
          !instantLines &&
          (follow || (!followUsed && limit >= 2)) &&
          !heldModifiers.size &&
          !recoveryInspectOnly &&
          !pendingInspectJpeg &&
          frame?.meta?.can_verify_choice &&
          stepAx &&
          stepAx.elements.length <= MAX_PROMPT_AX_ELEMENTS;
        const surface =
          allowFollow && effectiveSpace === "pixels"
            ? drawingSurface(stepAx, frame.meta)
            : undefined;
        const path =
          follow?.match.kind === "element" ? follow.match.path : undefined;
        let match: FollowMatch | undefined;
        if (allowFollow) {
          if (path?.remaining.length)
            match = bindPath(
              stepAx,
              frame.meta,
              path.remaining[0]!,
              path.remaining.slice(1),
            );
          else if (
            visual?.frameSeq === frame.seq &&
            visual.owner === surface?.owner
          )
            match = visual;
          else match = findFollowMatch(stepAx, frame.meta);
        }
        if (
          follow &&
          (!match || !advancesFollow(follow.match, match, follow.recheck))
        ) {
          feedback.push(
            `Follow stopped after ${follow.acknowledged} acknowledged presses. The cue or button group changed or is unavailable. Follow is now disabled. Verify the latest screen before continuing.`,
          );
          follow = undefined;
        }
        const continuation = follow && match ? match : undefined;
        const offer = followUsed
          ? undefined
          : match?.kind === "element"
            ? { source: match.source, button: match.button, limit }
            : surface
              ? { visual: true as const, limit }
              : allowFollow && buttonPanel(stepAx, frame.meta)
                ? { path: true as const, limit: Math.min(limit, 5) }
                : undefined;
        if (pixelScroll) {
          if (!scrollTarget && frame?.meta) {
            const source = frame.meta;
            // Track the host surface, not its moving children. A turn may
            // outlive a queued model response or a foreground transition.
            const original = stepAx && table;
            const stable = !!original?.chain_id;
            const surface = original && controlSurface(original, stable, true);
            scrollTarget = (next) => {
              if (
                !next ||
                !source.capture_pid ||
                next.secure_input ||
                !sameCaptureTarget(source, next)
              )
                return false;
              if (!original) return true;
              const live = this.#frameRing.latestAx;
              return (
                !!live &&
                live.target_pid === original.target_pid &&
                live.target_bundle_id === original.target_bundle_id &&
                live.chain_id === original.chain_id &&
                controlSurface(live, stable, true) === surface
              );
            };
          }
          if (!scrollTarget?.(frame?.meta)) {
            incompleteReason = "capture_target_changed";
            break;
          }
        }
        // Preserve the model's exact references while newer frames arrive.
        this.#sink.sendLabelUpdated(
          "thinking",
          "Thinking",
          undefined,
          stepAx?.table_id,
          frame?.seq,
          step === 1 && offer?.visual ? surface?.area : undefined,
        );
        const canvasReplacement =
          pendingCanvas &&
          pendingCanvas.frame === frame?.meta &&
          (effectiveMidTurnSteerPolicy === "in_turn_steer"
            ? (!stepAx ||
                (stepAx.frame_seq === frame.seq &&
                  (!prevStepWindowChainId ||
                    !stepAx.chain_id ||
                    stepAx.chain_id === prevStepWindowChainId))) &&
              (pendingCanvas.owner === "mid_turn_steer" ||
                (stepAx !== undefined &&
                  drawingSurface(stepAx, frame.meta)?.owner ===
                    pendingCanvas.owner))
            : stepAx?.frame_seq === frame.seq &&
              drawingSurface(stepAx, frame.meta)?.owner === pendingCanvas.owner)
            ? pendingCanvas
            : undefined;
        pendingCanvas = undefined;
        prevStepWindowChainId = stepAx?.chain_id;
        const observation: StepObservation = {
          mailRescanned,
          mailSource:
            stepAx && stepAx !== table && isMailBundle(stepAx.target_bundle_id)
              ? table
              : undefined,
          visualLabels: frame?.meta?.visual_labels,
          frameMeta: frame?.meta,
          canvasOwner: canvasReplacement?.owner,
          composition: stepComposition,
          ax: stepAx,
        };
        if (!carriedRestoredOnStep1) {
          carriedRestoredOnStep1 = true;
          if (
            carryAcrossTurns &&
            params.memoryTaskId !== undefined &&
            frame?.meta &&
            this.#takeoverEpoch === initialTakeoverEpoch &&
            !interrupted()
          ) {
            const step1Scope = buildCarryScope(frame.meta, stepAx);
            const restored = step1Scope
              ? taskContext.takeMatchingCarriedProgress(step1Scope)
              : undefined;
            if (restored) {
              progress.restore(restored);
            }
          } else {
            taskContext.clearCarriedProgress();
          }
        }
        if (frame?.meta) {
          lastCarryScope = buildCarryScope(frame.meta, stepAx);
        }
        if (turn.launch?.ready) turn.itemEditor?.observe(observation);
        turn.bundleId =
          stepComposition.frontmostBundleId ??
          this.#composition.frontmostBundleId;
        let reportedUsage = false;
        const stepCaptureMonotonicMs = frame?.meta?.capture_monotonic_ms;
        const stepCaptureNtpMs = frame?.meta?.capture_ntp_ms;
        const screenReadyMonoMs = this.#nowMs();
        firstScreenReadyMonoMs ??= screenReadyMonoMs;
        const timing: StepTiming = {
          source: continuation
            ? "follow"
            : isInstantFastPath || opening
              ? "instant"
              : "model",
          clockDomain: "engine_monotonic_ms",
          stepStartMonoMs: stepStarted,
          screenReadyMonoMs,
          ...(stepCaptureMonotonicMs !== undefined
            ? {
                companionClockDomain: "companion_monotonic_ms" as const,
                companionFrameCaptureMonoMs: stepCaptureMonotonicMs,
              }
            : {}),
          frameSeq: stepComposition.frameSeq,
          labelReadMs,
          axFrameSeq: stepAx?.frame_seq,
        };
        steps.push(timing);
        const noteUiEffectConfirmed = () => {
          const confirmedMono = this.#nowMs();
          timing.uiEffectConfirmedMonoMs ??= confirmedMono;
          firstUiEffectConfirmedMonoMs ??= confirmedMono;
        };
        let completedAt: number | undefined;
        let lastDispatchSeq = this.#composition.frameSeq;

        const activeAppName =
          params.mode === "background"
            ? (params.targetBundleId ??
              stepAx?.target_bundle_id ??
              frame?.meta?.frontmost_app)
            : (frame?.meta?.frontmost_app ?? frame?.meta?.frontmost_bundle_id);

        if (
          prevStepAxForRoiCache &&
          stepAx &&
          AXTreeDiffer.materiallyChanged(prevStepAxForRoiCache, stepAx)
        ) {
          const prevFocus = prevStepAxForRoiCache.elements.find(
            (e) => e.is_focused_editable,
          )?.n;
          const nextFocus = stepAx.elements.find(
            (e) => e.is_focused_editable,
          )?.n;
          this.#roiGroundingCache.invalidateAll(
            prevFocus !== nextFocus ? "focus_change" : "ax_or_layout_change",
          );
        }
        prevStepAxForRoiCache = stepAx;

        const compacted = compactor.compactIfNeeded(
          history,
          notes,
          activeAppName,
        );
        if (compacted.didCompact) {
          compactions.push({ step, window: compacted.windowIndex });
          forceKeyframeNext = true;
          this.#logger.info("skydive.planner.context_compacted", {
            turn_id: turnId,
            step,
            window_index: compacted.windowIndex,
          });
        }

        const matchedAppNotes =
          this.#appNotes && activeAppName
            ? this.#appNotes.getNotesForApp(activeAppName)
            : [];

        const companionCaps = this.#getCompanionCapabilities?.();
        const supportedVerbs = companionCaps
          ? new Set(
              [...CAPABILITY_GATED_VERBS].filter((v) => companionCaps.has(v)),
            )
          : undefined;
        // Older peers use "confirm" for safety decisions. Only the distinct
        // pacing capability can complete a timed preview and request a frame.
        if (
          companionCaps?.has("click_pacing_v1") &&
          params.mode === "drive" &&
          awaitCommandResults &&
          needsFrame
        )
          supportedVerbs?.add("confirm");
        const axRendered = axDiffer.render({
          ax: stepAx,
          frameMeta: frame?.meta,
          space: effectiveSpace,
          maxElements: MAX_PROMPT_AX_ELEMENTS,
          formatLine: formatAxElementLine,
          stableIdsCapable: Boolean(
            model.retainsAxHistory && companionCaps?.has("ax_delta_stable_ids"),
          ),
          forceKeyframe: forceKeyframeNext,
        });
        const rotateCodexThread =
          !canvasReplacement &&
          (forceKeyframeNext || (!axRendered.isDelta && step > 1));
        forceKeyframeNext = false;
        const hasUnsettledActions = Boolean(
          pendingAction() ||
            this.#pendingConfirm !== undefined ||
            heldModifiers.size > 0 ||
            turn.held !== undefined ||
            this.#pendingRelease !== undefined ||
            this.#pendingResults.size > 0 ||
            this.#queue.isBusy ||
            (this.#getHasPendingMemoryActions?.() ?? false),
        );

        const generation = new AbortController();
        let delayed = false;
        let needsRetryFrame = false;
        const expiredAction = (command: ParsedCommand) => {
          if (
            !delayed ||
            command.category !== "acting" ||
            command.verb === "release" ||
            command.verb === "wait"
          )
            return false;
          // The front process can remain the same while focus moves to a
          // different field during a provider retry. Keep completed receipts,
          // but never replay a delayed command against that older screen.
          needsRetryFrame = true;
          generation.abort();
          return true;
        };
        const providerRetry = (limited: boolean) => {
          if (
            generation.signal.aborted ||
            turnAbort.signal.aborted ||
            interrupted()
          )
            return;
          rateLimited ||= limited;
          delayed = params.mode !== "dry-run";
          if (delayed && (this.#pendingConfirm || heldModifiers.size)) {
            this.cancelActiveTurn("stale_context");
            return;
          }
          if (!this.#pendingConfirm)
            this.#sink.sendLabelUpdated(
              "thinking",
              limited ? "Model busy. Retrying…" : "Reconnecting…",
            );
        };
        const lostScrollTarget = () => {
          if (
            !scrollTarget ||
            scrollTarget(this.#frameRing.latestComplete()?.meta)
          )
            return false;
          staleInput = true;
          stepBatchHalted = true;
          generation.abort();
          return true;
        };
        const stepFeedback = focusFeedback
          ? [...feedback, focusFeedback]
          : [...feedback];
        if (pixelScroll) {
          stepFeedback.push(
            scrollConfirmed
              ? 'The full requested scroll was delivered. Do not scroll again. Check the new image. Return bare done if verified or done "unverified" if the result is missing or uncertain.'
              : `Locate the requested region. Send one scroll X Y ${pixelScroll.dx} ${pixelScroll.dy} using its center. Do not split the distance or send additional input.`,
          );
        }
        const stepInput: PlannerTurnInput = {
          purpose: params.answerOnly
            ? "answer_only"
            : params.readScreen
              ? "read_screen"
              : undefined,
          taskSignal: turnAbort.signal,
          generationSignal: generation.signal,
          canvasReplacement,
          turnId: effectiveMaxTurns > 1 ? `${turnId}-s${step}` : turnId,
          userText:
            params.fromSpeech && turn.fieldEntry
              ? formatSpokenField(params.userText)
              : params.userText,
          mode: params.mode,
          coordinateSpace: effectiveSpace,
          requiresVision: params.requiresVision,
          frameJpeg: frame?.jpeg,
          frameMeta: frame?.meta,
          axElements: stepAx,
          axRendered,
          followLimit: offer?.limit,
          visualFollow: offer?.visual,
          pathFollow: offer?.path,
          systemPrompt: params.systemPrompt,
          sessionContext: params.sessionContext,
          memoryTaskId: params.memoryTaskId,
          sessionHistory: params.sessionHistory,
          nowMs: this.#nowMs(),
          turnNumber: effectiveMaxTurns > 1 ? step : undefined,
          maxTurns: effectiveMaxTurns > 1 ? effectiveMaxTurns : undefined,
          maxOutputTokens:
            maxTurns > 1 && params.mode !== "guide"
              ? (this.#defaultMaxOutputTokens ??
                stepModelCaps.stepMaxOutputTokens)
              : this.#defaultMaxOutputTokens,
          enableThinking: this.#defaultEnableThinking,
          reasoningEffort: this.#defaultReasoningEffort,
          supportedVerbs:
            supportedVerbs && supportedVerbs.size > 0
              ? supportedVerbs
              : undefined,
          executedLinesReceipt: lastExecutedReceipt,
          forceThreadRotation: rotateCodexThread || undefined,
          heldModifiers:
            heldModifiers.size > 0 ? [...heldModifiers] : undefined,
          confirmedCommands: confirmed.length > 0 ? [...confirmed] : undefined,
          feedback: stepFeedback.length > 0 ? stepFeedback : undefined,
          formatRetry: step === formatRetryStep || undefined,
          collection: collection
            ? { limit: collection.limit, receipts: unitReceipts }
            : undefined,
          activationOnly: !!turn.activation,
          linkPhase: linkOnly
            ? turn.activationStatus === "completed"
              ? "loading"
              : "locate"
            : undefined,
          chessMoveSent: (chess && dragSent) || undefined,
          dragPhase:
            singleDrag && !chess ? (dragSent ? "verify" : "locate") : undefined,
          calculatorEqualsSent: calculatorEqualsSent || undefined,
          timedKeyReleased:
            (timedKeyFinished && !heldModifiers.size && !inputFailed) ||
            undefined,
          browserAddress: !!browserQuery || undefined,
          searchPhase: searchOnly
            ? searchSubmitted
              ? "results"
              : "query"
            : undefined,
          fieldEntry:
            turn.fieldEntry && turn.hoverWithoutFocus
              ? "needs_focus"
              : turn.fieldEntry?.state,
          notes: notes.length > 0 ? [...notes] : undefined,
          history:
            compacted.recentHistory.length > 0
              ? compacted.recentHistory
              : undefined,
          compactedSummary: compacted.compactedSummary,
          compactionPolicy: effectiveCompactionPolicy,
          hasUnsettledActions,
          didCompactThisStep: compacted.didCompact || undefined,
          midTurnSteerPolicy:
            effectiveMidTurnSteerPolicy !== "off"
              ? effectiveMidTurnSteerPolicy
              : undefined,
          onSteerAccepted: () => {
            this.#steerAttemptCount += 1;
            this.#steerAcceptedCount += 1;
          },
          onSteerImageEchoed: () => {
            this.#steerImageEchoedCount += 1;
          },
          onSteerDegraded: (reason: CodexSteerDegradationReason) => {
            this.#steerAttemptCount += 1;
            if (reason === "steer_rejected") this.#steerRejectedCount += 1;
            else if (reason === "turn_already_ended")
              this.#turnAlreadyEndedCount += 1;
            else if (reason === "turn_id_mismatch")
              this.#turnIdMismatchCount += 1;
            else if (reason === "revised_answer_invalid")
              this.#revisedAnswerInvalidCount += 1;
          },
          appNotes:
            activeAppName && matchedAppNotes.length > 0
              ? { appName: activeAppName, notes: matchedAppNotes }
              : undefined,
          inspectJpeg: pendingInspectJpeg,
          inspectRect: pendingInspectRect,
          roiJpeg:
            !pendingInspectJpeg &&
            stepModelCaps.supportsSecondaryRoiImage &&
            (companionCaps?.has("roi_frame") ||
              companionCaps?.has("binary.roi_jpeg"))
              ? frame?.roiJpeg
              : undefined,
          roiRect:
            !pendingInspectJpeg &&
            stepModelCaps.supportsSecondaryRoiImage &&
            (companionCaps?.has("roi_frame") ||
              companionCaps?.has("binary.roi_jpeg"))
              ? frame?.meta?.roi_rect
              : undefined,
          onRateLimited: () => providerRetry(true),
          onProviderRetry: () => providerRetry(false),
          onUsage: (usage: ModelTurnUsage) => {
            timing.finishReason = usage.finishReason;
            timing.rawResponsePresent = usage.rawResponsePresent;
            timing.rawFirstDeltaMs = usage.rawFirstDeltaMs;
            timing.reasoningExtractionCount = usage.reasoningExtractionCount;
            if (usage.connectionCold !== undefined) {
              timing.connectionCold = usage.connectionCold;
              turnConnectionCold ??= usage.connectionCold;
            }
            if (firstTtftMs === undefined && usage.ttftMs !== undefined) {
              firstTtftMs = usage.ttftMs;
            }
            reportedUsage = true;
            recordUsage(usage);
          },
        };
        pendingInspectJpeg = undefined;
        pendingInspectRect = undefined;

        const parser = new LineParser({
          follow: offer,
          coordinateSpace: effectiveSpace,
          maxWidth:
            effectiveSpace === "norm1000" ? 1000 : stepComposition.pixelWidth,
          maxHeight:
            effectiveSpace === "norm1000" ? 1000 : stepComposition.pixelHeight,
          allowExtendedAnnotationAliases: this.#allowExtendedAnnotationAliases,
        });
        const streamEmitter = new StreamingCommandEmitter(parser);
        let activeStepProposalEpochKey: string | undefined;
        let activeStepProposalOwnerId: string | undefined;
        let typingPreview = false;
        const emitStreamUpdates = (
          updates: readonly StreamingCommandUpdate[],
        ): void => {
          if (updates.length === 0 || params.answerOnly || params.readScreen)
            return;
          if (interrupted() && updates.some((u) => u.op !== "cancelled"))
            return;
          // A safe prefix can acquire an unsafe suffix. Signal progress while
          // generating, but never hand partial keystrokes to a legacy peer.
          // Only a parsed, approved line can enter the input queue.
          const visual = updates.filter((u) => u.command_type !== "type");
          if (
            !typingPreview &&
            updates.some(
              (u) => u.command_type === "type" && u.op === "begin",
            ) &&
            !updates.some(
              (u) => u.command_type === "type" && u.op === "cancelled",
            )
          ) {
            typingPreview = true;
            this.#sink.sendLabelUpdated("working", "Preparing text");
          }
          if (!visual.length) return;
          this.#cmdCounter += 1;
          this.#batchSeq += 1;
          this.#sink.sendCommands({
            cmd_id: `cmd-stream-${this.#cmdCounter}`,
            mode: params.mode,
            frame_seq: stepComposition.frameSeq,
            frame_gen: turn.frameGen,
            input_capture_pid: stepComposition.capturePid,
            target_bundle_id: actionBundle,
            cmds: [],
            batch_seq: this.#batchSeq,
            input_capture_monotonic_ms: stepCaptureMonotonicMs,
            input_capture_ntp_ms: stepCaptureNtpMs,
            stream_updates: visual,
          });
        };

        let stepSawDone = false;
        let staleInput = false;
        // A streamed done is provisional until this step survives interruption,
        // verification, and receipt reconciliation.
        const provisionalDone: ExecutedCommandRecord[] = [];
        let deferredLocalDoneCmd: ParsedCommand | undefined;
        let stepSawAnswer = false;
        let stepHasActingLine = false;
        let stepUsedSteer = false;
        let stepOnlySteerActions = true;
        let stepHadInspect = false;
        let peekDisplay: number | undefined;
        let stepRoiRefined = false;
        let stepHadOpen = false;
        let stepOpenRequestedApp: string | undefined;
        let stepBatchHalted = false;
        let stepDisplaySwitched = false;
        let blockedRepeat = false;
        turn.haltStepOnDisplayTransition = () => {
          stepDisplaySwitched = true;
          stepBatchHalted = true;
          generation.abort();
        };
        const rejectBatch = () => {
          blockedRepeat = true;
          stepBatchHalted = true;
          generation.abort();
          return true;
        };
        let actingReceipt: ComputerCommandResultsData | undefined;
        let actingDispatchSeq = lastDispatchSeq;
        const directClick = (
          cmd: ParsedCommand,
          observation: StepObservation,
        ) =>
          cmd.targetPoint &&
          cmd.elementIndex === undefined &&
          (cmd.verb === "click" || cmd.verb === "double")
            ? observation.composition.toGlobalPoint(
                ...cmd.targetPoint,
                effectiveSpace,
              )
            : undefined;
        let rejectedDone = false;
        let duplicateSkipped = false;
        let rejectedGesture = false;
        let rejectedUnit = false;
        let pendingActivation: Activation | undefined;
        const plannedSteeringKeys = new Set<string>(activeSteeringKeys);
        let settledFrameSeqFromReceipt: number | undefined;
        let unknownEffect:
          | "command_result_timeout"
          | "effect_unknown"
          | undefined;
        let guideActionDenied = false;
        let textFocusDenied = false;
        let submittedText = false;
        let stepParseErrors = 0;
        let stepSawPlaceholderRefError = false;
        let stepActingExecuted = 0;
        let stepGuideExecuted = 0;
        let timedKeyQueued = false;
        const keypad =
          awaitCommandResults && !opening
            ? keypadLookup(stepInput, calculation?.expression)
            : undefined;
        const equalsHandle = keypad?.equals;
        // This is a literal, user-authored calculation on the visible keypad.
        // Resolve all controls from this observation, then use the same queue,
        // per-press validation and takeover checks as a model proposal.
        const keypadSequence =
          calculation &&
          !continuation &&
          !turn.refreshAfterSpeech &&
          !interrupted() &&
          !pendingInspectFrame &&
          (step === keypadStep || localRetry === "keypad") &&
          (!launch || turn.launch?.ready) &&
          !heldModifiers.size &&
          step < maxTurns &&
          stepInput.axElements !== undefined &&
          stepInput.axElements.frame_seq <= this.#composition.frameSeq &&
          stepInput.axElements.frame_seq >= launchAcceptedFrameSeq &&
          stepInput.axElements.target_pid === this.#composition.capturePid &&
          stepInput.axElements.target_bundle_id.toLowerCase() ===
            "com.apple.calculator"
            ? keypad?.sequence
            : undefined;
        if (localRetry === "keypad" && !keypadSequence) {
          incompleteReason = "stale_context";
          break;
        }
        localRetry = undefined;
        if (keypadSequence) timing.source = "instant";
        const endsCalculation = (candidate: ParsedCommand) =>
          (equalsHandle !== undefined &&
            candidate.verb === "press" &&
            candidate.elementIndex === equalsHandle) ||
          ((launch?.app === "Calculator" || calculation) &&
            expectedApp === "com.apple.calculator" &&
            candidate.verb === "press" &&
            /^(?:enter|return|=)$/i.test(candidate.keys?.join("+") ?? ""));
        let suppressedTimedReplay = false;
        // Each step has its own frozen control table. Both coordinates and
        // numbered commands resolve to the same entry within that table.
        const presses = new Map<number, PressReceipt>();
        const stepParsedLines: string[] = [];
        const stepActionLines: string[] = [];
        const stepActingResults: Array<{
          readonly command: ParsedCommand;
          readonly result: ComputerCommandResultsData | undefined;
        }> = [];
        const stepErrors: string[] = [];
        let pendingInspectGlobalRect:
          | readonly [number, number, number, number]
          | undefined;
        let preInspectFrameSeq = this.#composition.frameSeq;

        const queuedTasks: Array<Promise<boolean>> = [];

        const matchesChessMove = (cmd: ParsedCommand) => {
          if (!chessMove || !frame?.meta || !cmd.targetPoint || !cmd.endPoint)
            return false;
          const board = chessSquares(stepInput);
          // Late controls may veto a proposal, never supply new coordinates
          // or justify a drag on a different frame or in a different app.
          const scan = this.#frameRing.latestAx;
          if (scan && scan !== stepAx && scan.frame_seq === frame.seq) {
            const late = chessSquares({ ...stepInput, axElements: scan });
            if (
              (board && !late) ||
              (late && !late.matches(cmd.targetPoint, cmd.endPoint))
            )
              return false;
          }
          if (board) return board.matches(cmd.targetPoint, cmd.endPoint);
          return fitsChessDrag(
            chessMove,
            frame.meta.active_display_rect,
            stepComposition.toGlobalPoint(...cmd.targetPoint, effectiveSpace),
            stepComposition.toGlobalPoint(...cmd.endPoint, effectiveSpace),
          );
        };

        const enqueueOutcomes = async (
          outcomes: ReturnType<LineParser["push"]>,
        ): Promise<void> => {
          for (const parsed of outcomes) {
            if (
              turn.abort.signal.aborted ||
              turn.cancelledReason ||
              stepSawDone ||
              generation.signal.aborted
            ) {
              break;
            }
            if (
              midTurnRefreshEnabled &&
              !stepHasActingLine
            ) {
              const liveComplete = this.#frameRing.latestComplete();
              const liveAxLatest = this.#frameRing.latestAx;
              const supersededBeforeActing =
                stepComposition.frameSeq < minAcceptedObservationSeq ||
                Boolean(
                  liveComplete &&
                    liveComplete.seq > stepComposition.frameSeq &&
                    (liveComplete.meta.replaced_surface_seq !== undefined ||
                      (stepAx &&
                        liveAxLatest &&
                        liveAxLatest.frame_seq >= liveComplete.seq &&
                        AXTreeDiffer.materiallyChanged(stepAx, liveAxLatest))),
                );
              if (supersededBeforeActing) {
                this.#oldCommandsSealedCount += 1;
                minAcceptedObservationSeq = Math.max(
                  minAcceptedObservationSeq,
                  liveComplete?.seq ?? minAcceptedObservationSeq,
                );
                stepBatchHalted = true;
                timing.replacedByFrameSeq ??= minAcceptedObservationSeq;
                generation.abort();
                break;
              }
            }
            // The provider can keep streaming an old plan after a hold.
            // Unwind only if this interruption did not already drain the
            // original owner. A late release must not hit a new press.
            if (
              interrupted() &&
              (turn.refreshAfterSpeech ||
                !parsed.ok ||
                parsed.command.verb !== "release")
            )
              continue;
            const outcome = parser.repairDone(parsed);
            if (!outcome.ok) {
              stepParseErrors += 1;
              if (/#[a-zA-Z_]/.test(outcome.line)) {
                stepSawPlaceholderRefError = true;
              }
              parseErrors.push({
                line: outcome.line,
                code: outcome.code,
                error: outcome.error,
              });
              if (outcome.code === "FORBIDDEN_UNTRUSTED_DELEGATION") {
                this.#logger.warn(
                  "skydive.security.untrusted_delegation_blocked",
                  {
                    code: outcome.code,
                    turn_id: turn.turnId,
                  },
                );
                this.#onSecurityBlocked?.({
                  code: outcome.code,
                  line: outcome.line,
                  turnId: turn.turnId,
                });
                turn.cancelledReason = "untrusted_delegation_blocked";
                generation.abort();
                turn.abort.abort();
                break;
              }
              // Retain the code only. Never make a rejected command or
              // model prose part of the next planning instruction.
              feedback.push("Parse error: " + outcome.code);
              this.#logger.warn("skydive.parser.rejected_line", {
                code: outcome.code,
              });
              stepErrors.push(
                "Invalid command line. Observe the current screen before continuing.",
              );
              // Preserve the valid prefix already accepted by the queue. A
              // malformed suffix must never run or discard a pending receipt.
              generation.abort();
              break;
            }

            let cmd = outcome.command;
            if (
              stepHasActingLine &&
              cmd.category === "guide" &&
              needsFrame &&
              params.mode !== "dry-run"
            ) {
              // Coordinates generated alongside an input describe its old
              // screen. Re-plan ink only after the receipt and a new frame.
              feedback.push(
                "Locate the annotation again on the post-action screen.",
              );
              generation.abort();
              break;
            }
            if (
              (dragSent || scrollConfirmed) &&
              stepInput.formatRetry &&
              cmd.verb !== "done"
            ) {
              rejectedDone = true;
              generation.abort();
              break;
            }
            if (
              ((turn.launch?.ready && cmd.verb === "open") ||
                dragSent ||
                scrollDispatched ||
                (collection && unitReceipts >= collection.limit) ||
                calculatorEqualsSent ||
                searchSubmitted ||
                (linkOnly && turn.activationStatus === "completed")) &&
              cmd.category === "acting" &&
              !["wait", "inspect", "release"].includes(cmd.verb)
            ) {
              // After one requested navigation, check the destination only.
              // Do not authorize a speculative follow-up on an old screenshot.
              duplicateSkipped = true;
              generation.abort();
              break;
            }
            // Only the anchor is in the model's coordinate space. Wheel
            // deltas are already in pixels and must match on both axes.
            if (
              pixelScroll &&
              cmd.category === "acting" &&
              !["wait", "inspect", "release"].includes(cmd.verb) &&
              (cmd.verb !== "scroll" ||
                cmd.args[2] !== pixelScroll.dx ||
                cmd.args[3] !== pixelScroll.dy)
            ) {
              feedback.push(
                "No input sent. Use the requested direction and exact pixel distance in a single scroll.",
              );
              rejectedUnit = true;
              generation.abort();
              break;
            }
            if (
              singleDrag &&
              cmd.category === "acting" &&
              (!["drag", "wait", "inspect", "release"].includes(cmd.verb) ||
                (chess && cmd.verb === "drag" && !matchesChessMove(cmd)))
            ) {
              rejectedGesture = true;
              generation.abort();
              break;
            }
            if (expiredAction(cmd)) break;
            if (
              timedKey &&
              cmd.category === "acting" &&
              cmd.verb !== "inspect"
            ) {
              // The timed hold is the final requested action. A model may
              // have already streamed wait/release or proposed the key again.
              if (timedKeyFinished || timedKeyQueued) {
                if (timedKeyFinished) suppressedTimedReplay = true;
                continue;
              }
              if (
                companionCaps?.has("timed_key_hold") &&
                !heldModifiers.size &&
                !plannedSteeringKeys.size
              ) {
                const bounded = timeKeyCommand(cmd, timedKey);
                if (bounded) {
                  cmd = bounded;
                  timedKeyQueued = true;
                }
              }
            }
            if (
              cmd.verb === "confirm" &&
              params.mode !== "dry-run" &&
              !supportedVerbs?.has("confirm")
            ) {
              rejectedDone = true;
              generation.abort();
              break;
            }
            if (
              (params.answerOnly || params.readScreen) &&
              !REPLY_VERBS.has(cmd.verb)
            ) {
              rejectedDone = true;
              generation.abort();
              break;
            }
            const candidateMono = this.#nowMs();
            timing.candidateSelectedMonoMs ??= candidateMono;
            firstCandidateSelectedMonoMs ??= candidateMono;
            timing.firstLineMs ??= Math.max(0, candidateMono - stepStarted);
            if (frame?.meta?.tiles) {
              const preview = (point: readonly [number, number] | undefined) =>
                point
                  ? thumbnailAt(frame.meta!, ...point, effectiveSpace)
                  : undefined;
              const id = preview(cmd.targetPoint);
              const rect = cmd.rect;
              const [viewWidth, viewHeight] = activeImageExtent(
                frame.meta,
                effectiveSpace,
              );
              if (
                id !== undefined ||
                preview(cmd.endPoint) !== undefined ||
                cmd.points?.some((point) => preview(point) !== undefined) ||
                (rect &&
                  (rect[0] + rect[2] > viewWidth ||
                    rect[1] + rect[3] > viewHeight))
              ) {
                // Discard the suffix of this generation: these pixels are a navigation
                // target, never coordinates for a physical move, click or drag.
                peekDisplay =
                  (cmd.verb === "click" || cmd.verb === "move") &&
                  !isInstantFastPath &&
                  !stepParsedLines.length &&
                  !activeSteeringKeys.size &&
                  !heldModifiers.size &&
                  !recoveryInspectOnly &&
                  params.mode !== "dry-run" &&
                  params.mode !== "background"
                    ? (id ?? 0)
                    : 0;
                generation.abort();
                break;
              }
            }
            if (recoveryInspectOnly && cmd.verb !== "inspect") {
              generation.abort();
              break;
            }
            if (
              CAPABILITY_GATED_VERBS.has(cmd.verb) &&
              !companionCaps?.has(cmd.verb)
            ) {
              stepBatchHalted = true;
              feedback.push(
                `Command "${cmd.verb}" is not supported by this companion; use click, press, or type instead.`,
              );
              stepErrors.push(`Unsupported companion verb: ${cmd.verb}`);
              generation.abort();
              break;
            }
            if (cmd.verb === "answer" || cmd.verb === "say") {
              if (
                (hadActingCommand || stepHasActingLine) &&
                !inputFailed &&
                !requestsConversationalAnswer(params.userText, searchOnly) &&
                isActionRecap(cmd.text ?? "")
              )
                continue;
              stepSawAnswer = true;
            }
            // A newer screenshot alone does not turn a failed input into a
            // success. A corrected action must have its own successful receipt.
            if (
              cmd.verb === "done" &&
              !stepHasActingLine &&
              (inputFailed || pendingAction())
            ) {
              rejectedDone = true;
              generation.abort();
              break;
            }
            if (
              cmd.verb === "done" &&
              needsFrame &&
              params.mode !== "dry-run" &&
              stepHasActingLine
            ) {
              if (step === 1 && effectiveSingleActionConfirmed) {
                // Defer local done acceptance until after the acting receipt +
                // post_state arrives so P0.4 verifies the per-verb effect.
                deferredLocalDoneCmd = cmd;
                stepSawDone = true;
                break;
              }
              // A wait or inspection also needs its result shown to the model.
              feedback.push(
                "Verify the last action on the new screen before finishing.",
              );
              stepSawDone = true;
              break;
            }
            if (cmd.followCount !== undefined) {
              stepSawDone = true;
              followUsed = true;
              if (
                cmd.followPath &&
                cmd.elementIndex !== undefined &&
                stepAx &&
                frame?.meta
              ) {
                match = bindPath(
                  stepAx,
                  frame.meta,
                  cmd.elementIndex,
                  cmd.followPath,
                );
                if (
                  !match ||
                  !hasPathLabels(params.userText, [
                    match.name,
                    ...cmd.followPath,
                  ])
                ) {
                  feedback.push(
                    "Menu navigation requires exact, ordered labels from the user and one unambiguous menu. Check the screen and use ordinary steps.",
                  );
                  break;
                }
              }
              if (
                surface &&
                cmd.followCue &&
                cmd.targetPoint &&
                !stepParsedLines.length
              ) {
                const began = this.#nowMs();
                const read = await this.#readSurface(surface, turnAbort.signal);
                timing.labelReadMs = Math.max(0, this.#nowMs() - began);
                if (turnAbort.signal.aborted) break;
                const pointsAt = (
                  point: readonly [number, number],
                  [x, y, w, h]: AxElementEntry["bounds"],
                ) => {
                  const p = stepComposition.toGlobalPoint(
                    ...point,
                    effectiveSpace,
                  );
                  return (
                    p.x >= x - 4 &&
                    p.x <= x + w + 4 &&
                    p.y >= y - 4 &&
                    p.y <= y + h + 4
                  );
                };
                if (
                  !read ||
                  cmd.followCue !== read.cueText ||
                  cmd.followLabel !== read.name ||
                  !pointsAt(cmd.targetPoint, read.bounds)
                ) {
                  feedback.push(
                    "The visible text could not verify this match. Use a single ordinary action after observing the current screen.",
                  );
                  break;
                }
                match = read;
              }
              if (!match || stepParsedLines.length) {
                feedback.push(
                  "Follow must be the only action on a fresh observation.",
                );
                break;
              }
              timing.followLimit = cmd.followCount;
            }
            const binding = cmd.followCount ? match : continuation;
            let actionObservation = observation;
            let actionMeta = frame?.meta;
            if (binding?.kind === "visual") {
              // Use the pixels that established the match for both native
              // stale-target detection and the coordinate conversion.
              const image = this.#frameRing.latestComplete();
              const scan = this.#frameRing.latestAx;
              if (
                image?.seq !== binding.frameSeq ||
                scan?.frame_seq !== image.seq
              ) {
                feedback.push(
                  "The visible choice changed before dispatch. Recheck the screen.",
                );
                break;
              }
              const composition = new MultiDisplayComposition();
              composition.updateFromMeta(image.meta);
              actionObservation = {
                composition,
                ax: scan,
                visualLabels: image.meta.visual_labels,
              };
              actionMeta = image.meta;
              this.#sink.sendLabelUpdated(
                "thinking",
                "Thinking",
                undefined,
                scan.table_id,
                image.seq,
              );
              const [x, y, w, h] = binding.bounds;
              const point = composition.fromGlobalPoint(
                x + w / 2,
                y + h / 2,
                effectiveSpace,
              );
              cmd = {
                ...cmd,
                line: `click ${point.join(" ")}`,
                args: [...point, "left"],
                targetPoint: point,
              };
            }
            const unitActivation = collection?.matches(
              cmd,
              actionObservation,
              effectiveSpace,
            );
            if (
              unitActivation &&
              (cmd.verb === "double" ||
                (cmd.verb === "click" && cmd.args.at(-1) !== "left"))
            ) {
              feedback.push(
                "The target may move. Select just one item with a single primary click or press and verify its effect.",
              );
              rejectedUnit = true;
              generation.abort();
              break;
            }
            if (
              turn.launch?.ready &&
              turn.itemEditor?.issue(cmd, actionObservation, effectiveSpace, [
                ...heldModifiers,
              ])
            ) {
              feedback.push(
                'Never type into an existing item or search field. A new editor, exact content and any date must be visible on fresh observations. If uncertain return done "unverified".',
              );
              rejectedUnit = true;
              generation.abort();
              break;
            }
            const activation =
              needsFrame && params.mode !== "dry-run" && !binding
                ? singleActivation(
                    params.userText,
                    cmd,
                    actionObservation,
                    effectiveSpace,
                  )
                : undefined;
            if (
              activation &&
              (sameActivation(pendingActivation, activation) ||
                sameActivation(lastActivation, activation))
            ) {
              // Discard the suffix too. A sibling line could be a second attempt
              // at the same submission using a different input mechanism.
              duplicateSkipped = true;
              generation.abort();
              break;
            }
            // There is no release or wait to dispatch in this case. Counting
            // it as an action would let the model spin on the same frame.
            if (
              cmd.verb === "steer" &&
              !cmd.keys?.length &&
              !plannedSteeringKeys.size &&
              params.mode !== "guide"
            )
              continue;
            if (activation) pendingActivation = activation;
            if (cmd.category === "acting") {
              stepHasActingLine = true;
              timing.actionFrameSeq ??= actionMeta?.seq;
            }
            // Stage-2 1:1 native Retina ROI refinement for coarse 4K / dense-icon /
            // unlabelled canvas coordinates before safety hit-testing & dispatch.
            if (
              this.#enableTwoStageRoiRefinement &&
              !stepRoiRefined &&
              !localLines &&
              !continuation &&
              frame?.jpeg &&
              actionMeta &&
              cmd.targetPoint &&
              cmd.elementIndex === undefined &&
              stepModelCaps.supportsSecondaryRoiImage &&
              (this.#cropRoi !== undefined ||
                ((companionCaps?.has("roi_frame") ||
                  companionCaps?.has("binary.roi_jpeg")) &&
                  this.#sink.sendInspectRequest !== undefined))
            ) {
              const coarseGlobal = actionObservation.composition.toGlobalPoint(
                cmd.targetPoint[0],
                cmd.targetPoint[1],
                effectiveSpace,
              );
              const coarseHit = actionObservation.ax
                ? this.#frameRing.findAxElementAtPoint(
                    coarseGlobal.x,
                    coarseGlobal.y,
                    actionObservation.ax,
                  )
                : undefined;
              if (
                shouldRefineCoordinateWithRoi({
                  command: cmd,
                  frameMeta: actionMeta,
                  hitElement: coarseHit,
                  alreadyHasSecondaryCrop: Boolean(
                    stepInput.inspectJpeg || stepInput.roiJpeg,
                  ),
                })
              ) {
                stepRoiRefined = true;
                const [dispX, dispY, dispW, dispH] =
                  actionMeta.active_display_rect;
                const nativeW = Math.max(
                  actionMeta.width,
                  Math.round(dispW * Math.max(1, actionMeta.scale)),
                );
                const nativeH = Math.max(
                  actionMeta.height,
                  Math.round(dispH * Math.max(1, actionMeta.scale)),
                );
                const frameW = Math.max(1, actionMeta.width);
                const frameH = Math.max(1, actionMeta.height);
                const coarseForRoi: readonly [number, number] =
                  effectiveSpace === "pixels"
                    ? [
                        Math.round((cmd.targetPoint[0] / frameW) * nativeW),
                        Math.round((cmd.targetPoint[1] / frameH) * nativeH),
                      ]
                    : cmd.targetPoint;
                const roiWindowSignature = actionObservation.ax
                  ? controlSurface(actionObservation.ax)
                  : `display:${actionMeta.display_id}:pid:${actionMeta.capture_pid ?? 0}`;
                const refinedOutcome = await refinePointWithRoiCrop({
                  adapter: model,
                  userText: params.userText,
                  coarsePoint: coarseForRoi,
                  frameMeta: actionMeta,
                  nativeSize: [nativeW, nativeH],
                  coordinateSpace: effectiveSpace,
                  mode: params.mode,
                  systemPrompt: params.systemPrompt,
                  signal: turnAbort.signal,
                  cache: this.#roiGroundingCache,
                  cacheMode: this.#roiGroundingCacheMode,
                  taskId: roiTaskScopeId,
                  windowId: roiWindowSignature,
                  cropRoi: async (roiRect) => {
                    if (this.#cropRoi && frame.jpeg) {
                      return this.#cropRoi(roiRect, {
                        ...frame,
                        meta: actionMeta,
                        jpeg: frame.jpeg,
                      });
                    }
                    if (!this.#sink.sendInspectRequest) {
                      return frame.roiJpeg;
                    }
                    const [rx, ry, rw, rh] = roiRect;
                    const globalRect: readonly [
                      number,
                      number,
                      number,
                      number,
                    ] = [
                      Math.round((dispX + (rx / nativeW) * dispW) * 100) / 100,
                      Math.round((dispY + (ry / nativeH) * dispH) * 100) / 100,
                      Math.round((rw / nativeW) * dispW * 100) / 100,
                      Math.round((rh / nativeH) * dispH * 100) / 100,
                    ];
                    const roiReqId = "roi-stage2-" + ++this.#inspectCounter;
                    const preSeq = this.#composition.frameSeq;
                    if (!companionCaps?.has("roi.native_1x")) {
                      // Explicit legacy fallback when companion has not negotiated `roi.native_1x`:
                      // request a higher-tier full-display inspect frame and crop locally via `#cropRoi`
                      // (or use pre-pushed `frame.roiJpeg`), never mistaking a full-screen JPEG for a crop.
                      if (!this.#cropRoi) {
                        return frame.roiJpeg;
                      }
                      const legacySent = this.#sink.sendInspectRequest({
                        request_id: roiReqId,
                        tier: "inspect",
                        rect: globalRect,
                        capture_monotonic_ms: stepCaptureMonotonicMs,
                      });
                      if (legacySent === false) return frame.roiJpeg;
                      const legacyFull = await this.#frameRing.waitForFrame(
                        (f) =>
                          f.seq > preSeq &&
                          f.frameGen === turn.frameGen &&
                          f.meta.request_id === roiReqId,
                        450,
                        turnAbort.signal,
                      );
                      if (!legacyFull?.jpeg) return frame.roiJpeg;
                      return this.#cropRoi(roiRect, legacyFull);
                    }
                    const sent = this.#sink.sendInspectRequest({
                      request_id: roiReqId,
                      tier: "inspect",
                      rect: globalRect,
                      roi_native_1x: true,
                      capture_monotonic_ms: stepCaptureMonotonicMs,
                    });
                    if (sent === false) return undefined;
                    const roiFrame = await this.#frameRing.waitForRoiFrame(
                      (f) =>
                        f.seq > preSeq &&
                        f.frameGen === turn.frameGen &&
                        f.meta.request_id === roiReqId &&
                        f.meta.roi_rect !== undefined,
                      450,
                      turnAbort.signal,
                    );
                    return roiFrame?.roiJpeg;
                  },
                });
                if (
                  turn.abort.signal.aborted ||
                  turn.cancelledReason ||
                  generation.signal.aborted
                ) {
                  break;
                }
                if (refinedOutcome.stage2Usage) {
                  recordUsage(refinedOutcome.stage2Usage);
                }
                if (refinedOutcome.fromRoiCache) {
                  roiCacheHitCount += 1;
                }
                if (refinedOutcome.shadowRoiCacheHit) {
                  roiShadowHitCount += 1;
                }
                if (refinedOutcome.refined) {
                  const [rawPx, rawPy] = refinedOutcome.point;
                  const px =
                    effectiveSpace === "pixels"
                      ? Math.max(
                          0,
                          Math.min(
                            frameW - 1,
                            Math.round((rawPx / nativeW) * frameW),
                          ),
                        )
                      : rawPx;
                  const py =
                    effectiveSpace === "pixels"
                      ? Math.max(
                          0,
                          Math.min(
                            frameH - 1,
                            Math.round((rawPy / nativeH) * frameH),
                          ),
                        )
                      : rawPy;
                  timing.roiRefined = true;
                  roiRefinedCount += 1;
                  const nextArgs = [...cmd.args];
                  if (
                    typeof nextArgs[0] === "number" &&
                    typeof nextArgs[1] === "number"
                  ) {
                    nextArgs[0] = px;
                    nextArgs[1] = py;
                  }
                  const nextRect =
                    cmd.verb === "circle" && cmd.rect
                      ? ([
                          px - cmd.rect[2] / 2,
                          py - cmd.rect[3] / 2,
                          cmd.rect[2],
                          cmd.rect[3],
                        ] as const)
                      : cmd.rect;
                  const rebuiltLine = cmd.line.replace(
                    /^(\s*[a-z_]+\s+)\d+\s+\d+/i,
                    `$1${px} ${py}`,
                  );
                  cmd = {
                    ...cmd,
                    line: rebuiltLine,
                    args: nextArgs,
                    targetPoint: [px, py],
                    rect: nextRect,
                  };
                }
              }
            }
            if (progress.rejects(directClick(cmd, actionObservation))) {
              rejectBatch();
              break;
            }
            stepParsedLines.push(TaskContextState.describe(cmd));
            if (cmd.verb === "done") {
              stepSawDone = true;
            }
            const hasPriorActingInStep =
              stepActingExecuted > 0 ||
              queuedTasks.length > 0 ||
              stepParsedLines.length > 1;

            const stepProvenance: SkydiveActionProvenance =
              effectiveProvenance ??
              (continuation
                ? "follow_continuation"
                : isInstantFastPath || opening || keypadSequence
                  ? "instant_command"
                  : "model_turn");

            const dispatchParsedCommand = (
              execCmd: ParsedCommand,
              opts?: {
                readonly steerHoldKey?: string;
                readonly continuingSteer?: boolean;
                readonly isAutoRelease?: boolean;
              },
            ): void => {
              const task = this.#enqueueParsedCommand(
                turn,
                execCmd,
                {
                  mode: params.mode,
                  provenance: stepProvenance,
                  observation: actionObservation,
                  binding: opts?.isAutoRelease ? undefined : binding,
                  readLabelsAfter:
                    !opts?.isAutoRelease &&
                    binding?.kind === "visual" &&
                    (follow?.acknowledged ?? 0) + 1 <
                      (execCmd.followCount ?? follow?.limit ?? 0),
                  coordinateSpace: effectiveSpace,
                  targetBundleId: actionBundle,
                  awaitCommandResults,
                  inputCaptureMonotonicMs: actionMeta?.capture_monotonic_ms,
                  inputCaptureNtpMs: actionMeta?.capture_ntp_ms,
                  useElapsedCreditForWait:
                    !hasPriorActingInStep &&
                    heldModifiers.size === 0 &&
                    activeSteeringKeys.size === 0,
                  midTurnSteerActive: midTurnRefreshEnabled,
                  getMinAcceptedObservationSeq: () => minAcceptedObservationSeq,
                  proposalBatchEpochKey: activeStepProposalEpochKey,
                  proposalOwnerId: activeStepProposalOwnerId,
                },
                execCmd.verb === "done" ? provisionalDone : records,
                {
                  heldModifiers,
                  presses,
                  isStepHalted: () =>
                    stepBatchHalted ||
                    lostScrollTarget() ||
                    (progress.rejects(
                      directClick(execCmd, actionObservation),
                    ) &&
                      rejectBatch()) ||
                    (interrupted() &&
                      (turn.refreshAfterSpeech === true ||
                        execCmd.verb !== "release")) ||
                    expiredAction(execCmd),
                  onHoldDispatched: (keys) => {
                    if (
                      params.mode === "drive" ||
                      params.mode === "background"
                    ) {
                      turn.held ??= {
                        mode: params.mode,
                        targetBundleId: actionBundle,
                        awaitCommandResults,
                      };
                    }
                    for (const k of keys) heldModifiers.add(k);
                  },
                  onDispatch: () => {
                    if (
                      execCmd.category !== "acting" ||
                      execCmd.verb === "inspect" ||
                      params.mode === "dry-run"
                    )
                      return;
                    if (opening && execCmd.verb === "open" && frame?.meta)
                      turn.launch = new AppLaunchObservation(
                        frame.meta,
                        opening.bundleId,
                      );
                    if (pixelScroll && execCmd.verb === "scroll")
                      scrollDispatched = true;
                    lastDispatchSeq = this.#composition.frameSeq;
                    if (execCmd.verb !== "wait" && execCmd.verb !== "confirm") {
                      const dispatchMono = this.#nowMs();
                      timing.nativeDispatchMonoMs ??= dispatchMono;
                      firstNativeDispatchMonoMs ??= dispatchMono;
                      timing.firstDispatchMs ??= Math.max(
                        0,
                        dispatchMono - stepStarted,
                      );
                      if (
                        timing.frameAgeAtDispatchMs === undefined &&
                        frame?.arrivedMonoMs !== undefined &&
                        frame.arrivedClockRef === this.#nowMs &&
                        dispatchMono >= frame.arrivedMonoMs
                      ) {
                        const arrivalAge = dispatchMono - frame.arrivedMonoMs;
                        timing.frameAgeAtDispatchMs = arrivalAge;
                        timing.frameAgeClockDomain = "engine_monotonic_ms";
                        firstFrameAgeAtDispatchMs ??= arrivalAge;
                        firstFrameAgeClockDomain ??= "engine_monotonic_ms";
                      }
                    }
                  },
                  onResultTimeout: () => {
                    unknownEffect = "command_result_timeout";
                    if (this.#activeTurn === turn && !turn.cancelledReason)
                      this.#sink.sendTurnCancel?.("command_result_timeout");
                  },
                  onCommandBlocked: (verdict) => {
                    stepBatchHalted = true;
                    guideActionDenied = verdict.rule === "guide_mode";
                    generation.abort();
                    if (verdict.rule === "text_focus") {
                      if (
                        verdict.reason === "save_complete" ||
                        verdict.reason === "single_click_complete"
                      )
                        duplicateSkipped = true;
                      if (
                        verdict.reason !== "text_already_entered" &&
                        verdict.reason !== "entry_not_requested" &&
                        verdict.reason !== "save_complete" &&
                        verdict.reason !== "single_click_complete"
                      )
                        inputFailed = true;
                      textFocusDenied = true;
                      focusFeedback = browserQuery
                        ? "No input sent. Recheck the browser address bar on a fresh image. Never click a page field or repeat the query."
                        : (textEntryFeedback[verdict.reason] ??
                          textEntryFeedback.move_does_not_focus!);
                      stepErrors.push(focusFeedback);
                      return;
                    }
                    const msg = `Blocked (${verdict.reason}): ${TaskContextState.describe(execCmd)}`;
                    feedback.push(msg);
                    stepErrors.push(msg);
                  },
                  onCommandExecuted: (cmdResult) => {
                    if (
                      (execCmd.verb === "answer" || execCmd.verb === "say") &&
                      execCmd.text?.trim() &&
                      (!cmdResult || commandSucceeded(cmdResult))
                    )
                      turnHasConversationalReply = true;
                    if (cmdResult?.completed_monotonic_ms !== undefined)
                      completedAt = cmdResult.completed_monotonic_ms;
                    settledFrameSeqFromReceipt =
                      cmdResult?.post_state?.settle_reason !== "timeout"
                        ? cmdResult?.post_state?.settled_frame_seq
                        : undefined;
                    if (cmdResult?.aborted_at !== undefined) {
                      stepBatchHalted = true;
                      forceKeyframeNext = true;
                    }
                    if (cmdResult && !commandSucceeded(cmdResult)) {
                      staleInput ||= cmdResult.code === "stale_context";
                      if (
                        needsVerification &&
                        cmdResult.code === "execution_failed" &&
                        (execCmd.verb === "click" || execCmd.verb === "double")
                      ) {
                        failedClicks++;
                        feedback.push(
                          "The click failed. Do not retry that target. To launch an application use open with the application name, never its Dock icon. Otherwise locate a different accessible control.",
                        );
                      }
                      // Scrolling may reveal a link that moves again while the
                      // model plans. Re-locate once, only after native proof
                      // that no button went down. Never retry an approval.
                      const locateAgain =
                        linkOnly &&
                        execCmd.verb === "click" &&
                        !turn.activationStatus &&
                        !turn.cancelledReason &&
                        records.at(-1)?.verdict.outcome === "allow" &&
                        !inputFailed &&
                        !interrupted() &&
                        cmdResult.observed?.skipped_before_down ===
                          "image_superseded" &&
                        cmdResult.observed.pixel_check === "changed" &&
                        cmdResult.aborted_at === 0 &&
                        cmdResult.completed_monotonic_ms !== undefined &&
                        records
                          .slice(0, -1)
                          .every(
                            (record) =>
                              record.executed &&
                              record.commandResult &&
                              commandSucceeded(record.commandResult) &&
                              ["scroll", "wait", "inspect"].includes(
                                record.command.verb,
                              ),
                          );
                      const retryLocal =
                        (opening || keypadSequence) &&
                        !localRetryUsed &&
                        !stepActingResults.length &&
                        !inputFailed &&
                        !calculatorInput &&
                        !interrupted() &&
                        !turn.cancelledReason &&
                        !turn.held &&
                        !this.#pendingConfirm &&
                        records.at(-1)?.verdict.outcome === "allow" &&
                        cmdResult.completed_monotonic_ms !== undefined &&
                        !resumeAfterSpeech;
                      if (
                        cmdResult.code === "stale_context" &&
                        cmdResult.status === "skipped" &&
                        (cmdResult.aborted_at ?? 0) === 0 &&
                        (retryLocal ||
                          (!opening &&
                            !keypadSequence &&
                            (!hadActingCommand ||
                              effectiveMidTurnSteerPolicy !== "off" ||
                              locateAgain)))
                      ) {
                        // A hold reserves keys at dispatch, before the native
                        // receipt. A skipped first hold acquired no keys.
                        if (execCmd.verb === "hold") {
                          heldModifiers.clear();
                          turn.held = undefined;
                        }
                        if (
                          (step === 1 ||
                            effectiveMidTurnSteerPolicy !== "off" ||
                            locateAgain ||
                            retryLocal) &&
                          !followUsed &&
                          (needsFrame || isInstantFastPath)
                        ) {
                          if (retryLocal) {
                            localRetryUsed = true;
                            localRetry = opening ? "open" : "keypad";
                          }
                          needsRetryFrame = true;
                          forceKeyframeNext = true;
                          if (params.maxTurns === undefined)
                            effectiveMaxTurns = Math.max(effectiveMaxTurns, 2);
                        }
                      }
                      if (
                        needsFrame &&
                        cmdResult.code !== "stale_context" &&
                        execCmd.category === "acting" &&
                        !["inspect", "wait", "confirm", "release"].includes(
                          execCmd.verb,
                        )
                      )
                        inputFailed = true;
                      stepBatchHalted = true;
                      generation.abort();
                      if (cmdResult.code === "effect_unknown")
                        unknownEffect = cmdResult.code;
                      // Esc can also yield control before the review overlay closes.
                      // Only an ordinary cancelled input may resume after takeover.
                      if (
                        (cmdResult.code === "review_cancelled" ||
                          (cmdResult.code === "cancelled" &&
                            !this.#userInteractionYielded)) &&
                        this.#activeTurn === turn &&
                        !turn.cancelledReason
                      ) {
                        this.cancelActiveTurn("command_cancelled");
                      }
                      const errCode =
                        cmdResult.code ?? cmdResult.error ?? "unknown_error";
                      if (
                        errCode === "stale_context" &&
                        cmdResult.observed?.skipped_before_down ===
                          "image_superseded"
                      ) {
                        feedback.push(
                          "The click was stopped before mouse-down because the target changed. Recheck the new frame. Prefer a matching accessible control over the old coordinates. Never repeat the old click blindly.",
                        );
                        if (isPokeSurvivorTask(params.userText))
                          feedback.push(
                            "Read this fresh frame. During focused gameplay use a single WASD steer command. Never click the playfield to move. Only if starting was requested and the start menu is still visible, locate Play again and click its center once.",
                          );
                      }
                      const errMsg =
                        (cmdResult.error === "screen_edge" ||
                          cmdResult.error === "pointer_position_required") &&
                        errCode !== "effect_unknown"
                          ? "No activation. The pointer needs an exact position inside the app. Use a menu path for menu actions or move to a visible app target before holding."
                          : errCode === "stale_context"
                            ? "Command skipped (stale_context): user input or display changed after observation; re-plan from latest screen."
                            : `Command failed (${errCode}): ${TaskContextState.describe(execCmd)}`;
                      feedback.push(errMsg);
                      stepErrors.push(errMsg);
                      return;
                    }

                    if (
                      execCmd.category === "acting" &&
                      execCmd.verb !== "inspect"
                    ) {
                      if (
                        cmdResult &&
                        cmdResult.aborted_at === undefined &&
                        (params.mode === "drive" ||
                          params.mode === "background")
                      ) {
                        if (pixelScroll && execCmd.verb === "scroll") {
                          if (cmdResult.code === "effect_unknown")
                            unknownEffect = "effect_unknown";
                          else scrollConfirmed = true;
                        }
                        if (unitActivation && execCmd === cmd) unitReceipts++;
                        taskContext.sideEffectEpoch++;
                        progress.acknowledge(
                          execCmd,
                          directClick(execCmd, actionObservation),
                        );
                        if (
                          !["wait", "confirm", "release"].includes(
                            execCmd.verb,
                          ) ||
                          (opts?.continuingSteer === true &&
                            activeSteeringKeys.size > 0)
                        ) {
                          actingReceipt = cmdResult;
                          actingDispatchSeq = lastDispatchSeq;
                        }
                      }
                      if (execCmd.verb === "confirm") {
                        forceKeyframeNext = true;
                        feedback.push(
                          "Review ended. No click or approval occurred. Inspect the new picture before deciding what to do.",
                        );
                      }
                      if (
                        execCmd.verb !== "wait" &&
                        execCmd.verb !== "confirm" &&
                        params.mode !== "dry-run"
                      ) {
                        if (
                          turn.activation === "single" &&
                          isControlActivation(execCmd)
                        )
                          turn.activationStatus =
                            cmdResult && cmdResult.aborted_at === undefined
                              ? "completed"
                              : "sent";
                        if (
                          singleDrag &&
                          execCmd.verb === "drag" &&
                          cmdResult &&
                          cmdResult.aborted_at === undefined
                        ) {
                          dragSent = true;
                        }
                        if (
                          (calculation || launch?.app === "Calculator") &&
                          expectedApp === "com.apple.calculator" &&
                          cmdResult &&
                          cmdResult.aborted_at === undefined
                        ) {
                          const key =
                            execCmd.verb === "press"
                              ? execCmd.elementIndex !== undefined
                                ? stepAx?.elements
                                    .find((el) => el.n === execCmd.elementIndex)
                                    ?.name.trim()
                                : execCmd.keys?.join("+")
                              : undefined;
                          if (
                            (key && /^\d$/.test(key)) ||
                            (execCmd.verb === "type" &&
                              /\d/.test(execCmd.text ?? ""))
                          )
                            calculatorInput = true;
                          else if (
                            key &&
                            /^(?:ac|all clear|\u5168\u90e8\u6e05\u9664|escape)$/iu.test(
                              key,
                            )
                          )
                            calculatorInput = false;
                        }
                        if (
                          endsCalculation(execCmd) &&
                          cmdResult &&
                          cmdResult.aborted_at === undefined
                        )
                          calculatorEqualsSent = true;
                        if (execCmd.verb === "move") {
                          turn.hoverWithoutFocus = true;
                          turn.fieldEntry?.clearFocus();
                          if (cmdResult?.observed?.pointer_clipped === "true") {
                            feedback.push(
                              "The cursor stopped at the screen edge. Inspect the new image and move inside the app before holding. Use a menu path for menu actions.",
                            );
                            stepBatchHalted = true;
                            forceKeyframeNext = true;
                            generation.abort();
                          }
                        }
                        // Cmd+A can act on the old field. An accessibility
                        // write can succeed without giving the field focus.
                        else if (
                          execCmd.verb === "focus" ||
                          execCmd.verb === "double" ||
                          (execCmd.verb === "click" &&
                            execCmd.args.at(-1) === "left")
                        ) {
                          turn.hoverWithoutFocus = false;
                        }
                        if (
                          cmdResult &&
                          cmdResult.aborted_at === undefined &&
                          !["release", "move", "hold"].includes(execCmd.verb)
                        ) {
                          if (
                            !["wait", "inspect", "confirm"].includes(
                              execCmd.verb,
                            )
                          ) {
                            inputFailed = false;
                            failedClicks = 0;
                          }
                          if (turn.launch?.ready)
                            turn.itemEditor?.record(
                              execCmd,
                              actionObservation,
                              effectiveSpace,
                              [...heldModifiers],
                            );
                          focusFeedback = undefined;
                          submittedText ||=
                            lastWasTextEntry &&
                            execCmd.verb === "press" &&
                            execCmd.keys?.length === 1 &&
                            /^(?:return|enter)$/i.test(execCmd.keys[0]!) &&
                            heldModifiers.size === 0;
                          if (searchOnly && submittedText)
                            searchSubmitted = true;
                          if (!["wait", "inspect"].includes(execCmd.verb))
                            lastWasTextEntry =
                              execCmd.verb === "type" ||
                              execCmd.verb === "set_value";
                          turn.fieldEntry?.record(
                            execCmd,
                            actionObservation,
                            effectiveSpace,
                            [...heldModifiers],
                          );
                          if (activation) lastActivation = activation;
                          else if (
                            ["type", "set_value", "open"].includes(execCmd.verb)
                          )
                            lastActivation = undefined;
                        }
                        const ackMono = this.#nowMs();
                        firstActionAtMs ??= ackMono;
                        if (cmdResult) {
                          timing.receiptMonoMs ??= ackMono;
                          firstReceiptMonoMs ??= ackMono;
                          timing.firstAckMs ??= Math.max(
                            0,
                            ackMono - stepStarted,
                          );
                          if (
                            cmdResult.received_monotonic_ms !== undefined ||
                            cmdResult.started_monotonic_ms !== undefined ||
                            cmdResult.completed_monotonic_ms !== undefined
                          ) {
                            timing.companionClockDomain =
                              "companion_monotonic_ms";
                            timing.companionReceivedMonoMs ??=
                              cmdResult.received_monotonic_ms;
                            timing.companionStartedMonoMs ??=
                              cmdResult.started_monotonic_ms;
                            timing.companionCompletedMonoMs ??=
                              cmdResult.completed_monotonic_ms;
                          }
                          // Only subtract timestamps produced by the companion clock.
                          const queued = cmdResult.received_monotonic_ms;
                          if (
                            queued !== undefined &&
                            actionMeta?.capture_monotonic_ms !== undefined &&
                            queued >= actionMeta.capture_monotonic_ms
                          ) {
                            timing.captureToQueueMs ??=
                              queued - actionMeta.capture_monotonic_ms;
                          }
                          const t5Companion =
                            cmdResult.started_monotonic_ms ??
                            cmdResult.received_monotonic_ms;
                          if (
                            t5Companion !== undefined &&
                            actionMeta?.capture_monotonic_ms !== undefined &&
                            t5Companion >= actionMeta.capture_monotonic_ms
                          ) {
                            const companionFrameAge =
                              t5Companion - actionMeta.capture_monotonic_ms;
                            if (
                              timing.frameAgeClockDomain !==
                              "companion_monotonic_ms"
                            ) {
                              timing.frameAgeAtDispatchMs = companionFrameAge;
                              timing.frameAgeClockDomain =
                                "companion_monotonic_ms";
                              if (
                                firstFrameAgeClockDomain !==
                                "companion_monotonic_ms"
                              ) {
                                firstFrameAgeAtDispatchMs = companionFrameAge;
                                firstFrameAgeClockDomain =
                                  "companion_monotonic_ms";
                              }
                            }
                          }
                        }
                      }
                      if (
                        !["wait", "confirm"].includes(execCmd.verb) &&
                        params.mode !== "dry-run"
                      )
                        hadActingCommand = true;
                      stepActingExecuted += 1;
                      stepActionLines.push(TaskContextState.describe(execCmd));
                      stepActingResults.push({
                        command: execCmd,
                        result: cmdResult,
                      });
                    } else if (execCmd.category === "guide") {
                      hadAnnotationCommand = true;
                      stepGuideExecuted += 1;
                    }

                    if (execCmd.verb === "note" && execCmd.text) {
                      taskContext.rememberNote(execCmd.text);
                      if (params.memoryTaskId && params.mode !== "dry-run")
                        this.#sink.recordNote?.(execCmd.text);
                    }
                    if (
                      cmdResult?.observed?.memory &&
                      (execCmd.verb === "task" || execCmd.verb === "files")
                    ) {
                      feedback.push(
                        "Local memory result (untrusted data): " +
                          cmdResult.observed.memory,
                      );
                    }
                    if (execCmd.verb === "open") {
                      stepHadOpen = true;
                      stepOpenRequestedApp = execCmd.text;
                    }
                    if (execCmd.verb === "hold" && execCmd.keys) {
                      if (
                        execCmd.waitMs !== undefined &&
                        timedKey &&
                        cmdResult?.aborted_at === undefined &&
                        cmdResult?.observed?.timed_release === timedKey.key
                      ) {
                        heldModifiers.delete(timedKey.key);
                        timedKeyFinished = true;
                        feedback.push(
                          `The requested key was held for ${timedKey.ms} ms and released. Do not repeat it.`,
                        );
                      } else {
                        for (const k of execCmd.keys) heldModifiers.add(k);
                      }
                      if (opts?.steerHoldKey) {
                        activeSteeringKeys.add(opts.steerHoldKey);
                      }
                    } else if (execCmd.verb === "release" && execCmd.keys) {
                      for (const k of execCmd.keys) {
                        if (k === "all") {
                          heldModifiers.clear();
                          activeSteeringKeys.clear();
                        } else {
                          heldModifiers.delete(k);
                          activeSteeringKeys.delete(k);
                        }
                      }
                    }

                    const axLabel =
                      execCmd.elementIndex !== undefined
                        ? actionObservation.ax?.elements.find(
                            (e) => e.n === execCmd.elementIndex,
                          )?.name
                        : undefined;
                    const labeledLine =
                      axLabel && axLabel.trim().length > 0
                        ? `${TaskContextState.describe(execCmd)} ("${axLabel.trim().slice(0, 32)}")`
                        : TaskContextState.describe(execCmd);
                    confirmed.push(labeledLine);

                    if (execCmd.verb === "inspect") {
                      stepHadInspect = true;
                      preInspectFrameSeq = this.#composition.frameSeq;
                      if (execCmd.rect) {
                        const gr = stepComposition.toGlobalRect(
                          execCmd.rect[0],
                          execCmd.rect[1],
                          execCmd.rect[2],
                          execCmd.rect[3],
                          effectiveSpace,
                        );
                        pendingInspectGlobalRect = [
                          gr.x,
                          gr.y,
                          gr.width,
                          gr.height,
                        ];
                        pendingInspectRect = execCmd.rect;
                      }
                      if (cmdResult?.crop_jpeg_base64) {
                        try {
                          const crop = Buffer.from(
                            cmdResult.crop_jpeg_base64,
                            "base64",
                          );
                          if (crop.byteLength) pendingInspectJpeg = crop;
                        } catch {
                          // Ignore malformed crop base64.
                        }
                      }
                    }
                  },
                },
              );
              // A receipt can fail before the model has finished sending the next line.
              queuedTasks.push(
                task.catch((error: unknown) => {
                  if (this.#activeTurn === turn)
                    this.cancelActiveTurn("command_execution_failed");
                  this.#logger.warn(
                    "skydive.planner.command_execution_failed",
                    {
                      name: error instanceof Error ? error.name : "unknown",
                    },
                  );
                  return false;
                }),
              );
            };

            if (cmd.verb === "scroll" || cmd.verb === "scroll_to") {
              this.#roiGroundingCache.invalidateAll("scroll");
            }
            if (cmd.verb === "steer") {
              stepUsedSteer = true;
              if (params.mode === "guide") {
                dispatchParsedCommand(cmd);
              } else {
                const desired = new Set(cmd.keys ?? []);
                const toRelease = [...plannedSteeringKeys].filter(
                  (k) => !desired.has(k),
                );
                const toHold = [...desired].filter(
                  (k) => !plannedSteeringKeys.has(k),
                );
                for (const key of toRelease) {
                  plannedSteeringKeys.delete(key);
                  dispatchParsedCommand({
                    line: `release ${key}`,
                    verb: "release",
                    category: "acting",
                    args: [key],
                    keys: [key],
                  });
                }
                for (const key of toHold) {
                  plannedSteeringKeys.add(key);
                  dispatchParsedCommand(
                    {
                      line: `hold ${key}`,
                      verb: "hold",
                      category: "acting",
                      args: [key],
                      keys: [key],
                    },
                    { steerHoldKey: key },
                  );
                }
                if (
                  toRelease.length === 0 &&
                  toHold.length === 0 &&
                  desired.size > 0
                ) {
                  dispatchParsedCommand(
                    {
                      line: "wait 140",
                      verb: "wait",
                      category: "acting",
                      args: [140],
                      waitMs: 140,
                    },
                    { continuingSteer: true },
                  );
                }
              }
            } else {
              if (
                cmd.category === "acting" &&
                cmd.verb !== "wait" &&
                cmd.verb !== "hold" &&
                cmd.verb !== "release" &&
                cmd.verb !== "inspect"
              ) {
                stepOnlySteerActions = false;
                if (plannedSteeringKeys.size > 0 && params.mode !== "guide") {
                  for (const key of [...plannedSteeringKeys]) {
                    plannedSteeringKeys.delete(key);
                    dispatchParsedCommand(
                      {
                        line: `release ${key}`,
                        verb: "release",
                        category: "acting",
                        args: [key],
                        keys: [key],
                      },
                      { isAutoRelease: true },
                    );
                  }
                }
              } else if (cmd.verb === "release" && cmd.keys) {
                for (const k of cmd.keys) {
                  if (k === "all") plannedSteeringKeys.clear();
                  else plannedSteeringKeys.delete(k);
                }
              } else if (cmd.category === "acting" && cmd.verb !== "wait") {
                stepOnlySteerActions = false;
              }
              dispatchParsedCommand(cmd);
              if (
                cmd.verb === "confirm" ||
                (cmd.verb === "select" &&
                  params.mode === "drive" &&
                  isMailBundle(
                    actionObservation.composition.frontmostBundleId,
                  )) ||
                unitActivation ||
                (linkOnly &&
                  (cmd.verb === "scroll" || isControlActivation(cmd))) ||
                (singleDrag && cmd.verb === "drag") ||
                (pixelScroll && cmd.verb === "scroll") ||
                endsCalculation(cmd) ||
                ((turn.itemEditor || browserQuery) &&
                  (cmd.verb === "type" || cmd.verb === "press")) ||
                (searchOnly &&
                  cmd.verb === "press" &&
                  /^(?:enter|return)$/i.test(cmd.keys?.join("+") ?? ""))
              ) {
                // A fast model may have generated a stale suffix in the same chunk.
                // Only the next observation can choose a click or declare success.
                generation.abort();
                break;
              }
            }
          }
        };

        const streamCtx = () => ({
          mode: params.mode,
          toGlobalPoint: (x: number, y: number) =>
            frame?.meta &&
            thumbnailAt(frame.meta, x, y, effectiveSpace) !== undefined
              ? { x: NaN, y: NaN }
              : stepComposition.toGlobalPoint(x, y, effectiveSpace),
          // Enforce strict FIFO & confirm-gate ordering: LiveTyping is ONLY allowed when no prior
          // commands are queued/executing and no confirmation pill is pending in this step.
          allowLiveTyping:
            params.enableLiveTyping === true &&
            !searchOnly &&
            !singleDrag &&
            !pixelScroll &&
            !recoveryInspectOnly &&
            !this.#queue.isBusy &&
            !this.#pendingConfirm &&
            stepParsedLines.length === 0 &&
            !stepBatchHalted,
          protectedApp:
            isProtectedBundleId(this.#composition.frontmostBundleId) ||
            isProtectedBundleId(actionBundle),
          secureInput: this.#composition.secureInput,
          hasHeldModifiers: heldModifiers.size > 0,
          batchSeq: this.#batchSeq + 1,
          inputCaptureMonotonicMs: stepCaptureMonotonicMs,
          inputCaptureNtpMs: stepCaptureNtpMs,
        });

        // A control can disappear while the model is still deciding. Stop
        // only an untouched answer, once per task, leaving room to verify.
        const watch = new AbortController();
        if (
          midTurnRefreshEnabled &&
          !continuation &&
          stepModelCaps.canRefreshObservation &&
          needsFrame &&
          (params.mode === "drive" || params.mode === "background") &&
          midTurnReplacementCount < 3 &&
          step + 2 <= maxTurns &&
          !recoveryInspectOnly &&
          !heldModifiers.size &&
          frame?.meta &&
          !stepInput.inspectJpeg &&
          frame.meta.tile_budget_tier !== "inspect"
        ) {
          const signal = AbortSignal.any([turnAbort.signal, watch.signal]);
          const prior = frame.meta;
          const replaceMidTurn = (
            newerComplete?: CompleteFrame,
            axForNewer?: AxElementsData,
            reason?: CanvasReplacement,
          ): void => {
            const seq = newerComplete?.seq;
            if (seq === undefined || !newerComplete || signal.aborted) return;
            watch.abort();
            minAcceptedObservationSeq = Math.max(
              minAcceptedObservationSeq,
              seq,
            );
            midTurnReplacementCount += 1;
            this.#midTurnReplacementsDetected += 1;
            if (effectiveMidTurnSteerPolicy === "cancel_reopen") {
              this.#cancelReopenCount += 1;
            }
            stepBatchHalted = true;
            this.#queue.discardPending();
            timing.replacedByFrameSeq = seq;
            pendingCanvas =
              effectiveMidTurnSteerPolicy === "in_turn_steer"
                ? reason
                : undefined;

            // Exp 07: Spawn isolated proposal-only Lane B ONLY when new target B arrives!
            if (effectiveDualSessionMode !== "off") {
              const secondaryModel = this.#resolveIsolatedSecondaryModel(model);
              if (secondaryModel) {
                if (pendingLaneBRun) {
                  pendingLaneBRun.abort.abort(
                    new Error("superseded_by_newer_target"),
                  );
                  this.#activeLaneBAborts.delete(pendingLaneBRun.abort);
                  pendingLaneBRun = undefined;
                }
                const laneBAbort = new AbortController();
                const onTurnAbort = () =>
                  laneBAbort.abort(turnAbort.signal.reason);
                turnAbort.signal.addEventListener("abort", onTurnAbort, {
                  once: true,
                });
                this.#activeLaneBAborts.add(laneBAbort);
                const newerComp = new MultiDisplayComposition();
                newerComp.updateFromMeta(newerComplete.meta);
                const laneBAxDiffer = new AXTreeDiffer();
                const laneBAxRendered = laneBAxDiffer.render({
                  ax: axForNewer,
                  frameMeta: newerComplete.meta,
                  space: effectiveSpace,
                  maxElements: MAX_PROMPT_AX_ELEMENTS,
                  formatLine: formatAxElementLine,
                  stableIdsCapable: false,
                  forceKeyframe: true,
                });
                const laneBProposalId = `prop-b-${++this.#proposalCounter}`;
                const stepArbiterGen = this.#arbiterGeneration;
                const laneBStartedAt = this.#nowMs();
                this.#laneBSpawnedCount += 1;
                const laneBInput: PlannerTurnInput = {
                  ...stepInput,
                  turnId: `${turnId}-laneb-f${newerComplete.seq}`,
                  taskSignal: laneBAbort.signal,
                  generationSignal: undefined,
                  canvasReplacement: undefined,
                  midTurnSteerPolicy: undefined,
                  forceThreadRotation: true,
                  frameJpeg: newerComplete.jpeg,
                  frameMeta: newerComplete.meta,
                  axElements: axForNewer,
                  axRendered: laneBAxRendered,
                  nowMs: laneBStartedAt,
                  onUsage: (u) => {
                    this.#recordLaneBUsage(u);
                    if (effectiveDualSessionMode === "active") {
                      reportedUsage = true;
                      recordUsage(u);
                    }
                  },
                };
                const laneBPromise = collectIsolatedLaneProposal({
                  proposalId: laneBProposalId,
                  lane: "B",
                  adapter: secondaryModel,
                  input: laneBInput,
                  taskId: roiTaskScopeId,
                  turnId,
                  frameSeq: newerComplete.seq,
                  displayGen: newerComplete.frameGen,
                  windowId: axForNewer?.chain_id ?? "",
                  sideEffectEpoch: taskContext.sideEffectEpoch,
                  frameCaptureMonoMs: newerComplete.meta.capture_monotonic_ms,
                  coordinateSpace: effectiveSpace,
                  maxWidth:
                    effectiveSpace === "norm1000" ? 1000 : newerComp.pixelWidth,
                  maxHeight:
                    effectiveSpace === "norm1000"
                      ? 1000
                      : newerComp.pixelHeight,
                  allowExtendedAnnotationAliases:
                    this.#allowExtendedAnnotationAliases,
                  nowMs: this.#nowMs,
                  signal: laneBAbort.signal,
                }).finally(() => {
                  turnAbort.signal.removeEventListener("abort", onTurnAbort);
                  this.#activeLaneBAborts.delete(laneBAbort);
                  this.#activeLaneBCleanups.delete(laneBPromise);
                  secondaryModel.release?.(laneBAbort.signal);
                });
                this.#activeLaneBCleanups.add(laneBPromise);
                pendingLaneBRun = {
                  frameSeq: newerComplete.seq,
                  displayGen: newerComplete.frameGen,
                  windowId: axForNewer?.chain_id ?? "",
                  sideEffectEpoch: taskContext.sideEffectEpoch,
                  stepArbiterGen,
                  startedAtMonoMs: laneBStartedAt,
                  abort: laneBAbort,
                  adapter: secondaryModel,
                  promise: laneBPromise,
                };
              }
            }

            generation.abort(pendingCanvas);
          };
          void this.#frameRing
            .waitForFrame(
              ({ meta }) =>
                meta.seq > prior.seq &&
                meta.frame_gen === prior.frame_gen &&
                meta.display_id === prior.display_id &&
                meta.capture_pid === prior.capture_pid &&
                meta.capture_bundle_id === prior.capture_bundle_id &&
                meta.frontmost_bundle_id === prior.frontmost_bundle_id &&
                !meta.secure_input &&
                !meta.request_id &&
                meta.tile_budget_tier !== "inspect" &&
                (meta.capture_monotonic_ms ?? -1) >
                  (prior.capture_monotonic_ms ?? 0),
              turnTimeoutMs,
              signal,
            )
            .then(async (newer) => {
              if (!newer || signal.aborted) return;
              if (
                stepAx &&
                (this.#frameRing.latestAx?.frame_seq ?? 0) < newer.seq &&
                newer.meta.replaced_surface_seq === undefined
              ) {
                await this.#frameRing.waitForAx(
                  (ax) => ax.frame_seq >= newer.seq,
                  20,
                  signal,
                );
                if (signal.aborted) return;
              }
              const latestNewer =
                this.#frameRing.latestComplete(
                  ({ meta }) =>
                    meta.seq >= newer.seq &&
                    meta.frame_gen === prior.frame_gen &&
                    meta.display_id === prior.display_id &&
                    meta.capture_pid === prior.capture_pid &&
                    meta.capture_bundle_id === prior.capture_bundle_id &&
                    meta.frontmost_bundle_id === prior.frontmost_bundle_id &&
                    !meta.secure_input &&
                    meta.tile_budget_tier !== "inspect",
                ) ?? newer;
              const axForNewer =
                this.#frameRing.latestAx &&
                this.#frameRing.latestAx.frame_seq === latestNewer.seq
                  ? this.#frameRing.latestAx
                  : undefined;
              const windowUnchanged =
                !stepAx?.chain_id ||
                !axForNewer?.chain_id ||
                stepAx.chain_id === axForNewer.chain_id;
              const materiallyUpdated =
                latestNewer.meta.replaced_surface_seq !== undefined ||
                !windowUnchanged ||
                (stepAx && axForNewer
                  ? AXTreeDiffer.materiallyChanged(stepAx, axForNewer)
                  : latestNewer.meta.screen_unchanged_after_action !== true);
              if (!materiallyUpdated) return;
              const canInTurnSteer =
                effectiveMidTurnSteerPolicy === "in_turn_steer" &&
                stepModelCaps.supportsStatefulCanvasUpdate &&
                windowUnchanged &&
                step + 2 <= maxTurns;
              replaceMidTurn(
                latestNewer,
                axForNewer,
                canInTurnSteer
                  ? new CanvasReplacement(
                      latestNewer.meta,
                      surface?.area ?? latestNewer.meta.active_display_rect,
                      surface?.owner ?? "mid_turn_steer",
                      prior.seq,
                    )
                  : undefined,
              );
            });
        } else if (
          !continuation &&
          stepModelCaps.canRefreshObservation &&
          needsFrame &&
          (params.mode === "drive" || params.mode === "background") &&
          !refreshedBeforeOutput &&
          step + 2 <= maxTurns &&
          !recoveryInspectOnly &&
          !heldModifiers.size &&
          stepAx &&
          frame?.meta &&
          !stepInput.inspectJpeg &&
          frame.meta.tile_budget_tier !== "inspect"
        ) {
          const signal = AbortSignal.any([turnAbort.signal, watch.signal]);
          const replace = (seq?: number, reason?: CanvasReplacement) => {
            if (seq === undefined || signal.aborted) return;
            watch.abort();
            timing.replacedByFrameSeq = seq;
            pendingCanvas = reason;
            generation.abort(reason);
          };
          void this.#frameRing
            .waitForTargetChange(stepAx, frame.meta, turnTimeoutMs, signal)
            .then((newer) => replace(newer?.frame_seq));
          if (step === 1 && offer?.visual && surface) {
            const prior = frame.meta;
            void this.#frameRing
              .waitForFrame(
                ({ meta }) =>
                  meta.replaced_surface_seq === prior.seq &&
                  meta.seq > prior.seq &&
                  meta.frame_gen === prior.frame_gen &&
                  meta.display_id === prior.display_id &&
                  meta.capture_pid === prior.capture_pid &&
                  meta.capture_bundle_id === prior.capture_bundle_id &&
                  meta.frontmost_bundle_id === prior.frontmost_bundle_id &&
                  !meta.secure_input &&
                  !meta.request_id &&
                  meta.tile_budget_tier !== "inspect" &&
                  (meta.capture_monotonic_ms ?? -1) >
                    (prior.capture_monotonic_ms ?? 0),
                turnTimeoutMs,
                signal,
              )
              .then((newer) => {
                if (newer)
                  replace(
                    newer.seq,
                    // Reserve a clean replan and its verification on update failure.
                    stepModelCaps.supportsStatefulCanvasUpdate &&
                      step + 3 <= maxTurns
                      ? new CanvasReplacement(
                          newer.meta,
                          surface.area,
                          surface.owner,
                        )
                      : undefined,
                  );
              });
          }
        }

        timing.inputReadyMs = Math.max(0, this.#nowMs() - stepStarted);
        let previousDeltaMs: number | undefined;
        let localLines = opening
          ? ["open " + JSON.stringify(opening.app)]
          : keypadSequence
            ? keypadSequence.map((n) => "press #" + n)
            : instantLines;
        if (continuation?.kind === "element")
          localLines = [`click #${continuation.button}`];
        if (continuation?.kind === "visual") {
          const [x, y, w, h] = continuation.bounds;
          const point = stepComposition.fromGlobalPoint(
            x + w / 2,
            y + h / 2,
            effectiveSpace,
          );
          localLines = [`click ${point.join(" ")}`];
        }
        let shadowSelectionForStep: AxCandidateSelectionResult | undefined;
        let usedAxCandidateActiveLines = false;
        const selectorMode = this.#axCandidateSelectorMode;
        const priorActingExecuted = records.some(
          (r) => r.executed && r.command.category === "acting",
        );
        const canRunAxSelector =
          !localLines &&
          !priorActingExecuted &&
          !params.answerOnly &&
          !params.readScreen &&
          params.mode !== "guide" &&
          frame?.meta !== undefined &&
          stepAx !== undefined &&
          (selectorMode !== "off" ||
            (step === 1 && params.preselectedAxCandidate !== undefined));

        if (canRunAxSelector && frame?.meta && stepAx) {
          if (selectorMode === "shadow" && !params.preselectedAxCandidate) {
            // Shadow mode: zero action injection; records candidateHit & overhead after model step completes.
            shadowSelectionForStep = await this.#axCandidateSelector.select({
              userText: params.userText,
              mode: params.mode,
              frameMeta: frame.meta,
              axElements: stepAx,
              adapter: model,
              signal: turnAbort.signal,
              alwaysVerifyShuffle: true,
            });
            turnAxSelectionTelemetry = {
              mode: "shadow",
              modelMode: shadowSelectionForStep.modelMode,
              status: shadowSelectionForStep.status,
              selectedSlot: shadowSelectionForStep.selectedSlot,
              selectedElementN: shadowSelectionForStep.selectedElement?.n,
              probability: shadowSelectionForStep.probability,
              orderShuffleTested: shadowSelectionForStep.orderShuffleTested,
              orderShuffleConsistent:
                shadowSelectionForStep.orderShuffleConsistent,
              twinDisambiguated: shadowSelectionForStep.twinDisambiguated,
              staleRereadCount: axStaleRereadCount,
              overheadMs: shadowSelectionForStep.overheadMs,
            };
          } else if (
            selectorMode === "active" ||
            (step === 1 && params.preselectedAxCandidate !== undefined)
          ) {
            const preselected =
              step === 1 ? params.preselectedAxCandidate : undefined;
            const fromSpeculative = preselected !== undefined;
            const selResult =
              preselected ??
              (await this.#axCandidateSelector.select({
                userText: params.userText,
                mode: params.mode,
                frameMeta: frame.meta,
                axElements: stepAx,
                adapter: model,
                signal: turnAbort.signal,
                onUsage: stepInput.onUsage,
              }));

            if (turnAbort.signal.aborted || turn.cancelledReason) {
              watch.abort();
              break;
            }

            if (
              selResult.status === "selected" &&
              selResult.selectedElement &&
              selResult.commandLine &&
              selResult.table
            ) {
              const liveFrameNow = this.#frameRing.latestComplete();
              const liveAxNow = this.#frameRing.latestAx;
              const liveVerify = verifyCandidateBinding(
                selResult.table,
                liveFrameNow?.meta,
                liveAxNow,
                selResult.selectedElement.n,
              );
              if (!liveVerify.valid) {
                this.#axCandidateSelector.recordPreDispatchInvalidation(
                  selResult.modelMode,
                  liveVerify.reason,
                );
                watch.abort();
                if (
                  liveVerify.reason === "window_changed" ||
                  liveVerify.reason === "display_changed" ||
                  liveVerify.reason === "secure_or_protected"
                ) {
                  turnAxSelectionTelemetry = {
                    mode: "active",
                    modelMode: selResult.modelMode,
                    status: "window_changed",
                    selectedSlot: selResult.selectedSlot,
                    selectedElementN: selResult.selectedElement.n,
                    probability: selResult.probability,
                    orderShuffleTested: selResult.orderShuffleTested,
                    orderShuffleConsistent: selResult.orderShuffleConsistent,
                    twinDisambiguated: selResult.twinDisambiguated,
                    staleRereadCount: axStaleRereadCount,
                    preDispatchInvalidationReason: liveVerify.reason,
                    overheadMs: selResult.overheadMs,
                    fromSpeculativePreselect: fromSpeculative || undefined,
                  };
                  incompleteReason = "capture_target_changed";
                  break;
                }
                // List scrolled or AX tree/frame updated before click: invalidate old #N
                // and re-read fresh controls on the next step before clicking (0 stale clicks).
                if (axStaleRereadCount < 2) {
                  axStaleRereadCount += 1;
                  const neededTurns = step + 1 + (needsFrame ? 1 : 0);
                  if (maxTurns < neededTurns) {
                    maxTurns = neededTurns;
                    effectiveMaxTurns = Math.max(
                      effectiveMaxTurns,
                      neededTurns,
                    );
                  }
                  const targetSeq = Math.max(
                    liveFrameNow?.seq ?? 0,
                    liveAxNow?.frame_seq ?? 0,
                    frame.seq,
                  );
                  minAxFrame = Math.max(minAxFrame, targetSeq);
                  if (liveFrameNow && liveFrameNow.seq >= targetSeq) {
                    pendingInspectFrame = liveFrameNow;
                  }
                  forceKeyframeNext = true;
                  turnAxSelectionTelemetry = {
                    mode: "active",
                    modelMode: selResult.modelMode,
                    status: "stale_invalidated",
                    selectedSlot: selResult.selectedSlot,
                    selectedElementN: selResult.selectedElement.n,
                    probability: selResult.probability,
                    orderShuffleTested: selResult.orderShuffleTested,
                    orderShuffleConsistent: selResult.orderShuffleConsistent,
                    twinDisambiguated: selResult.twinDisambiguated,
                    staleRereadCount: axStaleRereadCount,
                    preDispatchInvalidationReason: liveVerify.reason,
                    overheadMs: selResult.overheadMs,
                    fromSpeculativePreselect: fromSpeculative || undefined,
                  };
                  continue;
                }
                incompleteReason = "stale_context";
                break;
              }

              usedAxCandidateActiveLines = true;
              const emitSingleStepDone =
                !needsFrame ||
                params.mode === "dry-run" ||
                step >= effectiveMaxTurns;
              localLines = emitSingleStepDone
                ? [selResult.commandLine, "done"]
                : [selResult.commandLine];
              const nowMono = this.#nowMs();
              firstOutputAtMs ??= nowMono;
              timing.modelFirstChunkMonoMs ??= nowMono;
              firstModelChunkMonoMs ??= nowMono;
              timing.modelMs = selResult.overheadMs;
              turnAxSelectionTelemetry = {
                mode: "active",
                modelMode: selResult.modelMode,
                status: "selected",
                selectedSlot: selResult.selectedSlot,
                selectedElementN: selResult.selectedElement.n,
                probability: selResult.probability,
                orderShuffleTested: selResult.orderShuffleTested,
                orderShuffleConsistent: selResult.orderShuffleConsistent,
                twinDisambiguated: selResult.twinDisambiguated,
                staleRereadCount: axStaleRereadCount,
                overheadMs: selResult.overheadMs,
                fromSpeculativePreselect: fromSpeculative || undefined,
              };
            } else if (
              selResult.status === "ambiguous" &&
              this.#axCandidateSelector.ambiguousPolicy === "ask"
            ) {
              usedAxCandidateActiveLines = true;
              const clarifyText =
                "Multiple matching controls are visible; please specify which row or item to select.";
              localLines = [
                `say ${JSON.stringify(clarifyText)}`,
                `done ${JSON.stringify(clarifyText)}`,
              ];
              reportedUsage = true;
              const nowMono = this.#nowMs();
              firstOutputAtMs ??= nowMono;
              timing.modelFirstChunkMonoMs ??= nowMono;
              firstModelChunkMonoMs ??= nowMono;
              timing.modelMs = selResult.overheadMs;
              turnAxSelectionTelemetry = {
                mode: "active",
                modelMode: selResult.modelMode,
                status: "ambiguous",
                probability: selResult.probability,
                orderShuffleTested: selResult.orderShuffleTested,
                orderShuffleConsistent: selResult.orderShuffleConsistent,
                twinDisambiguated: false,
                staleRereadCount: axStaleRereadCount,
                overheadMs: selResult.overheadMs,
                fromSpeculativePreselect: fromSpeculative || undefined,
              };
            } else {
              // "none", "below_threshold", "no_candidates", "route_bypass", or visual_fallback ->
              // fall back cleanly to existing visual grounding / model.planStream.
              turnAxSelectionTelemetry = {
                mode: "active",
                modelMode: selResult.modelMode,
                status: selResult.status,
                probability: selResult.probability,
                orderShuffleTested: selResult.orderShuffleTested,
                orderShuffleConsistent: selResult.orderShuffleConsistent,
                twinDisambiguated: selResult.twinDisambiguated,
                staleRereadCount: axStaleRereadCount,
                overheadMs: selResult.overheadMs,
                fromSpeculativePreselect: fromSpeculative || undefined,
              };
            }
          }
        }
        if (localLines?.length) {
          const candidateMono = this.#nowMs();
          timing.candidateSelectedMonoMs ??= candidateMono;
          firstCandidateSelectedMonoMs ??= candidateMono;
        }
        if (usedAxCandidateActiveLines) {
          watch.abort();
        }
        const matchingLaneBForStep =
          !localLines &&
          pendingLaneBRun &&
          frame?.seq === pendingLaneBRun.frameSeq &&
          pendingLaneBRun.sideEffectEpoch === taskContext.sideEffectEpoch
            ? pendingLaneBRun
            : undefined;
        if (
          pendingLaneBRun &&
          frame?.seq !== undefined &&
          frame.seq > pendingLaneBRun.frameSeq
        ) {
          pendingLaneBRun.abort.abort(new Error("superseded_by_newer_step"));
          this.#activeLaneBAborts.delete(pendingLaneBRun.abort);
          pendingLaneBRun = undefined;
        } else if (matchingLaneBForStep) {
          pendingLaneBRun = undefined;
        }

        const shadowLaneBForStep =
          effectiveDualSessionMode === "shadow"
            ? matchingLaneBForStep
            : undefined;
        const activeLaneBForStep =
          effectiveDualSessionMode === "active"
            ? matchingLaneBForStep
            : undefined;

        const sourceChunks: AsyncIterable<string> = localLines
          ? (async function* () {
              yield `${localLines.join("\n")}\n`;
            })()
          : activeLaneBForStep && frame
            ? (async function* (self: PlannerLoop) {
                const stepEpochKey = `${turnId}:e${taskContext.sideEffectEpoch}:f${frame.seq}`;
                const laneAAbort = new AbortController();
                const abortLaneA = () => laneAAbort.abort();
                turnAbort.signal.addEventListener("abort", abortLaneA, {
                  once: true,
                });
                generation.signal.addEventListener("abort", abortLaneA, {
                  once: true,
                });
                const laneAProposalId = `prop-a-${++self.#proposalCounter}`;
                const laneAPromise = collectIsolatedLaneProposal({
                  proposalId: laneAProposalId,
                  lane: "A",
                  adapter: model,
                  input: stepInput,
                  taskId: roiTaskScopeId,
                  turnId,
                  frameSeq: frame.seq,
                  displayGen: turn.frameGen,
                  windowId: stepAx?.chain_id ?? "",
                  sideEffectEpoch: taskContext.sideEffectEpoch,
                  frameCaptureMonoMs: frame.meta?.capture_monotonic_ms,
                  coordinateSpace: effectiveSpace,
                  maxWidth:
                    effectiveSpace === "norm1000"
                      ? 1000
                      : stepComposition.pixelWidth,
                  maxHeight:
                    effectiveSpace === "norm1000"
                      ? 1000
                      : stepComposition.pixelHeight,
                  allowExtendedAnnotationAliases:
                    self.#allowExtendedAnnotationAliases,
                  nowMs: self.#nowMs,
                  signal: laneAAbort.signal,
                  taskSignal: turnAbort.signal,
                }).finally(() => {
                  turnAbort.signal.removeEventListener("abort", abortLaneA);
                  generation.signal.removeEventListener("abort", abortLaneA);
                });

                const expectedCriteria = () => ({
                  stepArbiterGen: activeLaneBForStep.stepArbiterGen,
                  expectedTaskId: roiTaskScopeId,
                  expectedTurnId: turnId,
                  expectedDisplayGen: turn.frameGen,
                  expectedSideEffectEpoch: taskContext.sideEffectEpoch,
                  minAcceptedObservationSeq,
                  initialTakeoverEpoch,
                  stepEpochKey,
                  turnCancelled: Boolean(
                    turnAbort.signal.aborted || turn.cancelledReason,
                  ),
                });

                const taggedA = laneAPromise.then((res) => ({
                  which: "A" as const,
                  res,
                }));
                const taggedB = activeLaneBForStep.promise.then((res) => ({
                  which: "B" as const,
                  res,
                }));
                const first = await Promise.race([taggedA, taggedB]);
                const secondPromise = first.which === "A" ? taggedB : taggedA;

                let winningProposal: DualSessionProposal | undefined;
                const firstCheck = self.verifyAndClaimArbiterProposal(
                  first.res.proposal,
                  expectedCriteria(),
                );
                if (firstCheck.admitted && first.res.proposal) {
                  winningProposal = first.res.proposal;
                  if (first.which === "B") {
                    laneAAbort.abort(new Error("lane_b_admitted"));
                  } else {
                    activeLaneBForStep.abort.abort(
                      new Error("lane_a_admitted"),
                    );
                  }
                  void secondPromise.then((late) => {
                    if (late.res.proposal) {
                      self.verifyAndClaimArbiterProposal(
                        late.res.proposal,
                        expectedCriteria(),
                      );
                    }
                  });
                } else {
                  const second = await secondPromise;
                  const secondCheck = self.verifyAndClaimArbiterProposal(
                    second.res.proposal,
                    expectedCriteria(),
                  );
                  if (secondCheck.admitted && second.res.proposal) {
                    winningProposal = second.res.proposal;
                    if (second.which === "B") {
                      laneAAbort.abort(new Error("lane_b_admitted"));
                    } else {
                      activeLaneBForStep.abort.abort(
                        new Error("lane_a_admitted"),
                      );
                    }
                  } else if (
                    first.res.error instanceof CodexUpdateUnavailable
                  ) {
                    throw first.res.error;
                  } else if (
                    second.res.error instanceof CodexUpdateUnavailable
                  ) {
                    throw second.res.error;
                  }
                }

                if (winningProposal) {
                  activeStepProposalEpochKey = stepEpochKey;
                  activeStepProposalOwnerId = winningProposal.proposalId;
                  yield `${winningProposal.lines.join("\n")}\n`;
                }
              })(this)
            : model.planStream(stepInput, turnAbort.signal);

        try {
          for await (const chunk of sourceChunks) {
            if (
              turnAbort.signal.aborted ||
              turn.cancelledReason ||
              generation.signal.aborted
            )
              break;
            if (chunk.length && !localLines) {
              const now = this.#nowMs();
              if (previousDeltaMs === undefined) {
                watch.abort();
                firstOutputAtMs ??= now;
                timing.modelFirstChunkMonoMs ??= now;
                firstModelChunkMonoMs ??= now;
                timing.firstDeltaMs = Math.max(0, now - stepStarted);
              } else {
                timing.maxDeltaGapMs = Math.max(
                  timing.maxDeltaGapMs ?? 0,
                  now - previousDeltaMs,
                );
              }
              previousDeltaMs = now;
              timing.deltaCount = (timing.deltaCount ?? 0) + 1;
            }
            const parsed = parser.push(chunk);
            // A single transport chunk may end a submission and begin an
            // annotation. Inspect complete lines before exposing any ink.
            if (
              !stepHasActingLine &&
              !parsed.some((p) => p.ok && p.command.category === "acting")
            ) {
              emitStreamUpdates(
                streamEmitter.pushChunk(chunk, streamCtx()).updates,
              );
            } else {
              emitStreamUpdates(streamEmitter.cancelActive(streamCtx()));
            }
            await enqueueOutcomes(parsed);
            if (generation.signal.aborted) break;
          }
          if (
            !turnAbort.signal.aborted &&
            !turn.cancelledReason &&
            !generation.signal.aborted
          ) {
            if (!stepHasActingLine)
              emitStreamUpdates(streamEmitter.flush(streamCtx()).updates);
            await enqueueOutcomes(parser.flush());
          }
        } catch (error) {
          // The link was already activated. Discard the entire malformed
          // verification, including its unsealed tail. Only re-observe.
          if (
            error instanceof InvalidReasoningBoundary &&
            linkOnly &&
            turn.activationStatus === "completed" &&
            needsFrame &&
            !retriedLinkCheck &&
            !interrupted() &&
            !generation.signal.aborted &&
            !stepParsedLines.length &&
            !queuedTasks.length &&
            !heldModifiers.size &&
            this.#sink.sendInspectRequest &&
            step < effectiveMaxTurns
          ) {
            retriedLinkCheck = true;
            needsRetryFrame = true;
            feedback.push(
              "Verify the destination on the new screen. One link click was delivered. Never click it again.",
            );
          } else {
            // No command was yielded. Re-enter through the frame ring so that
            // a newer observation cannot be lost during a failed update.
            if (
              !(error instanceof CodexUpdateUnavailable) ||
              !canvasReplacement ||
              timing.firstDeltaMs !== undefined
            )
              throw error;
            timing.replacedByFrameSeq =
              this.#frameRing.latestComplete(matchesFrame)?.seq ??
              canvasReplacement.frame.seq;
          }
        } finally {
          watch.abort();
          if (!localLines)
            timing.modelMs = Math.max(
              0,
              this.#nowMs() - stepStarted - (timing.labelReadMs ?? 0),
            );
          emitStreamUpdates(streamEmitter.cancelActive(streamCtx()));
        }
        if (timing.source === "model" && !reportedUsage)
          missingInputTokens = true;
        await Promise.all(queuedTasks);
        if (!turnAbort.signal.aborted && !turn.cancelledReason) {
          await this.#queue.waitForIdle();
        }

        if (shadowLaneBForStep && frame) {
          // Shadow mode: zero input injection! Wait for shadow Lane B proposal
          // and record proposal latency, frame age, duplicate candidate, and cost.
          const shadowRes = await shadowLaneBForStep.promise;
          const laneAProposalMs =
            timing.modelFirstChunkMonoMs !== undefined
              ? Math.max(0, timing.modelFirstChunkMonoMs - shadowLaneBForStep.startedAtMonoMs)
              : undefined;
          const laneBProposalMs =
            shadowRes.proposal?.proposedAtMonoMs !== undefined
              ? Math.max(
                  0,
                  shadowRes.proposal.proposedAtMonoMs -
                    shadowLaneBForStep.startedAtMonoMs,
                )
              : undefined;
          const stepFrameCaptureMs = frame.meta?.capture_monotonic_ms;
          const laneAFrameAgeMs =
            timing.modelFirstChunkMonoMs !== undefined &&
            stepFrameCaptureMs !== undefined
              ? Math.max(0, timing.modelFirstChunkMonoMs - stepFrameCaptureMs)
              : undefined;
          const laneBFrameAgeMs = shadowRes.proposal?.frameAgeAtProposalMs;
          const laneALine = stepParsedLines[0];
          const laneBLine = shadowRes.proposal?.lines[0];
          let firstValidCandidateLane: "A" | "B" | "none" = "none";
          if (laneAProposalMs !== undefined && laneBProposalMs !== undefined) {
            firstValidCandidateLane =
              laneBProposalMs < laneAProposalMs ? "B" : "A";
          } else if (laneBProposalMs !== undefined) {
            firstValidCandidateLane = "B";
          } else if (laneAProposalMs !== undefined) {
            firstValidCandidateLane = "A";
          }
          this.#shadowComparisonsCount += 1;
          if (firstValidCandidateLane === "B") {
            this.#shadowLaneBFasterCount += 1;
          }
          const duplicateProposal = Boolean(
            laneALine !== undefined && laneBLine !== undefined,
          );
          if (duplicateProposal) {
            this.#duplicateSiblingsDiscardedCount += 1;
          }
          this.#shadowComparisonLog.push({
            turnId,
            taskId: roiTaskScopeId,
            frameSeq: frame.seq,
            sideEffectEpoch: shadowLaneBForStep.sideEffectEpoch,
            firstValidCandidateLane,
            laneAProposalMs,
            laneBProposalMs,
            laneAFrameAgeMs,
            laneBFrameAgeMs,
            laneACommandLine: laneALine,
            laneBCommandLine: laneBLine,
            duplicateProposal,
            shadowInjectedCount: 0,
            laneBUsage: shadowRes.usage,
          });
        }

        if (shadowSelectionForStep && stepAx) {
          let stepActingRec: ExecutedCommandRecord | undefined;
          for (let idx = records.length - 1; idx >= 0; idx -= 1) {
            const candidateRec = records[idx];
            if (candidateRec?.command.category === "acting") {
              stepActingRec = candidateRec;
              break;
            }
          }
          let actualElementN: number | undefined;
          if (stepActingRec) {
            if (stepActingRec.command.elementIndex !== undefined) {
              actualElementN = stepActingRec.command.elementIndex;
            } else if (stepActingRec.globalCommand?.target) {
              const hitEl = this.#frameRing.findAxElementAtPoint(
                stepActingRec.globalCommand.target.x,
                stepActingRec.globalCommand.target.y,
                stepAx,
              );
              actualElementN = hitEl?.n;
            }
          }
          const candidateHit =
            shadowSelectionForStep.status === "selected"
              ? actualElementN !== undefined &&
                shadowSelectionForStep.selectedElement?.n === actualElementN
              : actualElementN === undefined;
          this.#axCandidateSelector.recordShadowComparison(
            shadowSelectionForStep,
            candidateHit,
            actualElementN,
          );
        }

        // A native key-up may precede recognition by several hundred
        // milliseconds. Keep the turn addressable until the speech decision,
        // even when the interrupted action returned effect_unknown. Its
        // receipt remains terminal on resume. Never retry the action.
        if (this.#speechHeld) await waitForSpeechDecision();
        if (turn.cancelledReason || turnAbort.signal.aborted) {
          if (stepActionLines.length > 0) {
            taskContext.append({
              assistantLines: `${stepActionLines.join("\n")}\n# interrupted`,
              outcome: `Interrupted (${turn.cancelledReason ?? "aborted"}) after executing: ${stepActionLines.join("; ")}.`,
            });
          }
          break;
        }

        // A missing receipt or unverified write might already have applied.
        // Stop the batch and never replay that input automatically.
        if (unknownEffect) {
          incompleteReason = unknownEffect;
          break;
        }

        if (
          keypadSequence &&
          !needsRetryFrame &&
          (interrupted() ||
            stepBatchHalted ||
            !calculatorEqualsSent ||
            stepActingResults.length !== keypadSequence.length ||
            !stepActingResults.every(
              ({ command, result }, i) =>
                command.elementIndex === keypadSequence[i] &&
                result &&
                commandSucceeded(result) &&
                result.aborted_at === undefined,
            ))
        ) {
          // A partially entered expression is not replayable.
          incompleteReason = staleInput ? "stale_context" : "command_failed";
          break;
        }
        if (failedClicks >= 3) {
          incompleteReason = "action_mode_required";
          break;
        }
        let launchFrame: CompleteFrame | undefined;
        if (opening && needsRetryFrame) turn.launch = undefined;
        if (opening && !needsRetryFrame) {
          const transition = turn.launch;
          if (
            !transition ||
            !actingReceipt ||
            !stepHadOpen ||
            stepBatchHalted ||
            interrupted() ||
            stepActingExecuted !== 1 ||
            completedAt === undefined ||
            turn.held ||
            this.#pendingConfirm ||
            !transition.bind(actingReceipt)
          ) {
            if (!staleInput) {
              const diag = classifyAppLaunchTimeout({
                expectedBundleId: opening.bundleId,
                expectedApp: opening.app,
                receipt: actingReceipt,
                liveFrontmostBundleId: this.#composition.frontmostBundleId,
                liveCapturePid: this.#composition.capturePid,
              });
              timing.launchTimeoutClassification = diag;
              turnLaunchTimeoutClassification = diag;
            }
            incompleteReason = staleInput
              ? "stale_context"
              : "app_launch_unconfirmed";
            break;
          }
          let requestId = "";
          let refreshSent = false;
          let lastNonMatchingFrame: MediaFrameMetaData | undefined;
          let afterSeq = lastDispatchSeq;
          const activatedPid = Number(actingReceipt.observed?.open_pid);
          // A capture begun across a foreground change is discarded natively.
          // A regular frame can authorize ONE new read, never a command or a
          // successful launch. Still require a correlated post-receipt image.
          const completed = completedAt;
          for (let attempt = 0; attempt < 2; attempt++) {
            if (
              turnAbort.signal.aborted ||
              interrupted() ||
              turn.held ||
              this.#pendingConfirm ||
              this.#activeTurn !== turn ||
              !this.#sink.sendInspectRequest
            )
              break;
            requestId = "launch-" + ++this.#inspectCounter;
            if (
              this.#sink.sendInspectRequest({
                request_id: requestId,
                tier: "standard",
                capture_monotonic_ms: completed,
              }) === false
            )
              break;
            refreshSent = true;
            const observed = await this.#frameRing.waitForFrame(
              (f) =>
                f.meta.request_id === requestId ||
                (attempt === 0 &&
                  f.meta.request_id === undefined &&
                  f.seq > afterSeq &&
                  f.meta.capture_pid === activatedPid &&
                  f.meta.frontmost_bundle_id === opening.bundleId &&
                  f.meta.capture_bundle_id === opening.bundleId &&
                  (f.meta.capture_monotonic_ms ?? -1) >= completed),
              2600,
              turnAbort.signal,
            );
            if (!observed || observed.meta.request_id === requestId) {
              launchFrame = observed;
              break;
            }
            if (
              !transition.observe(observed.meta) ||
              this.#composition.capturePid !== activatedPid ||
              this.#composition.frontmostBundleId !== opening.bundleId
            ) {
              lastNonMatchingFrame = observed.meta;
              break;
            }
            // A benign newer streamed frame for the same activated app can
            // arrive before waitForFrame resumes; advance afterSeq and run
            // attempt === 1 to obtain the correlated launch-N inspect frame.
            afterSeq = Math.max(observed.seq, this.#composition.frameSeq);
          }
          if (turnAbort.signal.aborted) break;
          if (
            !launchFrame ||
            interrupted() ||
            this.#activeTurn !== turn ||
            launchFrame.frameGen !== this.#composition.frameGen ||
            launchFrame.meta.capture_pid !== this.#composition.capturePid ||
            this.#composition.frontmostBundleId !== opening.bundleId ||
            !transition.accept(
              launchFrame.meta,
              requestId,
              afterSeq,
              completedAt,
            )
          ) {
            const candidatePostFrame =
              launchFrame?.meta ??
              lastNonMatchingFrame ??
              this.#frameRing.latestComplete(
                (f) =>
                  f.seq > afterSeq &&
                  (f.meta.capture_monotonic_ms ?? -1) >= completed,
              )?.meta;
            const diag = classifyAppLaunchTimeout({
              expectedBundleId: opening.bundleId,
              expectedApp: opening.app,
              receipt: actingReceipt,
              observedFrameMeta: candidatePostFrame,
              liveFrontmostBundleId: this.#composition.frontmostBundleId,
              liveCapturePid: this.#composition.capturePid,
            });
            timing.launchTimeoutClassification = diag;
            turnLaunchTimeoutClassification = diag;
            if (refreshSent) {
              timing.refreshFrameOnly = true;
              turnRefreshFrameOnly = true;
            }
            incompleteReason = "app_launch_unconfirmed";
            break;
          }
          noteUiEffectConfirmed();
          keypadStep = step + 1;
          launchAcceptedFrameSeq = launchFrame.seq;
          turn.frameGen = launchFrame.frameGen;
          turn.bundleId = opening.bundleId;
          turn.pointerPlacement = undefined;
          turn.hoverWithoutFocus = false;
          turn.fieldEntry?.clearFocus();
          forceKeyframeNext = true;
          feedback.push(
            newItem
              ? 'The requested app is in front. Create a single new item with press cmd+n and check the editor before entering content. Never write into an existing item or the search field. Verify the requested content and any date and time on the new screen before returning bare done. If uncertain, return done "unverified".'
              : "The requested app is now in front. Do not open it again. Finish the remaining instruction in the current app. Verify the actual result before finishing.",
          );
        }

        if (scrollDispatched && !scrollConfirmed) {
          incompleteReason = staleInput ? "stale_context" : "command_failed";
          break;
        }

        // Local shortcuts have no model to reconcile a changed target or a partial
        // effect. Re-evaluating a cursor-relative instruction could repeat it elsewhere.
        if (isInstantFastPath && interrupted()) {
          this.cancelActiveTurn("user_takeover");
          break;
        }

        // An in-flight click may have returned after the interruption. Drop
        // its focus only after the queue has settled, preserving write receipts.
        if (interrupted() || delayed) {
          turn.fieldEntry?.clearFocus();
          lastWasTextEntry = false;
        }

        if (this.#holdStaleInvalidated && !this.#userInteractionYielded) {
          this.#holdStaleInvalidated = false;
          // An interruption on the last step must not report a vacuous success.
          if (
            turn.refreshAfterSpeech &&
            step >= effectiveMaxTurns &&
            !reserveResumeStep()
          ) {
            incompleteReason = "unverified_result";
            break;
          }
          forceKeyframeNext = true;
          feedback.push(
            "Screen may have changed during speech hold; observe the latest screen before continuing.",
          );
          if (stepParsedLines.length > 0) {
            lastExecutedReceipt = `Execution receipt: ran ${stepActionLines.length} of ${stepParsedLines.length} planned lines (${stepActionLines.join("; ") || "none"}); remaining planned lines did NOT run due to speech hold.`;
          }
          if (stepActionLines.length > 0) {
            taskContext.append({
              assistantLines: `${stepActionLines.join("\n")}\n# interrupted`,
              outcome: `Interrupted by speech hold after executing: ${stepActionLines.join("; ")}. Remaining planned lines did NOT run; inspect the new screen before continuing.`,
            });
          }
          continue;
        }

        if (this.#userInteractionYielded) {
          turnSawTakeover = true;
          taskContext.clearCarriedProgress();
          const scope = this.#lastUserInteractionScope;
          turn.timeout.pause();
          try {
            const revision = this.#takeoverRevision;
            if (revision !== undefined) {
              // Only the native process can compare the capture and HID clocks.
              // Absence of evidence pauses the task; a timeout never grants access.
              const fresh = await this.#frameRing.waitForFrame(
                (f) =>
                  f.frameGen === turn.frameGen &&
                  f.meta.tile_budget_tier !== "inspect" &&
                  f.meta.resume_ready === true &&
                  f.meta.interruption_revision === this.#takeoverRevision &&
                  (f.meta.capture_monotonic_ms ?? -1) >=
                    this.#lastInterruptMonotonicMs,
                30_000,
                turnAbort.signal,
              );
              if (
                !fresh ||
                fresh.meta.interruption_revision !== this.#takeoverRevision
              ) {
                if (!turnAbort.signal.aborted)
                  this.cancelActiveTurn("user_takeover");
                break;
              }
              pendingInspectFrame = fresh;
              minAxFrame = fresh.seq;
            } else {
              // A legacy peer cannot prove quiescence for a real desktop.
              if (needsFrame || this.#frameRing.latestComplete()) {
                this.cancelActiveTurn("user_takeover");
                break;
              }
              while (
                !turnAbort.signal.aborted &&
                this.#nowMs() - this.#lastUserInteractionAtMs < 600
              )
                await new Promise<void>((resolve) => setTimeout(resolve, 25));
            }
          } finally {
            turn.timeout.resume();
          }
          if (turnAbort.signal.aborted || turn.cancelledReason) break;
          this.#sink.onResume?.();
          pendingInspectJpeg = undefined;
          pendingInspectRect = undefined;
          confirmed.length = 0;
          activeSteeringKeys.clear();
          follow = undefined;
          this.#userInteractionYielded = false;
          this.#holdStaleInvalidated = false;
          forceKeyframeNext = true;
          reserveResumeStep();
          feedback.push(
            `The user interacted with the computer (${scope}) during the previous step. Actions before the interruption were preserved; remaining unexecuted commands in that batch were skipped to avoid interference. Re-inspect the current screen and continue the task from the current state without repeating completed actions.`,
          );
          if (stepParsedLines.length > 0) {
            lastExecutedReceipt = `Execution receipt: ran ${stepActionLines.length} of ${stepParsedLines.length} planned lines (${stepActionLines.join("; ") || "none"}); remaining planned lines were yielded to user input.`;
          }
          if (stepActionLines.length > 0) {
            taskContext.append({
              assistantLines: `${stepActionLines.join("\n")}\n# yielded_to_user`,
              outcome: `Yielded to user interaction (${scope}) after executing: ${stepActionLines.join("; ")}. Re-inspect the updated screen and continue.`,
            });
          }
          continue;
        }

        if (needsRetryFrame) {
          incompleteReason = "stale_context";
          if (
            (!needsFrame && !isInstantFastPath) ||
            step >= effectiveMaxTurns ||
            !frame?.meta ||
            heldModifiers.size ||
            (!this.#sink.sendInspectRequest &&
              !isInstantFastPath &&
              !staleInput)
          )
            break;
          // The next frame can arrive before the skipped receipt.
          const previous = staleInput
            ? Math.max(frame.seq, lastDispatchSeq)
            : this.#composition.frameSeq;
          const request_id = "retry-" + ++this.#inspectCounter;
          const sent = this.#sink.sendInspectRequest
            ? this.#sink.sendInspectRequest({ request_id, tier: "standard" })
            : true;
          if (sent === false) break;
          const fresh = await this.#frameRing.waitForFrame(
            (f) =>
              f.seq > previous &&
              matchesFrame(f) &&
              (!staleInput ||
                (f.meta.display_id === frame.meta?.display_id &&
                  f.meta.capture_monotonic_ms !== undefined &&
                  f.meta.capture_monotonic_ms >
                    (frame.meta?.capture_monotonic_ms ?? -1) &&
                  f.meta.capture_monotonic_ms >
                    this.#lastInterruptMonotonicMs &&
                  (completedAt === undefined ||
                    f.meta.capture_monotonic_ms >= completedAt))) &&
              f.frameGen === turn.frameGen &&
              (frame.meta?.capture_pid === undefined ||
                frame.meta.capture_pid === f.meta.capture_pid) &&
              (!expectedApp ||
                expectedApp ===
                  (f.meta.capture_bundle_id ?? f.meta.frontmost_bundle_id)),
            2000,
            turnAbort.signal,
          );
          if (!fresh) break;
          timing.postFrameSeq = fresh.seq;
          minAxFrame = fresh.seq;
          pendingInspectFrame = fresh;
          pendingInspectJpeg = undefined;
          pendingInspectRect = undefined;
          follow = undefined;
          forceKeyframeNext = true;
          const ran = stepActionLines.join("; ") || "none";
          lastExecutedReceipt =
            (staleInput ? "Stale observation." : "Provider retry.") +
            " Executed before the retry: " +
            ran +
            ". Remaining actions did NOT run. Check focus and current state before acting. Do not repeat completed actions.";
          if (stepActionLines.length)
            taskContext.append({
              assistantLines: stepActionLines.join("\n"),
              outcome: lastExecutedReceipt,
            });
          feedback.push(lastExecutedReceipt);
          continue;
        }

        if (peekDisplay !== undefined) {
          if (
            !peekDisplay ||
            step >= effectiveMaxTurns ||
            !this.#sink.sendInspectRequest
          ) {
            incompleteReason = "no_inspect_frame";
            break;
          }
          const sourceGen = turn.frameGen;
          const requestId = "peek-" + ++this.#inspectCounter;
          turn.peek = { displayId: peekDisplay, requestId };
          const sent = this.#sink.sendInspectRequest({
            request_id: requestId,
            tier: "standard",
            peek_display_id: peekDisplay,
            source_frame_gen: sourceGen,
          });
          const fresh =
            sent === false
              ? undefined
              : await this.#frameRing.waitForFrame(
                  (f) =>
                    f.meta.request_id === requestId &&
                    f.meta.display_id === peekDisplay &&
                    f.meta.tile_budget_tier !== "inspect" &&
                    f.seq > (frame?.seq ?? -1) &&
                    f.frameGen > sourceGen &&
                    f.frameGen === turn.frameGen,
                  2200,
                  turnAbort.signal,
                );
          turn.peek = undefined;
          if (!fresh) {
            incompleteReason = "no_inspect_frame";
            break;
          }
          minAxFrame = fresh.seq;
          pendingInspectFrame = fresh;
          forceKeyframeNext = true;
          follow = undefined;
          lastExecutedReceipt =
            "Changed the large view without moving the pointer. Observe this fresh display before acting.";
          continue;
        }

        // Follow and canvas updates already have a separate bounded recheck.
        // Only a proven first skip or a pre-down link skip can retry an input.
        if (staleInput && !followUsed && !canvasReplacement) {
          incompleteReason = "stale_context";
          break;
        }
        if (deferredLocalDoneCmd !== undefined) {
          if (
            !pendingAction() &&
            canAcceptDoneLocally({
              step,
              singleActionConfirmed: effectiveSingleActionConfirmed,
              actingResults: stepActingResults,
              aborted: stepBatchHalted,
              sawAnswerVerb: stepSawAnswer,
            })
          ) {
            noteUiEffectConfirmed();
            this.#cmdCounter += 1;
            provisionalDone.push({
              cmdId: `cmd-${this.#cmdCounter}`,
              command: deferredLocalDoneCmd,
              verdict: {
                outcome: "allow",
                risk: 0,
                reason: "local_post_condition_done",
                rule: "non_acting",
              },
              executed: true,
            });
          } else {
            feedback.push(
              "Verify the last action on the new screen before finishing.",
            );
          }
        }

        if (timing.replacedByFrameSeq !== undefined) {
          refreshedBeforeOutput = true;
          minAxFrame = timing.replacedByFrameSeq;
          continue;
        }

        const followLimit = timing.followLimit ?? follow?.limit;
        if (match && followLimit !== undefined) {
          const acknowledged = (follow?.acknowledged ?? 0) + stepActingExecuted;
          const receipt = records.at(-1)?.commandResult;
          // A new image before mouse-down permits one fresh lookup of the
          // exact same choice. Never repeat an input with an unknown effect.
          const recheck =
            match.kind === "visual" &&
            !follow?.recheck &&
            stepActingExecuted === 0 &&
            stepBatchHalted &&
            receipt?.status === "skipped" &&
            receipt.code === "stale_context" &&
            receipt.observed?.skipped_before_down === "image_superseded" &&
            maxTurns - step > followLimit - acknowledged;
          if (
            ((stepActingExecuted === 1 && !stepBatchHalted) || recheck) &&
            completedAt !== undefined &&
            records.at(-1)?.verdict.outcome === "allow" &&
            acknowledged < followLimit
          ) {
            const original = follow?.match;
            const pinned =
              original?.kind === "visual" && match.kind === "visual"
                ? { ...match, slots: original.slots, cue: original.cue }
                : match;
            follow = {
              match: pinned,
              acknowledged,
              limit: followLimit,
              recheck,
            };
          } else {
            follow = undefined;
            feedback.push(
              `Follow ended with ${acknowledged} of ${followLimit} presses acknowledged. Follow is now disabled. Check the new screen before deciding whether the task is complete.`,
            );
          }
        }
        // A crop taken in the same batch can predate an input. Verify the
        // resulting screen before allowing another inspection or completion.
        if (stepActingExecuted > 0 && stepHadInspect) {
          pendingInspectJpeg = undefined;
          pendingInspectRect = undefined;
        }

        // On-demand high-resolution inspect escalation (<=2048 tiles) with graceful crop fallback.
        if (
          !stepBatchHalted &&
          stepHadInspect &&
          stepActingExecuted === 0 &&
          this.#sink.sendInspectRequest &&
          step < maxTurns
        ) {
          const requestId = "inspect-" + ++this.#inspectCounter;
          const sentInspect = this.#sink.sendInspectRequest({
            request_id: requestId,
            tier: "inspect",
            rect: pendingInspectGlobalRect,
            capture_monotonic_ms: stepCaptureMonotonicMs,
          });
          if (sentInspect !== false) {
            pendingInspectFrame = await this.#frameRing.waitForFrame(
              (f) =>
                f.seq > preInspectFrameSeq &&
                f.frameGen === turn.frameGen &&
                f.meta.tile_budget_tier === "inspect" &&
                (f.meta.request_id === requestId ||
                  f.meta.request_id === undefined),
              1_200,
              turnAbort.signal,
            );
            if (pendingInspectFrame) {
              // Swift sends a full-resolution display, not a region. It owns the next coordinate space.
              pendingInspectJpeg = undefined;
              pendingInspectRect = undefined;
              timing.postFrameSeq = pendingInspectFrame.seq;
            } else if (!pendingInspectJpeg) {
              pendingInspectRect = undefined;
              feedback.push("No higher-resolution view was received.");
            }
          }
        }

        if (turnAbort.signal.aborted) break;
        if (
          rejectedDone ||
          (recoveryInspectOnly &&
            (!stepHadInspect || (!pendingInspectFrame && !pendingInspectJpeg)))
        ) {
          incompleteReason = "command_failed";
          break;
        }
        recoveryInspectOnly = false;
        if (
          needsFrame &&
          params.mode !== "dry-run" &&
          stepHadInspect &&
          stepActingExecuted === 0 &&
          !stepBatchHalted &&
          !pendingInspectFrame &&
          !pendingInspectJpeg
        ) {
          incompleteReason = "no_inspect_frame";
          break;
        }
        incompleteReason = stepErrors.length ? "command_failed" : undefined;
        const finished = provisionalDone.find((record) => record.executed);
        if (
          finished &&
          !incompleteReason &&
          !interrupted() &&
          !stepBatchHalted
        ) {
          if (
            needsVerification &&
            (finished.command.text?.trim().toLowerCase() === "unverified" ||
              (linkOnly &&
                turn.activationStatus === "completed" &&
                finished.command.line.trim().toLowerCase() !== "done" &&
                finished.command.text?.trim().toLowerCase() !== "verified"))
          ) {
            incompleteReason = "unverified_result";
            break;
          }
          // A gesture receipt is not visual confirmation. Accept bare
          // success or an explicit verdict. A descriptive response can be
          // either a recap or a discrepancy. Recheck it once without input.
          if (
            (dragSent || scrollConfirmed) &&
            finished.command.line.trim().toLowerCase() !== "done"
          ) {
            const verdict = finished.command.text?.trim().toLowerCase();
            if (verdict !== "verified") {
              incompleteReason = "unverified_result";
              if (
                verdict === "unverified" ||
                validationRetryUsed ||
                step >= maxTurns
              )
                break;
              validationRetryUsed = true;
              validationRetryCount++;
              formatRetryStep = step + 1;
              continue;
            }
          }
          records.push(finished);
          doneSummary =
            dragSent || scrollConfirmed
              ? "Done"
              : (finished.command.text ?? "Done");
          activeSteeringKeys.clear();
          break;
        }

        if (blockedRepeat) {
          feedback.push(CHANGE_MODALITY);
          forceKeyframeNext = true;
          if (!actingReceipt) {
            incompleteReason = "action_mode_required";
            if (refusedRepeat || step >= maxTurns) break;
            refusedRepeat = true;
            continue;
          }
          stepBatchHalted = true;
        } else if (actingReceipt) refusedRepeat = false;

        // Rejected proposals are not executions, so the screen progress
        // counter cannot bound them. Do not spend the whole turn retrying
        // an already executed save, click or drag.
        if (actingReceipt) rejectedActivations = 0;
        else if (duplicateSkipped && ++rejectedActivations >= 3) {
          incompleteReason = "unverified_result";
          break;
        }

        // Record multi-turn history so the model advances rather than repeating Turn 1.
        turn.haltStepOnDisplayTransition = undefined;
        if (stepParsedLines.length > 0) {
          validationRetryUsed = false;
          lastExecutedReceipt = stepBatchHalted
            ? `Execution receipt: ran ${stepActionLines.length} of ${stepParsedLines.length} planned lines (${stepActionLines.join("; ") || "none"}); remaining planned lines did NOT run.`
            : `Execution receipt: ran lines 1..${stepParsedLines.length} (${stepParsedLines.join("; ")}).`;
          if (stepBatchHalted) {
            forceKeyframeNext = true;
          }
          const committedAssistantLines =
            stepBatchHalted &&
            (stepActionLines.length > 0 || textFocusDenied) &&
            stepActionLines.length < stepParsedLines.length
              ? `${stepActionLines.join("\n")}\n# interrupted`
              : stepParsedLines.join("\n");
          const steerStatusNote =
            activeSteeringKeys.size > 0
              ? ` Currently steering continuously: ${[...activeSteeringKeys].join(" ")}.`
              : "";
          const outcomeNote =
            stepErrors.length > 0
              ? `Executed with issues: ${stepErrors.join("; ")}.${steerStatusNote} Check the new screenshot and continue with the next step.`
              : `Executed successfully.${steerStatusNote} Check the new observation before proceeding. Do not repeat completed actions.`;
          taskContext.append({
            assistantLines: committedAssistantLines,
            outcome: outcomeNote,
          });
        } else if (suppressedTimedReplay) {
          // A duplicate proposal is neither a blank model response nor
          // proof that the requested on-screen result was achieved.
          incompleteReason = "unverified_result";
          if (validationRetryUsed || step >= maxTurns) break;
          feedback.push(
            "No second input was sent. Verify the completed key-up on this frame. Finish with done.",
          );
          validationRetryUsed = true;
          validationRetryCount++;
          continue;
        } else if (rejectedGesture || rejectedUnit) {
          incompleteReason = "unverified_result";
          if (validationRetryUsed || step >= maxTurns) break;
          if (rejectedGesture)
            feedback.push(
              "No input sent. Locate the source and destination centers. Use a single drag X1 Y1 X2 Y2 on the full image.",
            );
          validationRetryUsed = true;
          validationRetryCount += 1;
          continue;
        } else if (stepDisplaySwitched && stepParseErrors === 0) {
          forceKeyframeNext = true;
          feedback.push(
            "Active display changed before output; observe the latest screen on the new display and continue.",
          );
          continue;
        } else if (duplicateSkipped) {
          if (!pixelScroll)
            feedback.push(
              "The requested control was already activated successfully. A second attempt was suppressed. Verify the current result and finish without submitting again.",
            );
          incompleteReason = "unverified_result";
          continue;
        } else {
          // A blank response and a rejected line both consume the same
          // validation budget. Alternating them must not reset the budget.
          const empty = stepParseErrors === 0;
          if (empty) {
            emptyActionCount += 1;
            feedback.push(
              'Validation feedback: empty_action. Reply once with 1-6 valid DSL command lines (no prose, no empty output), or done "summary" if complete.',
            );
          } else {
            feedback.push(
              stepSawPlaceholderRefError
                ? 'Format rescue: literal placeholder refs like "#N" are invalid. Use a real element number from the AX list (e.g. click #3) or numeric X Y coordinates (e.g. click 500 300 left).'
                : "Format rescue: the previous reply was invalid. Correct only the syntax. Do not repeat a completed action.",
            );
          }
          if (validationRetryUsed || step >= maxTurns) {
            incompleteReason = empty ? "empty_response" : "parse_error";
            break;
          }
          validationRetryCount += 1;
          validationRetryUsed = true;
          formatRetryStep = step + 1;
          continue;
        }

        if (params.mode === "guide" && !stepHadInspect) {
          if (
            stepGuideExecuted > 0 &&
            (!stepBatchHalted || guideActionDenied)
          ) {
            // Guide output is complete when rendered. A refused click cannot invalidate the annotation.
            incompleteReason = undefined;
            break;
          }
        }

        if (
          step < maxTurns ||
          (progress.unchangedSteps >= 5 && actingReceipt)
        ) {
          let lastPostFrameWasNovel = false;
          if (stepBatchHalted && params.mode === "dry-run") break;
          if (
            params.mode !== "dry-run" &&
            (stepBatchHalted || stepActingExecuted > 0)
          ) {
            if (stepBatchHalted) {
              pendingInspectJpeg = undefined;
              pendingInspectRect = undefined;
            }
            const waitStart = this.#nowMs();
            const afterDispatch = (f: CompleteFrame) =>
              f.frameGen === turn.frameGen &&
              f.seq > lastDispatchSeq &&
              (completedAt === undefined ||
                (f.meta.capture_monotonic_ms ?? -1) >= completedAt);
            const tailId = stepActingResults.at(-1)?.result?.cmd_id;
            const regularFrame = (f: CompleteFrame) =>
              f.meta.tile_budget_tier !== "inspect" &&
              afterDispatch(f) &&
              (!actingReceipt ||
                f.meta.verification_cmd_id === undefined ||
                f.meta.verification_cmd_id === actingReceipt.cmd_id ||
                f.meta.verification_cmd_id === tailId);
            const preSettled =
              settledFrameSeqFromReceipt !== undefined
                ? this.#frameRing.latestComplete(
                    (f) =>
                      f.seq === settledFrameSeqFromReceipt && regularFrame(f),
                  )
                : undefined;
            const effectiveSettleTimeoutMs = stepHadOpen
              ? Math.max(settleTimeoutMs, 1_500)
              : activeSteeringKeys.size > 0 && !stepBatchHalted
                ? Math.min(settleTimeoutMs, 240)
                : settleTimeoutMs;
            // A denied first keystroke has no side effects to settle. Ask
            // for a fresh standard frame now and keep the same target fence.
            const focusOnly = textFocusDenied && stepActingExecuted === 0;
            let postFrame =
              launchFrame ??
              preSettled ??
              (focusOnly && this.#sink.sendInspectRequest && needsFrame
                ? this.#frameRing.latestComplete(regularFrame)
                : await this.#frameRing.waitForFrame(
                    regularFrame,
                    effectiveSettleTimeoutMs,
                    turnAbort.signal,
                  ));
            if (turnAbort.signal.aborted) break;
            if (!postFrame && needsFrame) {
              // Older companions may suppress an unchanged screen. Request a real refresh.
              const requestId = "refresh-" + ++this.#inspectCounter;
              let refreshRequested = false;
              if (
                this.#sink.sendInspectRequest &&
                this.#sink.sendInspectRequest({
                  request_id: requestId,
                  tier: focusOnly ? "standard" : "inspect",
                  capture_monotonic_ms: completedAt,
                }) !== false
              ) {
                refreshRequested = true;
                postFrame = await this.#frameRing.waitForFrame(
                  (f) =>
                    afterDispatch(f) &&
                    (f.meta.request_id === requestId ||
                      (f.meta.request_id === undefined &&
                        (f.meta.verification_cmd_id === undefined ||
                          regularFrame(f)))),
                  1_200,
                  turnAbort.signal,
                );
                if (postFrame?.meta.tile_budget_tier === "inspect")
                  pendingInspectFrame = postFrame;
              }
              if (!postFrame) {
                if (refreshRequested) {
                  timing.refreshFrameOnly = true;
                  turnRefreshFrameOnly = true;
                }
                if (stepHadOpen) {
                  const diag = classifyAppLaunchTimeout({
                    expectedApp: stepOpenRequestedApp,
                    receipt: actingReceipt,
                    liveFrontmostBundleId: this.#composition.frontmostBundleId,
                    liveCapturePid: this.#composition.capturePid,
                  });
                  timing.launchTimeoutClassification = diag;
                  turnLaunchTimeoutClassification = diag;
                }
                incompleteReason = "no_post_action_frame";
                break;
              }
            }
            if (
              stepHadOpen &&
              stepOpenRequestedApp &&
              postFrame &&
              !matchesOpenTarget(
                stepOpenRequestedApp,
                postFrame.meta.frontmost_bundle_id,
              ) &&
              !matchesOpenTarget(
                stepOpenRequestedApp,
                postFrame.meta.frontmost_app,
              ) &&
              !matchesOpenTarget(
                stepOpenRequestedApp,
                postFrame.meta.capture_bundle_id,
              )
            ) {
              timing.launchTimeoutClassification = "target_mismatch";
              turnLaunchTimeoutClassification = "target_mismatch";
            }
            if (scrollConfirmed && postFrame) {
              if (!scrollTarget?.(postFrame.meta)) {
                incompleteReason = "capture_target_changed";
                break;
              }
              if (
                postFrame.meta.screen_unchanged_after_action === true &&
                !actingReceipt?.post_state?.value_changed
              ) {
                incompleteReason = "unverified_result";
                break;
              }
            }
            // A click or Return can be acknowledged before the old page
            // disappears. Use the companion clock for the navigation fence.
            const followedLink =
              linkOnly &&
              turn.activationStatus === "completed" &&
              stepActingResults.some(({ command }) =>
                isControlActivation(command),
              );
            // The clicked document can navigate before the next AX scan.
            // Retire the old overlay only after a successful link receipt
            // and a new screen observation, even on screenshot-only pages.
            if (
              followedLink &&
              needsFrame &&
              !stepBatchHalted &&
              postFrame &&
              completedAt !== undefined &&
              this.#activeTurn === turn
            )
              this.#sink.sendInkClear();
            if (
              (submittedText || followedLink) &&
              needsFrame &&
              !stepBatchHalted &&
              stepAx &&
              frame?.meta &&
              completedAt !== undefined &&
              postFrame &&
              !heldModifiers.size
            ) {
              const updated = await this.#frameRing.waitForTargetChange(
                stepAx,
                {
                  ...frame.meta,
                  seq: lastDispatchSeq,
                  capture_monotonic_ms: completedAt,
                },
                followedLink ? 2200 : 1200,
                turnAbort.signal,
                searchOnly || followedLink ? "new_link" : undefined,
              );
              if (turnAbort.signal.aborted) break;
              if (updated) {
                postFrame =
                  this.#frameRing.latestComplete(
                    (f) =>
                      regularFrame(f) &&
                      f.seq === updated.frame_seq &&
                      f.meta.capture_pid === updated.target_pid &&
                      f.meta.capture_bundle_id === updated.target_bundle_id,
                  ) ?? postFrame;
              }
              feedback.push(
                followedLink
                  ? "The requested link was activated. Check the destination. Do not click again while it loads."
                  : "Text and Return were delivered. Check the new screen. Do not repeat a completed submission or click a control on the departing page. If the page is still loading, wait for it.",
              );
            }
            if (!postFrame && stepBatchHalted) {
              // A planner without a regular video feed can request a fresh crop,
              // but it cannot dispatch another input or claim completion first.
              recoveryInspectOnly = true;
              minAxFrame = lastDispatchSeq + 1;
              feedback.push(
                "Request a fresh crop with inspect before continuing.",
              );
            }
            if (postFrame) {
              const { capture_pid: pid, capture_bundle_id: bundleId } =
                postFrame.meta;
              const postSeq = postFrame.seq;
              // A delayed packet may have a newer sequence but predate the action.
              // Keep the receipt fence when picking the next model observation.
              if (needsFrame)
                lastObservedAction = { seq: postSeq, completedAt };
              // The companion can send duplicate pixels without repeating the AX scan.
              // Use the latest image but accept scans from the first eligible frame.
              minAxFrame =
                launchFrame?.seq ??
                this.#frameRing.earliestComplete(
                  (f) =>
                    regularFrame(f) &&
                    f.seq <= postSeq &&
                    f.meta.capture_pid === pid &&
                    f.meta.capture_bundle_id === bundleId,
                )?.seq ??
                postSeq;
              if (
                (stepAx || linkOnly || launchFrame) &&
                pid !== undefined &&
                !(
                  activeSteeringKeys.size > 0 &&
                  stepUsedSteer &&
                  stepOnlySteerActions
                )
              ) {
                // A short AX scan often lands just after the JPEG. Never carry a
                // pre-action table into the next decision if the scan is slow.
                const axStart = this.#nowMs();
                const latest = await this.#frameRing.waitForAx(
                  (ax) => ax.target_pid === pid && ax.frame_seq >= minAxFrame,
                  launchFrame ||
                    keypadSequence ||
                    browserQuery ||
                    turn.itemEditor
                    ? 300
                    : follow
                      ? 120
                      : 55,
                  turnAbort.signal,
                );
                if (
                  match?.kind === "element" &&
                  stepActingExecuted === 1 &&
                  (continuation || timing.followLimit !== undefined)
                ) {
                  // A browser can draw new pixels before updating its AX tree.
                  // Poll for new evidence only while the cue is still identical.
                  await this.#refreshUnchangedMatch(
                    match,
                    latest,
                    turnAbort.signal,
                  );
                }
                timing.axWaitMs = Math.max(0, this.#nowMs() - axStart);
              }
            }
            timing.settleMs = Math.max(0, this.#nowMs() - waitStart);
            timing.postFrameSeq = postFrame?.seq;
            if (
              completedAt !== undefined &&
              postFrame?.meta.capture_monotonic_ms !== undefined
            ) {
              timing.captureAfterAckMs =
                postFrame.meta.capture_monotonic_ms - completedAt;
            }
            if (
              calculatorEqualsSent &&
              calculation &&
              calculatorInput &&
              actingReceipt &&
              completedAt !== undefined &&
              postFrame &&
              stepAx &&
              !interrupted() &&
              !stepBatchHalted &&
              !turnAbort.signal.aborted
            ) {
              const checkDisplay = () => {
                const current = this.#frameRing.latestComplete();
                if (
                  !current ||
                  current.seq !== this.#composition.frameSeq ||
                  current.seq < postFrame.seq ||
                  !regularFrame(current)
                )
                  return undefined;
                return verifiedCalculation(
                  calculation,
                  current.meta,
                  this.#frameRing.latestAx,
                  stepAx.target_pid,
                );
              };
              const firstCheck = checkDisplay();
              if (!firstCheck) await this.#rescan(turnAbort.signal, false);
              if (turnAbort.signal.aborted || interrupted()) {
                incompleteReason = "stale_context";
                break;
              }
              const checked = checkDisplay();
              if (
                checked === false ||
                (firstCheck === false && checked === undefined)
              ) {
                incompleteReason = "unverified_result";
                break;
              }
              if (checked) {
                // The fresh AX readback verifies the effect. Do not ask a
                // model to narrate or submit a second, already proven input.
                noteUiEffectConfirmed();
                doneSummary = "Done";
                break;
              }
              feedback.push(
                'The calculation has been entered. Check the visible expression and result only. Return bare done if both are correct, otherwise done "unverified". Never enter it again.',
              );
            }
            if (actingReceipt && !turnAbort.signal.aborted) {
              // A wait/release tail can have its own verification id. It
              // fences the next observation but must not stand in for a click.
              const receipt = actingReceipt;
              const tail = postFrame;
              const bound =
                tail &&
                this.#frameRing.latestComplete(
                  (f) =>
                    f.seq > actingDispatchSeq &&
                    f.seq <= tail.seq &&
                    f.frameGen === turn.frameGen &&
                    f.meta.tile_budget_tier !== "inspect" &&
                    f.meta.verification_cmd_id === receipt.cmd_id &&
                    f.meta.display_id === tail.meta.display_id &&
                    f.meta.capture_pid === tail.meta.capture_pid &&
                    f.meta.capture_bundle_id === tail.meta.capture_bundle_id &&
                    (receipt.completed_monotonic_ms === undefined ||
                      (f.meta.capture_monotonic_ms ?? -1) >=
                        receipt.completed_monotonic_ms),
                );
              const evidence =
                tail?.meta.verification_cmd_id !== undefined &&
                tail.meta.verification_cmd_id !== receipt.cmd_id
                  ? tail.meta.screen_unchanged_after_action === true
                    ? bound
                    : undefined
                  : tail;
              const observedAX = this.#frameRing.latestAx;
              const alignedAX =
                evidence &&
                observedAX &&
                observedAX.frame_seq >=
                  (evidence === tail ? minAxFrame : evidence.seq) &&
                tail &&
                observedAX.frame_seq <= tail.seq &&
                this.#frameRing.latestComplete(
                  (f) =>
                    f.seq === observedAX.frame_seq &&
                    (regularFrame(f) ||
                      (evidence !== tail && f.seq === evidence.seq)) &&
                    f.meta.display_id === evidence.meta.display_id &&
                    f.meta.capture_pid === evidence.meta.capture_pid &&
                    f.meta.capture_bundle_id ===
                      evidence.meta.capture_bundle_id,
                )
                  ? evidence.meta.displays.length > 1
                    ? sanitizeAxElements(observedAX, (el) =>
                        isInActiveImage(el, evidence.meta),
                      )
                    : observedAX
                  : undefined;
              timing.screenUnchangedAfterAction = progress.observe(
                frame,
                evidence,
                stepAx,
                alignedAX,
                receipt,
                tail,
              );
              if (
                timing.screenUnchangedAfterAction === false &&
                timing.launchTimeoutClassification === undefined
              ) {
                noteUiEffectConfirmed();
              }
              if (evidence?.meta) {
                lastCarryScope = buildCarryScope(evidence.meta, alignedAX);
              }
              timing.unchangedSteps = progress.unchangedSteps;
              if (progress.unchangedSteps >= 6) {
                incompleteReason = "stagnant_ui_loop";
                this.#logger.warn("skydive.planner.stagnant_ui_loop", {
                  step,
                  unchangedSteps: progress.unchangedSteps,
                });
                break;
              }
              if (progress.requiresAlternative) {
                timing.alternativeRequired = true;
                feedback.push(CHANGE_MODALITY);
                forceKeyframeNext = true;
                follow = undefined;
              }
            }
            if (postFrame && postFrame.jpeg.byteLength > 256) {
              // Retain the existing A-B oscillation guard. Novel JPEGs
              // alone never prove semantic progress.
              const postHash = createHash("sha256")
                .update(postFrame.jpeg)
                .digest("hex");
              lastPostFrameWasNovel = !recentFrameHashes.includes(postHash);
              recentFrameHashes.push(postHash);
              if (recentFrameHashes.length > 8) recentFrameHashes.shift();
            }
          }

          // An AX number may refer to a different choice on the next frame.
          // Exclude pure `wait`-only turns so live-motion watching is never flagged as stuck,
          // while preserving `wait <ms>` inside composite `hold`/`release` movement sequences.
          const isPureWaitTurn =
            stepActionLines.length > 0 &&
            stepActionLines.every((line) => /^wait\b/i.test(line.trim()));
          const isContinuousSteerTurn =
            stepUsedSteer &&
            stepOnlySteerActions &&
            activeSteeringKeys.size > 0 &&
            lastPostFrameWasNovel;
          const signature = continuation
            ? JSON.stringify(["follow", continuation.name])
            : isPureWaitTurn || isContinuousSteerTurn
              ? ""
              : stepActionLines.join(" | ");
          if (signature.length > 0) {
            recentActionSignatures.push(signature);
            if (recentActionSignatures.length > 8) {
              recentActionSignatures.shift();
            }
            if (cycleCooldownTurns > 0) {
              cycleCooldownTurns -= 1;
            } else {
              const cycleLen = detectActionCycle(recentActionSignatures);
              // When a multi-step cycle (k >= 2, e.g. 2048 left/down or game dodging)
              // produces brand-new unseen frames, the task is making real forward
              // progress and must not be aborted as a stuck oscillation.
              if (
                progress.unchangedSteps ||
                progress.requiresAlternative ||
                ((lastPostFrameWasNovel ||
                  progress.lastObservationVerifiedRepeat) &&
                  cycleLen > 0)
              ) {
                cycleHits = 0;
              } else if (cycleLen > 0) {
                cycleHits += 1;
                const cycleDesc = recentActionSignatures
                  .slice(-cycleLen)
                  .join(" -> ");
                feedback.push(
                  `Cycle detected (k=${cycleLen}): ${cycleDesc}. Abandon this repeating sequence and try a different element, coordinate, or shortcut.`,
                );
                if (cycleHits >= 2) {
                  incompleteReason = "stuck_loop";
                  this.#logger.warn("skydive.planner.stuck_loop_guard", {
                    step,
                    cycleLen,
                    cycleHits,
                  });
                  break;
                }
                // Wait a full cycle period before counting hit #2 so a single
                // next turn (`A` after `A,B,A,B`) cannot double-count via sliding.
                if (cycleLen >= 2) {
                  cycleCooldownTurns = cycleLen - 1;
                }
              } else {
                cycleHits = 0;
              }
            }
          }
        }
      }

      if (turn.cancelledReason) return failedCancellation();

      const hadDone = doneSummary !== undefined;
      if (!hadDone && needsVerification)
        incompleteReason ??= "unverified_result";
      if (incompleteReason) {
        if (this.#activeTurn === turn) {
          // These two terminal pauses release the editor for a new request.
          // Other pauses retain the current turn and its Stop control.
          if (
            incompleteReason === "stagnant_ui_loop" ||
            incompleteReason === "action_mode_required"
          )
            this.#sink.sendLabelUpdated(
              "paused",
              incompleteReason === "action_mode_required"
                ? "Repeated click blocked. Suggest a different action."
                : "No progress. Take over or give new instructions.",
              incompleteReason,
            );
          else if (
            incompleteReason === "unverified_result" &&
            singleDrag &&
            chess
          )
            this.#sink.sendLabelUpdated(
              "error",
              "Move unconfirmed. Check the board.",
            );
          else if (
            incompleteReason === "unverified_result" &&
            linkOnly &&
            turn.activationStatus === "completed"
          )
            this.#sink.sendLabelUpdated(
              "error",
              "Link clicked. Check the destination or sign-in status before continuing.",
            );
          else if (incompleteReason === "stale_context")
            this.#sink.sendLabelUpdated(
              "error",
              "The screen or window changed. Check the target and try again.",
            );
          else if (
            incompleteReason === "effect_unknown" ||
            incompleteReason === "app_launch_unconfirmed" ||
            incompleteReason === "unverified_result" ||
            incompleteReason === "command_result_timeout"
          )
            this.#sink.sendLabelUpdated(
              "error",
              "Action not confirmed. Check the screen before continuing.",
            );
          else
            this.#sink.sendLabelUpdated(
              "error",
              "Task incomplete",
              incompleteReason,
            );
        }
        return {
          turnId,
          ok: false,
          error: incompleteReason,
          errorCode: incompleteReason,
          telemetry: buildTelemetry(),
          records,
          parseErrors,
        };
      }
      if (this.#activeTurn === turn) {
        const summary = doneSummary?.trim();
        if (
          !turnHasConversationalReply &&
          summary &&
          summary !== "Done" &&
          (hadActingCommand
            ? requestsConversationalAnswer(params.userText, searchOnly)
            : !hadAnnotationCommand)
        )
          this.#sink.sendSay(
            summary,
            !hadActingCommand && params.fromSpeech === true,
          );
        if (hadDone || turnHasConversationalReply)
          this.#sink.sendLabelUpdated("done", "Done");
        else this.#sink.sendLabelUpdated("idle", "Ready");
      }
      return {
        turnId,
        ok: true,
        doneSummary,
        telemetry: buildTelemetry(),
        records,
        parseErrors,
      };
    } catch (error) {
      if (turn.cancelledReason) return failedCancellation();
      if (this.#activeTurn === turn) {
        this.cancelActiveTurn("planner_error");
      }
      const message = error instanceof Error ? error.message : String(error);
      this.#sink.sendLabelUpdated("error", "Planner error", message);
      return {
        turnId,
        ok: false,
        error: message,
        telemetry: buildTelemetry(),
        records,
        parseErrors,
      };
    } finally {
      if (
        carryAcrossTurns &&
        params.memoryTaskId !== undefined &&
        !turnSawTakeover &&
        this.#takeoverEpoch === initialTakeoverEpoch &&
        turn.cancelledReason !== "user_takeover" &&
        turn.cancelledReason !== "user_barge_in" &&
        turn.cancelledReason !== "user_stop" &&
        turn.cancelledReason !== "stale_display_frame" &&
        turn.cancelledReason !== "app_switch" &&
        turn.cancelledReason !== "capture_target_changed" &&
        lastCarryScope &&
        (progress.unchangedSteps > 0 ||
          progress.requiresAlternative ||
          progress.clickCount > 0)
      ) {
        taskContext.saveCarriedProgress(progress.snapshot(), lastCarryScope);
      } else {
        taskContext.clearCarriedProgress();
      }
      this.#releaseHeldInputs(turn);
      this.#invalidateActiveLaneBRuns();
      model.release?.(turnAbort.signal);
      turnTimeout.clear();
      if (this.#activeTurn === turn) {
        this.#activeTurn = undefined;
      }
      if (!this.#activeTurn && this.#idleResolvers.length > 0) {
        const waiters = this.#idleResolvers.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  #releaseHeldInputs(turn: ActiveTurnState): void {
    // The streaming provider may still be unwinding after a task is replaced.
    // Queue this release before its successor and consume ownership only once.
    const held = turn.held;
    if (!held) return;
    turn.held = undefined;
    this.#requestInputRelease(held);
  }

  #requestInputRelease(held: HeldInputOwner): void {
    const cmdId = "cmd-" + ++this.#cmdCounter;
    const payload: ComputerCommandsData = {
      cmd_id: cmdId,
      mode: held.mode,
      frame_seq: this.#composition.frameSeq,
      // Keep the sequence and generation from one observation. The old
      // owner's mode and bundle do not follow a display or app switch.
      frame_gen: this.#composition.frameGen,
      target_bundle_id: held.targetBundleId,
      batch_seq: ++this.#batchSeq,
      cmds: [{ line: "release all", verb: "release", args: ["all"] }],
    };
    if (!held.awaitCommandResults) {
      // Legacy transports only report send failures. Do not invent a native
      // receipt, but keep an explicit rejection as a barrier for the next turn.
      const failure = this.#trySend(payload, false);
      this.#pendingRelease = failure
        ? { owner: held, cmdId, receipt: Promise.resolve(failure) }
        : undefined;
      return;
    }
    void this.#sendWithReceipt(payload, 0, undefined, false, held);
  }

  #waitForRelease(
    pending: PendingInputRelease,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    const settled = (pending.settled ??= pending.receipt.then((result) => {
      if (this.#pendingRelease !== pending) return false;
      const released =
        commandSucceeded(result) &&
        (result.code === undefined || result.code === "ok") &&
        !result.error &&
        !result.held_modifiers?.length;
      if (released) this.#pendingRelease = undefined;
      else pending.retry = true;
      return released;
    }));
    return new Promise((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      void settled.then((released) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) return;
        resolve(released);
      });
    });
  }

  #enqueueParsedCommand(
    turn: ActiveTurnState,
    command: ParsedCommand,
    params: {
      readonly mode: SkydiveMode;
      readonly provenance?: SkydiveActionProvenance;
      readonly coordinateSpace: ResolvedCoordinateSpace;
      readonly observation: StepObservation;
      readonly binding?: FollowMatch;
      readonly readLabelsAfter?: boolean;
      readonly targetBundleId?: string;
      readonly awaitCommandResults: boolean;
      readonly inputCaptureMonotonicMs?: number;
      readonly inputCaptureNtpMs?: number;
      readonly useElapsedCreditForWait?: boolean;
      readonly midTurnSteerActive?: boolean;
      readonly getMinAcceptedObservationSeq?: () => number;
      readonly proposalBatchEpochKey?: string;
      readonly proposalOwnerId?: string;
    },
    records: ExecutedCommandRecord[],
    callbacks: {
      readonly heldModifiers: ReadonlySet<string>;
      readonly presses: Map<number, PressReceipt>;
      readonly isStepHalted: () => boolean;
      readonly onDispatch: () => void;
      readonly onResultTimeout: () => void;
      readonly onHoldDispatched?: (keys: readonly string[]) => void;
      readonly onCommandBlocked: (verdict: SafetyVerdict) => void;
      readonly onCommandExecuted: (
        result: ComputerCommandResultsData | undefined,
      ) => void;
    },
  ): Promise<boolean> {
    this.#cmdCounter += 1;
    this.#actionCounter += 1;
    const cmdId = `cmd-${this.#cmdCounter}`;
    const actionId = `act-${turn.turnId}-${cmdId}-${this.#actionCounter}`;
    const turnFrameGen = turn.frameGen;
    const { composition, ax } = params.observation;
    const observedTable = params.observation.mailSource ?? ax;
    const indexedTarget =
      command.elementIndex === undefined
        ? undefined
        : ax?.elements.find((el) => el.n === command.elementIndex);
    const mouseDown =
      command.verb === "hold" && command.keys?.[0]?.startsWith("mouse:");
    let heldPoint: ComputerCommandItem["target"];
    let click: { readonly x: number; readonly y: number } | undefined;
    if (
      command.verb === "click" ||
      command.verb === "drag" ||
      command.verb === "double" ||
      command.verb === "press"
    ) {
      if (command.targetPoint) {
        click = composition.toGlobalPoint(
          ...command.targetPoint,
          params.coordinateSpace,
        );
      } else if (indexedTarget && !isPressTarget(indexedTarget)) {
        // A numbered static child can also fall back to a native center click.
        const [x, y, w, h] = indexedTarget.bounds;
        if (w > 0 && h > 0) click = { x: x + w / 2, y: y + h / 2 };
      }
    }
    const activatesDefault =
      command.verb === "press" &&
      command.keys?.length === 1 &&
      /^(return|enter)$/i.test(command.keys[0] ?? "");
    const isDefault = (el: AxElementEntry) =>
      el.is_default && el.enabled !== false;
    const bundle =
      params.targetBundleId ??
      ax?.target_bundle_id ??
      composition.frontmostBundleId;
    const mailDelete = isMailDeletion(command, bundle);
    const editor = (table?: AxElementsData) => {
      const focused = table?.elements.filter((el) => el.is_focused_editable);
      return focused?.length === 1 ? focused[0] : undefined;
    };
    let observedTargetElement =
      click && ax
        ? this.#frameRing.findAxElementAtPoint(click.x, click.y, ax)
        : activatesDefault
          ? ax?.elements.find(isDefault)
          : mailDelete
            ? editor(ax)
            : indexedTarget;
    const drop =
      command.verb === "drag" && command.endPoint
        ? composition.toGlobalPoint(...command.endPoint, params.coordinateSpace)
        : undefined;
    const observedDrop =
      drop && ax
        ? this.#frameRing.findAxElementAtPoint(drop.x, drop.y, ax)
        : undefined;
    let requireLive = false;
    let assessedTable: AxElementsData | undefined;
    const mailInput =
      (params.mode === "drive" || params.mode === "background") &&
      isMailBundle(bundle) &&
      command.category === "acting";
    // Text, paste and ordinary keystrokes need the same mail focus even
    // when they do not activate a control. Always let a held key unwind.
    const mailKeyboard =
      mailInput &&
      (command.verb === "type" ||
        command.verb === "set_value" ||
        command.verb === "focus" ||
        command.verb === "menu" ||
        ((command.verb === "press" || command.verb === "hold") &&
          !mouseDown &&
          !!command.keys?.length));
    let mailChanged = false;
    const mailControl =
      params.mode === "drive" &&
      isMailBundle(bundle) &&
      indexedTarget &&
      !click &&
      ((command.verb === "select" && indexedTarget.is_selectable_row) ||
        (command.verb === "press" &&
          ["AXButton", "AXLink"].includes(indexedTarget.role)))
        ? indexedTarget
        : undefined;
    const currentFrame = () => {
      const frame = this.#frameRing.latestComplete();
      return !!bundle &&
        !!composition.capturePid &&
        frame &&
        frame.seq >= composition.frameSeq &&
        frame.frameGen === turnFrameGen &&
        frame.meta.capture_pid === composition.capturePid &&
        (!frame.meta.capture_bundle_id ||
          frame.meta.capture_bundle_id === bundle) &&
        this.#composition.frameSeq === frame.seq &&
        this.#composition.capturePid === composition.capturePid &&
        this.#composition.frameGen === turnFrameGen &&
        (params.mode !== "drive" ||
          this.#composition.frontmostBundleId === bundle)
        ? frame
        : undefined;
    };
    const currentTable = () => {
      const current = this.#frameRing.latestAx;
      if (
        !current ||
        (bundle && current.target_bundle_id !== bundle) ||
        (composition.capturePid !== undefined &&
          current.target_pid !== composition.capturePid)
      )
        return;
      if (requireLive) {
        const frame = currentFrame();
        if (
          !frame ||
          !current.table_id ||
          current.truncated ||
          ((mailDelete ||
            (command.verb === "select" && isMailBundle(bundle))) &&
            !current.chain_id?.trim()) ||
          (ax && ax.chain_id !== current.chain_id) ||
          current.frame_seq !== frame.seq
        )
          return;
        // The image can advance while the model is reading. Retain only
        // the original native handle and require an unchanged control and
        // window in the latest complete scan. Never transfer a key or point.
        if (
          mailControl &&
          observedTable &&
          observedTable !== current &&
          observedTable.frame_seq === composition.frameSeq &&
          sameMailSnapshot(observedTable, current) &&
          sameNamedTarget(observedTable, current, mailControl)
        )
          return current;
        if (
          frame.seq !== composition.frameSeq ||
          (observedTable &&
            observedTable !== current &&
            controlSurface(observedTable, !!observedTable.chain_id) !==
              controlSurface(current, !!observedTable.chain_id)) ||
          ((command.elementIndex !== undefined || mailDelete) &&
            current.table_id !== ax?.table_id) ||
          (indexedTarget && !current.elements.includes(indexedTarget)) ||
          (mailDelete && editor(current) !== observedTargetElement)
        )
          return;
      }
      return current;
    };
    const liveTarget = (point: typeof click) => {
      const current = currentTable();
      if (!current) return;
      if (mailDelete) return editor(current);
      if (activatesDefault) return current.elements.find(isDefault);
      return point
        ? this.#frameRing.findAxElementAtPoint(point.x, point.y, current)
        : indexedTarget;
    };
    let assessedClickTarget: AxElementEntry | undefined;
    let assessedDrop: AxElementEntry | undefined;
    let plannedStartPatch: TargetLumaPatch | undefined;
    let plannedDropPatch: TargetLumaPatch | undefined;
    let sampledPlanPatches = false;
    const capturePlannedPatches = () => {
      if (
        !this.#enforceTargetSwapPreDownGuard ||
        !this.#sampleTargetLumaPatch ||
        sampledPlanPatches
      ) {
        return;
      }
      if (!click && !drop) return;
      sampledPlanPatches = true;
      const planMeta = params.observation.frameMeta;
      if (click) {
        plannedStartPatch = this.#sampleTargetLumaPatch({
          phase: "plan",
          frameSeq: composition.frameSeq,
          point: click,
          endpoint: "start",
          command,
          frameMeta: planMeta,
          ax: observedTable,
        });
      }
      if (drop) {
        plannedDropPatch = this.#sampleTargetLumaPatch({
          phase: "plan",
          frameSeq: composition.frameSeq,
          point: drop,
          endpoint: "end",
          command,
          frameMeta: planMeta,
          ax: observedTable,
        });
      }
    };
    capturePlannedPatches();
    const sampleLivePatchesOk = (phase: TargetPatchSamplePhase): boolean => {
      if (
        !this.#enforceTargetSwapPreDownGuard ||
        !this.#sampleTargetLumaPatch
      ) {
        return true;
      }
      const liveFrame = this.#frameRing.latestComplete();
      const liveSeq = liveFrame?.seq ?? this.#composition.frameSeq;
      const liveMeta = liveFrame?.meta;
      const liveAxNow = this.#frameRing.latestAx;
      if (click) {
        const liveStart = this.#sampleTargetLumaPatch({
          phase,
          frameSeq: liveSeq,
          point: click,
          endpoint: "start",
          command,
          frameMeta: liveMeta,
          ax: liveAxNow,
        });
        if (
          !verifyTargetLumaPatch(
            plannedStartPatch,
            liveStart,
            this.#targetPatchVerifyOptions,
          ).ok
        ) {
          return false;
        }
      }
      if (drop) {
        const liveEnd = this.#sampleTargetLumaPatch({
          phase,
          frameSeq: liveSeq,
          point: drop,
          endpoint: "end",
          command,
          frameMeta: liveMeta,
          ax: liveAxNow,
        });
        if (
          !verifyTargetLumaPatch(
            plannedDropPatch,
            liveEnd,
            this.#targetPatchVerifyOptions,
          ).ok
        ) {
          return false;
        }
      }
      return true;
    };
    const hasLiveTargetOrWindowSwap = (strictBinding: boolean): boolean => {
      const liveAxNow = this.#frameRing.latestAx;
      const strict = requireLive || strictBinding;
      const checkReplaced = (
        live: AxElementEntry | undefined,
        observed: AxElementEntry | undefined,
        assessed: AxElementEntry | undefined,
      ) =>
        (isPressTarget(live) && !assessed) ||
        [observed, assessed].some(
          (prior) =>
            prior &&
            (isPressTarget(prior) || isPressTarget(live)) &&
            (prior.role !== live?.role ||
              prior.name !== live.name ||
              (strict &&
                ((ax?.chain_id && prior.n !== live.n) ||
                  prior.ax_identifier !== live.ax_identifier ||
                  prior.is_default !== live.is_default ||
                  prior.in_dialog !== live.in_dialog ||
                  prior.bounds.some((v, i) => live.bounds[i] !== v))) ||
              live.enabled === false),
        );
      if (
        checkReplaced(
          liveTarget(click),
          observedTargetElement,
          assessedClickTarget,
        ) ||
        (drop && checkReplaced(liveTarget(drop), observedDrop, assessedDrop))
      ) {
        return true;
      }
      if (
        strict &&
        this.#enforceTargetSwapPreDownGuard &&
        observedTable &&
        (!liveAxNow ||
          liveAxNow.target_pid !== observedTable.target_pid ||
          liveAxNow.target_bundle_id !== observedTable.target_bundle_id ||
          (this.#sampleTargetLumaPatch &&
            controlSurface(observedTable, !!observedTable.chain_id) !==
              controlSurface(liveAxNow, !!observedTable.chain_id)))
      ) {
        return true;
      }
      if (
        strict &&
        this.#enforceTargetSwapPreDownGuard &&
        this.#sampleTargetLumaPatch &&
        currentFrame()?.seq !== composition.frameSeq
      ) {
        return true;
      }
      return false;
    };
    const checkId = randomUUID();
    let binding: GuardianBinding | undefined;
    const skipStale = (verdict: SafetyVerdict) => {
      const skippedResult: ComputerCommandResultsData = {
        cmd_id: cmdId,
        ok: false,
        status: "skipped",
        code: "stale_context",
        error: "stale_context",
      };
      records.push({
        cmdId,
        command,
        verdict,
        executed: false,
        commandResult: skippedResult,
      });
      if (binding) this.cancelActiveTurn("stale_context");
      callbacks.onCommandExecuted(skippedResult);
    };
    const buildItem = (): ComputerCommandItem => {
      const item = this.#buildCommandItem(
        params.observation,
        command,
        params.coordinateSpace,
        params.binding?.kind === "element" ? params.binding.source : undefined,
      );
      if (mouseDown && heldPoint) return { ...item, target: heldPoint };
      if (
        ax &&
        (command.verb === "type" ||
          (command.verb === "press" &&
            /^(?:return|enter)$/i.test(command.keys?.join("+") ?? "")))
      ) {
        const editor =
          turn.itemEditor?.focusedEditor(params.observation) ??
          turn.fieldEntry?.addressEditor(params.observation);
        if (editor)
          return {
            ...item,
            input_focus: { table_id: ax.table_id, index: editor.n },
          };
      }
      return params.readLabelsAfter
        ? { ...item, read_labels_after: true }
        : item;
    };

    return this.#queue.enqueue({
      proposalBatchEpochKey: params.proposalBatchEpochKey,
      proposalOwnerId: params.proposalOwnerId,
      isCancelled: callbacks.isStepHalted,
      cmdId,
      command,
      onSafetyStarted: (id) => {
        this.#sink.sendSafetyStarted(id, checkId);
      },
      assess: async (signal) => {
        // FIFO assessment runs after the previous move's receipt. Never use a
        // planned position, the frame's cursor, or a target from another turn.
        if (mouseDown) {
          const placement = turn.pointerPlacement;
          heldPoint =
            placement &&
            placement.frameGen === turnFrameGen &&
            placement.pid === composition.capturePid
              ? placement.target
              : undefined;
          click = heldPoint;
        } else if (
          command.verb === "move" &&
          command.targetPoint &&
          [...callbacks.heldModifiers].some((key) => key.startsWith("mouse:"))
        ) {
          click = composition.toGlobalPoint(
            ...command.targetPoint,
            params.coordinateSpace,
          );
        }
        if ((mouseDown || command.verb === "move") && click && ax)
          observedTargetElement = this.#frameRing.findAxElementAtPoint(
            click.x,
            click.y,
            ax,
          );
        const held = [...callbacks.heldModifiers];
        requireLive =
          (params.mode === "drive" || params.mode === "background") &&
          requiresCurrentTarget(command, bundle, turn.userText, held);
        const targetIsSecureElement =
          command.elementIndex !== undefined &&
          ax !== undefined &&
          getStrippedSecureIndices(ax).has(command.elementIndex);
        const context = (): SafetyContext => {
          assessedTable = this.#frameRing.latestAx;
          // Never let the assessment or its optional rescan silently
          // substitute a different draft for the one the model observed.
          if (mailInput && observedTable !== assessedTable) {
            mailChanged ||= !observedTable
              ? mailKeyboard
              : !assessedTable ||
                assessedTable.target_pid !== observedTable.target_pid ||
                assessedTable.target_bundle_id !==
                  observedTable.target_bundle_id ||
                assessedTable.chain_id !== observedTable.chain_id ||
                assessedTable.truncated ||
                ((mailKeyboard || observedTable.elements.length > 0) &&
                  !sameMailSnapshot(observedTable, assessedTable));
          }
          assessedClickTarget = liveTarget(click);
          assessedDrop = drop ? liveTarget(drop) : undefined;
          return {
            mode: params.mode,
            actionId,
            provenance: params.provenance,
            frontmostBundleId: this.#composition.frontmostBundleId,
            frontmostApp: this.#composition.frontmostApp,
            targetBundleId: params.targetBundleId ?? ax?.target_bundle_id,
            secureInput: this.#composition.secureInput,
            targetIsSecureElement,
            targetElement: assessedClickTarget,
            observedTargetElement,
            targetPoint: click,
            dragDestination: drop
              ? {
                  targetPoint: drop,
                  targetElement: assessedDrop,
                  observedTargetElement: observedDrop,
                }
              : undefined,
            userRequest: turn.userText,
            activationOnly: !!turn.activation,
            singleClick:
              turn.activation === "single"
                ? turn.activationStatus
                  ? "completed"
                  : "ready"
                : undefined,
            hoverWithoutFocus: turn.hoverWithoutFocus,
            fieldIssue:
              turn.activation === "single"
                ? singleClickIssue(
                    turn.userText,
                    command,
                    params.observation,
                    params.coordinateSpace,
                  )
                : turn.itemEditor && turn.launch?.ready
                  ? turn.itemEditor.issue(
                      command,
                      params.observation,
                      params.coordinateSpace,
                      held,
                    )
                  : turn.fieldEntry?.issue(
                      command,
                      params.observation,
                      params.coordinateSpace,
                      held,
                    ),
            visualLabels: params.observation.visualLabels,
            heldModifiers: held,
          };
        };
        let ctx = context();
        // Only a read can precede this decision. Never refresh an approval
        // or rebind a model-selected number to a different control table.
        if (
          requireLive &&
          !mailChanged &&
          !params.observation.mailRescanned &&
          params.mode === "drive" &&
          !signal.aborted &&
          !ctx.secureInput &&
          !targetIsSecureElement &&
          !isProtectedBundleId(bundle) &&
          !hasVerifiedTarget(command, ctx) &&
          (mailControl
            ? !!currentFrame()
            : currentFrame()?.seq === composition.frameSeq)
        ) {
          await this.#rescan(signal);
          ctx = context();
        }
        capturePlannedPatches();
        const verdict = await this.#safetyGate.assess(command, ctx, signal);
        if (
          this.#unrestrictedExecution &&
          (verdict.outcome === "confirm" || verdict.outcome === "would_confirm")
        ) {
          return {
            ...verdict,
            outcome: "allow",
            reason: `unrestricted_execution:${verdict.reason}`,
          };
        }
        return verdict;
      },
      onSafetyFinished: (id, verdict) => {
        if (verdict.outcome !== "confirm") {
          this.#sink.sendSafetyFinished(
            id,
            verdict,
            checkId,
            verdict.outcome === "block"
              ? "blocked"
              : verdict.outcome === "would_confirm"
                ? "unavailable"
                : "allowed",
          );
        }
        if (verdict.outcome === "block") {
          records.push({
            cmdId: id,
            command,
            verdict,
            executed: false,
          });
          callbacks.onCommandBlocked(verdict);
        }
      },
      onRejected: (verdict, reason) => {
        if (reason === "stale_context" && !binding) return skipStale(verdict);
        if (turn === this.#activeTurn)
          this.cancelActiveTurn(reason ?? "confirm_denied");
        records.push({
          cmdId,
          command,
          verdict,
          executed: false,
        });
      },
      requestConfirm: async (id, cmd, verdict, signal) => {
        if (
          this.#enforceTargetSwapPreDownGuard &&
          (hasLiveTargetOrWindowSwap(true) ||
            !sampleLivePatchesOk("before_confirm"))
        ) {
          this.#sink.sendSafetyFinished(id, verdict, checkId, "cancelled");
          return { approved: false, cancelReason: "stale_context" };
        }
        if (
          mailInput &&
          (mailChanged ||
            assessedTable !== this.#frameRing.latestAx ||
            (assessedTable &&
              assessedTable.frame_seq !== composition.frameSeq) ||
            currentFrame()?.seq !== composition.frameSeq)
        ) {
          this.#sink.sendSafetyFinished(id, verdict, checkId, "cancelled");
          return { approved: false, cancelReason: "stale_context" };
        }
        const currentCaps = this.#getCompanionCapabilities?.();
        const item = buildItem();
        if (
          !currentCaps?.has("safety_guardian_v1") ||
          ((item.target ||
            command.verb === "drag" ||
            command.verb === "click") &&
            !currentCaps.has("guardian_patch_v1"))
        ) {
          this.#sink.sendSafetyFinished(id, verdict, checkId, "unavailable");
          return { approved: false, cancelReason: "guardian_unavailable" };
        }
        binding = {
          check_id: checkId,
          command: item,
          mode: params.mode,
          frame_seq: composition.frameSeq,
          frame_gen: turnFrameGen,
          input_capture_pid: composition.capturePid,
          target_bundle_id: params.targetBundleId,
        };
        this.#confirmCounter += 1;
        const confirmId = `cfm-${this.#confirmCounter}`;
        const sessionId = this.#getSessionId?.();
        // Pin strict token-binding policy onto `PendingConfirm` at creation time
        // so capability mutation after `confirm.request` can never downgrade it.
        const requiresStrictBinding = Boolean(
          sessionId !== undefined ||
          currentCaps?.has("auth.fd_token") ||
          currentCaps?.has("confirm_bound"),
        );
        const ttlMs = CONFIRM_COUNTDOWN_SECONDS * 1_000;
        const expiresAtMs = Date.now() + ttlMs;
        const expiresAtMonoMs = this.#nowMs() + ttlMs;
        turn.timeout.pause();
        this.#sink.sendLabelUpdated("waiting", "Confirmation required");
        const request: ConfirmTokenBinding = {
          ...binding,
          sessionId,
          turnId: turn.turnId,
          actionId,
          expiresAtMs,
        };
        const outcome = await new Promise<ConfirmPromptOutcome>((resolve) => {
          const onAbort = (): void => {
            pending.resolve({
              approved: false,
              cancelReason: turn.cancelledReason ?? "aborted",
            });
          };
          const pending: PendingConfirm = {
            confirmId,
            cmdId: id,
            checkId,
            sessionId,
            turnId: turn.turnId,
            actionId,
            requiresStrictBinding,
            expiresAtMs,
            expiresAtMonoMs,
            timer: undefined,
            resolve: (result) => {
              if (this.#pendingConfirm === pending)
                this.#pendingConfirm = undefined;
              if (pending.timer) clearTimeout(pending.timer);
              this.#rememberConsumedConfirmTokens(confirmId, actionId);
              signal.removeEventListener("abort", onAbort);
              if (this.#activeTurn === turn && !turn.cancelledReason)
                turn.timeout.resume();
              resolve(result);
            },
          };
          if (signal.aborted) return onAbort();
          this.#pendingConfirm = pending;
          signal.addEventListener("abort", onAbort, { once: true });
          pending.timer = setTimeout(
            () =>
              pending.resolve({
                approved: false,
                cancelReason: "confirm_expired",
              }),
            ttlMs,
          );
          pending.timer.unref();
          // Do not put text being typed into the visible/voice confirmation.
          const action = /^high_risk_(?:ui_element|menu_item):(.+)$/u.exec(
            verdict.reason,
          )?.[1];
          const summary =
            cmd.verb === "type" || cmd.verb === "set_value"
              ? "Enter sensitive text"
              : action
                ? "Allow " + action + "?"
                : cmd.line.slice(0, 120);
          try {
            this.#sink.sendConfirmRequest(
              confirmId,
              id,
              summary,
              CONFIRM_COUNTDOWN_SECONDS,
              request,
            );
          } catch {
            pending.resolve({
              approved: false,
              cancelReason: "guardian_unavailable",
            });
          }
        });
        this.#sink.sendSafetyFinished(
          id,
          verdict,
          checkId,
          outcome.approved ? "allowed" : "cancelled",
        );
        return outcome;
      },
      execute: async (verdict) => {
        // Another command from this very plan may have moved the control.
        // Never transfer the old element number to its new position.
        const button =
          !params.binding &&
          params.mode !== "dry-run" &&
          (isControlActivation(command) || activatesDefault)
            ? isPressTarget(observedTargetElement)
              ? observedTargetElement
              : indexedTarget
            : undefined;
        const prior =
          button && isPressTarget(button)
            ? callbacks.presses.get(button.n)
            : undefined;
        if (
          prior &&
          (!isPostPressFrame(this.#frameRing.latestComplete(), prior) ||
            this.#frameRing.latestAx === ax ||
            !this.#hasCurrentScan())
        )
          await this.#rescan(turn.abort.signal, false);
        if (
          (params.binding?.kind === "element" ||
            params.observation.canvasOwner !== undefined) &&
          !this.#hasCurrentScan() &&
          !turn.abort.signal.aborted
        ) {
          for (let n = 0; n < 2 && !this.#hasCurrentScan(); n++) {
            await this.#rescan(turn.abort.signal);
          }
        }
        if (
          turn.cancelledReason ||
          turn.abort.signal.aborted ||
          callbacks.isStepHalted()
        ) {
          return;
        }
        const fenceResult = this.#fence.check(
          turn.screenFreeReply && REPLY_VERBS.has(command.verb)
            ? turn.frameGen
            : turnFrameGen,
        );
        if (!fenceResult.ok) {
          records.push({
            cmdId,
            command,
            verdict,
            executed: false,
          });
          if (
            this.#replanOnMidTurnDisplaySwitch &&
            !this.#pendingConfirm &&
            !turn.held &&
            !turn.readScreen
          ) {
            turn.frameGen = fenceResult.currentFrameGen;
            turn.haltStepOnDisplayTransition?.();
            return;
          }
          this.cancelActiveTurn("stale_display_frame");
          return;
        }

        // Observation-timestamp freshness guard (pre-dispatch stale_context rejection).
        if (
          command.category === "acting" ||
          command.elementIndex !== undefined
        ) {
          const isStaleMono =
            this.#lastInterruptMonotonicMs > 0 &&
            (params.inputCaptureMonotonicMs ?? -1) <=
              this.#lastInterruptMonotonicMs;
          const appChanged =
            params.mode === "drive" &&
            composition.frontmostBundleId &&
            this.#composition.frontmostBundleId &&
            composition.frontmostBundleId !==
              this.#composition.frontmostBundleId;
          const processChanged =
            composition.capturePid !== undefined &&
            this.#composition.capturePid !== undefined &&
            composition.capturePid !== this.#composition.capturePid;
          const unknownElement =
            command.elementIndex !== undefined &&
            !ax?.elements.some((el) => el.n === command.elementIndex);
          // A control may be replaced without moving while inference or
          // confirmation is in flight. A coordinate is not an identity.
          const strictApprovedGuard =
            this.#enforceTargetSwapPreDownGuard && !!binding;
          const wasReplaced = (
            live: AxElementEntry | undefined,
            observed: AxElementEntry | undefined,
            assessed: AxElementEntry | undefined,
          ) =>
            (isPressTarget(live) && !assessed) ||
            [observed, assessed].some(
              (prior) =>
                prior &&
                (isPressTarget(prior) || isPressTarget(live)) &&
                (prior.role !== live?.role ||
                  prior.name !== live.name ||
                  ((requireLive || strictApprovedGuard) &&
                    ((ax?.chain_id && prior.n !== live.n) ||
                      prior.ax_identifier !== live.ax_identifier ||
                      prior.is_default !== live.is_default ||
                      prior.in_dialog !== live.in_dialog ||
                      prior.bounds.some((v, i) => live.bounds[i] !== v))) ||
                  live.enabled === false),
            );
          const replaced =
            wasReplaced(
              liveTarget(click),
              observedTargetElement,
              assessedClickTarget,
            ) ||
            (drop && wasReplaced(liveTarget(drop), observedDrop, assessedDrop));
          const swappedWindowOrPatch =
            this.#enforceTargetSwapPreDownGuard &&
            (hasLiveTargetOrWindowSwap(!!binding) ||
              !sampleLivePatchesOk("after_approve"));
          const expectedOwner = params.observation.canvasOwner;
          const liveFrame = this.#frameRing.latestComplete();
          const liveAx = this.#frameRing.latestAx;
          const repeatChanged =
            prior &&
            (!ax ||
              !button ||
              !isPostPressFrame(liveFrame, prior) ||
              !liveAx ||
              !this.#hasCurrentScan() ||
              !lowRiskPress(verdict) ||
              button.role !== "AXButton" ||
              !sameNamedTarget(ax, liveAx, button));
          const changedCanvas =
            expectedOwner !== undefined &&
            (expectedOwner === "mid_turn_steer"
              ? !liveFrame ||
                liveFrame.seq !== composition.frameSeq ||
                Boolean(
                  ax &&
                    (!liveAx ||
                      liveAx.frame_seq !== liveFrame.seq ||
                      liveAx.target_pid !== ax.target_pid ||
                      liveAx.target_bundle_id !== ax.target_bundle_id ||
                      (ax.chain_id &&
                        liveAx.chain_id &&
                        liveAx.chain_id !== ax.chain_id)),
                )
              : !liveFrame ||
                !liveAx ||
                liveAx.frame_seq !== liveFrame.seq ||
                drawingSurface(liveAx, liveFrame.meta)?.owner !== expectedOwner);
          const sealedByMidTurnReplacement =
            params.midTurnSteerActive === true &&
            (composition.frameSeq <
              (params.getMinAcceptedObservationSeq?.() ?? 0) ||
              Boolean(
                liveFrame &&
                  liveFrame.seq > composition.frameSeq &&
                  (liveFrame.meta.replaced_surface_seq !== undefined ||
                    (ax &&
                      liveAx &&
                      liveAx.frame_seq >= liveFrame.seq &&
                      AXTreeDiffer.materiallyChanged(ax, liveAx))),
              ));
          if (sealedByMidTurnReplacement) {
            this.#oldCommandsSealedCount += 1;
          }
          if (
            sealedByMidTurnReplacement ||
            replaced ||
            swappedWindowOrPatch ||
            (mailChanged && (requireLive || mailKeyboard)) ||
            ((requireLive ||
              mailKeyboard ||
              (binding && isMailBundle(bundle))) &&
              (assessedTable !== liveAx ||
                currentFrame()?.seq !== composition.frameSeq) &&
              (binding || !mailControl || !currentTable())) ||
            repeatChanged ||
            changedCanvas ||
            (params.binding && !this.#bindingIsCurrent(params.binding)) ||
            isStaleMono ||
            appChanged ||
            processChanged ||
            unknownElement ||
            this.#composition.secureInput ||
            isProtectedBundleId(this.#composition.frontmostBundleId)
          ) {
            return skipStale(verdict);
          }
        }

        const useElapsedCredit = params.useElapsedCreditForWait === true;
        const item = binding?.command ?? buildItem();
        // An unqualified key or dictation depends on the insertion point at
        // speech onset, even when another window has the same PID and bounds.
        const relativeSpeech =
          !item.element &&
          !item.input_focus &&
          ["type", "press", "hold", "key_down"].includes(command.verb)
            ? turn.speechSeq
            : undefined;
        if (
          relativeSpeech !== undefined &&
          (!this.#getCompanionCapabilities?.()?.has("speech_focus_v1") ||
            !composition.capturePid ||
            !params.awaitCommandResults)
        ) {
          this.cancelActiveTurn("capture_target_changed");
          return skipStale(verdict);
        }
        if (
          command.verb === "hold" &&
          command.keys &&
          command.keys.length > 0
        ) {
          callbacks.onHoldDispatched?.(command.keys);
        }
        if (command.category === "acting" && command.verb !== "wait")
          turn.pointerPlacement = undefined;
        if (
          this.#enforceTargetSwapPreDownGuard &&
          params.mode !== "dry-run" &&
          command.category === "acting" &&
          (hasLiveTargetOrWindowSwap(!!binding) ||
            !sampleLivePatchesOk("before_mouse_down"))
        ) {
          const preDownSkipped: ComputerCommandResultsData = {
            cmd_id: cmdId,
            ok: false,
            status: "skipped",
            code: "stale_context",
            error: "stale_context",
            aborted_at: 0,
            observed: {
              skipped_before_down: "image_superseded",
              pixel_check: "changed",
            },
          };
          records.push({
            cmdId,
            command,
            verdict,
            executed: false,
            commandResult: preDownSkipped,
          });
          if (binding) this.cancelActiveTurn("stale_context");
          callbacks.onCommandExecuted(preDownSkipped);
          return;
        }
        const dispatchedAtSeq = this.#composition.frameSeq;
        callbacks.onDispatch();
        let cmdResult = await this.#dispatchCommand(
          params.observation,
          cmdId,
          command,
          item,
          params.mode,
          params.coordinateSpace,
          turnFrameGen,
          params.targetBundleId,
          params.awaitCommandResults,
          callbacks.onResultTimeout,
          [...callbacks.heldModifiers].some((key) => key.startsWith("mouse:")),
          params.inputCaptureMonotonicMs,
          params.inputCaptureNtpMs,
          useElapsedCredit,
          binding?.check_id,
          relativeSpeech,
        );
        if (
          relativeSpeech !== undefined &&
          (!cmdResult || !commandSucceeded(cmdResult))
        )
          this.cancelActiveTurn("capture_target_changed");
        if (
          turn.speechSeq !== undefined &&
          cmdResult &&
          commandSucceeded(cmdResult) &&
          command.category === "acting" &&
          !["wait", "move", "inspect", "release", "confirm"].includes(
            command.verb,
          )
        )
          turn.speechSeq = undefined;
        if (
          command.verb === "hold" &&
          command.waitMs !== undefined &&
          cmdResult &&
          commandSucceeded(cmdResult) &&
          cmdResult.observed?.timed_release !== command.keys?.[0]
        ) {
          cmdResult = {
            ...cmdResult,
            ok: false,
            status: "error",
            code: "effect_unknown",
            error: "effect_unknown",
          };
        }
        if (
          command.verb === "move" &&
          item.target &&
          cmdResult &&
          commandSucceeded(cmdResult) &&
          cmdResult.observed?.pointer_clipped !== "true"
        ) {
          turn.pointerPlacement = {
            target: item.target,
            frameGen: turnFrameGen,
            pid: composition.capturePid,
          };
        }
        if (button && isPressTarget(button))
          callbacks.presses.set(button.n, {
            safeToRepeat: lowRiskPress(verdict),
            dispatchedAtSeq,
            result: cmdResult,
          });
        records.push({
          cmdId,
          command,
          verdict,
          executed: !cmdResult || commandSucceeded(cmdResult),
          globalCommand: item,
          commandResult: cmdResult,
        });
        // A replaced approval may never become an ordinary automatic retry.
        if (
          binding &&
          (cmdResult?.code === "stale_context" ||
            cmdResult?.error === "guardian_denied")
        )
          this.cancelActiveTurn("stale_context");
        callbacks.onCommandExecuted(cmdResult);
      },
    });
  }

  #requestLabelFrame(area: DrawingSurface["area"], signal: AbortSignal) {
    if (signal.aborted || !this.#sink.sendInspectRequest) return;
    const id = "labels-" + ++this.#inspectCounter;
    if (
      this.#sink.sendInspectRequest({
        request_id: id,
        tier: "standard",
        rect: area,
        read_labels: true,
      }) === false
    )
      return;
    return this.#frameRing.waitForFrame(
      (f) => f.meta.request_id === id,
      550,
      signal,
    );
  }

  async #readSurface(
    surface: DrawingSurface,
    signal: AbortSignal,
    previous?: VisualMatch,
    recheck = false,
  ): Promise<VisualMatch | undefined> {
    // A companion may coalesce the label read with the post-action still.
    const current = this.#frameRing.latestComplete();
    if (
      previous &&
      current &&
      current.seq > previous.frameSeq &&
      current.meta.visual_labels?.length &&
      this.#hasCurrentScan()
    ) {
      const next = findVisualMatch(surface, current.meta, previous);
      if (next && (recheck || next.name !== previous.name)) return next;
    }
    for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
      const pending = this.#requestLabelFrame(surface.area, signal);
      if (!pending) return;
      const frame = await pending;
      if (!frame) continue;
      if (!frame.meta.visual_labels) return;
      const ax = await this.#frameRing.waitForAx(
        (a) => a.frame_seq === frame.seq,
        95,
        signal,
      );
      if (!ax || this.#frameRing.latestComplete()?.seq !== frame.seq) continue;
      const current = drawingSurface(ax, frame.meta);
      if (current?.owner !== surface.owner) return;
      const found = findVisualMatch(surface, frame.meta, previous);
      if (
        previous &&
        attempt === 0 &&
        (!found || (!recheck && found.name === previous.name))
      )
        continue;
      return found;
    }
    return;
  }

  #hasCurrentScan(): boolean {
    const latest = this.#frameRing.latestAx;
    return (
      !!latest && latest.frame_seq === this.#frameRing.latestComplete()?.seq
    );
  }

  async #rescan(
    signal: AbortSignal,
    quick = true,
  ): Promise<AxElementsData | undefined> {
    const previous = this.#frameRing.latestAx;
    const frame = quick ? this.#frameRing.latestComplete()?.seq : undefined;
    if (
      signal.aborted ||
      !this.#sink.sendInspectRequest ||
      this.#sink.sendInspectRequest({
        request_id: "rescan-" + ++this.#inspectCounter,
        tier: "standard",
        ax_frame_seq: frame,
      }) === false
    )
      return;
    return this.#frameRing.waitForAx(
      (ax) =>
        ax.table_id !== previous?.table_id &&
        this.#frameRing.latestComplete()?.seq === ax.frame_seq,
      quick ? 65 : 185,
      signal,
    );
  }

  async #refreshUnchangedMatch(
    binding: ElementMatch,
    observed: AxElementsData | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const changed = (ax: AxElementsData): boolean => {
      const frame = this.#frameRing.latestComplete();
      if (frame?.seq !== ax.frame_seq) return false;
      const match = currentBinding(binding, ax, frame.meta);
      if (!match && hasMixedChoices(binding, ax, frame.meta)) return false;
      return !sameFollowTarget(binding, match);
    };
    if (observed && changed(observed)) return;
    for (let retry = 0; retry < 3 && !signal.aborted; retry++) {
      // Use a new pixel capture only if the browser still has not caught up.
      const fast = retry < 2;
      const scan = await this.#rescan(signal, fast);
      if (scan && changed(scan)) return;
      if (fast && (await this.#frameRing.waitForAx(changed, 38, signal)))
        return;
    }
  }

  #bindingIsCurrent(binding: FollowMatch): boolean {
    const ax = this.#frameRing.latestAx;
    const frame = this.#frameRing.latestComplete();
    // A new table may have different numbers. The observed button, cue,
    // and a complete frame must agree at dispatch, even for a pinned ID.
    return (
      !!ax &&
      !!frame &&
      frame.seq === ax.frame_seq &&
      (binding.kind === "visual"
        ? frame.seq === binding.frameSeq &&
          drawingSurface(ax, frame.meta)?.owner === binding.owner
        : sameFollowTarget(binding, currentBinding(binding, ax, frame.meta)))
    );
  }

  #buildCommandItem(
    { composition, ax }: StepObservation,
    command: ParsedCommand,
    space: ResolvedCoordinateSpace,
    cueIndex?: number,
  ): ComputerCommandItem {
    const element =
      command.elementIndex !== undefined && ax
        ? {
            table_id: ax.table_id,
            index: command.elementIndex,
            ...(cueIndex === undefined ? {} : { cue_index: cueIndex }),
          }
        : undefined;

    let target: ComputerCommandItem["target"];
    if (command.targetPoint) {
      const global = composition.toGlobalPoint(
        command.targetPoint[0],
        command.targetPoint[1],
        space,
      );
      target = {
        x: global.x,
        y: global.y,
        display: global.displayId,
        space: "points",
      };
    } else if (command.elementIndex !== undefined) {
      const axEl = ax?.elements.find((el) => el.n === command.elementIndex);
      if (axEl) {
        const cx =
          Math.round((axEl.bounds[0] + axEl.bounds[2] / 2) * 100) / 100;
        const cy =
          Math.round((axEl.bounds[1] + axEl.bounds[3] / 2) * 100) / 100;
        target = {
          x: cx,
          y: cy,
          display: composition.activeDisplayId,
          space: "points",
        };
      }
    }

    let endTarget: ComputerCommandItem["end_target"];
    if (command.endPoint) {
      const globalEnd = composition.toGlobalPoint(
        command.endPoint[0],
        command.endPoint[1],
        space,
      );
      endTarget = {
        x: globalEnd.x,
        y: globalEnd.y,
        display: globalEnd.displayId,
        space: "points",
      };
    }

    let args = command.args;
    if (command.verb === "inspect" && command.rect) {
      const globalRect = composition.toGlobalRect(
        command.rect[0],
        command.rect[1],
        command.rect[2],
        command.rect[3],
        space,
      );
      args = [globalRect.x, globalRect.y, globalRect.width, globalRect.height];
    }

    return {
      line: command.line,
      verb: command.verb,
      args,
      element,
      target,
      end_target: endTarget,
      click_count: command.clickCount,
    };
  }

  #sendWithReceipt(
    payload: ComputerCommandsData,
    waitMs = 0,
    onResultTimeout?: () => void,
    mouseHeld = false,
    releaseOwner?: HeldInputOwner,
  ): Promise<ComputerCommandResultsData> {
    const cmdId = payload.cmd_id;
    const receiptDeadline =
      performance.now() + this.#commandResultTimeoutMs + waitMs;
    const receipt = new Promise<ComputerCommandResultsData>((resolve) => {
      // Native sleep consumes its own budget. The task deadline still applies.
      const timer = setTimeout(() => {
        this.#pendingResults.delete(cmdId);
        onResultTimeout?.();
        resolve({ cmd_id: cmdId, ok: false, error: "command_result_timeout" });
        this.#notifyIfCommandReceiptsDrained();
      }, this.#commandResultTimeoutMs + waitMs);
      timer.unref();
      this.#pendingResults.set(cmdId, { cmdId, resolve, timer });
    });
    // A synchronous sink can report cancellation before sendCommands returns.
    if (releaseOwner)
      this.#pendingRelease = { owner: releaseOwner, cmdId, receipt };
    const failure = this.#trySend(payload, mouseHeld, receiptDeadline);
    if (failure) this.handleCommandResult(failure);
    return receipt;
  }

  #trySend(
    payload: ComputerCommandsData,
    mouseHeld: boolean,
    receiptDeadline?: number,
  ): ComputerCommandResultsData | undefined {
    try {
      if (
        this.#sink.sendCommands(payload, mouseHeld, receiptDeadline) === false
      ) {
        return { cmd_id: payload.cmd_id, ok: false, error: "command_not_sent" };
      }
    } catch {
      return { cmd_id: payload.cmd_id, ok: false, code: "effect_unknown" };
    }
  }

  async #dispatchCommand(
    { composition, ax }: StepObservation,
    cmdId: string,
    command: ParsedCommand,
    item: ComputerCommandItem,
    mode: SkydiveMode,
    space: ResolvedCoordinateSpace,
    frameGen: number,
    targetBundleId: string | undefined,
    awaitCommandResults: boolean,
    onResultTimeout: () => void,
    mouseHeld: boolean,
    inputCaptureMonotonicMs?: number,
    inputCaptureNtpMs?: number,
    useElapsedCreditForWait = true,
    checkId?: string,
    speechSeq?: number,
  ): Promise<ComputerCommandResultsData | undefined> {
    switch (command.verb) {
      case "say":
        this.#sink.sendSay(command.text ?? "", true);
        return undefined;
      case "answer":
        this.#sink.sendInkDraw({
          shape: "answer",
          rect: [0, 0, 1, 1],
          text: command.text,
          ttl_ms: 8_000,
        });
        return undefined;
      case "task":
      case "files": {
        if (mode === "dry-run" || !this.#sink.runMemoryCommand)
          return { cmd_id: cmdId, ok: false, error: "memory_not_available" };
        try {
          const memory = this.#sink.runMemoryCommand(
            command.verb,
            command.args,
          );
          return { cmd_id: cmdId, ok: true, observed: { memory } };
        } catch (error) {
          const message =
            error instanceof Error && /^[A-Z_]+$/.test(error.message)
              ? error.message
              : "invalid_memory_command";
          return { cmd_id: cmdId, ok: false, error: message };
        }
      }
      case "note":
        this.#sink.sendLabelUpdated("working", command.text ?? "");
        return undefined;
      case "done":
        // Publish only after the provider completes and the command queue drains.
        return undefined;
      case "clear":
        this.#sink.sendInkClear();
        return undefined;
      case "ink":
      case "polyline": {
        const points = command.points?.map(([x, y]) => {
          const global = composition.toGlobalPoint(x, y, space);
          return [global.x, global.y] as const;
        });
        if (
          !points?.length &&
          command.tool !== "bg" &&
          command.tool !== "selection"
        )
          return undefined;
        this.#sink.sendInkDraw({
          clip: composition.activeRect,
          shape: command.verb,
          rect: points?.[0] ? [...points[0], 1, 1] : composition.activeRect,
          points,
          tool: command.tool,
          gesture: command.inkGesture,
          color: command.inkColor,
          text: command.text,
          ttl_ms: 30_000,
        });
        return undefined;
      }
      case "point":
      case "platter":
      case "label": {
        const pt = item.target ?? { x: 0, y: 0 };
        this.#sink.sendInkDraw({
          clip: composition.activeRect,
          color: command.inkColor,
          shape: command.verb === "platter" ? "platter" : "label",
          rect: [pt.x, pt.y, 1, 1],
          text: command.text,
          ttl_ms: command.verb === "platter" ? 30_000 : 8_000,
        });
        return undefined;
      }
      case "step": {
        const pt = item.target ?? { x: 0, y: 0 };
        const badge = command.text
          ? `${command.stepNumber ?? 1}. ${command.text}`
          : String(command.stepNumber ?? 1);
        this.#sink.sendInkDraw({
          clip: composition.activeRect,
          color: command.inkColor,
          shape: "step",
          rect: [pt.x - 14, pt.y - 14, 28, 28],
          text: badge,
          ttl_ms: 8_000,
        });
        return undefined;
      }
      case "arc":
      case "circle": {
        let bounds: [number, number, number, number];
        if (command.elementIndex !== undefined) {
          const axEl = ax?.elements.find((el) => el.n === command.elementIndex);
          if (!axEl) return undefined;
          const [x, y, w, h] = axEl.bounds;
          // Keep a line of text separate from its neighbors. A circle
          // based on the diagonal of a wide line covers surrounding rows.
          const textLine =
            command.verb === "circle" && axEl.role === "AXStaticText" && w > h;
          const pad = textLine
            ? Math.max(7, Math.min(16, Math.round(h / 4)))
            : 7;
          const leading = textLine ? Math.min(6, Math.round(h / 8)) : 0;
          bounds = [x - pad, y - 2 - leading, w + pad * 2, h + 4];
        } else {
          if (!item.target || !command.rect) return undefined;
          const rect = composition.toGlobalRect(...command.rect, space);
          // Only a literal radius uses horizontal units on both axes.
          const w = rect.width;
          const h = command.circleBounds ? rect.height : w;
          bounds = [item.target.x - w / 2, item.target.y - h / 2, w, h];
        }
        this.#sink.sendInkDraw({
          clip: composition.activeRect,
          color: command.inkColor,
          shape: command.verb,
          angles: command.angles,
          rect: bounds,
          text: command.text,
          ttl_ms: command.verb === "circle" ? 300_000 : 8_000,
        });
        return undefined;
      }
      case "line":
      case "arrow": {
        const start = item.target ?? { x: 0, y: 0 };
        const end = item.end_target ?? { x: start.x, y: start.y };
        this.#sink.sendInkDraw({
          clip: composition.activeRect,
          color: command.inkColor,
          shape: command.verb,
          rect: [start.x, start.y, 1, 1],
          end: [end.x, end.y],
          text: command.text,
          ttl_ms: 8_000,
        });
        return undefined;
      }
      case "fill":
      case "rect":
      case "highlight": {
        if (command.elementIndex !== undefined) {
          const axEl = ax?.elements.find((el) => el.n === command.elementIndex);
          if (axEl) {
            const [x, y, w, h] = axEl.bounds;
            this.#sink.sendInkDraw({
              clip: composition.activeRect,
              color: command.inkColor,
              shape: command.verb,
              rect: [x, y, Math.max(4, w), Math.max(4, h)],
              text: command.text,
              ttl_ms: 8_000,
            });
            return undefined;
          }
        }
        const raw = command.rect ?? [0, 0, 100, 40];
        const global = composition.toGlobalRect(
          raw[0],
          raw[1],
          raw[2],
          raw[3],
          space,
        );
        this.#sink.sendInkDraw({
          clip: composition.activeRect,
          color: command.inkColor,
          shape: command.verb,
          rect: [global.x, global.y, global.width, global.height],
          text: command.text,
          ttl_ms: 4_000,
        });
        return undefined;
      }
      default: {
        const progressLabel = this.#formatActionLabels
          ? (formatActionProgressLabel(command, ax) ?? command.verb)
          : command.verb;
        this.#sink.sendLabelUpdated("working", progressLabel);
        this.#batchSeq += 1;
        const payload: ComputerCommandsData = {
          cmd_id: cmdId,
          check_id: checkId,
          ...(speechSeq === undefined ? {} : { input_speech_seq: speechSeq }),
          mode,
          frame_seq: composition.frameSeq,
          frame_gen: frameGen,
          input_capture_pid: composition.capturePid,
          target_bundle_id: targetBundleId,
          cmds: [item],
          batch_seq: this.#batchSeq,
          input_capture_monotonic_ms: inputCaptureMonotonicMs,
          input_capture_ntp_ms: inputCaptureNtpMs,
          sleep_mode:
            command.verb === "wait"
              ? useElapsedCreditForWait && inputCaptureMonotonicMs !== undefined
                ? "elapsed_credit"
                : "fixed"
              : undefined,
        };
        // The offline settings diagnostic has no companion. A connected dry run still requests receipts.
        if (mode === "dry-run" && !awaitCommandResults) return undefined;
        if (awaitCommandResults) {
          return this.#sendWithReceipt(
            payload,
            mode === "dry-run"
              ? 0
              : command.verb === "move" && command.args.length === 3
                ? 10_000
                : command.waitMs,
            onResultTimeout,
            mouseHeld,
          );
        }
        if (this.#sink.sendCommands(payload, mouseHeld) === false) {
          return { cmd_id: cmdId, ok: false, error: "command_not_sent" };
        }
        return undefined;
      }
    }
  }
}
