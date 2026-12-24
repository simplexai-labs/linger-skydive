/**
 * Idle-only proactive visual-change screen watch controller.
 *
 * Runs ephemeral, non-mutating watch probes only when the engine is idle, the
 * user is not speaking, cooldown/rate intervals have elapsed, and visual diff
 * exceeds the configured threshold. Guarantees zero memory pollution on `noop`
 * probes and preserves unfinished outer/nested watches verbatim when cleaning
 * up a resolved alert via `watchPatch`.
 */

export const DEFAULT_POST_ACTION_COOLDOWN_MS = 800 as const;
export const DEFAULT_WATCH_MIN_INTERVAL_MS = 600 as const;
export const DEFAULT_WATCH_MIN_CHANGE_RATIO = 0.03 as const;

export interface WatchProbeFrame {
  readonly seq: number;
  readonly capturedAtMs: number;
  readonly visualDiffRatio: number;
  readonly jpeg?: Uint8Array;
  readonly summary?: string;
}

export interface WatchProbeCommand {
  readonly verb: string;
  readonly text?: string;
  readonly args?: readonly string[];
}

export interface WatchProbeResult {
  readonly commands: readonly WatchProbeCommand[];
}

export interface WatchPatch {
  readonly resolved: readonly string[];
  readonly active: readonly string[];
  readonly keepWatching: boolean;
}

export interface WatchMemoryCommit {
  readonly frame: WatchProbeFrame;
  readonly commands: readonly WatchProbeCommand[];
  readonly spokenSummary?: string;
}

export type ProactiveWatchSkipReason =
  | "disabled"
  | "not_idle"
  | "in_speech"
  | "post_action_cooldown"
  | "min_interval"
  | "below_diff_threshold"
  | "probe_in_flight"
  | "cancelled";

export interface ProactiveWatchEvaluationResult {
  readonly triggered: boolean;
  readonly skipReason?: ProactiveWatchSkipReason;
  readonly acted: boolean;
  readonly committedToMemory: boolean;
  readonly commands?: readonly WatchProbeCommand[];
  readonly spokenSummary?: string;
  readonly watchPatch?: WatchPatch;
}

export interface ProactiveWatchControllerOptions {
  readonly enabled?: boolean;
  readonly postActionCooldownMs?: number;
  readonly minIntervalMs?: number;
  readonly minChangeRatio?: number;
  readonly now?: () => number;
  readonly isIdle: () => boolean;
  readonly isInSpeech?: () => boolean;
  readonly runWatchProbe: (
    frame: WatchProbeFrame,
    activeWatches: readonly string[],
    signal: AbortSignal,
  ) => Promise<WatchProbeResult>;
  readonly commitToMemory: (entry: WatchMemoryCommit) => Promise<void> | void;
  readonly cleanupWatchState?: (
    spokenSummary: string,
    activeWatches: readonly string[],
  ) => Promise<WatchPatch> | WatchPatch;
}

function extractSpokenSummary(
  commands: readonly WatchProbeCommand[],
): string | undefined {
  const parts: string[] = [];
  for (const cmd of commands) {
    if (cmd.verb.trim().toLowerCase() !== "say") continue;
    const text = cmd.text?.trim() || cmd.args?.[0]?.trim() || "";
    if (text) parts.push(text);
  }
  const joined = parts.join(" ").trim();
  return joined.length > 0 ? joined : undefined;
}

export class ProactiveWatchController {
  readonly #postActionCooldownMs: number;
  readonly #minIntervalMs: number;
  readonly #minChangeRatio: number;
  readonly #now: () => number;
  readonly #isIdle: () => boolean;
  readonly #isInSpeech: (() => boolean) | undefined;
  readonly #runWatchProbe: ProactiveWatchControllerOptions["runWatchProbe"];
  readonly #commitToMemory: ProactiveWatchControllerOptions["commitToMemory"];
  readonly #cleanupWatchState:
    | ProactiveWatchControllerOptions["cleanupWatchState"]
    | undefined;

