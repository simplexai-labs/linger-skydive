import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
} from "../display/composition.js";
import {
  assertVisionSupport,
  type ModelAdapter,
  type PlannerTurnInput,
} from "../models/adapters.js";
import { LineParser, type ParsedCommand } from "../parser/line-parser.js";
import {
  CONFIRM_COUNTDOWN_SECONDS,
  createNoopLogger,
  type ComputerCommandItem,
  type ComputerCommandsData,
  type ComputerCommandResultsData,
  type ConfirmResponseData,
  type InkDrawData,
  type SkydiveBuddyState,
  type SkydiveCoordinateSpace,
  type SkydiveLogger,
  type SkydiveMode,
} from "../protocol/index.js";
import {
  SafetyGate,
  TurnExecutionQueue,
  type ConfirmPromptOutcome,
  type SafetyVerdict,
} from "../safety/safety-gate.js";

export interface PlannerDispatchSink {
  sendLabelUpdated(
    state: SkydiveBuddyState,
    label: string,
    detail?: string,
  ): void;
  sendSafetyStarted(cmdId: string): void;
  sendSafetyFinished(cmdId: string, verdict: SafetyVerdict): void;
  sendCommands(data: ComputerCommandsData): void;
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
}

export interface TurnRunResult {
  readonly turnId: string;
  readonly ok: boolean;
  readonly cancelledReason?: string;
  readonly error?: string;
  readonly errorCode?: string;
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
  readonly turnTimeoutMs?: number;
  readonly awaitCommandResults?: boolean;
  readonly commandResultTimeoutMs?: number;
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

export class PlannerLoop {
  #model: ModelAdapter;
  readonly #safetyGate: SafetyGate;
  readonly #composition: MultiDisplayComposition;
  readonly #fence: DisplayFrameFence;
  readonly #frameRing: FrameRing;
  readonly #sink: PlannerDispatchSink;
  readonly #logger: SkydiveLogger;
  readonly #turnTimeoutMs: number;
  readonly #awaitCommandResults: boolean;
  readonly #commandResultTimeoutMs: number;
  readonly #queue = new TurnExecutionQueue();

