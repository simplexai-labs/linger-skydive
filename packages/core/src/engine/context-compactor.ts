import type { ParsedCommand } from "../parser/line-parser.js";
import type { TurnHistoryEntry } from "../models/adapters.js";
import type { UIProgressSnapshot } from "./ui-progress.js";

export interface CarriedUIProgressScope {
  readonly taskId: number;
  readonly displayId: number;
  readonly frameGen: number;
  readonly frontmostBundleId?: string;
  readonly captureBundleId?: string;
  readonly capturePid?: number;
  readonly windowSignature?: string;
  readonly interruptionRevision?: number;
  readonly takeoverEpoch: number;
}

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
      const name = activeApp.trim().slice(0, 120);
      this.#seenApps.delete(name);
      this.#seenApps.add(name);
      if (this.#seenApps.size > 5)
        this.#seenApps.delete(this.#seenApps.values().next().value!);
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
        this.#executedSteps.push(cmd.slice(0, 80));
        if (this.#executedSteps.length > 12) this.#executedSteps.shift();
      }
      if (
        entry.outcome.toLowerCase().includes("issues:") ||
        entry.outcome.toLowerCase().includes("failed")
      ) {
        this.#resolvedErrors.push(entry.outcome.slice(0, 120));
        if (this.#resolvedErrors.length > 3) this.#resolvedErrors.shift();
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
        `Previous errors: ${this.#resolvedErrors.slice(-3).join(" | ")}`,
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

/** Single in-memory working set for the selected task. SessionMemory owns
 * durable history. An omitted id always gets a throwaway context. */
export class TaskContextState {
  readonly compactor = new ContextCompactor();
  readonly history: TurnHistoryEntry[] = [];
  readonly notes: string[] = [];
  sideEffectEpoch = 0;
  #carriedProgress?: {
    readonly snapshot: UIProgressSnapshot;
    readonly scope: CarriedUIProgressScope;
  };
  constructor(readonly taskId?: number) {}

  saveCarriedProgress(
    snapshot: UIProgressSnapshot,
    scope: CarriedUIProgressScope,
  ): void {
    if (this.taskId === undefined || scope.taskId !== this.taskId) {
      this.#carriedProgress = undefined;
      return;
    }
    this.#carriedProgress = { snapshot, scope };
  }

  clearCarriedProgress(): void {
    this.#carriedProgress = undefined;
  }

  get hasCarriedProgress(): boolean {
    return this.#carriedProgress !== undefined;
  }

  takeMatchingCarriedProgress(
    current: CarriedUIProgressScope,
  ): UIProgressSnapshot | undefined {
    const entry = this.#carriedProgress;
    this.#carriedProgress = undefined;
    if (!entry || this.taskId === undefined) return undefined;
    const prev = entry.scope;
    const windowMatches =
      prev.windowSignature === undefined ||
      current.windowSignature === undefined
        ? prev.windowSignature === current.windowSignature
        : prev.windowSignature === current.windowSignature;
    if (
      prev.taskId !== this.taskId ||
      current.taskId !== this.taskId ||
      prev.displayId !== current.displayId ||
      prev.frameGen !== current.frameGen ||
      prev.frontmostBundleId !== current.frontmostBundleId ||
      prev.captureBundleId !== current.captureBundleId ||
      prev.capturePid !== current.capturePid ||
      prev.interruptionRevision !== current.interruptionRevision ||
      prev.takeoverEpoch !== current.takeoverEpoch ||
      !windowMatches
    ) {
      return undefined;
    }
    return entry.snapshot;
  }

  static describe(command: ParsedCommand): string {
    // Use the canonical verb from LineParser, including every typing alias.
    if (["type", "set_value", "files", "task", "note"].includes(command.verb))
      return command.verb + " [omitted]";
    if (command.verb === "open" && /:\/\//.test(command.line))
      return "open [omitted]";
    return command.line;
  }

  append(entry: TurnHistoryEntry): void {
    // Keep the command shape, never typed text, a clipboard payload or file
    // contents. This applies before compaction so the prefix stays immutable.
    const redact = (text: string) =>
      text
        .replace(
          /\b(type|input|write|type_text|set_value|paste|files|note|task)\s+(?:"|#)[^\n]*/gi,
          "$1 [omitted]",
        )
        .slice(0, 2000);
    this.history.push({
      assistantLines: redact(entry.assistantLines),
      outcome: redact(entry.outcome),
    });
  }

  rememberNote(text: string): void {
    this.notes.push(text.slice(0, 600));
    if (this.notes.length > 5) this.notes.shift();
  }
}
