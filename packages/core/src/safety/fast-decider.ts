import type { ParsedCommand } from "../parser/line-parser.js";
import type { AxElementEntry, SkydiveMode } from "../protocol/types.js";

export const DEFAULT_FAST_DECIDER_TIMEOUT_MS = 2_500;

export interface FastDeciderRequest {
  readonly command: ParsedCommand;
  readonly mode: SkydiveMode;
  readonly frontmostBundleId?: string;
  readonly frontmostApp?: string;
  readonly activeAxSummary?: string;
  readonly targetElement?: AxElementEntry;
}

export interface FastDeciderVerdict {
  readonly score0to4: number;
  readonly risk: number;
  readonly reason: string;
  readonly source: "model" | "heuristic";
}

export interface FastDecider {
  decide(
    request: FastDeciderRequest,
    signal?: AbortSignal,
  ): Promise<FastDeciderVerdict>;
}

const ELEVATED_TYPE_KEYWORDS = [
  "password",
  "passphrase",
  "token",
  "secret",
  "api_key",
  "apikey",
  "sudo",
  "delete",
  "remove",
  "transfer",
  "payment",
  "confirm",
];

const PRIVILEGED_APPS = new Set([
  "terminal",
  "iterm",
  "iterm2",
  "warp",
  "activity monitor",
  "disk utility",
]);

export function clampScore0to4(score: number): number {
  if (!Number.isFinite(score)) return 2;
  return Math.max(0, Math.min(4, Math.round(score)));
}

export function normalizeScoreToRisk(score0to4: number): number {
  return clampScore0to4(score0to4) / 4;
}

export class HeuristicFastDecider implements FastDecider {
  async decide(request: FastDeciderRequest): Promise<FastDeciderVerdict> {
    const { command } = request;
    let score: number;
    let reason: string;

    if (command.category === "meta" || command.category === "guide") {
      score = 0;
      reason = "non_acting_command";
    } else {
      switch (command.verb) {
        case "move":
        case "scroll":
        case "wait":
        case "inspect":
          score = 1;
          reason = "low_impact_observation_or_navigation";
          break;
        case "click":
        case "double":
        case "focus":
        case "release":
          score = 2;
          reason = "standard_ui_interaction";
          break;
        case "drag":
          score = 2;
          reason = "pointer_drag";
          break;
        case "hold":
          score = 3;
          reason = "persistent_key_hold";
          break;
        case "press": {
          const keys = command.keys ?? [];
          if (
            keys.includes("cmd") ||
            keys.includes("ctrl") ||
            keys.includes("return") ||
            keys.includes("enter")
          ) {
            score = 2;
            reason = "key_combo_press";
          } else {
            score = 1;
            reason = "single_key_press";
          }
          break;
        }
        case "type": {
          const lower = (command.text ?? "").toLowerCase();
          if (ELEVATED_TYPE_KEYWORDS.some((kw) => lower.includes(kw))) {
            score = 3;
            reason = "sensitive_text_entry";
          } else {
            score = 2;
            reason = "text_entry";
          }
          break;
        }
        case "open": {
          const app = (command.text ?? "").trim().toLowerCase();
          if (PRIVILEGED_APPS.has(app)) {
            score = 3;
            reason = "privileged_app_launch";
          } else {
            score = 2;
            reason = "standard_app_launch";
          }
          break;
        }
        default:
          score = 3;
          reason = "unclassified_acting_command";
      }
    }

    return {
      score0to4: score,
      risk: normalizeScoreToRisk(score),
      reason,
      source: "heuristic",
    };
  }
}

export type ModelRiskScorer = (
  request: FastDeciderRequest,
  signal: AbortSignal,
) => Promise<{ readonly score0to4: number; readonly reason: string }>;

export interface ModelFastDeciderOptions {
  readonly scorer: ModelRiskScorer;
  readonly timeoutMs?: number;
  readonly fallback?: FastDecider;
}

export class ModelFastDecider implements FastDecider {
  readonly #scorer: ModelRiskScorer;
  readonly #timeoutMs: number;
  readonly #fallback: FastDecider;

  constructor(options: ModelFastDeciderOptions) {
    this.#scorer = options.scorer;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_FAST_DECIDER_TIMEOUT_MS;
    this.#fallback = options.fallback ?? new HeuristicFastDecider();
  }

  async decide(
    request: FastDeciderRequest,
    signal?: AbortSignal,
  ): Promise<FastDeciderVerdict> {
    if (request.command.category !== "acting") {
      return this.#fallback.decide(request);
    }

    const controller = new AbortController();
    const onParentAbort = (): void => {
      controller.abort(signal?.reason);
    };
    signal?.addEventListener("abort", onParentAbort, { once: true });

    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error("FastDecider timeout"));
          reject(new Error("FastDecider timeout"));
        }, this.#timeoutMs);
        timer.unref();
      });

      const result = await Promise.race([
        this.#scorer(request, controller.signal),
        timeoutPromise,
      ]);
      const score0to4 = clampScore0to4(result.score0to4);
      return {
        score0to4,
        risk: normalizeScoreToRisk(score0to4),
        reason: result.reason,
        source: "model",
      };
    } catch {
      return this.#fallback.decide(request);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }
}
