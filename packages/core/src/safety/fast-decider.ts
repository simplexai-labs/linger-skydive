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
  readonly heldModifiers?: readonly string[];
}

export interface FastDeciderVerdict {
  readonly score0to4: number;
  readonly risk: number;
  readonly reason: string;
  readonly source: "model" | "heuristic" | "fast_path";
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

const SENSITIVE_FIELD_STEM_RE =
  /\b(?:password|passphrase|token|secret|card|cvv|cvc|otp|pin|ssn|login|email|credit|bank|iban|routing)\b/i;

const ORDINARY_TEXT_FIELD_ROLES = new Set(["axtextfield", "axsearchfield"]);

const DANGEROUS_HELD_MODIFIERS = new Set([
  "cmd",
  "command",
  "meta",
  "super",
  "ctrl",
  "control",
  "option",
  "opt",
  "alt",
]);

const BENIGN_SINGLE_PRESS_KEYS = new Set([
  "up",
  "down",
  "left",
  "right",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "pageup",
  "pagedown",
  "home",
  "end",
]);

/** Match the native key aliases. Modifier shortcuts are handled separately. */
export function activationKey(
  command: ParsedCommand,
  held?: readonly string[],
): "space" | "return" | undefined {
  if (
    (command.verb !== "press" && command.verb !== "hold") ||
    command.elementIndex !== undefined ||
    command.keys?.length !== 1 ||
    held?.length
  )
    return;
  switch (command.keys[0]?.trim().toLowerCase()) {
    case "space":
    case "spacebar":
      return "space";
    case "enter":
    case "return":
      return "return";
    default:
      return;
  }
}

function hasDangerousHeldModifier(heldModifiers?: readonly string[]): boolean {
  if (!heldModifiers || heldModifiers.length === 0) return false;
  return heldModifiers.some((k) =>
    DANGEROUS_HELD_MODIFIERS.has(k.trim().toLowerCase()),
  );
}

function isBenignNavigationOrAlphaKey(rawKey: string | undefined): boolean {
  if (!rawKey) return false;
  const k = rawKey.trim().toLowerCase();
  if (BENIGN_SINGLE_PRESS_KEYS.has(k)) return true;
  return /^[a-z0-9]$/.test(k);
}

/**
 * Zero-latency fast path for passive timing/observation and benign navigation
 * key actions after deterministic SafetyGate Rules 1-3 have already passed.
 */
export function isBenignNavigationOrTimingFastPath(
  request: FastDeciderRequest,
): boolean {
  const cmd = request.command;
  if (cmd.verb === "wait" || cmd.verb === "inspect" || cmd.verb === "release") {
    return true;
  }
  if (hasDangerousHeldModifier(request.heldModifiers)) {
    return false;
  }
  if (activationKey(cmd, request.heldModifiers) === "space") {
    // A focused control can consume Space as an action instead of scrolling.
    return request.targetElement === undefined;
  }
  if (cmd.verb === "hold") {
    const key = cmd.keys?.[0];
    return cmd.keys?.length === 1 && isBenignNavigationOrAlphaKey(key);
  }
  if (cmd.verb === "steer") {
    return (cmd.keys ?? []).every((k) => isBenignNavigationOrAlphaKey(k));
  }
  if (
    cmd.verb === "press" &&
    cmd.elementIndex === undefined &&
    cmd.keys?.length === 1
  ) {
    return isBenignNavigationOrAlphaKey(cmd.keys[0]);
  }
  return false;
}

/**
 * Zero-latency fast path for benign plain text entry or focus on ordinary named
 * search/text fields without sensitive stems or held modifiers.
 */
export function isBenignSafeFieldFastPath(
  request: FastDeciderRequest,
): boolean {
  if (request.heldModifiers && request.heldModifiers.length > 0) return false;
  const el = request.targetElement;
  if (!el) return false;
  const role = el.role.trim().toLowerCase();
  if (!ORDINARY_TEXT_FIELD_ROLES.has(role)) return false;
  const name = el.name.trim();
  if (name.length === 0 || SENSITIVE_FIELD_STEM_RE.test(name)) return false;

  const cmd = request.command;
  if (cmd.verb === "press" && cmd.elementIndex !== undefined) {
    return true;
  }
  if (
    cmd.verb === "type" &&
    cmd.elementIndex !== undefined &&
    cmd.text !== undefined
  ) {
    if (cmd.text.includes("\n") || cmd.text.includes("\r")) return false;
    const lower = cmd.text.toLowerCase();
    if (ELEVATED_TYPE_KEYWORDS.some((kw) => lower.includes(kw))) return false;
    return true;
  }
  return false;
}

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
        case "select":
        case "menu":
        case "release":
          score = 2;
          reason = "standard_ui_interaction";
          break;
        case "scroll_to":
          score = 1;
          reason = "low_impact_navigation";
          break;
        case "drag":
          score = 2;
          reason = "pointer_drag";
          break;
        case "hold": {
          const heldKey = command.keys?.[0];
          if (activationKey(command, request.heldModifiers) === "space") {
            score = request.targetElement ? 2 : 1;
            reason = request.targetElement
              ? "standard_ui_interaction"
              : "low_impact_key_hold";
          } else if (
            command.keys?.length === 1 &&
            isBenignNavigationOrAlphaKey(heldKey) &&
            !hasDangerousHeldModifier(request.heldModifiers)
          ) {
            score = 1;
            reason = "low_impact_key_hold";
          } else {
            score = 3;
            reason = "persistent_key_hold";
          }
          break;
        }
        case "steer": {
          score = 1;
          reason = "low_impact_continuous_steer";
          break;
        }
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
        case "type":
        case "set_value": {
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

    if (isBenignNavigationOrTimingFastPath(request)) {
      return {
        score0to4: 1,
        risk: normalizeScoreToRisk(1),
        reason: "benign_navigation_or_timing_fast_path",
        source: "fast_path",
      };
    }

    if (isBenignSafeFieldFastPath(request)) {
      return {
        score0to4: 1,
        risk: normalizeScoreToRisk(1),
        reason: "benign_safe_field_fast_path",
        source: "fast_path",
      };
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
      const rawScore = result.score0to4;
      if (
        typeof rawScore !== "number" ||
        !Number.isFinite(rawScore) ||
        rawScore < 0 ||
        rawScore > 4
      ) {
        return this.#fallback.decide(request);
      }
      const score0to4 = clampScore0to4(rawScore);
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
