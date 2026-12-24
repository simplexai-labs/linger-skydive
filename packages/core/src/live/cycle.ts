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

// "查看一下" is a polite request. A single count ("点一次", "1 time")
// must keep cycle detection enabled. Preserve explicit repetitions.
const REPEAT_REQUEST_RE =
  /\b(?:[2-9]|[1-9]\d+|two|three|four|five|six|seven|eight|nine|ten|several|multiple)\s+times\b|\btwice\b|\bthrice\b|\brepeat(?:edly)?\b|\bagain and again\b|\bkeep (?:pressing|clicking|scrolling|tapping)\b|(?:[2-9]|[1-9]\d+|[二两三四五六七八九十百千几多]|[十百千]一)\s*(?:次|遍|下(?!午|周|月|班))|重复|连续|一直/iu;

/** True when the user explicitly asked for a repeated action. */
export function isExplicitRepeatRequest(text: string): boolean {
  return REPEAT_REQUEST_RE.test(text);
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
