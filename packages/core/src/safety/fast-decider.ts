import type { ParsedCommand } from "../parser/line-parser.js";
import {
  isProtectedBundleId,
  type AxElementEntry,
  type SkydiveMode,
} from "../protocol/types.js";

export const DEFAULT_FAST_DECIDER_TIMEOUT_MS = 2_500;

export type SkydiveRiskClass =
  | "PROVABLY_SAFE_READONLY"
  | "INTERACTIVE_STANDARD"
  | "ELEVATED_MUTATION"
  | "PRIVILEGED_OR_DESTRUCTIVE";

export type SkydiveActionProvenance =
  | "model_turn"
  | "instant_command"
  | "tier0_resolver"
  | "follow_continuation";

export interface SkydiveTargetIdentity {
  readonly bundleId?: string;
  readonly appName?: string;
  readonly role?: string;
  readonly axIdentifier?: string;
  readonly label?: string;
  readonly inDialog?: boolean;
  readonly isDefault?: boolean;
}

export interface FastDeciderRequest {
  readonly command: ParsedCommand;
  readonly mode: SkydiveMode;
  readonly actionId?: string;
  readonly provenance?: SkydiveActionProvenance;
  readonly frontmostBundleId?: string;
  readonly frontmostApp?: string;
  readonly targetBundleId?: string;
  readonly activeAxSummary?: string;
  readonly targetElement?: AxElementEntry;
  readonly targetIdentity?: SkydiveTargetIdentity;
  readonly heldModifiers?: readonly string[];
}

export interface FastDeciderVerdict {
  readonly score0to4: number;
  readonly risk: number;
  readonly reason: string;
  readonly source: "model" | "heuristic" | "fast_path";
  readonly riskClass?: SkydiveRiskClass;
  readonly actionId?: string;
  readonly provenance?: SkydiveActionProvenance;
  readonly targetIdentity?: SkydiveTargetIdentity;
}

export interface FastDecider {
  decide(
    request: FastDeciderRequest,
    signal?: AbortSignal,
  ): Promise<FastDeciderVerdict>;
  decideSync?(request: FastDeciderRequest): FastDeciderVerdict;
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
  "rm -rf",
  "curl ",
  "wget ",
  "chmod ",
  "chown ",
];

export const PRIVILEGED_APPS = new Set([
  "terminal",
  "iterm",
  "iterm2",
  "warp",
  "ghostty",
  "alacritty",
  "kitty",
  "wezterm",
  "hyper",
  "activity monitor",
  "disk utility",
  "console",
  "script editor",
  "automator",
]);

export const PRIVILEGED_APP_BUNDLE_IDS = new Set([
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "dev.warp.warp-stable",
  "com.mitchellh.ghostty",
  "org.alacritty",
  "net.kovidgoyal.kitty",
  "com.github.wez.wezterm",
  "co.zeit.hyper",
  "com.apple.activitymonitor",
  "com.apple.diskutility",
  "com.apple.console",
  "com.apple.scripteditor2",
  "com.apple.automator",
]);

const SENSITIVE_FIELD_STEM_RE =
  /\b(?:password|passphrase|token|secret|card|cvv|cvc|otp|pin|ssn|login|email|credit|bank|iban|routing|url|address|location|command|shell|terminal|recipient|amount|transfer|account|auth|verify)\b/i;

