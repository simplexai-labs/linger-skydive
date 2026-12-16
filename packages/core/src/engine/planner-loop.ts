import { createHash } from "node:crypto";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  resolveEffectiveCoordinateSpace,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import {
  assertVisionSupport,
  type ModelAdapter,
  type ModelTurnUsage,
  type PlannerTurnInput,
  type TurnHistoryEntry,
} from "../models/adapters.js";
import { LineParser, type ParsedCommand } from "../parser/line-parser.js";
import {
  CONFIRM_COUNTDOWN_SECONDS,
  createNoopLogger,
  isProtectedBundleId,
  type ComputerCommandItem,
  type ComputerCommandsData,
  type ComputerCommandResultsData,
  type ComputerInspectRequestData,
  type ConfirmResponseData,
  type InkDrawData,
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
import type { AppNotesStore } from "../settings/app-notes.js";
import { ContextCompactor } from "./context-compactor.js";
import { StreamingCommandEmitter } from "./streaming-emitter.js";

export interface PlannerDispatchSink {
  sendLabelUpdated(
    state: SkydiveBuddyState,
    label: string,
    detail?: string,
  ): void;
  sendSafetyStarted(cmdId: string): void;
  sendSafetyFinished(cmdId: string, verdict: SafetyVerdict): void;
  sendCommands(data: ComputerCommandsData): boolean | void;
  sendInspectRequest?(data: ComputerInspectRequestData): boolean | void;
  sendConfirmRequest(
    confirmId: string,
    cmdId: string,
    summary: string,
    countdownS: number,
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

export interface TurnTelemetry {
  readonly turnsUsed: number;
  readonly ttftMs?: number;
  readonly ttfaMs?: number;
  readonly totalMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly parseErrorCount: number;
  readonly compactionWindowIndex?: number;
  readonly instantFastPath?: boolean;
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
}

interface PendingConfirm {
  readonly confirmId: string;
  readonly cmdId: string;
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
  readonly frameGen: number;
  readonly bundleId: string | undefined;
  cancelledReason: string | undefined;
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

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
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
  readonly #queue = new TurnExecutionQueue();

  #turnCounter = 0;
  #cmdCounter = 0;
  #batchSeq = 0;
  #inspectCounter = 0;
  #confirmCounter = 0;
  #lastInterruptMonotonicMs = 0;
  #lastInterruptNtpMs = 0;
  #activeTurn: ActiveTurnState | undefined;
  #pendingConfirm: PendingConfirm | undefined;
  #pendingResults = new Map<string, PendingCommandResult>();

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
  }

  get isRunning(): boolean {
    return this.#activeTurn !== undefined;
  }

  get hasPendingConfirm(): boolean {
    return this.#pendingConfirm !== undefined;
  }

  get isTurnTimeoutPaused(): boolean {
    return this.#activeTurn?.timeout.isPaused ?? false;
  }

  getModelAdapter(): ModelAdapter {
    return this.#model;
  }

  setModelAdapter(model: ModelAdapter): void {
    this.#model = model;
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

  handleConfirmResponse(data: ConfirmResponseData): boolean {
    const pending = this.#pendingConfirm;
    if (!pending || pending.confirmId !== data.confirm_id) {
      return false;
    }
    this.#pendingConfirm = undefined;
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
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
    return true;
  }

  cancelActiveTurn(reason: string): void {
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
      pending.resolve({ approved: false, cancelReason: reason });
    }

    for (const [cmdId, entry] of this.#pendingResults.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ cmd_id: cmdId, ok: false, error: reason });
    }
    this.#pendingResults.clear();

    this.#queue.cancelAll(reason);
    if (turn) {
      turn.timeout.clear();
      turn.abort.abort(new Error(reason));
    }
  }

  onDisplayOrAppStateChanged(
    newFrameGen: number,
    newFrontmostBundleId?: string,
  ): void {
    const turn = this.#activeTurn;
    if (!turn) return;
    if (newFrameGen > turn.frameGen) {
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
    readonly targetBundleId?: string;
    readonly maxTurns?: number;
    readonly settleTimeoutMs?: number;
    readonly awaitCommandResults?: boolean;
    readonly enableLiveTyping?: boolean;
    readonly scriptedInstantLines?: readonly string[];
  }): Promise<TurnRunResult> {
    if (this.#activeTurn) {
      this.cancelActiveTurn("superseded_by_new_turn");
    }

    const startedAtMs = Date.now();
    this.#turnCounter += 1;
    const turnId = `turn-${this.#turnCounter}`;
    const turnFrameGen = this.#composition.frameGen;
    const turnBundleId =
      params.targetBundleId ?? this.#composition.frontmostBundleId;

    const isInstantFastPath =
      params.scriptedInstantLines !== undefined &&
      params.scriptedInstantLines.length > 0;

    const effectiveSpace = resolveEffectiveCoordinateSpace(
      params.coordinateSpace,
      this.#model.provider,
    );
    const maxTurns = isInstantFastPath
      ? 1
      : Math.max(
          1,
          params.maxTurns ??
            this.#defaultMaxTurns ??
            (this.#model.provider === "fake" ? 1 : 8),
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
    const history: TurnHistoryEntry[] = [];
    const compactor = new ContextCompactor();
    const heldModifiers = new Set<string>();
    let pendingInspectJpeg: Uint8Array | undefined;
    let pendingInspectRect:
      | readonly [number, number, number, number]
      | undefined;

    let turnsUsed = 0;
    let firstTtftMs: number | undefined;
    let firstActionAtMs: number | undefined;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let doneSummary: string | undefined;
    let lastActionSignature = "";
    let repeatSignatureCount = 0;
    let lastActingFrameHash: string | undefined;
    let unchangedScreenStreak = 0;
    let consecutiveEmptyTurns = 0;
    let dispatchedAnyHold = false;

    const buildTelemetry = (): TurnTelemetry => ({
      turnsUsed,
      ttftMs: firstTtftMs,
      ttfaMs:
        firstActionAtMs !== undefined
          ? Math.max(0, firstActionAtMs - startedAtMs)
          : undefined,
      totalMs: Math.max(0, Date.now() - startedAtMs),
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      parseErrorCount: parseErrors.length,
      compactionWindowIndex: compactor.windowIndex,
      instantFastPath: isInstantFastPath ? true : undefined,
    });

    try {
      for (let step = 1; step <= maxTurns; step += 1) {
        if (turnAbort.signal.aborted || turn.cancelledReason) break;

        turnsUsed = step;
        this.#sink.sendLabelUpdated(
          "thinking",
          isInstantFastPath
            ? "Executing"
            : maxTurns > 1
              ? `Planning (${step}/${maxTurns})`
              : "Planning",
        );

        const frameVersionBefore = this.#frameRing.frameVersion;
        const axVersionBefore = this.#frameRing.axVersion;
        const latestFrame = this.#frameRing.latestFrame;
        const stepCaptureMonotonicMs = latestFrame?.meta?.capture_monotonic_ms;
        const stepCaptureNtpMs = latestFrame?.meta?.capture_ntp_ms;

        const activeAppName =
          params.mode === "background"
            ? (params.targetBundleId ??
              this.#frameRing.latestAx?.target_bundle_id ??
              latestFrame?.meta?.frontmost_app)
            : (latestFrame?.meta?.frontmost_app ??
              latestFrame?.meta?.frontmost_bundle_id);

        const compacted = compactor.compactIfNeeded(
          history,
          notes,
          activeAppName,
        );
        if (compacted.didCompact) {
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

        const stepInput: PlannerTurnInput = {
          turnId: maxTurns > 1 ? `${turnId}-s${step}` : turnId,
          userText: params.userText,
          mode: params.mode,
          coordinateSpace: effectiveSpace,
          requiresVision: params.requiresVision,
          frameJpeg: latestFrame?.jpeg,
          frameMeta: latestFrame?.meta,
          axElements: this.#frameRing.latestAx,
          systemPrompt: params.systemPrompt,
          turnNumber: maxTurns > 1 ? step : undefined,
          maxTurns: maxTurns > 1 ? maxTurns : undefined,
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
          },
        };
        pendingInspectJpeg = undefined;
        pendingInspectRect = undefined;

        const parser = new LineParser({
          coordinateSpace: effectiveSpace,
          maxWidth:
            effectiveSpace === "norm1000" ? 1000 : this.#composition.pixelWidth,
          maxHeight:
            effectiveSpace === "norm1000"
              ? 1000
              : this.#composition.pixelHeight,
        });
        const streamEmitter = new StreamingCommandEmitter();
        const emitStreamUpdates = (
          updates: readonly StreamingCommandUpdate[],
        ): void => {
          if (updates.length === 0) return;
          this.#cmdCounter += 1;
          this.#batchSeq += 1;
          this.#sink.sendCommands({
            cmd_id: `cmd-stream-${this.#cmdCounter}`,
            mode: params.mode,
            frame_seq: this.#composition.frameSeq,
            frame_gen: turn.frameGen,
            target_bundle_id: params.targetBundleId,
            cmds: [],
            batch_seq: this.#batchSeq,
            input_capture_monotonic_ms: stepCaptureMonotonicMs,
            input_capture_ntp_ms: stepCaptureNtpMs,
            stream_updates: updates,
          });
        };

        let stepSawDone = false;
        let stepHadInspect = false;
        let stepHadOpen = false;
        let stepBatchHalted = false;
        let stepParseErrors = 0;
        let stepActingExecuted = 0;
        let stepGuideExecuted = 0;
        const stepParsedLines: string[] = [];
        const stepActionLines: string[] = [];
        const stepErrors: string[] = [];
        let pendingInspectGlobalRect:
          | readonly [number, number, number, number]
          | undefined;
        let preInspectFrameSeq = this.#composition.frameSeq;

        const queuedTasks: Array<Promise<boolean>> = [];

        const enqueueOutcomes = (
          outcomes: ReturnType<LineParser["push"]>,
          handledStreamedTypes: Array<{
            readonly commandId: string;
            readonly text: string;
          }> = [],
        ): void => {
          for (const outcome of outcomes) {
            if (
              turn.abort.signal.aborted ||
              turn.cancelledReason ||
              stepSawDone ||
              stepBatchHalted
            ) {
              break;
            }
            if (!outcome.ok) {
              stepParseErrors += 1;
              parseErrors.push({
                line: outcome.line,
                code: outcome.code,
                error: outcome.error,
              });
              feedback.push(
                `Parse error (${outcome.code}): ${outcome.error} for line "${outcome.line.slice(0, 80)}"`,
              );
              this.#logger.warn("skydive.parser.rejected_line", {
                code: outcome.code,
              });
              continue;
            }

            const cmd = outcome.command;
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
            const task = this.#enqueueParsedCommand(
              turn,
              cmd,
              {
                mode: params.mode,
                coordinateSpace: effectiveSpace,
                targetBundleId: params.targetBundleId,
                awaitCommandResults:
                  params.awaitCommandResults ?? this.#awaitCommandResults,
                inputCaptureMonotonicMs: stepCaptureMonotonicMs,
                inputCaptureNtpMs: stepCaptureNtpMs,
                useElapsedCreditForWait:
                  !hasPriorActingInStep && heldModifiers.size === 0,
              },
              records,
              {
                heldModifiers,
                isStepHalted: () => stepBatchHalted,
                onHoldDispatched: (keys) => {
                  dispatchedAnyHold = true;
                  for (const k of keys) heldModifiers.add(k);
                },
                onCommandBlocked: (verdict) => {
                  const msg = `Blocked (${verdict.reason}): ${cmd.line}`;
                  feedback.push(msg);
                  stepErrors.push(msg);
                },
                onCommandExecuted: (cmdResult) => {
                  if (cmd.category === "acting") {
                    if (firstActionAtMs === undefined) {
                      firstActionAtMs = Date.now();
                    }
                    stepActingExecuted += 1;
                    stepActionLines.push(cmd.line);
                  } else if (cmd.category === "guide") {
                    stepGuideExecuted += 1;
                  }

                  if (cmd.verb === "note" && cmd.text) {
                    notes.push(cmd.text);
                  }
                  if (cmd.verb === "done") {
                    doneSummary = cmd.text ?? "Done";
                  }
                  if (cmd.verb === "open") {
                    stepHadOpen = true;
                  }
                  if (cmd.verb === "hold" && cmd.keys) {
                    for (const k of cmd.keys) heldModifiers.add(k);
                  } else if (cmd.verb === "release" && cmd.keys) {
                    for (const k of cmd.keys) {
                      if (k === "all") {
                        heldModifiers.clear();
                      } else {
                        heldModifiers.delete(k);
                      }
                    }
                  }

                  if (
                    cmdResult &&
                    (!cmdResult.ok || cmdResult.status === "skipped")
                  ) {
                    stepBatchHalted = true;
                    const errCode =
                      cmdResult.code ?? cmdResult.error ?? "unknown_error";
                    const errMsg =
                      errCode === "stale_context"
                        ? "Command skipped (stale_context): user input or display changed after observation; re-plan from latest screen."
                        : `Command failed (${errCode}): ${cmd.line}`;
                    feedback.push(errMsg);
                    stepErrors.push(errMsg);
                    return;
                  }

                  confirmed.push(cmd.line);

                  if (cmd.verb === "inspect") {
                    stepHadInspect = true;
                    preInspectFrameSeq = this.#composition.frameSeq;
                    if (cmd.rect) {
                      const gr = this.#composition.toGlobalRect(
                        cmd.rect[0],
                        cmd.rect[1],
                        cmd.rect[2],
                        cmd.rect[3],
                        effectiveSpace,
                      );
                      pendingInspectGlobalRect = [
                        gr.x,
                        gr.y,
                        gr.width,
                        gr.height,
                      ];
                      pendingInspectRect = cmd.rect;
                    }
                    if (cmdResult?.crop_jpeg_base64) {
                      try {
                        pendingInspectJpeg = Buffer.from(
                          cmdResult.crop_jpeg_base64,
                          "base64",
                        );
                      } catch {
                        // Ignore malformed crop base64.
                      }
                    }
                  }
                },
              },
            );
            queuedTasks.push(task);
          }
        };

        const streamCtx = () => ({
          mode: params.mode,
          // Enforce strict FIFO & confirm-gate ordering: LiveTyping is ONLY allowed when no prior
          // commands are queued/executing and no confirmation pill is pending in this step.
          allowLiveTyping:
            params.enableLiveTyping === true &&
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

        const sourceChunks: AsyncIterable<string> = isInstantFastPath
          ? (async function* () {
              yield `${params.scriptedInstantLines!.join("\n")}\n`;
            })()
          : this.#model.planStream(stepInput, turnAbort.signal);

        for await (const chunk of sourceChunks) {
          if (turnAbort.signal.aborted || turn.cancelledReason) {
            emitStreamUpdates(streamEmitter.cancelActive(streamCtx()));
            break;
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
          enqueueOutcomes(parser.push(chunk), handledStreamedTypes);
        }
        if (!turnAbort.signal.aborted && !turn.cancelledReason) {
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
          enqueueOutcomes(parser.flush(), handledStreamedTypes);
        } else {
          emitStreamUpdates(streamEmitter.cancelActive(streamCtx()));
        }
        await Promise.all(queuedTasks);
        if (!turnAbort.signal.aborted && !turn.cancelledReason) {
          await this.#queue.waitForIdle();
        }

        if (turn.cancelledReason || turnAbort.signal.aborted) {
          break;
        }

        // On-demand high-resolution inspect escalation (<=2048 tiles) with graceful crop fallback.
        if (stepHadInspect && this.#sink.sendInspectRequest) {
          this.#inspectCounter += 1;
          const sentInspect = this.#sink.sendInspectRequest({
            request_id: `inspect-${this.#inspectCounter}`,
            tier: "inspect",
            rect: pendingInspectGlobalRect,
            capture_monotonic_ms: stepCaptureMonotonicMs,
          });
          if (sentInspect !== false) {
            const inspectFrame = await this.#waitForInspectFrame(
              preInspectFrameSeq,
              1_200,
              turnAbort.signal,
            );
            if (inspectFrame?.jpeg && !pendingInspectJpeg) {
              pendingInspectJpeg = inspectFrame.jpeg;
            }
          }
        }

        if (doneSummary !== undefined) {
          break;
        }

        // Record multi-turn history so the model advances rather than repeating Turn 1.
        if (stepParsedLines.length > 0) {
          consecutiveEmptyTurns = 0;
          const outcomeNote =
            stepErrors.length > 0
              ? `Executed with issues: ${stepErrors.join("; ")}. Check the new screenshot and continue with the next step.`
              : `Executed successfully: ${stepParsedLines.join("; ")}. Do NOT repeat these commands; inspect the new screenshot and perform the next step (or emit done "summary" if complete).`;
          history.push({
            assistantLines: stepParsedLines.join("\n"),
            outcome: outcomeNote,
          });
        } else if (stepParseErrors === 0) {
          consecutiveEmptyTurns += 1;
          feedback.push(
            'No DSL commands were emitted. Reply immediately with 1-6 valid DSL command lines (no prose, no empty output), or done "summary" if complete.',
          );
          if (consecutiveEmptyTurns >= 3 || step >= maxTurns) {
            break;
          }
          continue;
        } else {
          consecutiveEmptyTurns = 0;
        }

        if (params.mode === "guide" && !stepHadInspect) {
          if (stepGuideExecuted > 0) {
            break;
          }
        }

        if (step < maxTurns) {
          if (
            params.mode !== "dry-run" &&
            (stepActingExecuted > 0 || stepHadOpen)
          ) {
            await this.#waitForSettle(
              frameVersionBefore,
              axVersionBefore,
              stepHadOpen,
              settleTimeoutMs,
              turnAbort.signal,
            );

            const postFrame = this.#frameRing.latestFrame;
            if (postFrame?.jpeg && postFrame.jpeg.byteLength > 256) {
              const postHash = createHash("sha256")
                .update(postFrame.jpeg)
                .digest("hex");
              if (
                lastActingFrameHash !== undefined &&
                postHash === lastActingFrameHash
              ) {
                unchangedScreenStreak += 1;
                if (unchangedScreenStreak >= 4) {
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

          const signature = stepActionLines.join(" | ");
          if (signature.length > 0 && signature === lastActionSignature) {
            repeatSignatureCount += 1;
            feedback.push(
              `Warning: you already executed (${signature}). Do NOT repeat the same commands; move to the next step or try a different element/shortcut.`,
            );
            if (repeatSignatureCount >= 2) {
              this.#logger.warn("skydive.planner.stuck_loop_guard", {
                step,
                signature,
              });
              break;
            }
          } else if (signature.length > 0) {
            lastActionSignature = signature;
            repeatSignatureCount = 0;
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
      if (!hadDone && this.#activeTurn === turn) {
        this.#sink.sendLabelUpdated("idle", "Ready");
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
      if (
        (heldModifiers.size > 0 || dispatchedAnyHold) &&
        params.mode !== "dry-run"
      ) {
        heldModifiers.clear();
        this.#cmdCounter += 1;
        this.#batchSeq += 1;
        this.#sink.sendCommands({
          cmd_id: `cmd-${this.#cmdCounter}`,
          mode: params.mode,
          frame_seq: this.#composition.frameSeq,
          frame_gen: turn.frameGen,
          target_bundle_id: params.targetBundleId,
          batch_seq: this.#batchSeq,
          cmds: [
            {
              line: "release all",
              verb: "release",
              args: ["all"],
            },
          ],
        });
      }
      turnTimeout.clear();
      if (this.#activeTurn === turn) {
        this.#activeTurn = undefined;
      }
    }
  }

  async #waitForInspectFrame(
    prevSeq: number,
    timeoutMs: number,
    signal: AbortSignal,
  ) {
    const deadline = Date.now() + timeoutMs;
    while (!signal.aborted && Date.now() < deadline) {
      const latest = this.#frameRing.latestFrame;
      if (
        latest &&
        latest.seq > prevSeq &&
        latest.meta?.tile_budget_tier === "inspect" &&
        latest.jpeg
      ) {
        return latest;
      }
      await abortableSleep(40, signal);
    }
    return undefined;
  }

  async #waitForSettle(
    frameVersionBefore: number,
    axVersionBefore: number,
    hadOpen: boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const minWaitMs = hadOpen ? 350 : Math.min(80, Math.max(0, timeoutMs));
    const maxWaitMs = Math.max(
      minWaitMs,
      hadOpen ? Math.max(timeoutMs, 1_500) : Math.max(0, timeoutMs),
    );
    const deadline = Date.now() + maxWaitMs;
    await abortableSleep(minWaitMs, signal);

    let sawUpdate = false;
    while (!signal.aborted && Date.now() < deadline) {
      if (
        this.#frameRing.frameVersion > frameVersionBefore ||
        this.#frameRing.axVersion > axVersionBefore
      ) {
        sawUpdate = true;
        break;
      }
      await abortableSleep(Math.min(40, Math.max(10, maxWaitMs)), signal);
    }

    if (sawUpdate && !signal.aborted) {
      // Brief debounce so both the fresh frame and fresh AX snapshot arrive together.
      const debounceMs = hadOpen
        ? 120
        : Math.min(120, Math.round(Math.max(0, timeoutMs) / 2));
      await abortableSleep(debounceMs, signal);
    }
  }

  #enqueueParsedCommand(
    turn: ActiveTurnState,
    command: ParsedCommand,
    params: {
      readonly mode: SkydiveMode;
      readonly coordinateSpace: ResolvedCoordinateSpace;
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
      readonly onHoldDispatched?: (keys: readonly string[]) => void;
      readonly onCommandBlocked: (verdict: SafetyVerdict) => void;
      readonly onCommandExecuted: (
        result: ComputerCommandResultsData | undefined,
      ) => void;
    },
  ): Promise<boolean> {
    this.#cmdCounter += 1;
    const cmdId = `cmd-${this.#cmdCounter}`;
    const turnFrameGen = turn.frameGen;

    return this.#queue.enqueue({
      cmdId,
      command,
      onSafetyStarted: (id) => {
        this.#sink.sendSafetyStarted(id);
      },
      assess: (signal) => {
        let targetElement =
          command.elementIndex !== undefined
            ? this.#frameRing.findAxElement(command.elementIndex)
            : undefined;
        if (
          !targetElement &&
          command.targetPoint !== undefined &&
          (command.verb === "click" || command.verb === "double")
        ) {
          const globalPt = this.#composition.toGlobalPoint(
            command.targetPoint[0],
            command.targetPoint[1],
            params.coordinateSpace,
          );
          targetElement = this.#frameRing.findAxElementAtPoint(
            globalPt.x,
            globalPt.y,
          );
        }
        const targetIsSecureElement =
          command.elementIndex !== undefined &&
          this.#frameRing.isStrippedSecureElement(command.elementIndex);
        return this.#safetyGate.assess(
          command,
          {
            mode: params.mode,
            frontmostBundleId: this.#composition.frontmostBundleId,
            frontmostApp: this.#composition.frontmostApp,
            targetBundleId:
              params.targetBundleId ??
              this.#frameRing.latestAx?.target_bundle_id,
            secureInput: this.#composition.secureInput,
            targetIsSecureElement,
            targetElement,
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
      onRejected: (verdict) => {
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
        turn.timeout.pause();
        this.#sink.sendLabelUpdated("waiting", "Confirmation required");
        this.#sink.sendConfirmRequest(
          confirmId,
          id,
          `${cmd.line} (${verdict.reason})`,
          CONFIRM_COUNTDOWN_SECONDS,
        );

        return new Promise<ConfirmPromptOutcome>((resolve) => {
          const onAbort = (): void => {
            if (this.#pendingConfirm?.confirmId === confirmId) {
              this.#pendingConfirm = undefined;
            }
            if (pending.timer) clearTimeout(pending.timer);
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
            signal.removeEventListener("abort", onAbort);
            turn.timeout.resume();
            resolve({ approved: false });
          }, CONFIRM_COUNTDOWN_SECONDS * 1_000);
          timer.unref();

          const pending: PendingConfirm = {
            confirmId,
            cmdId: id,
            timer,
            resolve: (outcome) => {
              signal.removeEventListener("abort", onAbort);
              resolve(outcome);
            },
          };

          if (signal.aborted) {
            clearTimeout(timer);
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
        if (command.category === "acting") {
          const isStaleMono =
            params.inputCaptureMonotonicMs !== undefined &&
            this.#lastInterruptMonotonicMs > 0 &&
            params.inputCaptureMonotonicMs < this.#lastInterruptMonotonicMs;
          const isStaleNtp =
            params.inputCaptureMonotonicMs === undefined &&
            params.inputCaptureNtpMs !== undefined &&
            this.#lastInterruptNtpMs > 0 &&
            params.inputCaptureNtpMs < this.#lastInterruptNtpMs;
          if (isStaleMono || isStaleNtp) {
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
          command,
          params.coordinateSpace,
          params.inputCaptureMonotonicMs,
          params.inputCaptureNtpMs,
          useElapsedCredit,
        );
        if (
          command.verb === "hold" &&
          command.keys &&
          command.keys.length > 0
        ) {
          callbacks.onHoldDispatched?.(command.keys);
        }
        const cmdResult = await this.#dispatchCommand(
          cmdId,
          command,
          item,
          params.mode,
          params.coordinateSpace,
          turnFrameGen,
          params.targetBundleId,
          params.awaitCommandResults,
          params.inputCaptureMonotonicMs,
          params.inputCaptureNtpMs,
          useElapsedCredit,
        );
        records.push({
          cmdId,
          command,
          verdict,
          executed: cmdResult ? cmdResult.ok : true,
          globalCommand: item,
          commandResult: cmdResult,
        });
        callbacks.onCommandExecuted(cmdResult);
      },
    });
  }

  #buildCommandItem(
    command: ParsedCommand,
    space: ResolvedCoordinateSpace,
    inputCaptureMonotonicMs?: number,
    inputCaptureNtpMs?: number,
    useElapsedCreditForWait = true,
  ): ComputerCommandItem {
    const element =
      command.elementIndex !== undefined && this.#frameRing.latestAx
        ? {
            table_id: this.#frameRing.latestAx.table_id,
            index: command.elementIndex,
          }
        : undefined;

    let target: ComputerCommandItem["target"];
    if (command.targetPoint) {
      const global = this.#composition.toGlobalPoint(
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
      const axEl = this.#frameRing.findAxElement(command.elementIndex);
      if (axEl) {
        const cx =
          Math.round((axEl.bounds[0] + axEl.bounds[2] / 2) * 100) / 100;
        const cy =
          Math.round((axEl.bounds[1] + axEl.bounds[3] / 2) * 100) / 100;
        target = {
          x: cx,
          y: cy,
          display: this.#composition.activeDisplayId,
          space: "points",
        };
      }
    }

    let endTarget: ComputerCommandItem["end_target"];
    if (command.endPoint) {
      const globalEnd = this.#composition.toGlobalPoint(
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
      const globalRect = this.#composition.toGlobalRect(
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

  async #dispatchCommand(
    cmdId: string,
    command: ParsedCommand,
    item: ComputerCommandItem,
    mode: SkydiveMode,
    space: ResolvedCoordinateSpace,
    frameGen: number,
    targetBundleId: string | undefined,
    awaitCommandResults: boolean,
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
        this.#sink.sendLabelUpdated("done", command.text ?? "Done");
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
          ttl_ms: 4_000,
        });
        return undefined;
      }
      case "label": {
        const pt = item.target ?? { x: 0, y: 0 };
        this.#sink.sendInkDraw({
          shape: "label",
          rect: [pt.x, pt.y, 1, 1],
          text: command.text,
          ttl_ms: 4_000,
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
          rect: [pt.x, pt.y, 28, 28],
          text: badge,
          ttl_ms: 5_000,
        });
        return undefined;
      }
      case "circle": {
        if (command.elementIndex !== undefined) {
          const axEl = this.#frameRing.findAxElement(command.elementIndex);
          if (axEl) {
            const [x, y, w, h] = axEl.bounds;
            const r = Math.max(16, Math.hypot(w, h) / 2);
            const cx = x + w / 2;
            const cy = y + h / 2;
            this.#sink.sendInkDraw({
              shape: "circle",
              rect: [cx - r, cy - r, r * 2, r * 2],
              text: command.text,
              ttl_ms: 4_000,
            });
            return undefined;
          }
        }
        const raw = command.rect ?? [0, 0, 40, 40];
        const global = this.#composition.toGlobalRect(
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
          ttl_ms: 4_000,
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
          ttl_ms: 4_000,
        });
        return undefined;
      }
      case "highlight": {
        if (command.elementIndex !== undefined) {
          const axEl = this.#frameRing.findAxElement(command.elementIndex);
          if (axEl) {
            const [x, y, w, h] = axEl.bounds;
            this.#sink.sendInkDraw({
              shape: "highlight",
              rect: [x, y, Math.max(4, w), Math.max(4, h)],
              text: command.text,
              ttl_ms: 4_000,
            });
            return undefined;
          }
        }
        const raw = command.rect ?? [0, 0, 100, 40];
        const global = this.#composition.toGlobalRect(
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
          frame_seq: this.#composition.frameSeq,
          frame_gen: frameGen,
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
        if (awaitCommandResults) {
          const waitPromise = new Promise<ComputerCommandResultsData>(
            (resolve) => {
              const timer = setTimeout(() => {
                this.#pendingResults.delete(cmdId);
                resolve({
                  cmd_id: cmdId,
                  ok: false,
                  error: "command_result_timeout",
                });
              }, this.#commandResultTimeoutMs);
              timer.unref();
              this.#pendingResults.set(cmdId, { cmdId, resolve, timer });
            },
          );
          const sent = this.#sink.sendCommands(payload);
          if (sent === false) {
            const pending = this.#pendingResults.get(cmdId);
            if (pending) {
              clearTimeout(pending.timer);
              this.#pendingResults.delete(cmdId);
            }
            return undefined;
          }
          return await waitPromise;
        }
        this.#sink.sendCommands(payload);
        return undefined;
      }
    }
  }
}
