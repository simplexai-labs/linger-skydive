/**
 * Phase 3 M3-2: Foreground / Background Dual-Track Scheduler.
 *
 * Enforces strict separation between:
 *   - **1 Foreground Physical Desktop Track**: holds the single physical
 *     mouse/keyboard/display actuator lease (`DesktopActuatorLeaseManager`) and
 *     sends `X-Skydive-Priority: foreground`.
 *   - **N Background Headless Worker Tracks**: isolated `LiveLoop` sessions
 *     (headless Playwright browser pool, PTC `run_code`, or headless background
 *     workers) that send `X-Skydive-Priority: background` and are strictly
 *     forbidden from acquiring physical mouse/keyboard/display locks.
 *
 * All concurrent tracks safely share a single `LiveModelClient` (per-call
 * `LiveModelCallMetrics` isolation) and `AccountDatabase` (SQLite WAL
 * multi-session isolation) with zero cross-session metric contamination or
 * causal prefix corruption.
 */
import { randomUUID } from "node:crypto";
import {
  DesktopActuatorLeaseManager,
  type DesktopActuatorLease,
} from "../protocol/contracts.js";
import type { AccountDatabase } from "../storage/account-database.js";
import {
  PlaywrightBackgroundWorkerPool,
  createPtcBackgroundWorkerExecutor,
  type PlaywrightBackgroundPageSummary,
  type PlaywrightBackgroundWorkerPoolOptions,
  type PtcBackgroundWorkerExecutorOptions,
} from "./background-workers.js";
import { LiveFrameStore } from "./frames.js";
import { LiveLoop, type LiveLoopOptions } from "./loop.js";
import type { LiveModelCallMetrics, SkydivePriority } from "./model-client.js";
import type { LiveTargetOs } from "./prompts.js";
import type { PtcExecutionResult, PtcRuntimeOptions } from "./ptc-runtime.js";
import type {
  LiveActionResult,
  LiveClock,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveLogger,
  LiveModel,
  LiveTaskCompletedEvent,
  LiveTaskSource,
} from "./types.js";

export type BackgroundWorkerKind = "playwright" | "ptc" | "headless_worker";

export class BackgroundPhysicalLockError extends Error {
  readonly code = "BACKGROUND_PHYSICAL_LOCK_FORBIDDEN";
  readonly sessionId: string;

  constructor(
    sessionId: string,
    detail = "Background worker cannot acquire physical desktop lease",
  ) {
    super(`BACKGROUND_PHYSICAL_LOCK_FORBIDDEN (${sessionId}): ${detail}`);
    this.name = "BackgroundPhysicalLockError";
    this.sessionId = sessionId;
  }
}

export interface DualTrackSessionMetrics {
  readonly sessionId: string;
  readonly track: "foreground" | "background";
  readonly workerKind?: BackgroundWorkerKind;
  readonly priority: SkydivePriority;
  readonly active: boolean;
  readonly tasksCompleted: number;
  readonly lastStatus?: LiveTaskCompletedEvent["status"];
  readonly lastTtftMs?: number;
  readonly promptTokensTotal: number;
  readonly cachedTokensTotal: number;
  readonly completionTokensTotal: number;
  readonly cacheHitRatio: number;
  readonly ledgerMessages: number;
  readonly ledgerPrefixEpoch: number;
  readonly lastCallMetrics?: LiveModelCallMetrics;
}

export interface DualTrackTaskResult {
  readonly sessionId: string;
  readonly track: "foreground" | "background";
  readonly workerKind?: BackgroundWorkerKind;
  readonly priority: SkydivePriority;
  readonly event: LiveTaskCompletedEvent;
  readonly ledgerMessages: readonly ReturnType<
    LiveLoop["ledger"]["messages"]
  >[number][];
  readonly metrics: DualTrackSessionMetrics;
  readonly pageSummary?: PlaywrightBackgroundPageSummary;
  readonly actionLog?: readonly string[];
  readonly ptcResults?: readonly PtcExecutionResult[];
}

export interface PlaywrightBackgroundTaskInput {
  readonly prompt: string;
  readonly sessionId?: string;
  readonly initialUrl?: string;
  readonly initialHtml?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly coordinateSpace?: "norm1000" | "pixels";
  readonly os?: LiveTargetOs;
  readonly systemPrompt?: string;
  readonly customInstructions?: string;
  readonly loopOptions?: Partial<LiveLoopOptions>;
}

export interface PtcBackgroundTaskInput {
  readonly prompt: string;
  readonly sessionId?: string;
  readonly initialCode?: string;
  readonly ptcOptions?: Partial<PtcRuntimeOptions>;
  readonly executorOptions?: Omit<PtcBackgroundWorkerExecutorOptions, "clock">;
  readonly os?: LiveTargetOs;
  readonly systemPrompt?: string;
  readonly customInstructions?: string;
  readonly loopOptions?: Partial<LiveLoopOptions>;
}

export interface ForegroundTaskInput {
  readonly prompt: string;
  readonly sessionId?: string;
  readonly source?: LiveTaskSource;
  readonly executor?: LiveExecutor;
  readonly frames?: LiveFrameSource;
  readonly os?: LiveTargetOs;
  readonly systemPrompt?: string;
  readonly customInstructions?: string;
  readonly supersedeActive?: boolean;
  readonly loopOptions?: Partial<LiveLoopOptions>;
}

export interface BackgroundWorkerTaskInput {
  readonly prompt: string;
  readonly workerKind: BackgroundWorkerKind;
  readonly sessionId?: string;
  readonly executor: LiveExecutor;
  readonly frames?: LiveFrameSource;
  readonly os?: LiveTargetOs;
  readonly systemPrompt?: string;
  readonly customInstructions?: string;
  /**
   * Headless executors (such as Playwright) operate on an isolated virtual
   * browser surface rather than the physical desktop. Set `false` for pure
   * compute/PTC workers that should reject any `kind === "gui"` command.
   */
  readonly allowVirtualGui?: boolean;
  readonly loopOptions?: Partial<LiveLoopOptions>;
}

