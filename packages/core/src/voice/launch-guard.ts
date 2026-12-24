import { setTimeout as wait } from "node:timers/promises";
import { indirectVoiceApp, type VoiceClause } from "./clause-tracker.js";

const REVISION_GUARD_MS = 160;
const CLAUSE_GUARD_MS = 120;

type PendingLaunch =
  | { kind: "confirm"; text: string; abort: AbortController }
  | {
      kind: "rule";
      app: string;
      start: number;
      guard: number;
      timer: ReturnType<typeof setTimeout>;
      commit: () => void;
    };

// Inspect the raw input before punctuation/filler removal. A phrase containing
// a launch verb in reported speech is never an executable partial.
export const blockedVoicePartial =
  /[？?“”「」"'‘’]|不对劲|不要|禁止|不许|别|不用|如果|假如|取消|听写|输入|转述|写下|不是|等待|先等|他说|她说|举例|比如|怎么办|怎么样|会怎样|\b(?:not|never|don't|cancel|dictate|type|if|say|quote|what if|instead of)\b/iu;

export interface VoiceLaunchRoute {
  kind: "rule" | "confirm";
  app: string;
}

// One owner per partial. Never let a model propose its own launch target.
export function routeVoiceLaunch(
  text: string,
  clause: VoiceClause,
): VoiceLaunchRoute | undefined {
  if (clause.control !== "listen" || blockedVoicePartial.test(text)) return;
  if (clause.prep?.kind === "app") {
    if (/吗$/u.test(text)) return;
    if (clause.corrected && clause.rest) return;
    return { kind: "rule", app: clause.prep.app };
  }
  if (!clause.corrected) {
    const app = indirectVoiceApp(text);
    if (app) return { kind: "confirm", app };
  }
  return;
}

export type VoiceConfirmation = (
  text: string,
  app: string,
  signal: AbortSignal,
) => Promise<boolean>;

export class VoiceLaunchGuard {
  readonly #confirm?: VoiceConfirmation;
  #pending?: PendingLaunch;

  constructor(confirm?: VoiceConfirmation) {
    this.#confirm = confirm;
  }

  cancel(): void {
    if (this.#pending?.kind === "rule") clearTimeout(this.#pending.timer);
    else this.#pending?.abort.abort();
    this.#pending = undefined;
  }

  // The guard runs in wall time, independent of the recognizer's next packet.
  // Revisions for the same app can change the deadline, never the start.
  observe(
    text: string,
    route: VoiceLaunchRoute,
    commit: () => void,
    hasFollowingClause = false,
  ): void {
    const pending = this.#pending;
    if (route.kind === "rule") {
      const guard = hasFollowingClause ? CLAUSE_GUARD_MS : REVISION_GUARD_MS;
      const now = performance.now();
      let start = now;
      if (pending?.kind === "rule" && pending.app === route.app) {
        pending.commit = commit;
        if (pending.guard === guard) return;
        start = pending.start;
      }
      this.cancel();
      const timer = setTimeout(
        () => {
          const current = this.#pending;
          if (current?.kind !== "rule" || current.timer !== timer) return;
          this.#pending = undefined;
          current.commit();
        },
        Math.max(0, guard - (now - start)),
      );
      timer.unref();
      this.#pending = {
        kind: "rule",
        app: route.app,
        start,
        guard,
        timer,
        commit,
      };
      return;
    }
    if (pending?.kind === "confirm" && pending.text === text) return;
    this.cancel();
    if (!this.#confirm) return;
    const abort = new AbortController();
    const current = (this.#pending = { kind: "confirm" as const, text, abort });
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(1500)]);
    void Promise.all([
      this.#confirm(text, route.app, signal),
      wait(REVISION_GUARD_MS, undefined, { signal, ref: false }),
    ])
      .then(([ok]) => {
        if (this.#pending === current && ok && !signal.aborted) commit();
      })
      .catch(() => {
        /* A failed or cancelled check defers to the final transcript. */
      });
  }
}