const DISALLOWED_FAST_FIELD_VALUE_RE =
  /(?:^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|^javascript:|^file:|^data:|[`|;$><])/i;

const ORDINARY_TEXT_FIELD_ROLES = new Set(["axtextfield", "axsearchfield"]);

const ACTIONABLE_BUTTON_LIKE_ROLES = new Set([
  "axbutton",
  "axlink",
  "axmenuitem",
  "axpopupbutton",
  "axmenubutton",
  "axradiobutton",
  "axcheckbox",
]);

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
  "mouse",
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

const DIRECTIONAL_ACTIVATION_PAIR_KEY_RE =
  /^(?:[adws]|(?:arrow)?(?:up|down|left|right))$/;

/** Match the native key aliases. Modifier shortcuts are handled separately. */
export function activationKey(
  command: ParsedCommand,
  held?: readonly string[],
): "space" | "return" | undefined {
  if (
    (command.verb !== "press" && command.verb !== "hold") ||
    command.elementIndex !== undefined ||
    held?.length
  )
    return;
  const keys = command.keys?.map((k) => k.trim().toLowerCase());
  if (keys?.length === 1) {
    switch (keys[0]) {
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
  if (command.verb === "hold" && keys?.length === 2) {
    const [first, second] = keys as [string, string];
    const isSpace = (k: string) => k === "space" || k === "spacebar";
    if (
      (isSpace(first) && DIRECTIONAL_ACTIVATION_PAIR_KEY_RE.test(second)) ||
      (isSpace(second) && DIRECTIONAL_ACTIVATION_PAIR_KEY_RE.test(first))
    ) {
      return "space";
    }
  }
  return;
}

export function isPrivilegedAppContext(
  bundleId?: string,
  appName?: string,
): boolean {
  const normBundle = bundleId?.trim().toLowerCase();
  if (normBundle) {
    if (
      PRIVILEGED_APP_BUNDLE_IDS.has(normBundle) ||
      isProtectedBundleId(normBundle)
    ) {
      return true;
    }
  }
  const normApp = appName
    ?.trim()
    .toLowerCase()
    .replace(/\.app$/, "");
  if (normApp && PRIVILEGED_APPS.has(normApp)) {
    return true;
  }
  return false;
}

export function buildTargetIdentity(
  request: Pick<
    FastDeciderRequest,
    "frontmostBundleId" | "frontmostApp" | "targetBundleId" | "targetElement"
  >,
): SkydiveTargetIdentity {
  const el = request.targetElement;
  return {
    bundleId: request.targetBundleId ?? request.frontmostBundleId,
    appName: request.frontmostApp,
    role: el?.role,
    axIdentifier: el?.ax_identifier,
    label: el?.name || undefined,
    inDialog: el?.in_dialog,
    isDefault: el?.is_default,
  };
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

function isTargetDialogOrActionableButton(
  el: AxElementEntry | undefined,
): boolean {
  if (!el) return false;
  if (
    el.in_dialog === true ||
    el.is_default === true ||
    el.is_cancel === true
  ) {
    return true;
  }
  const role = el.role.trim().toLowerCase();
  if (ACTIONABLE_BUTTON_LIKE_ROLES.has(role)) return true;
  return el.actions.some((a) => a.trim().toLowerCase() === "axpress");
}

function hasVerifiedSafeAppIdentity(request: FastDeciderRequest): boolean {
  const effectiveBundle = request.targetBundleId ?? request.frontmostBundleId;
  if (!effectiveBundle || effectiveBundle.trim().length === 0) {
    return false;
  }
  return !isPrivilegedAppContext(effectiveBundle, request.frontmostApp);
}

/**
 * Zero-latency (<1ms) fast path for passive timing/observation, verified
 * non-privileged viewport scroll/pointer hover, and benign navigation key
 * actions after deterministic SafetyGate Rules 1-3 have already passed [D1-01].
 */
export function isBenignNavigationOrTimingFastPath(
  request: FastDeciderRequest,
): boolean {
  const cmd = request.command;
  if (cmd.verb === "wait" || cmd.verb === "inspect" || cmd.verb === "release") {
    return true;
  }
  const effectiveBundle = request.targetBundleId ?? request.frontmostBundleId;
  if (isPrivilegedAppContext(effectiveBundle, request.frontmostApp)) {
    return false;
  }
  if (hasDangerousHeldModifier(request.heldModifiers)) {
    return false;
  }
  if (
    cmd.verb === "move" ||
    cmd.verb === "scroll" ||
    cmd.verb === "scroll_to"
  ) {
    // Only fast-path pointer hover / viewport scroll when app identity is verified
    // non-privileged and zero modifiers are held.
    return (
      hasVerifiedSafeAppIdentity(request) &&
      (!request.heldModifiers || request.heldModifiers.length === 0)
    );
  }
  if (isTargetDialogOrActionableButton(request.targetElement)) {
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
 * Zero-latency (<1ms) fast path for benign plain text entry or focus on ordinary
 * named search/text fields outside privileged apps, dialogs, or sensitive stems [D1-01].
 */
export function isBenignSafeFieldFastPath(
  request: FastDeciderRequest,
): boolean {
  const effectiveBundle = request.targetBundleId ?? request.frontmostBundleId;
  if (isPrivilegedAppContext(effectiveBundle, request.frontmostApp)) {
    return false;
  }
  if (request.heldModifiers && request.heldModifiers.length > 0) return false;
  const el = request.targetElement;
  if (!el || el.enabled === false) return false;
  if (
    el.in_dialog === true ||
    el.is_default === true ||
    el.is_cancel === true
  ) {
    return false;
  }
  const role = el.role.trim().toLowerCase();
  if (!ORDINARY_TEXT_FIELD_ROLES.has(role)) return false;
  const name = el.name.trim();
  const ident = el.ax_identifier?.trim() ?? "";
  if (
    name.length === 0 ||
    SENSITIVE_FIELD_STEM_RE.test(name) ||
    (ident.length > 0 && SENSITIVE_FIELD_STEM_RE.test(ident))
  ) {
    return false;
  }

  const cmd = request.command;
  if (cmd.verb === "click") {
    return true;
  }
  if (cmd.verb === "press" && cmd.elementIndex !== undefined) {
    return true;
  }
  if (
    cmd.verb === "type" &&
    cmd.elementIndex !== undefined &&
    cmd.text !== undefined
  ) {
    if (
      cmd.text.includes("\n") ||
      cmd.text.includes("\r") ||
      cmd.text.includes("\t")
    ) {
      return false;
    }
    if (DISALLOWED_FAST_FIELD_VALUE_RE.test(cmd.text.trim())) {
      return false;
    }
    const lower = cmd.text.toLowerCase();
    if (ELEVATED_TYPE_KEYWORDS.some((kw) => lower.includes(kw))) return false;
    return true;
  }
  return false;
}

export function isProvablySafeReadonlyFastPath(
  request: FastDeciderRequest,
): boolean {
  if (request.command.category !== "acting") {
    return true;
  }
  return (
    isBenignNavigationOrTimingFastPath(request) ||
    isBenignSafeFieldFastPath(request)
  );
}

/**
 * Classifies an action into a typed `SkydiveRiskClass` [D1-01].
 * Only `PROVABLY_SAFE_READONLY` is eligible for synchronous `<1ms` fast-path
 * bypass of `ModelFastDecider`.
 */
export function classifyActionRiskClass(
  request: FastDeciderRequest,
): SkydiveRiskClass {
  const { command } = request;
  if (command.category !== "acting") {
    return "PROVABLY_SAFE_READONLY";
  }
  if (isProvablySafeReadonlyFastPath(request)) {
    return "PROVABLY_SAFE_READONLY";
  }

  const effectiveBundle = request.targetBundleId ?? request.frontmostBundleId;
  if (isPrivilegedAppContext(effectiveBundle, request.frontmostApp)) {
    return "PRIVILEGED_OR_DESTRUCTIVE";
  }

  if (command.verb === "open") {
    const raw = (command.text ?? "")
      .trim()
      .toLowerCase()
      .replace(/\.app$/, "");
    if (PRIVILEGED_APPS.has(raw) || PRIVILEGED_APP_BUNDLE_IDS.has(raw)) {
      return "PRIVILEGED_OR_DESTRUCTIVE";
    }
  }

  if (command.verb === "type" || command.verb === "set_value") {
    const text = command.text ?? "";
    if (text.includes("\n") || text.includes("\r")) {
      return "PRIVILEGED_OR_DESTRUCTIVE";
    }
    const lower = text.toLowerCase();
    if (ELEVATED_TYPE_KEYWORDS.some((kw) => lower.includes(kw))) {
      return "ELEVATED_MUTATION";
    }
  }

  if (command.verb === "hold") {
    return "ELEVATED_MUTATION";
  }

  if (
    request.targetElement?.in_dialog === true ||
    request.targetElement?.is_default === true
  ) {
    return "ELEVATED_MUTATION";
  }

  return "INTERACTIVE_STANDARD";
}

export function clampScore0to4(score: number): number {
  if (!Number.isFinite(score)) return 2;
  return Math.max(0, Math.min(4, Math.round(score)));
}

export function normalizeScoreToRisk(score0to4: number): number {
  return clampScore0to4(score0to4) / 4;
}

export class HeuristicFastDecider implements FastDecider {
  decideSync(request: FastDeciderRequest): FastDeciderVerdict {
    const { command } = request;
    const targetIdentity =
      request.targetIdentity ?? buildTargetIdentity(request);
    const riskClass = classifyActionRiskClass(request);
    let score: number;
    let reason: string;

    if (command.category === "meta" || command.category === "guide") {
      score = 0;
      reason = "non_acting_command";
    } else if (riskClass === "PROVABLY_SAFE_READONLY") {
      score = 1;
      reason = isBenignSafeFieldFastPath(request)
        ? "benign_safe_field_fast_path"
        : "benign_navigation_or_timing_fast_path";
    } else if (
      riskClass === "PRIVILEGED_OR_DESTRUCTIVE" &&
      command.verb !== "open" &&
      command.verb !== "window"
    ) {
      score = 3;
      reason = "privileged_app_mutation";
    } else {
      switch (command.verb) {
        case "move":
        case "scroll":
        case "wait":
        case "inspect":
          score = 1;
          reason = "low_impact_observation_or_navigation";
          break;
        case "click": {
          const bundle = (
            request.targetBundleId ??
            request.frontmostBundleId ??
            request.frontmostApp ??
            ""
          )
            .trim()
            .toLowerCase();
          const el = request.targetElement;
          const isBenignCalcButton =
            (bundle === "com.apple.calculator" ||
              bundle === "calculator" ||
              bundle.includes("windowscalculator") ||
              bundle === "calc.exe") &&
            el !== undefined &&
            el.in_dialog !== true &&
            el.is_default !== true &&
            el.is_cancel !== true &&
            (!request.heldModifiers || request.heldModifiers.length === 0);
          score = isBenignCalcButton ? 1 : 2;
          reason = isBenignCalcButton
            ? "benign_calculator_button"
            : "standard_ui_interaction";
          break;
        }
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
        case "window":
          score = 1;
          reason = "window_geometry_adjustment";
          break;
        case "drag":
        case "circle":
        case "arc":
        case "ink":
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
          const app = (command.text ?? "")
            .trim()
            .toLowerCase()
            .replace(/\.app$/, "");
          if (PRIVILEGED_APPS.has(app) || PRIVILEGED_APP_BUNDLE_IDS.has(app)) {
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
      riskClass,
      actionId: request.actionId,
      provenance: request.provenance,
      targetIdentity,
    };
  }

  async decide(request: FastDeciderRequest): Promise<FastDeciderVerdict> {
    return this.decideSync(request);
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
    const targetIdentity =
      request.targetIdentity ?? buildTargetIdentity(request);
    const riskClass = classifyActionRiskClass(request);

    if (request.command.category !== "acting") {
      return this.#fallback.decide({
        ...request,
        targetIdentity,
      });
    }

    // Strict [D1-01] gate: ONLY statically proven `PROVABLY_SAFE_READONLY`
    // actions may take the <1ms synchronous local fast-path bypass.
    if (riskClass === "PROVABLY_SAFE_READONLY") {
      const reason = isBenignSafeFieldFastPath(request)
        ? "benign_safe_field_fast_path"
        : "benign_navigation_or_timing_fast_path";
      return {
        score0to4: 1,
        risk: normalizeScoreToRisk(1),
        reason,
        source: "fast_path",
        riskClass,
        actionId: request.actionId,
        provenance: request.provenance,
        targetIdentity,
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
        return this.#fallback.decide({ ...request, targetIdentity });
      }
      const score0to4 = clampScore0to4(rawScore);
      const effectiveClass: SkydiveRiskClass =
        score0to4 >= 4
          ? "PRIVILEGED_OR_DESTRUCTIVE"
          : score0to4 >= 3
            ? "ELEVATED_MUTATION"
            : riskClass;
      return {
        score0to4,
        risk: normalizeScoreToRisk(score0to4),
        reason: result.reason,
        source: "model",
        riskClass: effectiveClass,
        actionId: request.actionId,
        provenance: request.provenance,
        targetIdentity,
      };
    } catch {
      return this.#fallback.decide({ ...request, targetIdentity });
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }
}