export interface DualTrackSchedulerOptions {
  readonly executionGate?: import("./types.js").ExecutionGate;
  readonly model: LiveModel;
  readonly foregroundExecutor?: LiveExecutor;
  readonly foregroundFrames?: LiveFrameSource;
  readonly leaseManager?: DesktopActuatorLeaseManager;
  readonly accountDb?: AccountDatabase;
  readonly maxBackgroundWorkers?: number;
  /** When false (thin-host `--host-ipc` mode), built-in Playwright workers are disabled fail-closed. */
  readonly allowPlaywrightPool?: boolean;
  readonly playwrightPool?: PlaywrightBackgroundWorkerPool;
  readonly playwrightPoolOptions?: PlaywrightBackgroundWorkerPoolOptions;
  readonly os?: LiveTargetOs;
  readonly logger?: LiveLogger;
  readonly clock?: LiveClock;
}

export interface DualTrackSchedulerSnapshot {
  readonly foregroundActive: boolean;
  readonly foregroundSessionId?: string;
  readonly physicalLeaseHolder?: DesktopActuatorLease;
  readonly activeBackgroundSessionIds: readonly string[];
  readonly queuedBackgroundCount: number;
  readonly maxBackgroundWorkers: number;
  readonly totalSessionsTracked: number;
}

interface SessionTrackRecord {
  readonly sessionId: string;
  readonly track: "foreground" | "background";
  readonly workerKind?: BackgroundWorkerKind;
  readonly priority: SkydivePriority;
  loop: LiveLoop;
  loopClosed?: boolean;
  /** Mutable foreground lease/executor binding updated on every reused-session run. */
  foregroundBinding?: {
    lease: DesktopActuatorLease;
    executor: LiveExecutor;
  };
  /** Mutable background executor & frames bindings updated when reusing a sessionId. */
  backgroundBinding?: {
    executor: LiveExecutor;
    frames: LiveFrameSource;
    allowVirtualGui: boolean;
  };
  active: boolean;
  managedForegroundRun?: boolean;
  tasksCompleted: number;
  lastStatus?: LiveTaskCompletedEvent["status"];
  lastTtftMs?: number;
  promptTokensTotal: number;
  cachedTokensTotal: number;
  completionTokensTotal: number;
  lastCallMetrics?: LiveModelCallMetrics;
  offEvents?: () => void;
}

interface QueuedBackgroundJob {
  readonly sessionId: string;
  readonly run: () => Promise<DualTrackTaskResult>;
  readonly resolve: (result: DualTrackTaskResult) => void;
  readonly reject: (err: unknown) => void;
}

function createNoopHeadlessFrameSource(clock: LiveClock): LiveFrameSource {
  const store = new LiveFrameStore({ clock });
  return {
    latest: () => store.latest(),
    waitFresh: (afterTs, timeoutMs) => store.waitFresh(afterTs, timeoutMs),
    capture: () => Promise.resolve(store.latest()),
  };
}

function isPhysicalExecutorLike(executor: LiveExecutor): boolean {
  const candidate = executor as unknown as {
    readonly activeLease?: unknown;
    readonly acquireLease?: unknown;
    readonly isPhysicalDesktop?: boolean;
  };
  return (
    candidate.isPhysicalDesktop === true ||
    "activeLease" in candidate ||
    typeof candidate.acquireLease === "function"
  );
}

export class DualTrackScheduler {
  readonly #model: LiveModel;
  readonly #defaultForegroundExecutor: LiveExecutor | undefined;
  readonly #defaultForegroundFrames: LiveFrameSource | undefined;
  readonly #leaseManager: DesktopActuatorLeaseManager;
  readonly #ownsLeaseManager: boolean;
  readonly #accountDb: AccountDatabase | undefined;
  readonly #maxBackgroundWorkers: number;
  readonly #defaultOs: LiveTargetOs | undefined;
  readonly #allowPlaywrightPool: boolean;
  readonly #logger: LiveLogger | undefined;
  readonly #clock: LiveClock;
  readonly #gate?: import("./types.js").ExecutionGate;
  #playwrightPool: PlaywrightBackgroundWorkerPool | undefined;
  #ownsPlaywrightPool = false;

  readonly #sessions = new Map<string, SessionTrackRecord>();
  readonly #activeBackgroundIds = new Set<string>();
  readonly #knownBackgroundIds = new Set<string>();
  readonly #backgroundQueue: QueuedBackgroundJob[] = [];

  #foregroundLoop: LiveLoop | undefined;
  #foregroundSessionId: string | undefined;
  #foregroundLease: DesktopActuatorLease | undefined;
  #foregroundChain: Promise<void> = Promise.resolve();
  #foregroundActiveCount = 0;
  #stopController = new AbortController();
  #closed = false;