  #enabled: boolean;
  #inSpeech = false;
  #lastActionAtMs = Number.NEGATIVE_INFINITY;
  #lastProbeAtMs = Number.NEGATIVE_INFINITY;
  #activeWatches: string[] = [];
  #probeInFlight = false;
  #probeAbort: AbortController | undefined;
  #watchGeneration = 0;

  constructor(options: ProactiveWatchControllerOptions) {
    this.#enabled = options.enabled ?? false;
    this.#postActionCooldownMs = Math.max(
      0,
      options.postActionCooldownMs ?? DEFAULT_POST_ACTION_COOLDOWN_MS,
    );
    this.#minIntervalMs = Math.max(
      0,
      options.minIntervalMs ?? DEFAULT_WATCH_MIN_INTERVAL_MS,
    );
    this.#minChangeRatio = Math.max(
      0,
      options.minChangeRatio ?? DEFAULT_WATCH_MIN_CHANGE_RATIO,
    );
    this.#now = options.now ?? (() => Date.now());
    this.#isIdle = options.isIdle;
    this.#isInSpeech = options.isInSpeech;
    this.#runWatchProbe = options.runWatchProbe;
    this.#commitToMemory = options.commitToMemory;
    this.#cleanupWatchState = options.cleanupWatchState;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get inSpeech(): boolean {
    return this.#inSpeech || this.#isInSpeech?.() === true;
  }

  get isProbeInFlight(): boolean {
    return this.#probeInFlight;
  }

  get activeWatches(): readonly string[] {
    return [...this.#activeWatches];
  }

  setEnabled(enabled: boolean): void {
    this.#enabled = Boolean(enabled);
  }

  setInSpeech(inSpeech: boolean): void {
    this.#inSpeech = Boolean(inSpeech);
  }

  recordAction(atMs?: number): void {
    this.#lastActionAtMs =
      atMs !== undefined && Number.isFinite(atMs) ? atMs : this.#now();
  }

  addWatch(watchRequest: string): void {
    const trimmed = watchRequest.trim();
    if (!trimmed) return;
    if (!this.#activeWatches.includes(trimmed)) {
      this.#activeWatches.push(trimmed);
    }
  }

  removeWatch(watchRequest: string): boolean {
    const trimmed = watchRequest.trim();
    const idx = this.#activeWatches.indexOf(trimmed);
    if (idx === -1) return false;
    this.#activeWatches.splice(idx, 1);
    return true;
  }

  /**
   * Invoked on user `Esc` / `stop`. Aborts any in-flight watch probe, clears
   * all active watch entries, disables watching, and advances the generation
   * counter so cancelled watches can never resurface from late completions.
   */
  clearAllWatches(): void {
    this.#watchGeneration += 1;
    this.#probeAbort?.abort();
    this.#probeAbort = undefined;
    this.#activeWatches = [];
    this.#enabled = false;
  }

  async onVisualFrame(
    frame: WatchProbeFrame,
  ): Promise<ProactiveWatchEvaluationResult> {
    if (!this.#enabled) {
      return {
        triggered: false,
        skipReason: "disabled",
        acted: false,
        committedToMemory: false,
      };
    }
    if (!this.#isIdle()) {
      return {
        triggered: false,
        skipReason: "not_idle",
        acted: false,
        committedToMemory: false,
      };
    }
    if (this.inSpeech) {
      return {
        triggered: false,
        skipReason: "in_speech",
        acted: false,
        committedToMemory: false,
      };
    }
    if (this.#probeInFlight) {
      return {
        triggered: false,
        skipReason: "probe_in_flight",
        acted: false,
        committedToMemory: false,
      };
    }

    const nowMs = this.#now();
    if (nowMs - this.#lastActionAtMs < this.#postActionCooldownMs) {
      return {
        triggered: false,
        skipReason: "post_action_cooldown",
        acted: false,
        committedToMemory: false,
      };
    }
    if (nowMs - this.#lastProbeAtMs < this.#minIntervalMs) {
      return {
        triggered: false,
        skipReason: "min_interval",
        acted: false,
        committedToMemory: false,
      };
    }
    if (
      !Number.isFinite(frame.visualDiffRatio) ||
      frame.visualDiffRatio < this.#minChangeRatio
    ) {
      return {
        triggered: false,
        skipReason: "below_diff_threshold",
        acted: false,
        committedToMemory: false,
      };
    }

    const watchesSnapshot = [...this.#activeWatches];
    const generation = this.#watchGeneration;
    this.#lastProbeAtMs = nowMs;
    this.#probeInFlight = true;
    const ac = new AbortController();
    this.#probeAbort = ac;

    try {
      const probeResult = await this.#runWatchProbe(
        frame,
        watchesSnapshot,
        ac.signal,
      );

      if (ac.signal.aborted || generation !== this.#watchGeneration) {
        return {
          triggered: true,
          skipReason: "cancelled",
          acted: false,
          committedToMemory: false,
        };
      }

      const actionable = probeResult.commands.filter(
        (cmd) => cmd.verb.trim().toLowerCase() !== "noop",
      );

      if (actionable.length === 0) {
        // Ephemeral zero-pollution guarantee: never touch memory on noop.
        return {
          triggered: true,
          acted: false,
          committedToMemory: false,
          commands: probeResult.commands,
        };
      }

      const spokenSummary = extractSpokenSummary(actionable);
      const isPureAlert = actionable.every(
        (cmd) => cmd.verb.trim().toLowerCase() === "say",
      );

      await this.#commitToMemory({
        frame,
        commands: actionable,
        spokenSummary,
      });

      if (generation !== this.#watchGeneration) {
        return {
          triggered: true,
          skipReason: "cancelled",
          acted: false,
          committedToMemory: true,
          commands: actionable,
          spokenSummary,
        };
      }

      let watchPatch: WatchPatch | undefined;
      if (
        isPureAlert &&
        watchesSnapshot.length > 0 &&
        spokenSummary &&
        this.#cleanupWatchState
      ) {
        const patch = await this.#cleanupWatchState(
          spokenSummary,
          watchesSnapshot,
        );
        if (generation !== this.#watchGeneration) {
          return {
            triggered: true,
            skipReason: "cancelled",
            acted: true,
            committedToMemory: true,
            commands: actionable,
            spokenSummary,
          };
        }
        watchPatch = patch;
        this.#applyWatchPatch(watchesSnapshot, patch);
      }

      return {
        triggered: true,
        acted: true,
        committedToMemory: true,
        commands: actionable,
        spokenSummary,
        watchPatch,
      };
    } finally {
      if (this.#probeAbort === ac) {
        this.#probeAbort = undefined;
      }
      this.#probeInFlight = false;
    }
  }

  #applyWatchPatch(snapshot: readonly string[], patch: WatchPatch): void {
    const resolvedSet = new Set(
      patch.resolved.map((item) => item.trim()).filter(Boolean),
    );
    const snapshotSet = new Set(snapshot);

    // Keep all remaining active watches verbatim from the patch, plus any
    // newly registered watches that arrived concurrently during cleanup.
    const nextWatches: string[] = [];
    for (const item of patch.active) {
      const trimmed = item.trim();
      if (
        trimmed &&
        !resolvedSet.has(trimmed) &&
        !nextWatches.includes(trimmed)
      ) {
        nextWatches.push(trimmed);
      }
    }
    let hasConcurrentAdditions = false;
    for (const current of this.#activeWatches) {
      if (
        !snapshotSet.has(current) &&
        !resolvedSet.has(current) &&
        !nextWatches.includes(current)
      ) {
        nextWatches.push(current);
        hasConcurrentAdditions = true;
      }
    }

    this.#activeWatches = nextWatches;
    if (!patch.keepWatching && !hasConcurrentAdditions) {
      this.#enabled = false;
    }
  }
}
