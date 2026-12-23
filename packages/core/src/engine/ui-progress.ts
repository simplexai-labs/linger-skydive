import { AXTreeDiffer } from "../display/ax-differ.js";
import type { BufferedFrame, CompleteFrame } from "../display/composition.js";
import type { ParsedCommand } from "../parser/line-parser.js";
import type {
  AxElementsData,
  ComputerCommandResultsData,
} from "../protocol/types.js";

interface Point {
  readonly x: number;
  readonly y: number;
}

export interface UIProgressOptions {
  /**
   * Opt-in Exp 04 flag (default false): only when enabled AND requestedRepeatCount > 3
   * AND every observed click on the same anchor confirms semantic AX / post_state value
   * progression (never pixel animation alone), unblock the 4th..Nth click.
   */
  readonly allowVerifiedRequestedRepeat?: boolean;
  readonly requestedRepeatCount?: number;
}

export interface UIProgressSnapshot {
  readonly anchor?: Point;
  readonly clicks: number;
  readonly unchanged: number;
  readonly blocked?: Point;
  readonly verifiedSemanticChain: boolean;
}

const EN_COUNT_WORDS: Readonly<Record<string, number>> = {
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

const ZH_COUNT_WORDS: Readonly<Record<string, number>> = {
  "\u56db": 4,
  "\u4e94": 5,
  "\u516d": 6,
  "\u4e03": 7,
  "\u516b": 8,
  "\u4e5d": 9,
  "\u5341": 10,
  "\u5341\u4e00": 11,
  "\u5341\u4e8c": 12,
};

/**
 * Parses an explicit user request to repeat a click/press > 3 times (bounded <= 20),
 * rejecting negated instructions (e.g. "do not click 5 times").
 */
export function parseExplicitRequestedRepeatCount(
  userText: string,
): number | undefined {
  const trimmed = userText.trim();
  if (!trimmed || trimmed.length > 240) return undefined;
  if (
    /\b(?:do\s+not|don't|never|avoid|stop)\b|\u4e0d\u8981|\u522b|\u7981\u6b62|\u52ff/iu.test(
      trimmed,
    )
  ) {
    return undefined;
  }
  const hasActionVerb =
    /\b(?:click|tap|press|hit|increment|decrement|repeat)\b|\u70b9\u51fb?|\u8fde\u70b9|\u6309\u4e0b?|\u91cd\u590d/iu.test(
      trimmed,
    );
  if (!hasActionVerb) return undefined;

  const enNumeric = /\b(\d{1,2})\s*(?:times|x|clicks|taps|presses)\b/iu.exec(
    trimmed,
  );
  if (enNumeric?.[1]) {
    const n = Number(enNumeric[1]);
    return Number.isInteger(n) && n > 3 && n <= 20 ? n : undefined;
  }

  const enWord =
    /\b(four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:times|clicks|taps|presses)\b/iu.exec(
      trimmed,
    );
  if (enWord?.[1]) {
    const n = EN_COUNT_WORDS[enWord[1].toLowerCase()];
    return n !== undefined && n > 3 && n <= 20 ? n : undefined;
  }

  const zhNumeric = /(\d{1,2})\s*(?:\u6b21|\u4e0b|\u904d)/u.exec(trimmed);
  if (zhNumeric?.[1]) {
    const n = Number(zhNumeric[1]);
    return Number.isInteger(n) && n > 3 && n <= 20 ? n : undefined;
  }

  const zhWord =
    /(\u5341\u4e8c|\u5341\u4e00|\u5341|\u56db|\u4e94|\u516d|\u4e03|\u516b|\u4e5d)\s*(?:\u6b21|\u4e0b|\u904d)/u.exec(
      trimmed,
    );
  if (zhWord?.[1]) {
    const n = ZH_COUNT_WORDS[zhWord[1]];
    return n !== undefined && n > 3 && n <= 20 ? n : undefined;
  }

  return undefined;
}

function hasSemanticValueProgress(
  previousAX: AxElementsData | undefined,
  scan: AxElementsData | undefined,
  post: ComputerCommandResultsData["post_state"],
): boolean {
  if (post?.value_changed === true) return true;
  if (
    !previousAX ||
    !scan ||
    !previousAX.elements.length ||
    !scan.elements.length ||
    previousAX.target_pid !== scan.target_pid ||
    previousAX.target_bundle_id !== scan.target_bundle_id
  ) {
    return false;
  }
  const byKey = new Map<string, AxElementsData["elements"][number]>();
  for (const el of previousAX.elements) {
    const key = el.ax_identifier
      ? `id:${el.role}:${el.ax_identifier}`
      : `pos:${el.role}:${el.bounds.join(",")}`;
    if (!byKey.has(key)) byKey.set(key, el);
  }
  for (const next of scan.elements) {
    const key = next.ax_identifier
      ? `id:${next.role}:${next.ax_identifier}`
      : `pos:${next.role}:${next.bounds.join(",")}`;
    const prev = byKey.get(key);
    if (!prev) continue;
    if (
      prev.value !== next.value &&
      (prev.value !== undefined || next.value !== undefined)
    ) {
      return true;
    }
    if (
      (next.role === "AXStaticText" || next.role === "AXIncrementor") &&
      prev.name !== next.name
    ) {
      return true;
    }
  }
  return false;
}

export const CHANGE_MODALITY =
  "Change modality now. No more coordinate clicks in this area. Use a verified AX #N, open, a keyboard shortcut or inspect. Never repeat a completed action.";

/** Count only acknowledged UI work. An action batch has one observation;
 * receipt count and observation count intentionally differ. */
export class UIProgress {
  readonly #allowVerifiedRequestedRepeat: boolean;
  readonly #requestedRepeatCount: number | undefined;
  #anchor?: Point;
  #clicks = 0;
  #clicksSinceObserve = 0;
  #unchanged = 0;
  #blocked?: Point;
  #verifiedSemanticChain = true;
  #lastObservationVerifiedRepeat = false;

  constructor(options: UIProgressOptions = {}) {
    this.#allowVerifiedRequestedRepeat =
      options.allowVerifiedRequestedRepeat === true;
    this.#requestedRepeatCount =
      options.requestedRepeatCount !== undefined &&
      Number.isInteger(options.requestedRepeatCount) &&
      options.requestedRepeatCount > 3
        ? options.requestedRepeatCount
        : undefined;
  }

  get unchangedSteps(): number {
    return this.#unchanged;
  }
  get clickCount(): number {
    return this.#clicks;
  }
  get lastObservationVerifiedRepeat(): boolean {
    return this.#lastObservationVerifiedRepeat;
  }
  get requiresAlternative(): boolean {
    return this.#unchanged >= 3 || !!this.#blocked;
  }

  snapshot(): UIProgressSnapshot {
    return {
      anchor: this.#anchor ? { ...this.#anchor } : undefined,
      clicks: this.#clicks,
      unchanged: this.#unchanged,
      blocked: this.#blocked ? { ...this.#blocked } : undefined,
      verifiedSemanticChain: this.#verifiedSemanticChain,
    };
  }

  restore(state: UIProgressSnapshot): void {
    this.#anchor = state.anchor ? { ...state.anchor } : undefined;
    this.#clicks = Math.max(0, Math.floor(state.clicks));
    this.#clicksSinceObserve = 0;
    this.#unchanged = Math.max(0, Math.floor(state.unchanged));
    this.#blocked = state.blocked ? { ...state.blocked } : undefined;
    this.#verifiedSemanticChain = state.verifiedSemanticChain;
    this.#lastObservationVerifiedRepeat = false;
  }

  #near(a: Point, b: Point): boolean {
    return Math.abs(a.x - b.x) <= 16 && Math.abs(a.y - b.y) <= 16;
  }

  rejects(point?: Point): boolean {
    return (
      !!point &&
      (this.#unchanged >= 3 ||
        (!!this.#blocked && this.#near(this.#blocked, point)))
    );
  }

  acknowledge(command: ParsedCommand, point?: Point): void {
    if (!["click", "double"].includes(command.verb) || !point) {
      if (!["inspect", "wait", "release"].includes(command.verb)) {
        this.#clicks = 0;
        this.#clicksSinceObserve = 0;
        this.#anchor = undefined;
        this.#verifiedSemanticChain = true;
      }
      return;
    }
    // Use a fixed anchor in desktop points. Chaining pairwise distances
    // would treat a line of adjacent controls as one target.
    if (!this.#anchor || !this.#near(this.#anchor, point)) {
      this.#anchor = point;
      this.#clicks = 0;
      this.#clicksSinceObserve = 0;
      this.#verifiedSemanticChain = true;
    }
    this.#clicksSinceObserve += 1;
    if (++this.#clicks >= 3) this.#blocked = this.#anchor;
  }

  observe(
    before: BufferedFrame | undefined,
    after: CompleteFrame | undefined,
    previousAX: AxElementsData | undefined,
    nextAX: AxElementsData | undefined,
    receipt: ComputerCommandResultsData,
    tail?: CompleteFrame,
  ): boolean | undefined {
    const meta = after?.meta;
    const prior = before?.meta;
    const clicksObserved = this.#clicksSinceObserve;
    this.#clicksSinceObserve = 0;
    this.#lastObservationVerifiedRepeat = false;
    // A newer capture is mandatory, including on old companions that do not
    // provide an explicit luma comparison. Never fall back to the same frame.
    if (
      !before ||
      !prior ||
      !after ||
      !meta ||
      after.seq <= before.seq ||
      meta.tile_budget_tier === "inspect" ||
      (receipt.completed_monotonic_ms !== undefined &&
        (meta.capture_monotonic_ms ?? -1) < receipt.completed_monotonic_ms) ||
      (meta.verification_cmd_id !== undefined &&
        meta.verification_cmd_id !== receipt.cmd_id)
    ) {
      this.#unchanged = 0;
      if (clicksObserved > 0) this.#verifiedSemanticChain = false;
      return;
    }
    if (
      before.frameGen !== after.frameGen ||
      prior.display_id !== meta.display_id ||
      prior.capture_pid !== meta.capture_pid ||
      prior.capture_bundle_id !== meta.capture_bundle_id ||
      prior.frontmost_bundle_id !== meta.frontmost_bundle_id
    ) {
      this.#unchanged = this.#clicks = 0;
      this.#anchor = this.#blocked = undefined;
      this.#verifiedSemanticChain = true;
      return false;
    }
    const screenUnchanged =
      meta.verification_cmd_id === receipt.cmd_id
        ? meta.screen_unchanged_after_action
        : before.jpeg?.length && before.jpeg.length > 256
          ? Buffer.from(
              before.jpeg.buffer,
              before.jpeg.byteOffset,
              before.jpeg.byteLength,
            ).equals(after.jpeg)
          : undefined;
    const post = receipt.post_state;
    // A static wait/release can publish the latest AX scan after the
    // action JPEG. It may extend the scan window, never replace that JPEG.
    const scanThrough =
      tail &&
      tail.seq > after.seq &&
      tail.frameGen === after.frameGen &&
      tail.meta.display_id === meta.display_id &&
      tail.meta.capture_pid === meta.capture_pid &&
      tail.meta.capture_bundle_id === meta.capture_bundle_id &&
      tail.meta.frontmost_bundle_id === meta.frontmost_bundle_id &&
      tail.meta.screen_unchanged_after_action === true &&
      tail.meta.tile_budget_tier !== "inspect"
        ? tail.seq
        : after.seq;
    const scan =
      nextAX &&
      nextAX.frame_seq > before.seq &&
      nextAX.frame_seq <= scanThrough &&
      (meta.capture_pid === undefined ||
        nextAX.target_pid === meta.capture_pid) &&
      (meta.capture_bundle_id === undefined ||
        nextAX.target_bundle_id === meta.capture_bundle_id)
        ? nextAX
        : undefined;
    const changed =
      post?.window_opened ||
      post?.focus_changed ||
      post?.value_changed ||
      (previousAX && scan
        ? AXTreeDiffer.materiallyChanged(previousAX, scan)
        : !!scan?.elements.length);
    const semanticProgress =
      clicksObserved === 1 && hasSemanticValueProgress(previousAX, scan, post);
    if (clicksObserved > 0 && !semanticProgress) {
      this.#verifiedSemanticChain = false;
    }
    const canUnblockVerifiedRepeat =
      this.#allowVerifiedRequestedRepeat &&
      this.#requestedRepeatCount !== undefined &&
      this.#clicks < this.#requestedRepeatCount &&
      this.#verifiedSemanticChain &&
      semanticProgress;
    if (changed || screenUnchanged === false) {
      this.#unchanged = 0;
      if (!this.#anchor || this.#clicks < 3 || canUnblockVerifiedRepeat) {
        this.#blocked = undefined;
      }
      if (canUnblockVerifiedRepeat) {
        this.#lastObservationVerifiedRepeat = true;
      }
    } else if (screenUnchanged && (!previousAX?.elements.length || scan)) {
      this.#unchanged += 1;
    } else {
      // Unavailable AX on a previously populated surface is not proof of stasis.
      this.#unchanged = 0;
    }
    return screenUnchanged;
  }
}
