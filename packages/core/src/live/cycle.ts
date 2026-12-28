/**
 * Repetition detection for live loop action signatures (spec §9.5).
 */

/**
 * Returns the smallest period (1..3) with which the tail of `signatures`
 * repeats itself once (`A A`, `A B A B`, `A B C A B C`), or 0 when the tail
 * does not repeat.
 */
export function detectCycle(signatures: readonly string[]): number {
  const n = signatures.length;
  for (let period = 1; period <= 3; period += 1) {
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

  push(signature: string): number {
    this.#items.push(signature);
    if (this.#items.length > this.#limit) {
      this.#items.splice(0, this.#items.length - this.#limit);
    }
    return detectCycle(this.#items);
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
