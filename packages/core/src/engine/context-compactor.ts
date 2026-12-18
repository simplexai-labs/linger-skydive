import type { TurnHistoryEntry } from "../models/adapters.js";

export interface ContextCompactorOptions {
  readonly maxVerbatimTurns?: number;
  readonly keepRecentTurns?: number;
  readonly charBudget?: number;
  readonly watermarkRatio?: number;
}

export interface CompactedHistoryView {
  readonly windowIndex: number;
  readonly compactedSummary?: string;
  readonly recentHistory: readonly TurnHistoryEntry[];
  readonly didCompact: boolean;
}

// Hysteresis block compaction: remain strictly append-only up to the high
// watermark (12 turns / 85% char budget), then evict one block down to 6 turns
// so vLLM/llama.cpp/Anthropic KV prefix caches stay intact across bursts.
const DEFAULT_MAX_VERBATIM_TURNS = 12;
const DEFAULT_KEEP_RECENT_TURNS = 6;
const DEFAULT_CHAR_BUDGET = 16_000;
const DEFAULT_WATERMARK_RATIO = 0.85;

export class ContextCompactor {
  readonly #maxVerbatimTurns: number;
  readonly #keepRecentTurns: number;
  readonly #charWatermark: number;

  #windowIndex = 1;
  #compactedSummary: string | undefined;
  #compactedTurnCount = 0;
  readonly #seenApps = new Set<string>();
  readonly #executedSteps: string[] = [];
  readonly #resolvedErrors: string[] = [];

  constructor(options: ContextCompactorOptions = {}) {
    this.#maxVerbatimTurns = Math.max(
      2,
      options.maxVerbatimTurns ?? DEFAULT_MAX_VERBATIM_TURNS,
    );
    this.#keepRecentTurns = Math.max(
      1,
      Math.min(
        this.#maxVerbatimTurns - 1,
        options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS,
      ),
    );
    const budget = Math.max(1000, options.charBudget ?? DEFAULT_CHAR_BUDGET);
    const ratio = Math.max(
      0.5,
      Math.min(0.95, options.watermarkRatio ?? DEFAULT_WATERMARK_RATIO),
    );
    this.#charWatermark = Math.round(budget * ratio);
  }

  get windowIndex(): number {
    return this.#windowIndex;
  }

  get compactedSummary(): string | undefined {
    return this.#compactedSummary;
  }

  reset(): void {
    this.#windowIndex = 1;
    this.#compactedSummary = undefined;
    this.#compactedTurnCount = 0;
    this.#seenApps.clear();
    this.#executedSteps.length = 0;
    this.#resolvedErrors.length = 0;
  }

  compactIfNeeded(
    history: TurnHistoryEntry[],
    notes: readonly string[],
    activeApp?: string,
  ): CompactedHistoryView {
    if (activeApp && activeApp.trim().length > 0) {
      this.#seenApps.add(activeApp.trim());
    }

    const totalChars =
      (this.#compactedSummary?.length ?? 0) +
      history.reduce(
        (acc, h) => acc + h.assistantLines.length + h.outcome.length,
        0,
      );

    const needsCompact =
      history.length > this.#maxVerbatimTurns ||
      (totalChars > this.#charWatermark &&
        history.length > this.#keepRecentTurns);

    if (!needsCompact) {
      return {
        windowIndex: this.#windowIndex,
        compactedSummary: this.#compactedSummary,
        recentHistory: [...history],
        didCompact: false,
      };
    }

    const compactCount = Math.max(1, history.length - this.#keepRecentTurns);
    const older = history.splice(0, compactCount);
    this.#compactedTurnCount += older.length;
    this.#windowIndex += 1;

    for (const entry of older) {
      const cmds = entry.assistantLines
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      for (const cmd of cmds) {
        if (this.#executedSteps.length < 20) {
          this.#executedSteps.push(cmd.slice(0, 80));
        }
      }
      if (
        entry.outcome.toLowerCase().includes("issues:") ||
        entry.outcome.toLowerCase().includes("failed")
      ) {
        if (this.#resolvedErrors.length < 6) {
          this.#resolvedErrors.push(entry.outcome.slice(0, 120));
        }
      }
    }

    const parts: string[] = [
      `[Compacted Window #${this.#windowIndex}: Turns 1..${this.#compactedTurnCount}`,
    ];
    if (this.#seenApps.size > 0) {
      parts.push(`Apps: ${[...this.#seenApps].slice(-5).join(", ")}`);
    }
    if (this.#executedSteps.length > 0) {
      parts.push(`Executed: ${this.#executedSteps.slice(-12).join("; ")}`);
    }
    if (notes.length > 0) {
      parts.push(`Key Notes: ${notes.slice(-5).join(" | ")}`);
    }
    if (this.#resolvedErrors.length > 0) {
      parts.push(
        `Errors Resolved: ${this.#resolvedErrors.slice(-3).join(" | ")}`,
      );
    }
    this.#compactedSummary = `${parts.join(" | ")}]`;

    return {
      windowIndex: this.#windowIndex,
      compactedSummary: this.#compactedSummary,
      recentHistory: [...history],
      didCompact: true,
    };
  }
}
