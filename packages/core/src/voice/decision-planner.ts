import { setTimeout as wait } from "node:timers/promises";
import type { FetchLike } from "../models/adapters.js";
import {
  loopbackFetch,
  normalizeLoopbackApiV1BaseUrl,
} from "../transport/loopback-http.js";
import {
  indirectVoiceApp,
  voiceAppCriteria,
  type VoiceClause,
} from "./clause-tracker.js";

export interface VoiceDecisionOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly fetchFn?: FetchLike;
}

const REVISION_GUARD_MS = 160;
const CLAUSE_GUARD_MS = 120;

type PendingDecision =
  | { kind: "score"; text: string; abort: AbortController }
  | {
      kind: "rule";
      app: string;
      start: number;
      guard: number;
      timer: ReturnType<typeof setTimeout>;
      commit: () => void;
    };

const criteria = {
  wait: "\u6ca1\u6709\u5b8c\u6574\u7684\u5e94\u7528\u542f\u52a8\u6307\u4ee4、\u53ea\u8bf4\u4e86\u90e8\u5206\u540d\u5b57、\u5426\u5b9a、\u53d6\u6d88、\u542c\u5199\u6216\u5f15\u8ff0。",
  ...voiceAppCriteria,
};
const questions = {
  voice: {
    type: "choice",
    instructions:
      "\u5224\u65ad\u5b9e\u65f6\u8bed\u97f3\u4e2d\u7528\u6237\u6700\u7ec8\u8981\u542f\u52a8\u54ea\u4e2a\u5e94\u7528。\u4f18\u5148\u5904\u7406\u66f4\u6b63：“\u6253\u5f00\u7532，\u6539\u6210\u4e59”“\u6253\u5f00\u7532，\u6362\u6210\u4e59”“\u6253\u5f00\u7532，\u4e0d\u5bf9，\u6539\u4e3a\u4e59”\u90fd\u7b49\u4ef7\u4e8e“\u6253\u5f00\u4e59”，\u53ea\u9009\u4e59。\u66f4\u6b63\u540e\u7684\u5e94\u7528\u540d\u4e0d\u5b8c\u6574\u624d\u7b49\u5f85。\u6ca1\u6709\u66f4\u6b63\u65f6，\u9996\u4e2a\u542f\u52a8\u5b50\u53e5\u5b8c\u6574\u5373\u53ef\u9009\u62e9\u8be5\u5e94\u7528，\u5ffd\u7565\u540e\u7eed\u6b65\u9aa4。\u6ca1\u6709\u660e\u786e\u542f\u52a8\u6307\u4ee4\u5c31\u9009 wait。",
    criteria,
  },
};

// Inspect the raw input before punctuation/filler removal. A phrase containing
// a launch verb in reported speech is never an executable partial.
export const blockedVoicePartial =
  /[？?“”「」"'‘’]|不对劲|不要|禁止|不许|别|不用|如果|假如|取消|听写|输入|转述|写下|不是|等待|先等|他说|她说|举例|比如|怎么办|怎么样|会怎样|\b(?:not|never|don't|cancel|dictate|type|if|say|quote|what if|instead of)\b/iu;

export interface VoiceLaunchRoute {
  kind: "rule" | "score";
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
    if (app) return { kind: "score", app };
  }
  return;
}

export type VoiceConfirmation = (
  text: string,
  app: string,
  signal: AbortSignal,
) => Promise<boolean>;

export class VoiceDecisionPlanner {
  readonly #local?: VoiceDecisionOptions & { url: string };
  readonly #confirm?: VoiceConfirmation;
  readonly #useLocal: () => boolean;
  #pending?: PendingDecision;
  #warm?: AbortController;
  #prepared = false;

  constructor(
    options?: VoiceDecisionOptions,
    confirm?: VoiceConfirmation,
    useLocal = () => true,
  ) {
    if (options) {
      if (!options.model.trim())
        throw new Error("Decision Mode requires a model");
      this.#local = {
        ...options,
        url: normalizeLoopbackApiV1BaseUrl(options.baseUrl) + "/classifier",
      };
    }
    this.#confirm = confirm;
    this.#useLocal = useLocal;
  }

  prepare(): void {
    if (!this.#local || !this.#useLocal() || this.#warm || this.#prepared)
      return;
    const warm = (this.#warm = new AbortController());
    void this.#request("", true, warm.signal)
      .then(() => {
        if (!warm.signal.aborted) this.#prepared = true;
      })
      .catch(() => {})
      .finally(() => {
        if (this.#warm === warm) this.#warm = undefined;
      });
  }

  cancel(): void {
    if (this.#pending?.kind === "rule") clearTimeout(this.#pending.timer);
    else this.#pending?.abort.abort();
    this.#pending = undefined;
  }

  reset(): void {
    this.cancel();
    this.#prepared = false;
    this.#warm?.abort();
    this.#warm = undefined;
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
    if (pending?.kind === "score" && pending.text === text) return;
    this.cancel();
    const abort = new AbortController();
    const current = (this.#pending = { kind: "score" as const, text, abort });
    void Promise.all([
      this.#score(text, route.app, abort.signal),
      wait(REVISION_GUARD_MS, undefined, { signal: abort.signal, ref: false }),
    ])
      .then(([ok]) => {
        if (this.#pending === current && ok && !abort.signal.aborted) commit();
      })
      .catch(() => {
        /* A failed or cancelled check defers to the final transcript. */
      });
  }

  async #score(
    text: string,
    app: string,
    abort: AbortSignal,
  ): Promise<boolean> {
    if (this.#local && this.#useLocal()) {
      try {
        return (await this.#request(text, false, abort)) === app;
      } catch {
        // Transport failure can fall back. Never override an explicit abstention.
        if (abort.aborted) return false;
      }
    }
    if (!this.#confirm) return false;
    const signal = AbortSignal.any([abort, AbortSignal.timeout(1500)]);
    return (await this.#confirm(text, app, signal)) && !signal.aborted;
  }

  async #request(
    text: string,
    prepare: boolean,
    abort: AbortSignal,
  ): Promise<string> {
    if (!this.#local) return "wait";
    const { apiKey, model, url, fetchFn = loopbackFetch } = this.#local;
    const signal = AbortSignal.any([
      abort,
      AbortSignal.timeout(prepare ? 8000 : 450),
    ]);
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: "Bearer " + apiKey } : {}),
      },
      body: JSON.stringify({
        model,
        state: { "\u8f6c\u5199": text },
        questions,
        options: { kv_cache: { field: "\u8f6c\u5199", prepare } },
      }),
      signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error("Decision service unavailable");
    const json = (await response.json()) as {
      model?: string;
      answers?: {
        voice?: {
          choice?: string;
          confidence?: number;
          probabilities?: Record<string, number>;
        };
      };
      usage?: { completion_tokens?: number };
    };
    const answer = json?.answers?.voice;
    const label = answer?.choice;
    if (
      prepare ||
      signal.aborted ||
      json?.model !== model ||
      json?.usage?.completion_tokens !== 0 ||
      typeof label !== "string" ||
      !Object.hasOwn(voiceAppCriteria, label) ||
      typeof answer?.confidence !== "number" ||
      !(answer.confidence >= 0.85 && answer.confidence <= 1) ||
      answer.probabilities?.[label] !== answer.confidence
    )
      return "wait";
    return label;
  }
}