  constructor(options: DualTrackSchedulerOptions) {
    this.#model = options.model;
    this.#defaultForegroundExecutor = options.foregroundExecutor;
    this.#defaultForegroundFrames = options.foregroundFrames;
    this.#ownsLeaseManager = options.leaseManager === undefined;
    this.#leaseManager =
      options.leaseManager ?? new DesktopActuatorLeaseManager();
    this.#accountDb = options.accountDb;
    this.#maxBackgroundWorkers = Math.max(
      1,
      Math.floor(options.maxBackgroundWorkers ?? 4),
    );
    this.#defaultOs = options.os;
    this.#allowPlaywrightPool = options.allowPlaywrightPool !== false;
    this.#logger = options.logger;
    this.#clock = options.clock ?? Date.now;
    this.#gate = options.executionGate;
    if (this.#allowPlaywrightPool) {
      if (options.playwrightPool) {
        this.#playwrightPool = options.playwrightPool;
        this.#ownsPlaywrightPool = false;
      } else if (options.playwrightPoolOptions) {
        this.#playwrightPool = new PlaywrightBackgroundWorkerPool({
          clock: this.#clock,
          logger: this.#logger,
          ...options.playwrightPoolOptions,
        });
        this.#ownsPlaywrightPool = true;
      }
    }
  }

  get playwrightPool(): PlaywrightBackgroundWorkerPool | undefined {
    return this.#playwrightPool;
  }

  get leaseManager(): DesktopActuatorLeaseManager {
    return this.#leaseManager;
  }

  get maxBackgroundWorkers(): number {
    return this.#maxBackgroundWorkers;
  }

  get activeBackgroundCount(): number {
    return this.#activeBackgroundIds.size;
  }

  get foregroundActive(): boolean {
    return (
      this.#foregroundActiveCount > 0 ||
      Boolean(this.#foregroundLoop?.hasActiveTask)
    );
  }

  getSnapshot(): DualTrackSchedulerSnapshot {
    return {
      foregroundActive: this.foregroundActive,
      ...(this.#foregroundSessionId !== undefined
        ? { foregroundSessionId: this.#foregroundSessionId }
        : {}),
      ...(this.#leaseManager.currentSnapshot() !== undefined
        ? { physicalLeaseHolder: this.#leaseManager.currentSnapshot() }
        : {}),
      activeBackgroundSessionIds: [...this.#activeBackgroundIds],
      queuedBackgroundCount: this.#backgroundQueue.length,
      maxBackgroundWorkers: this.#maxBackgroundWorkers,
      totalSessionsTracked: this.#sessions.size,
    };
  }

  getSessionMetrics(sessionId: string): DualTrackSessionMetrics | undefined {
    const rec = this.#sessions.get(sessionId);
    if (!rec) return undefined;
    const stats = rec.loop.ledger.stats();
    return {
      sessionId: rec.sessionId,
      track: rec.track,
      ...(rec.workerKind !== undefined ? { workerKind: rec.workerKind } : {}),
      priority: rec.priority,
      active: rec.active,
      tasksCompleted: rec.tasksCompleted,
      ...(rec.lastStatus !== undefined ? { lastStatus: rec.lastStatus } : {}),
      ...(rec.lastTtftMs !== undefined ? { lastTtftMs: rec.lastTtftMs } : {}),
      promptTokensTotal: rec.promptTokensTotal,
      cachedTokensTotal: rec.cachedTokensTotal,
      completionTokensTotal: rec.completionTokensTotal,
      cacheHitRatio: stats.cacheHitRatio,
      ledgerMessages: stats.messages,
      ledgerPrefixEpoch: stats.prefixEpoch,
      ...((rec.loop.lastCallMetrics ?? rec.lastCallMetrics)
        ? { lastCallMetrics: rec.loop.lastCallMetrics ?? rec.lastCallMetrics }
        : {}),
    };
  }

  /**
   * Registers an externally-owned foreground `LiveLoop` (e.g. `LiveSkydiveHost`'s
   * primary loop) so its physical desktop lease and telemetry are coordinated
   * alongside background workers.
   */
  registerForegroundLoop(sessionId: string, loop: LiveLoop): void {
    const existing = this.#sessions.get(sessionId);
    if (existing) {
      existing.offEvents?.();
      if (existing.active && !existing.managedForegroundRun) {
        existing.active = false;
        this.#foregroundActiveCount = Math.max(
          0,
          this.#foregroundActiveCount - 1,
        );
      }
    }
    this.#foregroundLoop = loop;
    this.#foregroundSessionId = sessionId;
    const rec = this.#createSessionRecord({
      sessionId,
      track: "foreground",
      priority: "foreground",
      loop,
    });
    if (loop.hasActiveTask) {
      rec.active = true;
      this.#foregroundActiveCount += 1;
    }
    this.#sessions.set(sessionId, rec);
  }

  /**
   * Enforces physical mouse/keyboard/display lease exclusivity:
   * ONLY the single active foreground session may acquire the physical
   * `DesktopActuatorLeaseManager` lock. Any background session attempt fails
   * with `BACKGROUND_PHYSICAL_LOCK_FORBIDDEN`.
   */
  tryAcquirePhysicalLease(
    sessionId: string,
    ttlMs?: number,
  ):
    | { readonly ok: true; readonly lease: DesktopActuatorLease }
    | {
        readonly ok: false;
        readonly code:
          | "BACKGROUND_PHYSICAL_LOCK_FORBIDDEN"
          | "EXECUTION_BLOCKED"
          | "FOREGROUND_LEASE_HELD"
          | "SCHEDULER_CLOSED";
        readonly error: string;
      } {
    const blocked = this.#gate?.executionBlockedReason;
    if (blocked)
      return { ok: false, code: "EXECUTION_BLOCKED", error: blocked };
    if (this.#closed) {
      return {
        ok: false,
        code: "SCHEDULER_CLOSED",
        error: "DualTrackScheduler is closed",
      };
    }
    const existing = this.#sessions.get(sessionId);
    const isQueuedBackground = this.#backgroundQueue.some(
      (entry) => entry.sessionId === sessionId,
    );
    if (
      existing?.track === "background" ||
      this.#activeBackgroundIds.has(sessionId) ||
      this.#knownBackgroundIds.has(sessionId) ||
      isQueuedBackground ||
      sessionId.startsWith("bg_") ||
      sessionId.startsWith("bg-")
    ) {
      return {
        ok: false,
        code: "BACKGROUND_PHYSICAL_LOCK_FORBIDDEN",
        error: `Background session "${sessionId}" is strictly forbidden from acquiring physical desktop locks`,
      };
    }

    if (
      this.#foregroundSessionId !== undefined &&
      this.#foregroundSessionId !== sessionId &&
      this.foregroundActive
    ) {
      return {
        ok: false,
        code: "FOREGROUND_LEASE_HELD",
        error: `Physical desktop lease is already held by foreground session "${this.#foregroundSessionId}"`,
      };
    }

    const acquired = this.#leaseManager.acquire({
      owner: "skydive",
      leaseId: `fg-${sessionId}`,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    });
    if (!acquired.ok) {
      return {
        ok: false,
        code: "FOREGROUND_LEASE_HELD",
        error: `Physical lease acquisition rejected (${acquired.code})`,
      };
    }
    this.#foregroundLease = acquired.lease;
    this.#foregroundSessionId = sessionId;
    return { ok: true, lease: acquired.lease };
  }

  releasePhysicalLease(sessionId: string): boolean {
    if (
      this.#foregroundLease &&
      this.#foregroundLease.leaseId === `fg-${sessionId}`
    ) {
      const released = this.#leaseManager.release(
        this.#foregroundLease.leaseId,
        this.#foregroundLease.epoch,
        "completed",
      );
      this.#foregroundLease = undefined;
      return released;
    }
    return false;
  }

  /**
   * Executes a foreground physical desktop task. Strictly serializes physical
   * desktop access so at most 1 foreground controller runs at a time, holds the
   * physical desktop lease for the task duration, and sends `X-Skydive-Priority: foreground`.
   */
  async runForegroundTask(
    input: ForegroundTaskInput,
  ): Promise<DualTrackTaskResult> {
    const execution = this.#gate?.executionSignal;
    const blocked = this.#gate?.executionBlockedReason;
    const stopping = this.#stopController.signal;
    if (blocked) throw new Error(blocked);
    if (this.#closed) {
      throw new Error("DualTrackScheduler is closed");
    }

    if (input.supersedeActive && this.#foregroundLoop) {
      await this.#foregroundLoop.stop("superseded_by_foreground");
    }

    let releaseChain!: () => void;
    const prevChain = this.#foregroundChain;
    this.#foregroundChain = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });

    await prevChain.catch(() => undefined);
    if (
      execution?.aborted ||
      stopping.aborted ||
      this.#gate?.executionBlockedReason
    ) {
      releaseChain();
      throw new Error(this.#gate?.executionBlockedReason ?? "user_stop");
    }
    if (this.#closed) {
      releaseChain();
      throw new Error("DualTrackScheduler is closed");
    }

    const sessionId =
      input.sessionId?.trim() || `fg_${randomUUID().slice(0, 12)}`;
    const executor = input.executor ?? this.#defaultForegroundExecutor;
    const frames = input.frames ?? this.#defaultForegroundFrames;
    if (!executor || !frames) {
      releaseChain();
      throw new Error("Foreground task requires executor and frame source");
    }

    const leaseResult = this.tryAcquirePhysicalLease(sessionId);
    if (!leaseResult.ok) {
      releaseChain();
      throw new Error(leaseResult.error);
    }

    const existingRec = this.#sessions.get(sessionId);
    let loop: LiveLoop;
    let rec: SessionTrackRecord;
    if (existingRec && existingRec.track === "foreground") {
      if (existingRec.foregroundBinding) {
        existingRec.foregroundBinding.lease = leaseResult.lease;
        existingRec.foregroundBinding.executor = executor;
      }
      loop = existingRec.loop;
      rec = existingRec;
    } else {
      const foregroundBinding = {
        lease: leaseResult.lease,
        executor,
      };
      const guardedExecutor = this.#wrapForegroundExecutorWithLease(
        sessionId,
        foregroundBinding,
      );
      loop = new LiveLoop({
        ...(input.loopOptions ?? {}),
        executionGate: this.#gate,
        model: this.#model,
        executor: guardedExecutor,
        frames,
        sessionId,
        priority: "foreground",
        trackKind: "foreground_desktop",
        ...((input.os ?? this.#defaultOs)
          ? { os: input.os ?? this.#defaultOs }
          : {}),
        ...(input.systemPrompt !== undefined
          ? { systemPrompt: input.systemPrompt }
          : {}),
        ...(input.customInstructions !== undefined
          ? { customInstructions: input.customInstructions }
          : {}),
        historyOptions: { dbPath: ":memory:", clock: this.#clock },
        logger: this.#logger,
        clock: this.#clock,
      });
      rec = this.#createSessionRecord({
        sessionId,
        track: "foreground",
        priority: "foreground",
        loop,
      });
      rec.foregroundBinding = foregroundBinding;
      this.#sessions.set(sessionId, rec);
    }

    this.#foregroundLoop = loop;
    this.#foregroundSessionId = sessionId;
    rec.managedForegroundRun = true;
    if (!rec.active) {
      rec.active = true;
      this.#foregroundActiveCount += 1;
    }
    this.#recordDbSessionState(sessionId, {
      track: "foreground",
      priority: "foreground",
      status: "running",
      prompt: input.prompt,
      updatedAt: this.#clock(),
    });

    try {
      const event = await loop.submitTask(input.prompt, input.source ?? "text");
      rec.tasksCompleted += 1;
      rec.lastStatus = event.status;
      if (event.ttftMs !== undefined) rec.lastTtftMs = event.ttftMs;
      if (loop.lastCallMetrics) rec.lastCallMetrics = loop.lastCallMetrics;
      this.#recordDbSessionState(sessionId, {
        track: "foreground",
        priority: "foreground",
        status: event.status,
        ttftMs: rec.lastTtftMs,
        updatedAt: this.#clock(),
      });
      return {
        sessionId,
        track: "foreground",
        priority: "foreground",
        event,
        ledgerMessages: loop.ledger.messages(),
        metrics: this.getSessionMetrics(sessionId)!,
      };
    } finally {
      rec.managedForegroundRun = false;
      if (rec.active) {
        rec.active = false;
        this.#foregroundActiveCount = Math.max(
          0,
          this.#foregroundActiveCount - 1,
        );
      }
      this.releasePhysicalLease(sessionId);
      releaseChain();
    }
  }

  /**
   * Submits a background headless worker task (`playwright`, `ptc`, or
   * `headless_worker`). Runs concurrently with the foreground track and up to
   * `maxBackgroundWorkers - 1` sibling background workers, strictly using
   * `X-Skydive-Priority: background` and barred from physical desktop locks.
   */
  submitBackgroundTask(
    input: BackgroundWorkerTaskInput,
  ): Promise<DualTrackTaskResult> {
    const blocked = this.#gate?.executionBlockedReason;
    if (blocked) return Promise.reject(new Error(blocked));
    if (this.#closed) {
      return Promise.reject(new Error("DualTrackScheduler is closed"));
    }
    const sessionId =
      input.sessionId?.trim() ||
      `bg_${input.workerKind}_${randomUUID().slice(0, 10)}`;
    if (isPhysicalExecutorLike(input.executor)) {
      return Promise.reject(
        new BackgroundPhysicalLockError(
          sessionId,
          "Physical desktop executor cannot be attached to a background worker track",
        ),
      );
    }
    if (
      sessionId === this.#foregroundSessionId ||
      this.#sessions.get(sessionId)?.track === "foreground"
    ) {
      return Promise.reject(
        new BackgroundPhysicalLockError(
          sessionId,
          "Background worker cannot reuse foreground sessionId",
        ),
      );
    }
    this.#knownBackgroundIds.add(sessionId);
    const normalizedInput: BackgroundWorkerTaskInput = {
      ...input,
      sessionId,
    };

    if (
      this.#activeBackgroundIds.size < this.#maxBackgroundWorkers &&
      !this.#activeBackgroundIds.has(sessionId) &&
      !this.#backgroundQueue.some((q) => q.sessionId === sessionId)
    ) {
      return this.#executeBackgroundTask(normalizedInput);
    }

    return new Promise<DualTrackTaskResult>((resolve, reject) => {
      this.#backgroundQueue.push({
        sessionId,
        run: () => this.#executeBackgroundTask(normalizedInput),
        resolve,
        reject,
      });
    });
  }

  #scheduleBackgroundJob(
    sessionId: string,
    run: () => Promise<DualTrackTaskResult>,
  ): Promise<DualTrackTaskResult> {
    if (this.#closed) {
      return Promise.reject(new Error("DualTrackScheduler is closed"));
    }
    this.#knownBackgroundIds.add(sessionId);
    if (
      this.#activeBackgroundIds.size < this.#maxBackgroundWorkers &&
      !this.#activeBackgroundIds.has(sessionId) &&
      !this.#backgroundQueue.some((q) => q.sessionId === sessionId)
    ) {
      this.#activeBackgroundIds.add(sessionId);
      return run().finally(() => {
        this.#activeBackgroundIds.delete(sessionId);
        this.#drainBackgroundQueue();
      });
    }
    return new Promise<DualTrackTaskResult>((resolve, reject) => {
      this.#backgroundQueue.push({
        sessionId,
        run: () => {
          this.#activeBackgroundIds.add(sessionId);
          return run().finally(() => {
            this.#activeBackgroundIds.delete(sessionId);
            this.#drainBackgroundQueue();
          });
        },
        resolve,
        reject,
      });
    });
  }

  async runBackgroundTasks(
    inputs: readonly BackgroundWorkerTaskInput[],
  ): Promise<DualTrackTaskResult[]> {
    return Promise.all(inputs.map((item) => this.submitBackgroundTask(item)));
  }

  /**
   * Executes a background task inside an isolated headless Playwright
   * `BrowserContext`/`Page` from the scheduler's worker pool. Never acquires
   * physical desktop locks and sends `X-Skydive-Priority: background`.
   */
  async submitPlaywrightBackgroundTask(
    input: PlaywrightBackgroundTaskInput,
  ): Promise<DualTrackTaskResult> {
    const blocked = this.#gate?.executionBlockedReason;
    if (blocked) throw new Error(blocked);
    if (this.#closed) {
      throw new Error("DualTrackScheduler is closed");
    }
    if (!this.#allowPlaywrightPool) {
      throw new Error(
        "Built-in PlaywrightBackgroundWorkerPool is disabled in thin-host mode; delegate background browser tasks to Linger host",
      );
    }
    if (!this.#playwrightPool) {
      this.#playwrightPool = new PlaywrightBackgroundWorkerPool({
        maxContexts: this.#maxBackgroundWorkers,
        clock: this.#clock,
        logger: this.#logger,
      });
      this.#ownsPlaywrightPool = true;
    }
    const pool = this.#playwrightPool;
    const sessionId =
      input.sessionId?.trim() || `bg_playwright_${randomUUID().slice(0, 10)}`;
    if (
      sessionId === this.#foregroundSessionId ||
      this.#sessions.get(sessionId)?.track === "foreground"
    ) {
      throw new BackgroundPhysicalLockError(
        sessionId,
        "Playwright background worker cannot reuse foreground sessionId",
      );
    }
    // stopAll retires this generation. Foreground Escape and its input
    // cleanup leave independently running browser contexts alone.
    const stopSignal = this.#stopController.signal;
    const checkCurrent = (): void => {
      if (this.#closed || stopSignal.aborted) {
        throw new Error("Background Playwright task cancelled");
      }
    };
    return this.#scheduleBackgroundJob(sessionId, async () => {
      checkCurrent();
      const worker = await pool.acquireWorker({
        workerId: sessionId,
        signal: stopSignal,
        ...(input.initialUrl !== undefined
          ? { initialUrl: input.initialUrl }
          : {}),
        ...(input.initialHtml !== undefined
          ? { initialHtml: input.initialHtml }
          : {}),
        ...(input.viewport !== undefined ? { viewport: input.viewport } : {}),
        ...(input.coordinateSpace !== undefined
          ? { coordinateSpace: input.coordinateSpace }
          : {}),
      });
      let result: DualTrackTaskResult;
      try {
        checkCurrent();
        const baseRes = await this.#executeBackgroundTask({
          sessionId,
          workerKind: "playwright",
          prompt: input.prompt,
          executor: worker.executor,
          frames: worker.frames,
          allowVirtualGui: true,
          ...(input.os !== undefined ? { os: input.os } : {}),
          ...(input.systemPrompt !== undefined
            ? { systemPrompt: input.systemPrompt }
            : {}),
          ...(input.customInstructions !== undefined
            ? { customInstructions: input.customInstructions }
            : {}),
          ...(input.loopOptions !== undefined
            ? { loopOptions: input.loopOptions }
            : {}),
        });
        if (baseRes.event.status === "cancelled") return baseRes;
        checkCurrent();
        const pageSummary = await worker
          .readPageSummary()
          .catch(() => undefined);
        checkCurrent();
        result = {
          ...baseRes,
          ...(pageSummary ? { pageSummary } : {}),
          actionLog: worker.getActionLog(),
        };
      } finally {
        await worker.close();
      }
      checkCurrent();
      return result;
    });
  }

  /**
   * Executes a pure-compute background PTC task backed by the hardened
   * `runPtcCode()` worker-thread sandbox (`allowVirtualGui: false`, zero
   * physical locks, `X-Skydive-Priority: background`).
   */
  async submitPtcBackgroundTask(
    input: PtcBackgroundTaskInput,
  ): Promise<DualTrackTaskResult> {
    const blocked = this.#gate?.executionBlockedReason;
    if (blocked) throw new Error(blocked);
    if (this.#closed) {
      throw new Error("DualTrackScheduler is closed");
    }
    const sessionId =
      input.sessionId?.trim() || `bg_ptc_${randomUUID().slice(0, 10)}`;
    if (
      sessionId === this.#foregroundSessionId ||
      this.#sessions.get(sessionId)?.track === "foreground"
    ) {
      throw new BackgroundPhysicalLockError(
        sessionId,
        "PTC background worker cannot reuse foreground sessionId",
      );
    }
    return this.#scheduleBackgroundJob(sessionId, async () => {
      const stopSignal = this.#stopController.signal;
      if (this.#closed || stopSignal.aborted) {
        throw new Error("Background PTC task cancelled before start");
      }
      const executor = createPtcBackgroundWorkerExecutor({
        ...input.executorOptions,
        clock: this.#clock,
      });
      let prompt = input.prompt;
      if (input.initialCode && input.initialCode.trim().length > 0) {
        const pre = await executor.runCode(input.initialCode, {
          ...input.ptcOptions,
          signal: input.ptcOptions?.signal
            ? AbortSignal.any([input.ptcOptions.signal, stopSignal])
            : stopSignal,
        });
        if (
          this.#closed ||
          stopSignal.aborted ||
          input.ptcOptions?.signal?.aborted
        )
          throw new Error("Background PTC task cancelled during preflight");
        const serialized = pre.ok
          ? JSON.stringify(pre.data)
          : `error=${pre.error ?? "unknown"}`;
        prompt = `${input.prompt}\n\n[PTC sandbox result (${String(pre.durationMs)}ms, ok=${String(pre.ok)})]: ${serialized.slice(0, 4096)}`;
      }
      const baseRes = await this.#executeBackgroundTask({
        sessionId,
        workerKind: "ptc",
        prompt,
        executor,
        allowVirtualGui: false,
        ...(input.os !== undefined ? { os: input.os } : {}),
        ...(input.systemPrompt !== undefined
          ? { systemPrompt: input.systemPrompt }
          : {}),
        ...(input.customInstructions !== undefined
          ? { customInstructions: input.customInstructions }
          : {}),
        ...(input.loopOptions !== undefined
          ? { loopOptions: input.loopOptions }
          : {}),
      });
      return {
        ...baseRes,
        ptcResults: executor.getResults(),
      };
    });
  }

  async stopForeground(reason: string): Promise<void> {
    const loops = new Set(
      [...this.#sessions.values()]
        .filter((rec) => rec.track === "foreground")
        .map((rec) => rec.loop),
    );
    await Promise.allSettled([...loops].map((loop) => loop.stop(reason)));
  }

  async stopAll(reason = "scheduler_stop"): Promise<void> {
    this.#stopController.abort(
      new Error(`Background task cancelled: ${reason}`),
    );
    this.#stopController = new AbortController();
    while (this.#backgroundQueue.length > 0) {
      const queued = this.#backgroundQueue.shift();
      queued?.reject(new Error(`Background task cancelled: ${reason}`));
    }
    const loops = new Set([...this.#sessions.values()].map((rec) => rec.loop));
    const stops = [...loops].map((loop) => loop.stop(reason));
    await Promise.allSettled(stops);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.stopAll("scheduler_closed");
    const closes: Promise<void>[] = [];
    for (const rec of this.#sessions.values()) {
      rec.offEvents?.();
      if (rec.track === "background" || rec.loop !== this.#foregroundLoop) {
        closes.push(rec.loop.close());
      } else if (!this.#defaultForegroundExecutor) {
        closes.push(rec.loop.close());
      }
    }
    await Promise.allSettled(closes);
    this.#sessions.clear();
    this.#activeBackgroundIds.clear();
    this.#knownBackgroundIds.clear();
    if (this.#ownsPlaywrightPool && this.#playwrightPool) {
      await this.#playwrightPool.close().catch(() => undefined);
    }
    if (this.#ownsLeaseManager) {
      this.#leaseManager.dispose();
    }
  }

  // -------------------------------------------------------------------------

  async #executeBackgroundTask(
    input: BackgroundWorkerTaskInput,
  ): Promise<DualTrackTaskResult> {
    const sessionId =
      input.sessionId?.trim() ||
      `bg_${input.workerKind}_${randomUUID().slice(0, 10)}`;
    if (
      sessionId === this.#foregroundSessionId ||
      this.#sessions.get(sessionId)?.track === "foreground"
    ) {
      throw new BackgroundPhysicalLockError(
        sessionId,
        "Background worker cannot reuse foreground sessionId",
      );
    }
    this.#knownBackgroundIds.add(sessionId);

    const allowVirtualGui =
      input.allowVirtualGui ?? input.workerKind === "playwright";
    const frames = input.frames ?? createNoopHeadlessFrameSource(this.#clock);

    const existingRec = this.#sessions.get(sessionId);
    const backgroundBinding = existingRec?.backgroundBinding ?? {
      executor: input.executor,
      frames,
      allowVirtualGui,
    };
    backgroundBinding.executor = input.executor;
    backgroundBinding.frames = frames;
    backgroundBinding.allowVirtualGui = allowVirtualGui;
    const guardedExecutor = this.#wrapBackgroundExecutor(
      sessionId,
      input.workerKind,
      backgroundBinding,
    );
    const delegatedFrames: LiveFrameSource = {
      latest: () => backgroundBinding.frames.latest(),
      waitFresh: (afterTs, timeoutMs, signal, accept) =>
        backgroundBinding.frames.waitFresh(afterTs, timeoutMs, signal, accept),
      capture: (signal) => backgroundBinding.frames.capture(signal),
    };

    let loop: LiveLoop;
    let rec: SessionTrackRecord;
    const createBgLoop = (): LiveLoop =>
      new LiveLoop({
        ...(input.loopOptions ?? {}),
        model: this.#model,
        executor: guardedExecutor,
        frames: delegatedFrames,
        sessionId,
        priority: "background",
        trackKind: "background_headless",
        aotIdleCompaction: false,
        ...((input.os ?? this.#defaultOs)
          ? { os: input.os ?? this.#defaultOs }
          : {}),
        ...(input.systemPrompt !== undefined
          ? { systemPrompt: input.systemPrompt }
          : {}),
        ...(input.customInstructions !== undefined
          ? { customInstructions: input.customInstructions }
          : {}),
        historyOptions: { dbPath: ":memory:", clock: this.#clock },
        logger: this.#logger,
        clock: this.#clock,
      });

    if (existingRec && existingRec.track === "background") {
      existingRec.backgroundBinding = backgroundBinding;
      if (existingRec.loopClosed) {
        existingRec.offEvents?.();
        loop = createBgLoop();
        existingRec.loop = loop;
        existingRec.loopClosed = false;
        this.#attachSessionEventListener(existingRec);
      } else {
        loop = existingRec.loop;
      }
      rec = existingRec;
    } else {
      loop = createBgLoop();
      rec = this.#createSessionRecord({
        sessionId,
        track: "background",
        workerKind: input.workerKind,
        priority: "background",
        loop,
      });
      rec.backgroundBinding = backgroundBinding;
      this.#sessions.set(sessionId, rec);
    }

    const alreadyHeldByWrapper = this.#activeBackgroundIds.has(sessionId);
    this.#activeBackgroundIds.add(sessionId);
    rec.active = true;
    this.#recordDbSessionState(sessionId, {
      track: "background",
      workerKind: input.workerKind,
      priority: "background",
      status: "running",
      prompt: input.prompt,
      updatedAt: this.#clock(),
    });

    try {
      const event = await loop.submitTask(input.prompt, "text");
      rec.tasksCompleted += 1;
      rec.lastStatus = event.status;
      if (event.ttftMs !== undefined) rec.lastTtftMs = event.ttftMs;
      if (loop.lastCallMetrics) rec.lastCallMetrics = loop.lastCallMetrics;
      this.#recordDbSessionState(sessionId, {
        track: "background",
        workerKind: input.workerKind,
        priority: "background",
        status: event.status,
        ttftMs: rec.lastTtftMs,
        updatedAt: this.#clock(),
      });
      return {
        sessionId,
        track: "background",
        workerKind: input.workerKind,
        priority: "background",
        event,
        ledgerMessages: loop.ledger.messages(),
        metrics: this.getSessionMetrics(sessionId)!,
      };
    } finally {
      rec.active = false;
      if (!alreadyHeldByWrapper) {
        this.#activeBackgroundIds.delete(sessionId);
      }
      const hasQueuedForSession = this.#backgroundQueue.some(
        (job) => job.sessionId === sessionId,
      );
      if (!hasQueuedForSession) {
        // Close background loop consistently once no queued task awaits the same session;
        // keep session record in `#sessions` for metric inspection and recreate cleanly on reuse.
        rec.loopClosed = true;
        await loop.close().catch(() => undefined);
      }
      if (!alreadyHeldByWrapper) {
        this.#drainBackgroundQueue();
      }
    }
  }

  #drainBackgroundQueue(): void {
    while (
      !this.#closed &&
      this.#activeBackgroundIds.size < this.#maxBackgroundWorkers &&
      this.#backgroundQueue.length > 0
    ) {
      const readyIdx = this.#backgroundQueue.findIndex(
        (job) => !this.#activeBackgroundIds.has(job.sessionId),
      );
      if (readyIdx < 0) break;
      const [next] = this.#backgroundQueue.splice(readyIdx, 1);
      if (!next) break;
      void next.run().then(next.resolve, next.reject);
    }
  }

  #createSessionRecord(input: {
    readonly sessionId: string;
    readonly track: "foreground" | "background";
    readonly workerKind?: BackgroundWorkerKind;
    readonly priority: SkydivePriority;
    readonly loop: LiveLoop;
  }): SessionTrackRecord {
    const rec: SessionTrackRecord = {
      sessionId: input.sessionId,
      track: input.track,
      ...(input.workerKind !== undefined
        ? { workerKind: input.workerKind }
        : {}),
      priority: input.priority,
      loop: input.loop,
      active: false,
      tasksCompleted: 0,
      promptTokensTotal: 0,
      cachedTokensTotal: 0,
      completionTokensTotal: 0,
    };
    this.#attachSessionEventListener(rec);
    return rec;
  }

  #attachSessionEventListener(rec: SessionTrackRecord): void {
    rec.offEvents = rec.loop.on((evt) => {
      if (evt.type === "task.started") {
        if (
          rec.track === "foreground" &&
          !rec.managedForegroundRun &&
          !rec.active
        ) {
          rec.active = true;
          this.#foregroundActiveCount += 1;
        }
      } else if (evt.type === "fast_step") {
        if (rec.lastTtftMs === undefined && evt.ttftMs !== undefined) {
          rec.lastTtftMs = evt.ttftMs;
        }
        if (evt.usage) {
          rec.promptTokensTotal += evt.usage.promptTokens;
          rec.cachedTokensTotal += evt.usage.cachedTokens ?? 0;
          rec.completionTokensTotal += evt.usage.completionTokens;
        }
      } else if (evt.type === "task.completed") {
        rec.lastStatus = evt.status;
        if (evt.ttftMs !== undefined) {
          rec.lastTtftMs = evt.ttftMs;
        }
        if (
          rec.track === "foreground" &&
          !rec.managedForegroundRun &&
          rec.active
        ) {
          rec.active = false;
          this.#foregroundActiveCount = Math.max(
            0,
            this.#foregroundActiveCount - 1,
          );
          rec.tasksCompleted += 1;
        }
      }
    });
  }

  #wrapForegroundExecutorWithLease(
    sessionId: string,
    binding: { lease: DesktopActuatorLease; executor: LiveExecutor },
  ): LiveExecutor {
    const leaseManager = this.#leaseManager;
    const clock = this.#clock;
    const syncPhysicalExecutorLease = (): void => {
      const candidate = binding.executor as unknown as {
        readonly activeLease?: DesktopActuatorLease;
      };
      const execLease = candidate.activeLease;
      if (
        execLease &&
        execLease.owner === binding.lease.owner &&
        execLease.epoch > binding.lease.epoch
      ) {
        binding.lease = execLease;
        if (this.#foregroundSessionId === sessionId) {
          this.#foregroundLease = execLease;
        }
      }
    };
    return {
      get hasActiveHeldInput(): boolean {
        return (
          (binding.executor.hasActiveHeldInput ??
            binding.executor.hasHeldInput) === true
        );
      },
      get hasHeldInput(): boolean {
        return binding.executor.hasHeldInput === true;
      },
      get isMouseHeld(): boolean {
        return binding.executor.isMouseHeld === true;
      },
      beginTask: () => binding.executor.beginTask(),
      endTask: () => binding.executor.endTask(),
      releaseAll: () => binding.executor.releaseAll(),
      execute: async (cmd, frame, signal): Promise<LiveActionResult> => {
        if (cmd.kind === "gui") {
          syncPhysicalExecutorLease();
          const { lease } = binding;
          const check = leaseManager.validateEpoch(lease.owner, lease.epoch);
          if (!check.ok || check.lease.leaseId !== lease.leaseId) {
            const now = clock();
            return {
              command: cmd,
              ok: false,
              error: `foreground_lease_lost:${sessionId}:${check.ok ? "mismatch" : check.code}`,
              startedAt: now,
              finishedAt: now,
            };
          }
          leaseManager.heartbeat(lease.leaseId, lease.epoch);
        }
        const res = await binding.executor.execute(cmd, frame, signal);
        if (cmd.kind === "gui") {
          syncPhysicalExecutorLease();
        }
        return res;
      },
    };
  }

  #wrapBackgroundExecutor(
    sessionId: string,
    workerKind: BackgroundWorkerKind,
    binding: { executor: LiveExecutor; allowVirtualGui: boolean },
  ): LiveExecutor {
    const clock = this.#clock;
    return {
      get hasActiveHeldInput(): boolean {
        return (
          (binding.executor.hasActiveHeldInput ??
            binding.executor.hasHeldInput) === true
        );
      },
      get hasHeldInput(): boolean {
        return binding.executor.hasHeldInput === true;
      },
      get isMouseHeld(): boolean {
        return binding.executor.isMouseHeld === true;
      },
      beginTask: () => binding.executor.beginTask(),
      endTask: () => binding.executor.endTask(),
      releaseAll: () => binding.executor.releaseAll(),
      execute: async (
        cmd: LiveCommand,
        frame: LiveFrame | undefined,
        signal: AbortSignal,
      ): Promise<LiveActionResult> => {
        if (cmd.kind === "gui" && !binding.allowVirtualGui) {
          const now = clock();
          return {
            command: cmd,
            ok: false,
            error: `BACKGROUND_PHYSICAL_LOCK_FORBIDDEN: worker "${workerKind}" (${sessionId}) cannot execute physical GUI command "${cmd.verb}"`,
            startedAt: now,
            finishedAt: now,
          };
        }
        return binding.executor.execute(cmd, frame, signal);
      },
    };
  }

  #recordDbSessionState(
    sessionId: string,
    state: Record<string, unknown>,
  ): void {
    if (!this.#accountDb) return;
    try {
      this.#accountDb.saveSessionSetting("dual_track_state", state, sessionId);
    } catch (err) {
      this.#logger?.warn?.("skydive.dual_track.db_write_failed", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
