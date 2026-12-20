import { createHash } from "node:crypto";
import {
  DisplayFrameFence,
  FrameRing,
  isPressTarget,
  MultiDisplayComposition,
  resolveEffectiveCoordinateSpace,
  type CompleteFrame,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import {
  refinePointWithRoiCrop,
  shouldRefineCoordinateWithRoi,
} from "../display/grounding-refine.js";
import { AXTreeDiffer } from "../display/ax-differ.js";
import {
  assertVisionSupport,
  CanvasReplacement,
  formatAxElementLine,
  MAX_PROMPT_AX_ELEMENTS,
  resolveModelCapabilities,
  type ModelAdapter,
  type ModelTurnUsage,
  type PlannerTurnInput,
  type SkydiveSessionHistoryEntry,
  type TurnHistoryEntry,
} from "../models/adapters.js";
import { CodexUpdateUnavailable } from "../models/codex-app-server.js";
import { LineParser, type ParsedCommand } from "../parser/line-parser.js";
import {
  CONFIRM_COUNTDOWN_SECONDS,
  createNoopLogger,
  isProtectedBundleId,
  getStrippedSecureIndices,
  type AxElementEntry,
  type AxElementsData,
  type ComputerCommandItem,
  type ComputerCommandsData,
  type ComputerCommandResultsData,
  type ComputerHoldData,
  type ComputerInspectRequestData,
  type ConfirmResponseData,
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
  TurnExecutionQueue,
  type ConfirmPromptOutcome,
  type SafetyVerdict,
} from "../safety/safety-gate.js";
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
import { ContextCompactor } from "./context-compactor.js";
import { StreamingCommandEmitter } from "./streaming-emitter.js";

export interface ConfirmTokenBinding {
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
  sendSafetyStarted(cmdId: string): void;
  sendSafetyFinished(cmdId: string, verdict: SafetyVerdict): void;
  sendCommands(data: ComputerCommandsData): boolean | void;
  sendHold?(data: ComputerHoldData): boolean | void;
  sendInspectRequest?(data: ComputerInspectRequestData): boolean | void;
  sendConfirmRequest(
    confirmId: string,
    cmdId: string,
    summary: string,
    countdownS: number,
    binding?: ConfirmTokenBinding,
  ): void;
  sendSay(text: string, speak: boolean): void;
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

export interface StepTiming {
  source?: "model" | "instant" | "follow";
  followLimit?: number;
  labelReadMs?: number;
  actionFrameSeq?: number;
  readonly frameSeq: number;
  inputReadyMs?: number;
  firstDeltaMs?: number;
  deltaCount?: number;
  maxDeltaGapMs?: number;
  captureToQueueMs?: number;
  firstLineMs?: number;
  firstDispatchMs?: number;
  firstAckMs?: number;
  modelMs?: number;
  settleMs?: number;
  postFrameSeq?: number;
  captureAfterAckMs?: number;
  axWaitMs?: number;
  axFrameSeq?: number;
  replacedByFrameSeq?: number;
  roiRefined?: boolean;
}

interface StepObservation {
  readonly canvasOwner?: string;
  readonly composition: MultiDisplayComposition;
  readonly ax?: AxElementsData;
}

export interface TurnTelemetry {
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
  readonly compactionWindowIndex?: number;
  readonly instantFastPath?: boolean;
  readonly roiRefinedCount?: number;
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
  readonly nowMs?: () => number;
}

interface PendingConfirm {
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

interface ActiveTurnState {
  readonly turnId: string;
  readonly abort: AbortController;
  readonly timeout: PausableTimeout;
  frameGen: number;
  bundleId: string | undefined;
  cancelledReason: string | undefined;
  held?: {
    readonly mode: SkydiveMode;
    readonly targetBundleId?: string;
    readonly awaitCommandResults: boolean;
  };
}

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
  readonly #nowMs: () => number;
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
  #lastInterruptNtpMs = 0;
  #activeTurn: ActiveTurnState | undefined;
  #pendingConfirm: PendingConfirm | undefined;
  #pendingResults = new Map<string, PendingCommandResult>();
  #pendingRelease:
    | { cmdId: string; receipt: Promise<ComputerCommandResultsData> }
    | undefined;
  #speechHeld = false;
  #speechHoldResolvers: Array<() => void> = [];
  #idleResolvers: Array<() => void> = [];
  #commandDrainResolvers: Array<() => void> = [];
  #userInteractionYielded = false;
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
    this.#nowMs = options.nowMs ?? (() => performance.now());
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
  holdExecution(reason = "speech_onset"): boolean {
    const turn = this.#activeTurn;
    if (!turn) return false;
    if (this.#speechHeld) return true;
    this.#speechHeld = true;
    this.#holdEpoch += 1;
    this.#holdStartedAtMs = this.#nowMs();
    this.#holdFrameSeq = this.#composition.frameSeq;
    this.#holdAxTableId = this.#frameRing.latestAx?.table_id;
    this.#holdStaleInvalidated = false;
    this.#queue.hold();
    this.#sink.sendHold?.({ hold_epoch: this.#holdEpoch, held: true });
    if (!this.#pendingConfirm) {
      turn.timeout.pause();
    }
    this.#logger.info("skydive.planner.speech_hold", {
      reason,
      hold_epoch: this.#holdEpoch,
    });
    return true;
  }

  releaseHold(): void {
    const wasHeld = this.#speechHeld || this.#queue.isHeld;
    const holdDurationMs = wasHeld ? this.#nowMs() - this.#holdStartedAtMs : 0;
    this.#speechHeld = false;
    if (wasHeld) {
      this.#sink.sendHold?.({ hold_epoch: this.#holdEpoch, held: false });
      const stale =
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
      this.#model.release?.();
      this.#model = model;
    }
  }

  setSafetyGate(gate: SafetyGate): void {
    this.#safetyGate = gate;
  }

  recordPhysicalInterrupt(monotonicMs?: number, ntpMs?: number): void {
    if (monotonicMs !== undefined && Number.isFinite(monotonicMs)) {
      this.#lastInterruptMonotonicMs = Math.max(
        this.#lastInterruptMonotonicMs,
        monotonicMs,
      );
    }
    const effectiveNtp =
      ntpMs !== undefined && Number.isFinite(ntpMs) ? ntpMs : Date.now();
    this.#lastInterruptNtpMs = Math.max(this.#lastInterruptNtpMs, effectiveNtp);
  }

  /**
   * Cooperative shared-control yield when the user interacts with mouse/keyboard
   * during a physical command batch. Aborts only the conflicting micro-batch;
   * PlannerLoop waits for user quiet, re-inspects the screen, and continues.
   */
  notifyUserInteraction(scope?: string): void {
    if (!this.#activeTurn) return;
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
    if (this.#nowMs() >= pending.expiresAtMonoMs) {
      this.#pendingConfirm = undefined;
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      this.#rememberConsumedConfirmTokens(pending.confirmId, pending.actionId);
      this.#activeTurn?.timeout.resume();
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
    this.#pendingConfirm = undefined;
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    this.#rememberConsumedConfirmTokens(pending.confirmId, pending.actionId);
    this.#activeTurn?.timeout.resume();
    pending.resolve({ approved: data.approved });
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

  cancelActiveTurn(reason: string): void {
    this.releaseHold();
    const turn = this.#activeTurn;
    if (!turn && !this.#queue.isBusy) return;
    if (turn) {
      turn.cancelledReason = reason;
    }
    this.#logger.info("skydive.planner.turn_cancelled", { reason });

    if (this.#pendingConfirm) {
      const pending = this.#pendingConfirm;
      this.#pendingConfirm = undefined;
      if (pending.timer) clearTimeout(pending.timer);
      this.#rememberConsumedConfirmTokens(pending.confirmId, pending.actionId);
      pending.resolve({ approved: false, cancelReason: reason });
    }

    for (const [cmdId, entry] of this.#pendingResults.entries()) {
      if (cmdId === this.#pendingRelease?.cmdId) continue;
      clearTimeout(entry.timer);
      this.#pendingResults.delete(cmdId);
      entry.resolve({ cmd_id: cmdId, ok: false, error: reason });
    }
    this.#notifyIfCommandReceiptsDrained();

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
  ): void {
    const turn = this.#activeTurn;
    if (!turn) return;
    if (turn.frameGen > 0 && newFrameGen > turn.frameGen) {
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
    readonly mode: SkydiveMode;
    readonly coordinateSpace: SkydiveCoordinateSpace;
    readonly requiresVision?: boolean;
    readonly systemPrompt?: string;
    readonly sessionContext?: string;
    readonly sessionHistory?: readonly SkydiveSessionHistoryEntry[];
    readonly provenance?: SkydiveActionProvenance;
    readonly targetBundleId?: string;
    readonly targetPid?: number;
    readonly submittedMonotonicMs?: number;
    readonly maxTurns?: number;
    readonly settleTimeoutMs?: number;
    readonly awaitCommandResults?: boolean;
    readonly enableLiveTyping?: boolean;
    readonly singleActionConfirmed?: boolean;
    readonly scriptedInstantLines?: readonly string[];
    readonly resolveInstantLines?: (
      frameMeta: MediaFrameMetaData | undefined,
    ) => readonly string[] | undefined;
  }): Promise<TurnRunResult> {
    if (this.#activeTurn) {
      this.cancelActiveTurn("superseded_by_new_turn");
    }

    const startedAtMs = Date.now();
    this.#turnCounter += 1;
    const turnId = `turn-${this.#turnCounter}`;
    this.#safetyGate.beginTurn();
    this.#holdStaleInvalidated = false;
    this.#userInteractionYielded = false;
    this.#lastUserInteractionAtMs = 0;
    this.#lastUserInteractionScope = "all";
    const axDiffer = new AXTreeDiffer();
    let forceKeyframeNext = false;
    let lastExecutedReceipt: string | undefined;
    // The first observation can switch from a desktop to an app crop.
    // Establish its display fence only once that capture is complete.
    const awaitSubmission =
      params.submittedMonotonicMs !== undefined ||
      params.targetPid !== undefined;
    const turnFrameGen = awaitSubmission ? 0 : this.#composition.frameGen;
    const turnBundleId =
      params.targetBundleId ?? this.#composition.frontmostBundleId;

    const isInstantFastPath =
      params.resolveInstantLines !== undefined ||
      (params.scriptedInstantLines?.length ?? 0) > 0;
    const awaitCommandResults =
      params.awaitCommandResults ?? this.#awaitCommandResults;

    const effectiveSpace = resolveEffectiveCoordinateSpace(
      params.coordinateSpace,
      this.#model.provider,
    );
    const model = this.#model;
    const initialCompanionCaps = this.#getCompanionCapabilities?.();
    const initialModelCaps = resolveModelCapabilities(
      model,
      initialCompanionCaps,
    );
    const needsFrame =
      !isInstantFastPath &&
      params.requiresVision !== false &&
      Boolean(
        params.requiresVision ||
        (initialModelCaps.supportsVision &&
          (model.provider === "codex-cli" || this.#frameRing.size > 0)),
      );
    const actionTurns =
      needsFrame && (params.mode === "drive" || params.mode === "background")
        ? initialModelCaps.defaultActionTurns
        : undefined;
    const maxTurns = isInstantFastPath
      ? 1
      : Math.max(
          1,
          params.maxTurns ??
            this.#defaultMaxTurns ??
            actionTurns ??
            initialModelCaps.defaultActionTurns,
        );
    const settleTimeoutMs = params.settleTimeoutMs ?? this.#settleTimeoutMs;

    const records: ExecutedCommandRecord[] = [];
    const parseErrors: Array<{
      readonly line: string;
      readonly code: string;
      readonly error: string;
    }> = [];

    const initialFrame = this.#frameRing.latestFrame;
    if (!isInstantFastPath) {
      const probeInput: PlannerTurnInput = {
        turnId,
        userText: params.userText,
        mode: params.mode,
        coordinateSpace: effectiveSpace,
        requiresVision: params.requiresVision,
        frameJpeg: initialFrame?.jpeg,
        frameMeta: initialFrame?.meta,
        axElements: this.#frameRing.latestAx,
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
    const turnTimeout = new PausableTimeout(this.#turnTimeoutMs, () => {
      if (this.#activeTurn === turn) {
        this.cancelActiveTurn("turn_timeout");
      }
    });
    const turn: ActiveTurnState = {
      turnId,
      abort: turnAbort,
      timeout: turnTimeout,
      frameGen: turnFrameGen,
      bundleId: turnBundleId,
      cancelledReason: undefined,
    };
    this.#activeTurn = turn;

    const confirmed: string[] = [];
    const feedback: string[] = [];
    const notes: string[] = [];
    const steps: StepTiming[] = [];
    let pendingInspectFrame: CompleteFrame | undefined;
    let recoveryInspectOnly = false;
    let minAxFrame = 0;
    let follow: ActiveFollow | undefined;
    let followUsed = false;
    let incompleteReason: string | undefined;
    const history: TurnHistoryEntry[] = [];
    const compactor = new ContextCompactor();
    const heldModifiers = new Set<string>();
    const activeSteeringKeys = new Set<string>();
    let pendingInspectJpeg: Uint8Array | undefined;
    let pendingInspectRect:
      | readonly [number, number, number, number]
      | undefined;

    let turnsUsed = 0;
    let firstTtftMs: number | undefined;
    let firstOutputAtMs: number | undefined;
    let firstActionAtMs: number | undefined;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedInputTokens = 0;
    let sawCachedInputTokens = false;
    let roiRefinedCount = 0;
    let doneSummary: string | undefined;
    const recentActionSignatures: string[] = [];
    let cycleHits = 0;
    let cycleCooldownTurns = 0;
    let lastActingFrameHash: string | undefined;
    const recentFrameHashes: string[] = [];
    let unchangedScreenStreak = 0;
    let consecutiveEmptyTurns = 0;
    let consecutiveFormatErrors = 0;
    let refreshedBeforeOutput = false;
    let pendingCanvas: CanvasReplacement | undefined;

    const buildTelemetry = (): TurnTelemetry => ({
      steps,
      turnsUsed,
      ttftMs: firstTtftMs,
      firstOutputMs:
        firstOutputAtMs === undefined
          ? undefined
          : Math.max(0, firstOutputAtMs - startedAtMs),
      ttfaMs:
        firstActionAtMs !== undefined
          ? Math.max(0, firstActionAtMs - startedAtMs)
          : undefined,
      totalMs: Math.max(0, Date.now() - startedAtMs),
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      ...(sawCachedInputTokens
        ? { cachedInputTokens: totalCachedInputTokens }
        : {}),
      parseErrorCount: parseErrors.length,
      compactionWindowIndex: compactor.windowIndex,
      instantFastPath: isInstantFastPath ? true : undefined,
      ...(roiRefinedCount > 0 ? { roiRefinedCount } : {}),
    });

    let userYieldCount = 0;
    let effectiveMaxTurns = maxTurns;
    try {
      if (this.#pendingRelease) {
        const released = await this.#waitForRelease(
          this.#pendingRelease,
          turnAbort.signal,
        );
        if (!released && !turnAbort.signal.aborted && this.#activeTurn === turn)
          this.cancelActiveTurn("input_release_failed");
      }
      for (let step = 1; step <= effectiveMaxTurns; step += 1) {
        while (
          this.#speechHeld &&
          !turnAbort.signal.aborted &&
          !turn.cancelledReason
        ) {
          await new Promise<void>((resolve) => {
            this.#speechHoldResolvers.push(resolve);
          });
        }
        if (turnAbort.signal.aborted || turn.cancelledReason) break;

        turnsUsed = step;
        const stepStarted = Date.now();
        const firstSubmission = step === 1 && awaitSubmission;
        const matchesFrame = (f: CompleteFrame): boolean =>
          f.meta.tile_budget_tier !== "inspect" &&
          f.frameGen === this.#composition.frameGen &&
          (!firstSubmission ||
            ((params.targetPid === undefined ||
              f.meta.capture_pid === params.targetPid) &&
              (params.submittedMonotonicMs === undefined ||
                (f.meta.capture_monotonic_ms ?? -1) >=
                  params.submittedMonotonicMs)));
        let latestFrame =
          pendingInspectFrame ?? this.#frameRing.latestComplete(matchesFrame);
        pendingInspectFrame = undefined;
        if ((needsFrame || firstSubmission) && !latestFrame) {
          this.#sink.sendLabelUpdated("thinking", "Waiting for screen");
          latestFrame = await this.#frameRing.waitForFrame(
            matchesFrame,
            2_000,
            turnAbort.signal,
          );
          if (!latestFrame) {
            if (turnAbort.signal.aborted) break;
            throw new Error("No complete screen frame available");
          }
        }
        if (step === 1 && turn.frameGen === 0)
          turn.frameGen = this.#composition.frameGen;
        if (firstSubmission && latestFrame && params.targetPid !== undefined) {
          const seq =
            this.#frameRing.earliestComplete(matchesFrame)?.seq ??
            latestFrame.seq;
          minAxFrame = seq;
          await this.#frameRing.waitForAx(
            (ax) => ax.target_pid === params.targetPid && ax.frame_seq >= seq,
            55,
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
        if (follow?.match.kind === "visual" && latestFrame) {
          const ax = this.#frameRing.latestAx;
          const area =
            ax && ax.frame_seq >= minAxFrame
              ? drawingSurface(ax, latestFrame.meta)
              : undefined;
          if (area && area.owner === follow.match.owner) {
            const began = Date.now();
            visual = await this.#readSurface(
              area,
              turnAbort.signal,
              follow.match,
              follow.recheck,
            );
            labelReadMs = Date.now() - began;
            if (turnAbort.signal.aborted) break;
            latestFrame =
              this.#frameRing.latestComplete(matchesFrame) ?? latestFrame;
          }
        }
        const frame = latestFrame ?? this.#frameRing.latestFrame;
        const instantLines = params.resolveInstantLines
          ? params.resolveInstantLines(frame?.meta)
          : params.scriptedInstantLines;
        if (isInstantFastPath && !instantLines?.length) {
          incompleteReason = "instant_target_unavailable";
          break;
        }
        const stepComposition = new MultiDisplayComposition();
        if (frame?.meta) stepComposition.updateFromMeta(frame.meta);
        const latestAx = this.#frameRing.latestAx;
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
          (follow?.match.kind !== "element" ||
            latestAx.frame_seq === frame?.seq) &&
          (!frame?.meta || latestAx.frame_seq <= frame.seq)
            ? latestAx
            : undefined;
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
          stepAx?.frame_seq === frame.seq &&
          drawingSurface(stepAx, frame.meta)?.owner === pendingCanvas.owner
            ? pendingCanvas
            : undefined;
        pendingCanvas = undefined;
        const observation: StepObservation = {
          canvasOwner: canvasReplacement?.owner,
          composition: stepComposition,
          ax: stepAx,
        };
        turn.bundleId =
          stepComposition.frontmostBundleId ??
          this.#composition.frontmostBundleId;
        const timing: StepTiming = {
          source: continuation
            ? "follow"
            : isInstantFastPath
              ? "instant"
              : "model",
          frameSeq: stepComposition.frameSeq,
          labelReadMs,
          axFrameSeq: stepAx?.frame_seq,
        };
        steps.push(timing);
        let completedAt: number | undefined;
        let lastDispatchSeq = this.#composition.frameSeq;
        const stepCaptureMonotonicMs = frame?.meta?.capture_monotonic_ms;
        const stepCaptureNtpMs = frame?.meta?.capture_ntp_ms;

        const activeAppName =
          params.mode === "background"
            ? (params.targetBundleId ??
              stepAx?.target_bundle_id ??
              frame?.meta?.frontmost_app)
            : (frame?.meta?.frontmost_app ?? frame?.meta?.frontmost_bundle_id);

        const compacted = compactor.compactIfNeeded(
          history,
          notes,
          activeAppName,
        );
        if (compacted.didCompact) {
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
        const axRendered = axDiffer.render({
          ax: stepAx,
          frameMeta: frame?.meta,
          space: effectiveSpace,
          maxElements: MAX_PROMPT_AX_ELEMENTS,
          formatLine: formatAxElementLine,
          stableIdsCapable: Boolean(companionCaps?.has("ax_delta_stable_ids")),
          forceKeyframe: forceKeyframeNext,
        });
        const rotateCodexThread =
          forceKeyframeNext || (!axRendered.isDelta && step > 1);
        forceKeyframeNext = false;

        const generation = new AbortController();
        const stepInput: PlannerTurnInput = {
          taskSignal: turnAbort.signal,
          generationSignal: generation.signal,
          canvasReplacement,
          turnId: maxTurns > 1 ? `${turnId}-s${step}` : turnId,
          userText: params.userText,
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
          sessionHistory: params.sessionHistory,
          nowMs: this.#nowMs(),
          turnNumber: maxTurns > 1 ? step : undefined,
          maxTurns: maxTurns > 1 ? maxTurns : undefined,
          maxOutputTokens:
            maxTurns > 1 && params.mode !== "guide"
              ? stepModelCaps.stepMaxOutputTokens
              : undefined,
          supportedVerbs:
            supportedVerbs && supportedVerbs.size > 0
              ? supportedVerbs
              : undefined,
          executedLinesReceipt: lastExecutedReceipt,
          forceThreadRotation: rotateCodexThread || undefined,
          heldModifiers:
            heldModifiers.size > 0 ? [...heldModifiers] : undefined,
          confirmedCommands: confirmed.length > 0 ? [...confirmed] : undefined,
          feedback: feedback.length > 0 ? [...feedback] : undefined,
          notes: notes.length > 0 ? [...notes] : undefined,
          history:
            compacted.recentHistory.length > 0
              ? compacted.recentHistory
              : undefined,
          compactedSummary: compacted.compactedSummary,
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
          onUsage: (usage: ModelTurnUsage) => {
            if (firstTtftMs === undefined && usage.ttftMs !== undefined) {
              firstTtftMs = usage.ttftMs;
            }
            if (usage.inputTokens !== undefined) {
              totalInputTokens += usage.inputTokens;
            }
            if (usage.outputTokens !== undefined) {
              totalOutputTokens += usage.outputTokens;
            }
            if (usage.cachedInputTokens !== undefined) {
              totalCachedInputTokens += usage.cachedInputTokens;
              sawCachedInputTokens = true;
            }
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
        });
        const streamEmitter = new StreamingCommandEmitter(parser);
        const emitStreamUpdates = (
          updates: readonly StreamingCommandUpdate[],
        ): void => {
          if (updates.length === 0) return;
          this.#cmdCounter += 1;
          this.#batchSeq += 1;
          const sent = this.#sink.sendCommands({
            cmd_id: `cmd-stream-${this.#cmdCounter}`,
            mode: params.mode,
            frame_seq: stepComposition.frameSeq,
            frame_gen: turn.frameGen,
            input_capture_pid: stepComposition.capturePid,
            target_bundle_id: params.targetBundleId,
            cmds: [],
            batch_seq: this.#batchSeq,
            input_capture_monotonic_ms: stepCaptureMonotonicMs,
            input_capture_ntp_ms: stepCaptureNtpMs,
            stream_updates: updates,
          });
          if (
            sent === false &&
            updates.some(
              (u) => u.command_type === "type" && u.op !== "cancelled",
            )
          ) {
            throw new Error("command_not_sent");
          }
        };

        let stepSawDone = false;
        let deferredLocalDoneCmd: ParsedCommand | undefined;
        let stepSawAnswer = false;
        let stepHasActingLine = false;
        let stepUsedSteer = false;
        let stepOnlySteerActions = true;
        let stepHadInspect = false;
        let stepRoiRefined = false;
        let stepHadOpen = false;
        let stepBatchHalted = false;
        const plannedSteeringKeys = new Set<string>(activeSteeringKeys);
        let settledFrameSeqFromReceipt: number | undefined;
        let unknownEffect:
          | "command_result_timeout"
          | "effect_unknown"
          | undefined;
        let guideActionDenied = false;
        let stepParseErrors = 0;
        let stepSawPlaceholderRefError = false;
        let stepActingExecuted = 0;
        let stepGuideExecuted = 0;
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

        const enqueueOutcomes = async (
          outcomes: ReturnType<LineParser["push"]>,
          handledStreamedTypes: Array<{
            readonly commandId: string;
            readonly text: string;
          }> = [],
        ): Promise<void> => {
          for (const outcome of outcomes) {
            if (
              turn.abort.signal.aborted ||
              turn.cancelledReason ||
              stepSawDone ||
              generation.signal.aborted
            ) {
              break;
            }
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
              feedback.push(
                `Parse error (${outcome.code}): ${outcome.error} for line "${outcome.line.slice(0, 80)}"`,
              );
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
            timing.firstLineMs ??= Date.now() - stepStarted;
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
            if (cmd.verb === "answer") {
              stepSawAnswer = true;
            }
            if (
              cmd.verb === "done" &&
              needsFrame &&
              params.mode !== "dry-run" &&
              stepHasActingLine
            ) {
              if (step === 1 && params.singleActionConfirmed === true) {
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
                const began = Date.now();
                const read = await this.#readSurface(surface, turnAbort.signal);
                timing.labelReadMs = Date.now() - began;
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
              actionObservation = { composition, ax: scan };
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
                  totalInputTokens +=
                    refinedOutcome.stage2Usage.inputTokens ?? 0;
                  totalOutputTokens +=
                    refinedOutcome.stage2Usage.outputTokens ?? 0;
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
            stepParsedLines.push(cmd.line);
            if (cmd.verb === "done") {
              stepSawDone = true;
            }
            // Match LiveTyping completion strictly per-line (never across subsequent lines in the same chunk).
            if (
              cmd.verb === "type" &&
              cmd.elementIndex === undefined &&
              handledStreamedTypes.length > 0 &&
              handledStreamedTypes[0]!.text === cmd.text
            ) {
              const matched = handledStreamedTypes.shift()!;
              if (firstActionAtMs === undefined) {
                firstActionAtMs = Date.now();
              }
              stepActingExecuted += 1;
              stepActionLines.push(cmd.line);
              confirmed.push(cmd.line);
              records.push({
                cmdId: matched.commandId,
                command: cmd,
                verdict: {
                  outcome: "allow",
                  risk: 0.25,
                  reason: "live_typing_screened",
                  rule: "rule4_fast_decider",
                },
                executed: true,
              });
              continue;
            }

            const hasPriorActingInStep =
              stepActingExecuted > 0 ||
              queuedTasks.length > 0 ||
              stepParsedLines.length > 1;

            const stepProvenance: SkydiveActionProvenance =
              params.provenance ??
              (continuation
                ? "follow_continuation"
                : isInstantFastPath
                  ? "instant_command"
                  : "model_turn");

            const dispatchParsedCommand = (
              execCmd: ParsedCommand,
              opts?: {
                readonly steerHoldKey?: string;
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
                  targetBundleId: params.targetBundleId,
                  awaitCommandResults,
                  inputCaptureMonotonicMs: actionMeta?.capture_monotonic_ms,
                  inputCaptureNtpMs: actionMeta?.capture_ntp_ms,
                  useElapsedCreditForWait:
                    !hasPriorActingInStep &&
                    heldModifiers.size === 0 &&
                    activeSteeringKeys.size === 0,
                },
                records,
                {
                  heldModifiers,
                  isStepHalted: () => stepBatchHalted,
                  onHoldDispatched: (keys) => {
                    if (params.mode !== "dry-run") {
                      turn.held = {
                        mode: params.mode,
                        targetBundleId: params.targetBundleId,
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
                    lastDispatchSeq = this.#composition.frameSeq;
                    if (execCmd.verb !== "wait") {
                      timing.firstDispatchMs ??= Date.now() - stepStarted;
                    }
                  },
                  onResultTimeout: () => {
                    unknownEffect = "command_result_timeout";
                  },
                  onCommandBlocked: (verdict) => {
                    stepBatchHalted = true;
                    guideActionDenied = verdict.rule === "guide_mode";
                    generation.abort();
                    const msg = `Blocked (${verdict.reason}): ${execCmd.line}`;
                    feedback.push(msg);
                    stepErrors.push(msg);
                  },
                  onCommandExecuted: (cmdResult) => {
                    if (cmdResult?.completed_monotonic_ms !== undefined)
                      completedAt = cmdResult.completed_monotonic_ms;
                    if (
                      cmdResult?.post_state?.settled_frame_seq !== undefined
                    ) {
                      settledFrameSeqFromReceipt =
                        cmdResult.post_state.settled_frame_seq;
                    }
                    if (cmdResult?.aborted_at !== undefined) {
                      stepBatchHalted = true;
                      forceKeyframeNext = true;
                    }
                    if (cmdResult && !commandSucceeded(cmdResult)) {
                      stepBatchHalted = true;
                      generation.abort();
                      if (cmdResult.code === "effect_unknown")
                        unknownEffect = cmdResult.code;
                      // Older companions can finish a cancelled command before
                      // sending the input interruption. Never re-plan that action.
                      if (
                        cmdResult.code === "cancelled" &&
                        this.#activeTurn === turn &&
                        !turn.cancelledReason
                      ) {
                        this.cancelActiveTurn("command_cancelled");
                      }
                      const errCode =
                        cmdResult.code ?? cmdResult.error ?? "unknown_error";
                      const errMsg =
                        errCode === "stale_context"
                          ? "Command skipped (stale_context): user input or display changed after observation; re-plan from latest screen."
                          : `Command failed (${errCode}): ${execCmd.line}`;
                      feedback.push(errMsg);
                      stepErrors.push(errMsg);
                      return;
                    }

                    if (
                      execCmd.category === "acting" &&
                      execCmd.verb !== "inspect"
                    ) {
                      if (
                        execCmd.verb !== "wait" &&
                        params.mode !== "dry-run"
                      ) {
                        firstActionAtMs ??= Date.now();
                        if (cmdResult) {
                          timing.firstAckMs ??= Date.now() - stepStarted;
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
                        }
                      }
                      stepActingExecuted += 1;
                      stepActionLines.push(execCmd.line);
                      stepActingResults.push({
                        command: execCmd,
                        result: cmdResult,
                      });
                    } else if (execCmd.category === "guide") {
                      stepGuideExecuted += 1;
                    }

                    if (execCmd.verb === "note" && execCmd.text) {
                      notes.push(execCmd.text);
                    }
                    if (execCmd.verb === "done") {
                      doneSummary = execCmd.text ?? "Done";
                      activeSteeringKeys.clear();
                    }
                    if (execCmd.verb === "open") {
                      stepHadOpen = true;
                    }
                    if (execCmd.verb === "hold" && execCmd.keys) {
                      for (const k of execCmd.keys) heldModifiers.add(k);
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
                        ? `${execCmd.line} ("${axLabel.trim().slice(0, 32)}")`
                        : execCmd.line;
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
                  dispatchParsedCommand({
                    line: "wait 140",
                    verb: "wait",
                    category: "acting",
                    args: [140],
                    waitMs: 140,
                  });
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
            }
          }
        };

        const streamCtx = () => ({
          mode: params.mode,
          toGlobalPoint: (x: number, y: number) =>
            stepComposition.toGlobalPoint(x, y, effectiveSpace),
          // Enforce strict FIFO & confirm-gate ordering: LiveTyping is ONLY allowed when no prior
          // commands are queued/executing and no confirmation pill is pending in this step.
          allowLiveTyping:
            // A receipt covers one complete command. Partial typing cannot provide that guarantee.
            params.enableLiveTyping === true &&
            !awaitCommandResults &&
            !recoveryInspectOnly &&
            !this.#queue.isBusy &&
            !this.#pendingConfirm &&
            stepParsedLines.length === 0 &&
            !stepBatchHalted,
          protectedApp:
            isProtectedBundleId(this.#composition.frontmostBundleId) ||
            isProtectedBundleId(params.targetBundleId),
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
            .waitForTargetChange(
              stepAx,
              frame.meta,
              this.#turnTimeoutMs,
              signal,
            )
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
                this.#turnTimeoutMs,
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

        timing.inputReadyMs = Date.now() - stepStarted;
        let previousDeltaMs: number | undefined;
        let localLines = instantLines;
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
        const sourceChunks: AsyncIterable<string> = localLines
          ? (async function* () {
              yield `${localLines.join("\n")}\n`;
            })()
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
              const now = Date.now();
              if (previousDeltaMs === undefined) {
                watch.abort();
                firstOutputAtMs ??= now;
                timing.firstDeltaMs = now - stepStarted;
              } else {
                timing.maxDeltaGapMs = Math.max(
                  timing.maxDeltaGapMs ?? 0,
                  now - previousDeltaMs,
                );
              }
              previousDeltaMs = now;
              timing.deltaCount = (timing.deltaCount ?? 0) + 1;
            }
            const streamed = streamEmitter.pushChunk(chunk, streamCtx());
            emitStreamUpdates(streamed.updates);
            const handledStreamedTypes = streamed.completedLines
              .filter(
                (l): l is typeof l & { readonly streamedText: string } =>
                  l.streamedTypeHandled && l.streamedText !== undefined,
              )
              .map((l) => ({
                commandId: l.commandId,
                text: l.streamedText,
              }));
            await enqueueOutcomes(parser.push(chunk), handledStreamedTypes);
            if (generation.signal.aborted) break;
          }
          if (
            !turnAbort.signal.aborted &&
            !turn.cancelledReason &&
            !generation.signal.aborted
          ) {
            const flushedStream = streamEmitter.flush(streamCtx());
            emitStreamUpdates(flushedStream.updates);
            const handledStreamedTypes = flushedStream.completedLines
              .filter(
                (l): l is typeof l & { readonly streamedText: string } =>
                  l.streamedTypeHandled && l.streamedText !== undefined,
              )
              .map((l) => ({
                commandId: l.commandId,
                text: l.streamedText,
              }));
            await enqueueOutcomes(parser.flush(), handledStreamedTypes);
          }
        } catch (error) {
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
        } finally {
          watch.abort();
          if (!localLines)
            timing.modelMs = Math.max(
              0,
              Date.now() - stepStarted - (timing.labelReadMs ?? 0),
            );
          emitStreamUpdates(streamEmitter.cancelActive(streamCtx()));
        }
        await Promise.all(queuedTasks);
        if (!turnAbort.signal.aborted && !turn.cancelledReason) {
          await this.#queue.waitForIdle();
        }

        if (turn.cancelledReason || turnAbort.signal.aborted) {
          if (stepActionLines.length > 0) {
            history.push({
              assistantLines: `${stepActionLines.join("\n")}\n# interrupted`,
              outcome: `Interrupted (${turn.cancelledReason ?? "aborted"}) after executing: ${stepActionLines.join("; ")}.`,
            });
          }
          break;
        }

        if (this.#holdStaleInvalidated) {
          this.#holdStaleInvalidated = false;
          forceKeyframeNext = true;
          feedback.push(
            "Screen may have changed during speech hold; observe the latest screen before continuing.",
          );
          if (stepParsedLines.length > 0) {
            lastExecutedReceipt = `Execution receipt: ran ${stepActionLines.length} of ${stepParsedLines.length} planned lines (${stepActionLines.join("; ") || "none"}); remaining planned lines did NOT run due to speech hold.`;
          }
          if (stepActionLines.length > 0) {
            history.push({
              assistantLines: `${stepActionLines.join("\n")}\n# interrupted`,
              outcome: `Interrupted by speech hold after executing: ${stepActionLines.join("; ")}. Remaining planned lines did NOT run; inspect the new screen before continuing.`,
            });
          }
          continue;
        }

        if (this.#userInteractionYielded) {
          const scope = this.#lastUserInteractionScope;
          const yieldStartedMs = this.#nowMs();
          const quietWindowMs =
            scope === "pointer" ? 600 : scope === "keyboard" ? 800 : 1_000;
          const maxYieldWaitMs = 8_000;
          turn.timeout.pause();
          try {
            while (!turnAbort.signal.aborted && !turn.cancelledReason) {
              const now = this.#nowMs();
              const sinceLast = now - this.#lastUserInteractionAtMs;
              if (
                sinceLast >= quietWindowMs ||
                now - yieldStartedMs >= maxYieldWaitMs
              ) {
                break;
              }
              await new Promise<void>((resolve) => setTimeout(resolve, 50));
            }
          } finally {
            turn.timeout.resume();
          }
          if (turnAbort.signal.aborted || turn.cancelledReason) {
            break;
          }
          this.#userInteractionYielded = false;
          forceKeyframeNext = true;
          if (userYieldCount < 3) {
            userYieldCount += 1;
            effectiveMaxTurns = Math.min(maxTurns + 3, effectiveMaxTurns + 1);
          }
          feedback.push(
            `The user interacted with the computer (${scope}) during the previous step. Actions before the interruption were preserved; remaining unexecuted commands in that batch were skipped to avoid interference. Re-inspect the current screen and continue the task from the current state without repeating completed actions.`,
          );
          if (stepParsedLines.length > 0) {
            lastExecutedReceipt = `Execution receipt: ran ${stepActionLines.length} of ${stepParsedLines.length} planned lines (${stepActionLines.join("; ") || "none"}); remaining planned lines were yielded to user input.`;
          }
          if (stepActionLines.length > 0) {
            history.push({
              assistantLines: `${stepActionLines.join("\n")}\n# yielded_to_user`,
              outcome: `Yielded to user interaction (${scope}) after executing: ${stepActionLines.join("; ")}. Re-inspect the updated screen and continue.`,
            });
          }
          continue;
        }

        if (deferredLocalDoneCmd !== undefined) {
          if (
            canAcceptDoneLocally({
              step,
              singleActionConfirmed: params.singleActionConfirmed === true,
              actingResults: stepActingResults,
              aborted: stepBatchHalted,
              sawAnswerVerb: stepSawAnswer,
            })
          ) {
            doneSummary = deferredLocalDoneCmd.text ?? "Done";
            this.#cmdCounter += 1;
            records.push({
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
            this.#sink.sendLabelUpdated("done", doneSummary);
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

        // A missing receipt or unverified write might already have applied.
        // Stop the batch and never replay that input automatically.
        if (unknownEffect) {
          incompleteReason = unknownEffect;
          break;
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
          recoveryInspectOnly &&
          (!stepHadInspect || (!pendingInspectFrame && !pendingInspectJpeg))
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
        if (doneSummary !== undefined) {
          break;
        }

        // Record multi-turn history so the model advances rather than repeating Turn 1.
        if (stepParsedLines.length > 0) {
          consecutiveEmptyTurns = 0;
          consecutiveFormatErrors = 0;
          lastExecutedReceipt = stepBatchHalted
            ? `Execution receipt: ran ${stepActionLines.length} of ${stepParsedLines.length} planned lines (${stepActionLines.join("; ") || "none"}); remaining planned lines did NOT run.`
            : `Execution receipt: ran lines 1..${stepParsedLines.length} (${stepParsedLines.join("; ")}).`;
          if (stepBatchHalted) {
            forceKeyframeNext = true;
          }
          const committedAssistantLines =
            stepBatchHalted &&
            stepActionLines.length > 0 &&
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
              : `Executed successfully: ${stepParsedLines.join("; ")}.${steerStatusNote} Do NOT repeat these commands; inspect the new screenshot and perform the next step (or emit done "summary" if complete).`;
          history.push({
            assistantLines: committedAssistantLines,
            outcome: outcomeNote,
          });
        } else if (stepParseErrors === 0) {
          consecutiveEmptyTurns += 1;
          consecutiveFormatErrors = 0;
          feedback.push(
            'No DSL commands were emitted. Reply immediately with 1-6 valid DSL command lines (no prose, no empty output), or done "summary" if complete.',
          );
          if (consecutiveEmptyTurns >= 3 || step >= maxTurns) {
            incompleteReason = "empty_response";
            break;
          }
          continue;
        } else {
          consecutiveEmptyTurns = 0;
          consecutiveFormatErrors += 1;
          feedback.push(
            stepSawPlaceholderRefError
              ? 'Format rescue: literal placeholder refs like "#N" are invalid. Use a real element number from the AX list (e.g. click #3) or numeric X Y coordinates (e.g. click 500 300 left).'
              : 'Format rescue: your reply contained prose or invalid syntax instead of Skydive DSL. Reply ONLY with 1-4 raw DSL command lines (e.g. click 500 300 left, press cmd+l, or done "summary"). No explanations or markdown.',
          );
          if (consecutiveFormatErrors >= 2 || step >= maxTurns) {
            incompleteReason = "parse_error";
            break;
          }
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

        if (step < maxTurns) {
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
            const waitStart = Date.now();
            const afterDispatch = (f: CompleteFrame) =>
              f.frameGen === turn.frameGen &&
              f.seq > lastDispatchSeq &&
              (completedAt === undefined ||
                f.meta.capture_monotonic_ms === undefined ||
                f.meta.capture_monotonic_ms >= completedAt);
            const regularFrame = (f: CompleteFrame) =>
              f.meta.tile_budget_tier !== "inspect" && afterDispatch(f);
            const preSettled =
              settledFrameSeqFromReceipt !== undefined
                ? this.#frameRing.latestComplete(
                    (f) =>
                      f.seq === settledFrameSeqFromReceipt &&
                      f.frameGen === turn.frameGen &&
                      f.meta.tile_budget_tier !== "inspect",
                  )
                : undefined;
            const effectiveSettleTimeoutMs = stepHadOpen
              ? Math.max(settleTimeoutMs, 1_500)
              : activeSteeringKeys.size > 0 && !stepBatchHalted
                ? Math.min(settleTimeoutMs, 240)
                : settleTimeoutMs;
            let postFrame =
              preSettled ??
              (await this.#frameRing.waitForFrame(
                regularFrame,
                effectiveSettleTimeoutMs,
                turnAbort.signal,
              ));
            if (turnAbort.signal.aborted) break;
            if (!postFrame && needsFrame) {
              // Older companions may suppress an unchanged screen. Request a real refresh.
              const requestId = "refresh-" + ++this.#inspectCounter;
              if (
                this.#sink.sendInspectRequest &&
                this.#sink.sendInspectRequest({
                  request_id: requestId,
                  tier: "inspect",
                  capture_monotonic_ms: completedAt,
                }) !== false
              ) {
                postFrame = await this.#frameRing.waitForFrame(
                  (f) =>
                    afterDispatch(f) &&
                    (f.meta.request_id === requestId ||
                      f.meta.request_id === undefined),
                  1_200,
                  turnAbort.signal,
                );
                if (postFrame?.meta.tile_budget_tier === "inspect")
                  pendingInspectFrame = postFrame;
              }
              if (!postFrame) {
                incompleteReason = "no_post_action_frame";
                break;
              }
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
              // The companion can send duplicate pixels without repeating the AX scan.
              // Use the latest image but accept scans from the first eligible frame.
              minAxFrame =
                this.#frameRing.earliestComplete(
                  (f) =>
                    regularFrame(f) &&
                    f.seq <= postSeq &&
                    f.meta.capture_pid === pid &&
                    f.meta.capture_bundle_id === bundleId,
                )?.seq ?? postSeq;
              if (
                stepAx &&
                pid !== undefined &&
                !(
                  activeSteeringKeys.size > 0 &&
                  stepUsedSteer &&
                  stepOnlySteerActions
                )
              ) {
                // A short AX scan often lands just after the JPEG. Never carry a
                // pre-action table into the next decision if the scan is slow.
                const axStart = Date.now();
                const latest = await this.#frameRing.waitForAx(
                  (ax) => ax.target_pid === pid && ax.frame_seq >= minAxFrame,
                  follow ? 120 : 55,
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
                timing.axWaitMs = Date.now() - axStart;
              }
            }
            timing.settleMs = Date.now() - waitStart;
            timing.postFrameSeq = postFrame?.seq;
            if (
              completedAt !== undefined &&
              postFrame?.meta.capture_monotonic_ms !== undefined
            ) {
              timing.captureAfterAckMs =
                postFrame.meta.capture_monotonic_ms - completedAt;
            }
            const observedJpeg =
              postFrame?.jpeg ?? this.#frameRing.latestComplete()?.jpeg;
            if (observedJpeg && observedJpeg.byteLength > 256) {
              const postHash = createHash("sha256")
                .update(observedJpeg)
                .digest("hex");
              const seenPreviously = recentFrameHashes.includes(postHash);
              lastPostFrameWasNovel = !seenPreviously;
              recentFrameHashes.push(postHash);
              if (recentFrameHashes.length > 8) {
                recentFrameHashes.shift();
              }
              if (
                lastActingFrameHash !== undefined &&
                postHash === lastActingFrameHash
              ) {
                unchangedScreenStreak += 1;
                if (unchangedScreenStreak >= 4) {
                  incompleteReason = "stuck_screen";
                  this.#logger.warn("skydive.planner.stuck_screen_guard", {
                    step,
                    unchangedScreenStreak,
                  });
                  break;
                }
                if (unchangedScreenStreak >= 2) {
                  feedback.push(
                    `Warning: the screen has not visually changed across your last ${unchangedScreenStreak} acting turns. The target app may be paused, ended, frozen, or unfocused—adapt your action or emit done "summary".`,
                  );
                }
              } else {
                lastActingFrameHash = postHash;
                unchangedScreenStreak = 0;
              }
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
              if (cycleLen >= 2 && lastPostFrameWasNovel) {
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

      if (turn.cancelledReason) {
        if (this.#activeTurn === turn) {
          const nextState: SkydiveBuddyState =
            turn.cancelledReason === "user_takeover" ? "paused" : "idle";
          this.#sink.sendLabelUpdated(
            nextState,
            `Stopped (${turn.cancelledReason})`,
          );
        }
        return {
          turnId,
          ok: false,
          cancelledReason: turn.cancelledReason,
          telemetry: buildTelemetry(),
          records,
          parseErrors,
        };
      }

      const hadDone = records.some(
        (r) => r.command.verb === "done" && r.executed,
      );
      const needsVerification =
        needsFrame && (params.mode === "drive" || params.mode === "background");
      if (!hadDone && needsVerification)
        incompleteReason ??= "unverified_result";
      if (incompleteReason && !hadDone) {
        if (this.#activeTurn === turn)
          this.#sink.sendLabelUpdated(
            "error",
            "Task incomplete",
            incompleteReason,
          );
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
        if (hadDone) this.#sink.sendLabelUpdated("done", doneSummary ?? "Done");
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
      if (turn.cancelledReason) {
        return {
          turnId,
          ok: false,
          cancelledReason: turn.cancelledReason,
          telemetry: buildTelemetry(),
          records,
          parseErrors,
        };
      }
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
      this.#releaseHeldInputs(turn);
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
    const cmdId = "cmd-" + ++this.#cmdCounter;
    const payload: ComputerCommandsData = {
      cmd_id: cmdId,
      mode: held.mode,
      frame_seq: this.#composition.frameSeq,
      frame_gen: turn.frameGen,
      target_bundle_id: held.targetBundleId,
      batch_seq: ++this.#batchSeq,
      cmds: [{ line: "release all", verb: "release", args: ["all"] }],
    };
    if (held.awaitCommandResults) {
      this.#pendingRelease = { cmdId, receipt: this.#sendWithReceipt(payload) };
    } else {
      this.#sink.sendCommands(payload);
    }
  }

  #waitForRelease(
    pending: { receipt: Promise<ComputerCommandResultsData> },
    signal: AbortSignal,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      void pending.receipt.then((result) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) return;
        if (this.#pendingRelease === pending) this.#pendingRelease = undefined;
        resolve(commandSucceeded(result));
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
    },
    records: ExecutedCommandRecord[],
    callbacks: {
      readonly heldModifiers: ReadonlySet<string>;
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
    const indexedTarget =
      command.elementIndex === undefined
        ? undefined
        : ax?.elements.find((el) => el.n === command.elementIndex);
    let click: { readonly x: number; readonly y: number } | undefined;
    if (
      command.verb === "click" ||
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
    const observedTargetElement =
      click && ax
        ? this.#frameRing.findAxElementAtPoint(click.x, click.y, ax)
        : undefined;
    const liveClickTarget = () => {
      const current = this.#frameRing.latestAx;
      if (
        !click ||
        !current ||
        (composition.capturePid !== undefined &&
          current.target_pid !== composition.capturePid)
      )
        return observedTargetElement;
      return this.#frameRing.findAxElementAtPoint(click.x, click.y, current);
    };
    let assessedClickTarget: AxElementEntry | undefined;

    return this.#queue.enqueue({
      isCancelled: callbacks.isStepHalted,
      cmdId,
      command,
      onSafetyStarted: (id) => {
        this.#sink.sendSafetyStarted(id);
      },
      assess: (signal) => {
        assessedClickTarget = liveClickTarget();
        const targetElement = assessedClickTarget ?? indexedTarget;
        const targetIsSecureElement =
          command.elementIndex !== undefined &&
          ax !== undefined &&
          getStrippedSecureIndices(ax).has(command.elementIndex);
        return this.#safetyGate.assess(
          command,
          {
            mode: params.mode,
            actionId,
            provenance: params.provenance,
            frontmostBundleId: this.#composition.frontmostBundleId,
            frontmostApp: this.#composition.frontmostApp,
            targetBundleId: params.targetBundleId ?? ax?.target_bundle_id,
            secureInput: this.#composition.secureInput,
            targetIsSecureElement,
            targetElement: targetElement ?? observedTargetElement,
            observedTargetElement,
            heldModifiers: [...callbacks.heldModifiers],
          },
          signal,
        );
      },
      onSafetyFinished: (id, verdict) => {
        this.#sink.sendSafetyFinished(id, verdict);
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
        if (turn === this.#activeTurn)
          this.cancelActiveTurn(reason ?? "confirm_denied");
        records.push({
          cmdId,
          command,
          verdict,
          executed: false,
        });
      },
      requestConfirm: (id, cmd, verdict, signal) => {
        this.#confirmCounter += 1;
        const confirmId = `cfm-${this.#confirmCounter}`;
        const sessionId = this.#getSessionId?.();
        const currentCaps = this.#getCompanionCapabilities?.();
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
        const binding: ConfirmTokenBinding = {
          sessionId,
          turnId: turn.turnId,
          actionId,
          expiresAtMs,
        };
        turn.timeout.pause();
        this.#sink.sendLabelUpdated("waiting", "Confirmation required");
        this.#sink.sendConfirmRequest(
          confirmId,
          id,
          `${cmd.line} (${verdict.reason})`,
          CONFIRM_COUNTDOWN_SECONDS,
          binding,
        );

        return new Promise<ConfirmPromptOutcome>((resolve) => {
          const onAbort = (): void => {
            if (this.#pendingConfirm?.confirmId === confirmId) {
              this.#pendingConfirm = undefined;
            }
            if (pending.timer) clearTimeout(pending.timer);
            this.#rememberConsumedConfirmTokens(confirmId, actionId);
            turn.timeout.resume();
            resolve({
              approved: false,
              cancelReason: turn.cancelledReason ?? "aborted",
            });
          };

          const timer = setTimeout(() => {
            if (this.#pendingConfirm?.confirmId === confirmId) {
              this.#pendingConfirm = undefined;
            }
            this.#rememberConsumedConfirmTokens(confirmId, actionId);
            signal.removeEventListener("abort", onAbort);
            turn.timeout.resume();
            resolve({ approved: false, cancelReason: "confirm_expired" });
          }, ttlMs);
          timer.unref();

          const pending: PendingConfirm = {
            confirmId,
            cmdId: id,
            sessionId,
            turnId: turn.turnId,
            actionId,
            requiresStrictBinding,
            expiresAtMs,
            expiresAtMonoMs,
            timer,
            resolve: (outcome) => {
              signal.removeEventListener("abort", onAbort);
              resolve(outcome);
            },
          };

          if (signal.aborted) {
            clearTimeout(timer);
            this.#rememberConsumedConfirmTokens(confirmId, actionId);
            turn.timeout.resume();
            resolve({
              approved: false,
              cancelReason: turn.cancelledReason ?? "aborted",
            });
            return;
          }

          this.#pendingConfirm = pending;
          signal.addEventListener("abort", onAbort, { once: true });
        });
      },
      execute: async (verdict) => {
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
        const fenceResult = this.#fence.check(turnFrameGen);
        if (!fenceResult.ok) {
          records.push({
            cmdId,
            command,
            verdict,
            executed: false,
          });
          this.cancelActiveTurn("stale_display_frame");
          return;
        }

        // Observation-timestamp freshness guard (pre-dispatch stale_context rejection).
        if (
          command.category === "acting" ||
          command.elementIndex !== undefined
        ) {
          const isStaleMono =
            params.inputCaptureMonotonicMs !== undefined &&
            this.#lastInterruptMonotonicMs > 0 &&
            params.inputCaptureMonotonicMs < this.#lastInterruptMonotonicMs;
          const isStaleNtp =
            params.inputCaptureMonotonicMs === undefined &&
            params.inputCaptureNtpMs !== undefined &&
            this.#lastInterruptNtpMs > 0 &&
            params.inputCaptureNtpMs < this.#lastInterruptNtpMs;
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
          const live = liveClickTarget();
          const replaced =
            (isPressTarget(live) && !assessedClickTarget) ||
            [observedTargetElement, assessedClickTarget].some(
              (prior) =>
                prior &&
                (isPressTarget(prior) || isPressTarget(live)) &&
                (prior.role !== live?.role ||
                  prior.name !== live.name ||
                  live.enabled === false),
            );
          const expectedOwner = params.observation.canvasOwner;
          const liveFrame = this.#frameRing.latestComplete();
          const liveAx = this.#frameRing.latestAx;
          const changedCanvas =
            expectedOwner !== undefined &&
            (!liveFrame ||
              !liveAx ||
              liveAx.frame_seq !== liveFrame.seq ||
              drawingSurface(liveAx, liveFrame.meta)?.owner !== expectedOwner);
          if (
            replaced ||
            changedCanvas ||
            (params.binding && !this.#bindingIsCurrent(params.binding)) ||
            isStaleMono ||
            isStaleNtp ||
            appChanged ||
            processChanged ||
            unknownElement ||
            this.#composition.secureInput ||
            isProtectedBundleId(this.#composition.frontmostBundleId)
          ) {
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
            callbacks.onCommandExecuted(skippedResult);
            return;
          }
        }

        const useElapsedCredit = params.useElapsedCreditForWait === true;
        const item = this.#buildCommandItem(
          params.observation,
          command,
          params.coordinateSpace,
          params.inputCaptureMonotonicMs,
          params.inputCaptureNtpMs,
          useElapsedCredit,
          params.binding?.kind === "element"
            ? params.binding.source
            : undefined,
        );
        if (
          command.verb === "hold" &&
          command.keys &&
          command.keys.length > 0
        ) {
          callbacks.onHoldDispatched?.(command.keys);
        }
        callbacks.onDispatch();
        const cmdResult = await this.#dispatchCommand(
          params.observation,
          cmdId,
          command,
          params.readLabelsAfter ? { ...item, read_labels_after: true } : item,
          params.mode,
          params.coordinateSpace,
          turnFrameGen,
          params.targetBundleId,
          params.awaitCommandResults,
          callbacks.onResultTimeout,
          params.inputCaptureMonotonicMs,
          params.inputCaptureNtpMs,
          useElapsedCredit,
        );
        records.push({
          cmdId,
          command,
          verdict,
          executed: !cmdResult || commandSucceeded(cmdResult),
          globalCommand: item,
          commandResult: cmdResult,
        });
        callbacks.onCommandExecuted(cmdResult);
      },
    });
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
    if (!this.#sink.sendInspectRequest) return;
    for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
      const id = "labels-" + ++this.#inspectCounter;
      if (
        this.#sink.sendInspectRequest({
          request_id: id,
          tier: "standard",
          rect: surface.area,
          read_labels: true,
        }) === false
      )
        return;
      const frame = await this.#frameRing.waitForFrame(
        (f) => f.meta.request_id === id,
        550,
        signal,
      );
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
    inputCaptureMonotonicMs?: number,
    inputCaptureNtpMs?: number,
    useElapsedCreditForWait = true,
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
    if (
      command.verb === "wait" &&
      useElapsedCreditForWait &&
      command.waitMs !== undefined &&
      inputCaptureMonotonicMs === undefined &&
      inputCaptureNtpMs !== undefined
    ) {
      // TS-side fallback elapsed_credit deduction when companion has not sent monotonic timestamps.
      const remaining = Math.max(
        0,
        Math.round(
          command.waitMs - Math.max(0, Date.now() - inputCaptureNtpMs),
        ),
      );
      args = [remaining];
    }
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
  ): Promise<ComputerCommandResultsData> {
    const cmdId = payload.cmd_id;
    return new Promise((resolve) => {
      // Native sleep consumes its own budget. The task deadline still applies.
      const timer = setTimeout(() => {
        this.#pendingResults.delete(cmdId);
        onResultTimeout?.();
        resolve({ cmd_id: cmdId, ok: false, error: "command_result_timeout" });
        this.#notifyIfCommandReceiptsDrained();
      }, this.#commandResultTimeoutMs + waitMs);
      timer.unref();
      this.#pendingResults.set(cmdId, { cmdId, resolve, timer });
      try {
        if (this.#sink.sendCommands(payload) === false) {
          this.handleCommandResult({
            cmd_id: cmdId,
            ok: false,
            error: "command_not_sent",
          });
        }
      } catch {
        this.handleCommandResult({
          cmd_id: cmdId,
          ok: false,
          code: "effect_unknown",
        });
      }
    });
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
    inputCaptureMonotonicMs?: number,
    inputCaptureNtpMs?: number,
    useElapsedCreditForWait = true,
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
        this.#sink.sendLabelUpdated("working", command.text ?? "");
        return undefined;
      case "note":
        this.#sink.sendLabelUpdated("working", command.text ?? "");
        return undefined;
      case "done":
        // Publish only after the provider completes and the command queue drains.
        return undefined;
      case "clear":
        this.#sink.sendInkClear();
        return undefined;
      case "point": {
        const pt = item.target ?? { x: 0, y: 0 };
        this.#sink.sendInkDraw({
          shape: "label",
          rect: [pt.x, pt.y, 1, 1],
          text: command.text,
          ttl_ms: 8_000,
        });
        return undefined;
      }
      case "label": {
        const pt = item.target ?? { x: 0, y: 0 };
        this.#sink.sendInkDraw({
          shape: "label",
          rect: [pt.x, pt.y, 1, 1],
          text: command.text,
          ttl_ms: 8_000,
        });
        return undefined;
      }
      case "step": {
        const pt = item.target ?? { x: 0, y: 0 };
        const badge = command.text
          ? `${command.stepNumber ?? 1}. ${command.text}`
          : String(command.stepNumber ?? 1);
        this.#sink.sendInkDraw({
          shape: "step",
          rect: [pt.x - 14, pt.y - 14, 28, 28],
          text: badge,
          ttl_ms: 8_000,
        });
        return undefined;
      }
      case "circle": {
        if (command.elementIndex !== undefined) {
          const axEl = ax?.elements.find((el) => el.n === command.elementIndex);
          if (axEl) {
            const [x, y, w, h] = axEl.bounds;
            const r = Math.max(16, Math.hypot(w, h) / 2);
            const cx = x + w / 2;
            const cy = y + h / 2;
            this.#sink.sendInkDraw({
              shape: "circle",
              rect: [cx - r, cy - r, r * 2, r * 2],
              text: command.text,
              ttl_ms: 8_000,
            });
            return undefined;
          }
        }
        const raw = command.rect ?? [0, 0, 40, 40];
        const global = composition.toGlobalRect(
          raw[0],
          raw[1],
          raw[2],
          raw[3],
          space,
        );
        this.#sink.sendInkDraw({
          shape: "circle",
          rect: [global.x, global.y, global.width, global.height],
          text: command.text,
          ttl_ms: 8_000,
        });
        return undefined;
      }
      case "arrow": {
        const start = item.target ?? { x: 0, y: 0 };
        const end = item.end_target ?? { x: start.x, y: start.y };
        this.#sink.sendInkDraw({
          shape: "arrow",
          rect: [start.x, start.y, 1, 1],
          end: [end.x, end.y],
          text: command.text,
          ttl_ms: 8_000,
        });
        return undefined;
      }
      case "highlight": {
        if (command.elementIndex !== undefined) {
          const axEl = ax?.elements.find((el) => el.n === command.elementIndex);
          if (axEl) {
            const [x, y, w, h] = axEl.bounds;
            this.#sink.sendInkDraw({
              shape: "highlight",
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
          shape: "highlight",
          rect: [global.x, global.y, global.width, global.height],
          text: command.text,
          ttl_ms: 4_000,
        });
        return undefined;
      }
      default: {
        this.#sink.sendLabelUpdated("working", command.verb);
        this.#batchSeq += 1;
        const payload: ComputerCommandsData = {
          cmd_id: cmdId,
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
              ? useElapsedCreditForWait
                ? "elapsed_credit"
                : "fixed"
              : undefined,
        };
        // The offline settings diagnostic has no companion. A connected dry run still requests receipts.
        if (mode === "dry-run" && !awaitCommandResults) return undefined;
        if (awaitCommandResults) {
          return this.#sendWithReceipt(
            payload,
            mode === "dry-run" ? 0 : command.waitMs,
            onResultTimeout,
          );
        }
        if (this.#sink.sendCommands(payload) === false) {
          return { cmd_id: cmdId, ok: false, error: "command_not_sent" };
        }
        return undefined;
      }
    }
  }
}
