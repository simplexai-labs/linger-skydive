import { computeVisualDiffRatio, estimateTranslation } from "./frames.js";
import type { LiveActionResult, LiveFrame } from "./types.js";

// Both desktop and continuous input use a revocable turn. A takeover
// suppresses background work until a subsequent explicit user request.
export class ActionSession {
  #epoch = 0;
  #manual = false;
  get manual() {
    return this.#manual;
  }
  get epoch() {
    return this.#epoch;
  }
  revoke(manual = false) {
    this.#epoch++;
    this.#manual ||= manual;
  }
  begin() {
    this.#manual = false;
    return ++this.#epoch;
  }
  accepts(epoch: number, signal: AbortSignal) {
    return !signal.aborted && !this.#manual && epoch === this.#epoch;
  }
}

export function sameSurface(before: LiveFrame, after: LiveFrame) {
  return (
    before.capturePid === after.capturePid &&
    before.frontmostApp === after.frontmostApp &&
    before.activeDisplayId === after.activeDisplayId &&
    before.frameGen === after.frameGen &&
    before.width === after.width &&
    before.height === after.height &&
    !!before.activeDisplayRect === !!after.activeDisplayRect &&
    !before.activeDisplayRect?.some(
      (v, i) => v !== after.activeDisplayRect?.[i],
    )
  );
}

export type Evidence =
  | "rejected"
  | "stale"
  | "focus_changed"
  | "protected"
  | "moved"
  | "unchanged"
  | "changed"
  | "verified";
type Axis = "up" | "down" | "left" | "right";

// An acknowledgement only means the input was delivered. Screen changes
// cannot prove a click succeeded or tell us whether an obstacle is present.
export function observeEffect(
  before: LiveFrame | undefined,
  after: LiveFrame | undefined,
  receipt: LiveActionResult,
  axis?: Axis,
  verified = false,
): Evidence {
  if (!receipt.ok || receipt.error) return "rejected";
  if (before?.secureInput || after?.secureInput) return "protected";
  if (
    !before ||
    !after ||
    after.companionSeq <= before.companionSeq ||
    after.ts < (axis ? receipt.finishedAt : receipt.startedAt)
  )
    return "stale";
  if (verified) return "verified";
  if (!sameSurface(before, after)) return "focus_changed";
  if (axis && estimateTranslation(before, after, axis) === "progress")
    return "moved";
  return computeVisualDiffRatio(before.jpeg, after.jpeg) < 0.012
    ? "unchanged"
    : "changed";
}
