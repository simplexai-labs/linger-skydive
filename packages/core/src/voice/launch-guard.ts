import type { VoiceClause } from "./clause-tracker.js";

const REVISION_GUARD_MS = 160;
const CLAUSE_GUARD_MS = 120;

interface PendingLaunch {
  app: string;
  start: number;
  guard: number;
  timer: ReturnType<typeof setTimeout>;
  commit: () => void;
}

// Inspect the raw input before punctuation/filler removal. A phrase containing
// a launch verb in reported speech is never an executable partial.
export const blockedVoicePartial =
  /[？?“”「」"'‘’]|不对劲|不要|禁止|不许|别|不用|如果|假如|取消|听写|输入|转述|写下|不是|等待|先等|他说|她说|举例|比如|怎么办|怎么样|会怎样|\b(?:not|never|don't|cancel|dictate|type|if|say|quote|what if|instead of)\b/iu;

export function localLaunchApp(
  text: string,
  clause: VoiceClause,
): string | undefined {
  if (
    clause.control !== "listen" ||
    clause.prep?.kind !== "app" ||
    (clause.corrected && clause.rest) ||
    (clause.rest &&
      (/[吗么]$/u.test(text) || /^(?:还是|或|or\b)/iu.test(clause.rest))) ||
    blockedVoicePartial.test(text)
  )
    return;
  return clause.prep.app;
}

export class VoiceLaunchGuard {
  #pending?: PendingLaunch;

  cancel(): void {
    if (this.#pending) clearTimeout(this.#pending.timer);
    this.#pending = undefined;
  }

  // Revisions for the same app can change the deadline, never the start.
  observe(app: string, commit: () => void, hasFollowingClause = false): void {
    const pending = this.#pending;
    const guard = hasFollowingClause ? CLAUSE_GUARD_MS : REVISION_GUARD_MS;
    const now = performance.now();
    const start = pending?.app === app ? pending.start : now;
    if (pending?.app === app && pending.guard === guard) {
      pending.commit = commit;
      return;
    }
    this.cancel();
    const timer = setTimeout(
      () => {
        const current = this.#pending;
        if (current?.timer !== timer) return;
        this.#pending = undefined;
        current.commit();
      },
      Math.max(0, guard - (now - start)),
    );
    timer.unref();
    this.#pending = { app, start, guard, timer, commit };
  }
}