  #turnCounter = 0;
  #cmdCounter = 0;
  #confirmCounter = 0;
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
    this.#turnTimeoutMs = options.turnTimeoutMs ?? 60_000;
    this.#awaitCommandResults = options.awaitCommandResults ?? false;
    this.#commandResultTimeoutMs = options.commandResultTimeoutMs ?? 10_000;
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
  }): Promise<TurnRunResult> {
    if (this.#activeTurn) {
      this.cancelActiveTurn("superseded_by_new_turn");
    }

    this.#turnCounter += 1;
    const turnId = `turn-${this.#turnCounter}`;
    const turnFrameGen = this.#composition.frameGen;
    const turnBundleId =
      params.targetBundleId ?? this.#composition.frontmostBundleId;

    const latestFrame = this.#frameRing.latestFrame;
    const input: PlannerTurnInput = {
      turnId,
      userText: params.userText,
      mode: params.mode,
      coordinateSpace: params.coordinateSpace,
      requiresVision: params.requiresVision,
      frameJpeg: latestFrame?.jpeg,
      frameMeta: latestFrame?.meta,
      axElements: this.#frameRing.latestAx,
      systemPrompt: params.systemPrompt,
    };

    const records: ExecutedCommandRecord[] = [];
    const parseErrors: Array<{
      readonly line: string;
      readonly code: string;
      readonly error: string;
    }> = [];

    try {
      assertVisionSupport(this.#model, input);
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

    this.#sink.sendLabelUpdated("thinking", "Planning");

    const parser = new LineParser({
      coordinateSpace: params.coordinateSpace,
      maxWidth:
        params.coordinateSpace === "norm1000"
          ? 1000
          : this.#composition.pixelWidth,
      maxHeight:
        params.coordinateSpace === "norm1000"
          ? 1000
          : this.#composition.pixelHeight,
    });

    const queuedTasks: Array<Promise<boolean>> = [];
    const enqueueOutcomes = (
      outcomes: ReturnType<LineParser["push"]>,
    ): void => {
      for (const outcome of outcomes) {
        if (turn.abort.signal.aborted || turn.cancelledReason) break;
        if (!outcome.ok) {
          parseErrors.push({
            line: outcome.line,
            code: outcome.code,
            error: outcome.error,
          });
          this.#logger.warn("skydive.parser.rejected_line", {
            code: outcome.code,
          });
          continue;
        }
        const task = this.#enqueueParsedCommand(
          turn,
          outcome.command,
          params,
          records,
        );
        queuedTasks.push(task);
      }
    };

    try {
      for await (const chunk of this.#model.planStream(
        input,
        turnAbort.signal,
      )) {
        if (turnAbort.signal.aborted || turn.cancelledReason) break;
        enqueueOutcomes(parser.push(chunk));
      }
      if (!turnAbort.signal.aborted && !turn.cancelledReason) {
        enqueueOutcomes(parser.flush());
      }
      await Promise.all(queuedTasks);
      if (!turnAbort.signal.aborted && !turn.cancelledReason) {
        await this.#queue.waitForIdle();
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
        records,
        parseErrors,
      };
    } catch (error) {
      if (turn.cancelledReason) {
        return {
          turnId,
          ok: false,
          cancelledReason: turn.cancelledReason,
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
        records,
        parseErrors,
      };
    } finally {
      turnTimeout.clear();
      if (this.#activeTurn === turn) {
        this.#activeTurn = undefined;
      }
    }
  }

  #enqueueParsedCommand(
    turn: ActiveTurnState,
    command: ParsedCommand,
    params: {
      readonly mode: SkydiveMode;
      readonly coordinateSpace: SkydiveCoordinateSpace;
      readonly targetBundleId?: string;
    },
    records: ExecutedCommandRecord[],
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
        const targetElement =
          command.elementIndex !== undefined
            ? this.#frameRing.findAxElement(command.elementIndex)
            : undefined;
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
        if (turn.cancelledReason || turn.abort.signal.aborted) {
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

        const item = this.#buildCommandItem(command, params.coordinateSpace);
        await this.#dispatchCommand(
          cmdId,
          command,
          item,
          params.mode,
          params.coordinateSpace,
          turnFrameGen,
        );
        records.push({
          cmdId,
          command,
          verdict,
          executed: true,
          globalCommand: item,
        });
      },
    });
  }

  #buildCommandItem(
    command: ParsedCommand,
    space: SkydiveCoordinateSpace,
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
    } else if (
      command.verb === "point" &&
      command.elementIndex !== undefined
    ) {
      const axEl = this.#frameRing.findAxElement(command.elementIndex);
      if (axEl) {
        const cx = Math.round((axEl.bounds[0] + axEl.bounds[2] / 2) * 100) / 100;
        const cy = Math.round((axEl.bounds[1] + axEl.bounds[3] / 2) * 100) / 100;
        target = {
          x: cx,
          y: cy,
          display: this.#composition.activeDisplayId,
          space: "points",
        };
      }
    }

    return {
      line: command.line,
      verb: command.verb,
      args: command.args,
      element,
      target,
    };
  }

  async #dispatchCommand(
    cmdId: string,
    command: ParsedCommand,
    item: ComputerCommandItem,
    mode: SkydiveMode,
    space: SkydiveCoordinateSpace,
    frameGen: number,
  ): Promise<void> {
    switch (command.verb) {
      case "say":
        this.#sink.sendSay(command.text ?? "", true);
        return;
      case "note":
        this.#sink.sendLabelUpdated("working", command.text ?? "");
        return;
      case "done":
        this.#sink.sendLabelUpdated("done", command.text ?? "Done");
        return;
      case "clear":
        this.#sink.sendInkClear();
        return;
      case "point": {
        const pt = item.target ?? { x: 0, y: 0 };
        this.#sink.sendInkDraw({
          shape: "label",
          rect: [pt.x, pt.y, 1, 1],
          text: command.text,
          ttl_ms: 4_000,
        });
        return;
      }
      case "circle": {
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
          ttl_ms: 4_000,
        });
        return;
      }
      case "arrow": {
        const start = item.target ?? { x: 0, y: 0 };
        const end = command.endPoint
          ? this.#composition.toGlobalPoint(
              command.endPoint[0],
              command.endPoint[1],
              space,
            )
          : { x: start.x, y: start.y };
        this.#sink.sendInkDraw({
          shape: "arrow",
          rect: [start.x, start.y, 1, 1],
          end: [end.x, end.y],
          ttl_ms: 4_000,
        });
        return;
      }
      case "highlight": {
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
          ttl_ms: 4_000,
        });
        return;
      }
      default: {
        this.#sink.sendLabelUpdated("working", command.verb);
        const payload: ComputerCommandsData = {
          cmd_id: cmdId,
          mode,
          frame_seq: this.#composition.frameSeq,
          frame_gen: frameGen,
          cmds: [item],
        };
        if (this.#awaitCommandResults) {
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
          this.#sink.sendCommands(payload);
          await waitPromise;
        } else {
          this.#sink.sendCommands(payload);
        }
      }
    }
  }
}
