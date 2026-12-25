import { computeVisualDiffRatio, estimateTranslation } from "./frames.js";
import type { LiveActionResult, LiveFrame, LiveCommand } from "./types.js";

// Both desktop and continuous input use a revocable turn. A takeover
// suppresses background work until a subsequent explicit user request.
export class ActionSession {
  #epoch = 0;
  #manual = false;
  // Voice steering replaces one operation, not the user's time/step limit.
  // A planner may spend the active grant. It cannot refill it on a new turn.
  #grant?: { scope: string; deadline: number; remaining: number };
  delegate(scope: string, now: number) {
    if (this.#manual) return;
    return (this.#grant ??= { scope, deadline: now + 90_000, remaining: 100 });
  }
  endDelegation() {
    this.#grant = undefined;
  }
  get grant() {
    return this.#grant;
  }
  get manual() {
    return this.#manual;
  }
  get epoch() {
    return this.#epoch;
  }
  revoke(manual = false) {
    this.#epoch++;
    this.#manual ||= manual;
    if (manual) this.endDelegation();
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

// A failed delivery or missing result invalidates the proposed operation,
// even when the next attempt comes from a different planner. Releases must
// always get through. Clicks have a separate spatial guard in the loop.
function inputSignature(command: LiveCommand) {
  const { verb, args } = command;
  if (verb === "scroll")
    return (
      "scroll:" +
      Math.sign(Number(args.dx ?? 0)) +
      "," +
      Math.sign(Number(args.dy ?? 0))
    );
  if (["press", "hold_key", "hotkey", "key_down"].includes(verb))
    return "key:" + String(args.key ?? args.keys).toLowerCase();
  if (verb === "type") return "type:" + String(args.text);
  if (verb === "drag") return verb;
  return;
}

export class InputFeedback {
  #blocked = new Set<string>();
  #issued = new Set<string>();
  #submitted = false;
  sealSubmission() {
    this.#submitted = true;
  }
  // An unrelated animation may clear soft evidence, never delivery history.
  // Scope this lock to a single known operand, not free-form editing tasks.
  recordDelivery(command: LiveCommand) {
    const signature = inputSignature(command);
    if (signature) this.#issued.add(signature);
  }
  get pending() {
    return this.#blocked.size > 0;
  }
  allows(command: LiveCommand) {
    // Do not let a different planner submit the same operand via a
    // different spelling or an alternate navigation primitive.
    if (
      this.#submitted &&
      (command.verb === "open_url" ||
        command.verb === "type" ||
        (["press", "hotkey", "key_down", "hold_key"].includes(command.verb) &&
          /^(enter|return)$/iu.test(
            String(command.args.key ?? command.args.keys),
          )))
    )
      return false;
    const signature = inputSignature(command);
    return (
      !signature ||
      (!this.#issued.has(signature) && !this.#blocked.has(signature))
    );
  }
  record(command: LiveCommand, evidence: Evidence) {
    const signature = inputSignature(command);
    if (
      evidence === "verified" ||
      evidence === "moved" ||
      (evidence === "changed" &&
        command.verb !== "key_up" &&
        command.verb !== "mouse_up")
    ) {
      this.#blocked.clear();
      return false;
    }
    if (!signature || evidence === "focus_changed") return false;
    this.#blocked.add(signature);
    return true;
  }
}
