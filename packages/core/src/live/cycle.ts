import type { ResolvedCoordinateSpace } from "../display/composition.js";

/**
 * Repetition detection and failed-click avoidance for live loop (spec §9.5).
 */

/**
 * Returns the smallest period (1..3 by default) with which the tail of `signatures`
 * repeats itself once (`A A`, `A B A B`, `A B C A B C`), or 0 when the tail
 * does not repeat.
 */
export function detectCycle(
  signatures: readonly string[],
  maxPeriod = 3,
): number {
  const n = signatures.length;
  for (let period = 1; period <= maxPeriod; period += 1) {
    if (n < period * 2) break;
    let repeats = true;
    for (let i = 1; i <= period; i += 1) {
      if (signatures[n - i] !== signatures[n - i - period]) {
        repeats = false;
        break;
      }
    }
    if (repeats) return period;
  }
  return 0;
}

/** Normalises a command line into a comparable signature. */
export function commandSignature(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

const EN_REPEAT_REQUEST_RE =
  /(?<!\b(?:last|past|previous|recent)\s+)\b(?:[2-9]|[1-9]\d+|two|three|four|five|six|seven|eight|nine|ten|several|multiple)\s+times\b|\btwice\b|\bthrice\b|\brepeat(?:edly)?\b|\bagain and again\b|\bkeep\s+(?:pressing|clicking|scrolling|tapping|typing|hitting|trying)\b|\b(?:click|press|tap)\s+again\b/iu;

const ZH_REPEAT_ADVERB_RE =
  /(?:\u91cd\u590d|\u8fde\u7eed(?!\s*(?:\u6d4b\u8bd5|\u6a21\u5f0f|\u5e27|\u64ad\u653e|\u5bf9\u8bdd|\u89c6\u9891|\u97f3\u9891|\u6536\u542c))|\u53cd\u590d|\u591a\u6b21|\u597d\u51e0\u6b21|\u4e00\u76f4\s*(?:\u70b9|\u6309|\u6572|\u51fb|\u6ed1|\u6eda|\u5237|\u62d6|\u62c9|\u8f93|\u6253|\u53d1|\u8bd5|\u9009|\u5f00|\u5173|\u5207|\u5f80|\u5411|\u91cd)|\u518d\s*(?:\u591a\s*)?(?:\u70b9|\u70b9\u51fb|\u6309|\u6572|\u6ed1|\u6eda|\u5237|\u8bd5|\u6765|\u8f93|\u6267\u884c|\u64cd\u4f5c|\u8fd0\u884c|\u91cd\u590d)\s*(?:[0-9\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u51e0]+\s*)?(?:\u6b21|\u904d|\u4e0b))/u;

const ZH_ACTION_MULTI_COUNT_RE =
  /(?:\u70b9\u51fb|\u53cc\u51fb|\u70b9|\u6309\u4f4f|\u6309|\u6572|\u51fb|\u6ed1\u52a8|\u6ed1|\u6eda\u52a8|\u6eda|\u5237\u65b0|\u5237|\u62d6|\u62c9|\u8bd5|\u8f93\u5165|\u53d1\u9001|\u6267\u884c|\u64cd\u4f5c|\u5207\u6362|\u7ffb)\s*(?:[2-9]|[1-9]\d+|[\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u51e0\u591a]+)\s*(?:\u6b21|\u904d|\u4e0b)|(?<![\u7b2c\u524d\u4e0a])(?<!\u6700\u8fd1|\u8fc7\u53bb)(?:[2-9]|[1-9]\d+|[\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u51e0\u591a]+)\s*\u904d/u;

/** True when the user explicitly asked for a repeated action. */
export function isExplicitRepeatRequest(text: string): boolean {
  return (
    EN_REPEAT_REQUEST_RE.test(text) ||
    ZH_REPEAT_ADVERB_RE.test(text) ||
    ZH_ACTION_MULTI_COUNT_RE.test(text)
  );
}

/** Fixed-size window of the most recent step signatures. */
export class SignatureWindow {
  readonly #limit: number;
  #items: string[] = [];

  constructor(limit = 8) {
    this.#limit = Math.max(2, limit);
  }

  push(signature: string, maxPeriod = 3): number {
    this.#items.push(signature);
    if (this.#items.length > this.#limit) {
      this.#items.splice(0, this.#items.length - this.#limit);
    }
    return detectCycle(this.#items, maxPeriod);
  }

  get items(): readonly string[] {
    return this.#items;
  }

  clear(): void {
    this.#items = [];
  }
}

export interface NearPointClickSample {
  readonly verb: string;
  readonly x: number;
  readonly y: number;
}

/**
 * Progress-aware Euclidean near-point click repetition detector (WHI-2014).
 * Catches jittering repeat clicks within `radius` (e.g. `<= 12` in norm1000)
 * without grid-bucket aliasing or colliding adjacent compact controls (such as
 * Calculator keys spaced ~22 units apart). Clears whenever visible screen
 * progress occurred (`screenMoved === true`), and requires 3 consecutive hits
 * for period-1 so legitimate double taps (e.g. typing "100") never false-fire.
 */
export class NearPointClickWindow {
  readonly #limit: number;
  #items: NearPointClickSample[] = [];

  constructor(limit = 6) {
    this.#limit = Math.max(4, limit);
  }

  push(
    sample: NearPointClickSample,
    radius: number,
    screenMoved: boolean,
  ): number {
    if (screenMoved || !Number.isFinite(radius) || radius <= 0) {
      this.#items = [];
      return 0;
    }
    this.#items.push(sample);
    if (this.#items.length > this.#limit) {
      this.#items.splice(0, this.#items.length - this.#limit);
    }
    const n = this.#items.length;
    const close = (a: NearPointClickSample, b: NearPointClickSample): boolean =>
      a.verb === b.verb && Math.hypot(a.x - b.x, a.y - b.y) <= radius;

    if (n >= 3) {
      const a = this.#items[n - 3]!;
      const b = this.#items[n - 2]!;
      const c = this.#items[n - 1]!;
      if (close(a, b) && close(b, c) && close(a, c)) {
        return 1;
      }
    }
    if (n >= 4) {
      const a1 = this.#items[n - 4]!;
      const b1 = this.#items[n - 3]!;
      const a2 = this.#items[n - 2]!;
      const b2 = this.#items[n - 1]!;
      if (close(a1, a2) && close(b1, b2)) {
        return 2;
      }
    }
    return 0;
  }

  clear(): void {
    this.#items = [];
  }
}

export type PointerClickVerb = "click" | "double_click" | "right_click";

export type RejectedClickReason =
  | "roi_veto"
  | "escape_rollback"
  | "action_cycle"
  | "user_correction";

export interface ClickPointRecord {
  readonly x: number;
  readonly y: number;
  readonly verb: PointerClickVerb;
  readonly button?: string;
  readonly coordSpace: ResolvedCoordinateSpace;
  readonly app?: string;
  readonly displayId?: number;
  readonly frameWidth?: number;
  readonly ts: number;
}

export interface RejectedClickEntry {
  readonly x: number;
  readonly y: number;
  readonly verb: PointerClickVerb;
  readonly button?: string;
  readonly coordSpace: ResolvedCoordinateSpace;
  readonly app?: string;
  readonly displayId?: number;
  readonly goalKey?: string;
  readonly reason: RejectedClickReason;
  readonly recordedAt: number;
}

export interface RejectedClickLookup {
  readonly x: number;
  readonly y: number;
  readonly verb: PointerClickVerb;
  readonly button?: string;
  readonly coordSpace: ResolvedCoordinateSpace;
  readonly app?: string;
  readonly displayId?: number;
  readonly goalKey?: string;
  readonly frameWidth?: number;
}

export const REJECTED_CLICK_MEMORY_TTL_MS = 90_000;
export const REJECTED_CLICK_MEMORY_MAX_ENTRIES = 6;
export const REJECTED_CLICK_USER_CORRECTION_WINDOW_MS = 20_000;

const USER_CORRECTION_UTTERANCE_RE =
  /(?:^|[\s\uff0c,\u3002\uff01!\uff1f?])(?:\u4e0d\u662f(?:\u8fd9|\u90a3|\u8bf4|\u8ba9\u4f60|\u53eb\u4f60|\u8981|\u554a|\u5427|\u561b|\u5566)?|\u4e0d\u5bf9|\u9519\u4e86|\u70b9\u9519|\u6309\u9519|\u641e\u9519|\u522b\u70b9(?:\u8fd9|\u90a3)|\u4e0d\u8981\u70b9(?:\u8fd9|\u90a3)|\u6211\u8bf4\u7684\u662f)|\b(?:not\s+(?:that|this|there|here)|wrong\s+(?:one|button|icon|spot|place|folder|tab)|that(?:'s|\s+is)\s+wrong|don'?t\s+click\s+(?:that|there)|i\s+meant)\b/iu;

/** Returns true when a user utterance explicitly corrects a prior misclick. */
export function isUserCorrectionUtterance(text: string): boolean {
  return USER_CORRECTION_UTTERANCE_RE.test(text);
}

/** Single radius helper shared by rejected-click deduplication and lookup. */
export function rejectedClickRadius(
  coordSpace: ResolvedCoordinateSpace,
  frameWidth?: number,
): number {
  return coordSpace === "norm1000"
    ? 14
    : Math.max(14, Math.round((frameWidth ?? 1280) * 0.014));
}

function normalizeClickButton(
  verb: PointerClickVerb,
  button: string | undefined,
): string {
  if (verb === "right_click") return "right";
  const cleaned = button?.trim().toLowerCase();
  return cleaned && cleaned.length > 0 ? cleaned : "left";
}

/** Both right_click and click ... right send the same single-button action. */
export function sameClickAction(
  a: Pick<ClickPointRecord, "verb" | "button">,
  b: Pick<ClickPointRecord, "verb" | "button">,
): boolean {
  return (
    (a.verb === "double_click") === (b.verb === "double_click") &&
    normalizeClickButton(a.verb, a.button) ===
      normalizeClickButton(b.verb, b.button)
  );
}

/**
 * Bounded, app/display-scoped short-term avoidance memory for coordinates that
 * were vetoed by 1:1 ROI, reverted via Escape, stuck in a non-progress cycle,
 * or corrected by the user.
 */
export class RejectedClickMemory {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  #entries: RejectedClickEntry[] = [];

  constructor(
    ttlMs = REJECTED_CLICK_MEMORY_TTL_MS,
    maxEntries = REJECTED_CLICK_MEMORY_MAX_ENTRIES,
  ) {
    this.#ttlMs = ttlMs;
    this.#maxEntries = Math.max(1, maxEntries);
  }

  clear(): void {
    this.#entries = [];
  }

  // Loops belong to one task. User corrections and rejected target checks
  // retain their original lifetime across turns.
  clearActionCycles(): void {
    this.#entries = this.#entries.filter((e) => e.reason !== "action_cycle");
  }

  #prune(now: number): void {
    if (this.#entries.length === 0) return;
    this.#entries = this.#entries.filter(
      (entry) => now - entry.recordedAt <= this.#ttlMs,
    );
  }

  record(
    point: {
      readonly x: number;
      readonly y: number;
      readonly verb: PointerClickVerb;
      readonly button?: string;
      readonly coordSpace: ResolvedCoordinateSpace;
      readonly app?: string;
      readonly displayId?: number;
      readonly goalKey?: string;
      readonly frameWidth?: number;
    },
    reason: RejectedClickReason,
    now: number,
  ): void {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    this.#prune(now);
    const radius = rejectedClickRadius(point.coordSpace, point.frameWidth);
    const appKey = point.app ?? "";
    const displayKey = point.displayId ?? -1;
    const goalKey = reason === "roi_veto" ? point.goalKey : undefined;
    const normButton = normalizeClickButton(point.verb, point.button);
    const existingIdx = this.#entries.findIndex(
      (entry) =>
        entry.coordSpace === point.coordSpace &&
        (entry.app ?? "") === appKey &&
        (entry.displayId ?? -1) === displayKey &&
        (reason !== "roi_veto" || (entry.goalKey ?? "") === (goalKey ?? "")) &&
        (reason === "roi_veto" || sameClickAction(entry, point)) &&
        Math.hypot(entry.x - point.x, entry.y - point.y) <= radius,
    );
    const nextEntry: RejectedClickEntry = {
      x: Math.round(point.x),
      y: Math.round(point.y),
      verb: point.verb,
      ...(point.verb === "click" && normButton !== "left"
        ? { button: normButton }
        : {}),
      coordSpace: point.coordSpace,
      ...(point.app !== undefined ? { app: point.app } : {}),
      ...(point.displayId !== undefined ? { displayId: point.displayId } : {}),
      ...(goalKey !== undefined ? { goalKey } : {}),
      reason,
      recordedAt: now,
    };
    if (existingIdx >= 0) {
      this.#entries.splice(existingIdx, 1);
    }
    this.#entries.push(nextEntry);
    if (this.#entries.length > this.#maxEntries) {
      this.#entries.splice(0, this.#entries.length - this.#maxEntries);
    }
  }

  active(
    scope: {
      readonly coordSpace: ResolvedCoordinateSpace;
      readonly app?: string;
      readonly displayId?: number;
      readonly goalKey?: string;
    },
    now: number,
  ): readonly RejectedClickEntry[] {
    this.#prune(now);
    const appKey = scope.app ?? "";
    const displayKey = scope.displayId ?? -1;
    return this.#entries.filter(
      (entry) =>
        entry.coordSpace === scope.coordSpace &&
        (entry.app ?? "") === appKey &&
        (entry.displayId ?? -1) === displayKey &&
        (entry.reason !== "roi_veto" ||
          entry.goalKey === undefined ||
          scope.goalKey === undefined ||
          entry.goalKey === scope.goalKey),
    );
  }

  findMatch(
    lookup: RejectedClickLookup,
    now: number,
  ): RejectedClickEntry | undefined {
    const radius = rejectedClickRadius(lookup.coordSpace, lookup.frameWidth);
    return this.active(lookup, now).find(
      (entry) =>
        (entry.reason === "roi_veto" || sameClickAction(entry, lookup)) &&
        Math.hypot(lookup.x - entry.x, lookup.y - entry.y) <= radius,
    );
  }

  formatWarning(
    scope: {
      readonly coordSpace: ResolvedCoordinateSpace;
      readonly app?: string;
      readonly displayId?: number;
      readonly goalKey?: string;
    },
    now: number,
  ): string | undefined {
    const entries = this.active(scope, now);
    if (entries.length === 0) return undefined;
    const coords = entries
      .slice(-3)
      .map((entry) => {
        const verbLabel =
          entry.reason === "roi_veto"
            ? entry.reason
            : `${entry.verb}/${entry.reason}`;
        return `(${String(entry.x)}, ${String(entry.y)}) [${verbLabel}]`;
      })
      .join(", ");
    return `Avoid previously rejected/reverted click coordinates in this window — do NOT repeat: ${coords}. Pick a genuinely different coordinate or inspect another region.`;
  }
}
