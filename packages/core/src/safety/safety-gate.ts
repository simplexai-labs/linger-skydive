import path from "node:path";
import type { ParsedCommand } from "../parser/line-parser.js";
import {
  isProtectedBundleId,
  isSecureTextRole,
  type AxElementEntry,
  type SkydiveMode,
  type SkydiveSafetyOutcome,
  type VisualLabel,
} from "../protocol/types.js";
import {
  activationKey,
  HeuristicFastDecider,
  buildTargetIdentity,
  type FastDecider,
  type FastDeciderVerdict,
  type SkydiveActionProvenance,
  type SkydiveRiskClass,
  type SkydiveTargetIdentity,
} from "./fast-decider.js";

export const RISK_CONFIRM_THRESHOLD = 0.6;

const PROTECTED_APP_NAMES = new Set([
  "keychain access",
  "system preferences",
  "system settings",
  "settings",
  "windows settings",
  "系统设置",
  "设置",
  "control panel",
  "控制面板",
  "securityagent",
  "usernotificationcenter",
  "passwords",
  "com.apple.passwords",
]);

function isDisallowedOpenUriScheme(rawTarget: string): string | undefined {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) return undefined;
  // Detect URI scheme syntax (`scheme:...`), ignoring single-letter Windows drives (`C:\...`).
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]+):/.exec(trimmed);
  if (!schemeMatch?.[1]) return undefined;
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    return `disallowed_open_scheme:${scheme}`;
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname || parsed.hostname.trim().length === 0) {
      return "invalid_open_url";
    }
    return undefined;
  } catch {
    return "invalid_open_url";
  }
}

function isProtectedOpenTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) return false;
  if (isProtectedBundleId(trimmed)) return true;
  const lower = trimmed.toLowerCase().replace(/\s+/gu, " ");
  if (PROTECTED_APP_NAMES.has(lower)) return true;
  const base = path.posix
    .basename(trimmed.replace(/\\/g, "/").replace(/\/+$/, ""))
    .toLowerCase()
    .replace(/\s+/gu, " ");
  const withoutSuffix = base.replace(/\.(?:app|exe)$/i, "");
  return (
    PROTECTED_APP_NAMES.has(base) ||
    PROTECTED_APP_NAMES.has(withoutSuffix) ||
    isProtectedBundleId(base) ||
    isProtectedBundleId(withoutSuffix)
  );
}

const HARD_DENY_PATTERNS: readonly RegExp[] = [
  /\brm\b[^;|&`\n]*(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*)\b/,
  /\brm\b[^;|&`\n]*(?:--recursive|-[a-z]*r[a-z]*)\b[^;|&`\n]*(?:--force|-[a-z]*f[a-z]*)\b/,
  /\brm\b[^;|&`\n]*(?:--force|-[a-z]*f[a-z]*)\b[^;|&`\n]*(?:--recursive|-[a-z]*r[a-z]*)\b/,
  /\brm\b[^;|&`\n]*(?:-[a-z]*r[a-z]*|--recursive)\s+\/(?:\s|$|\*)/,
  /\brm\s+--no-preserve-root\b/,
  /\bsudo\b/,
  /\bmkfs(?:\.[a-z0-9]+)?\b/,
  /\bdd\s+if=/,
  /\b(?:curl|wget)\b[^|]*\|\s*(?:\/bin\/|\/usr\/bin\/)?(?:ba|z|da)?sh\b/,
  /\bdiskutil\s+erase(?:disk|volume)\b/,
  /\bcsrutil\s+disable\b/,
  /\b(?:shutdown|reboot|halt)\b/,
  /\bformat\s+[a-z]:/,
  /\bdel\s+\/[fsq]/,
  /\b(?:rd|rmdir)\s+\/s\s+\/q\b/,
  /\bpowershell\b[^;\n]*\s-enc(?:odedcommand)?\b/,
  /\breg\s+delete\s+hk(?:lm|cu)\b/,
];

function requiresShortcutApproval(
  normalized: string,
  inFinder = false,
): boolean {
  const parts = normalized.split("+");
  const command = parts.includes("cmd");
  const shift = parts.includes("shift");
  return (
    ((command || parts.includes("ctrl")) &&
      (parts.includes("return") || parts.includes("enter"))) ||
    (command && shift && parts.includes("d")) ||
    (parts.some(isDeleteKey) &&
      (command || inFinder || (shift && parts.includes("forwarddelete"))))
  );
}

function isDeleteKey(key: string): boolean {
  return /^(?:delete|backspace|del|forwarddelete)$/iu.test(key.trim());
}

// The companion verifies the focused element and window again before input.
// Web pages and app names cannot opt in by imitating a mail control label.
export function isMailBundle(bundleId: string | undefined): boolean {
  return /^(?:com\.apple\.mail|org\.mozilla\.thunderbird|com\.microsoft\.outlook)$/iu.test(
    bundleId ?? "",
  );
}

export function isMailDeletion(
  command: ParsedCommand,
  bundleId: string | undefined,
): boolean {
  return (
    isMailBundle(bundleId) &&
    (command.verb === "press" || command.verb === "hold") &&
    !!command.keys?.some(isDeleteKey)
  );
}

const ACTIONABLE_CONFIRM_ROLES = new Set([
  "axbutton",
  "axlink",
  "axmenuitem",
  "axpopupbutton",
  "axmenubutton",
  "axradiobutton",
  "axcheckbox",
]);

// Keep in sync with NativeGuardian.isSensitive. English tokens can touch Han
// characters, while Chinese labels have no word boundary requirement.
const SENSITIVE_OPERATION =
  /(?<![a-z0-9_])(?:rm|rmdir|unlink|trash|erase|delete|remove|move\s+to\s+(?:the\s+)?bin|empty\s+bin|pay|payment|purchase|buy|checkout|transfer|wire|(?:place|submit)\s+order|format|destroy|uninstall|revoke|publish|(?:sign|log)[\s-]*out|(?:cancel|close|deactivate)\s+account)(?![a-z0-9_])/iu;
const ACTIVATION_ONLY = /(?<![a-z0-9_])(?:send|resend)(?![a-z0-9_])/iu;
const SENSITIVE_CHINESE =
  /\u79fb\u5230\u5e9f\u7eb8\u7bd3|\u79fb\u81f3\u5e9f\u7eb8\u7bd3|\u6e05\u5012\u5e9f\u7eb8\u7bd3|\u6e05\u7a7a\u5e9f\u7eb8\u7bd3|\u6e05\u7a7a\u56de\u6536\u7ad9|\u79fb\u5230\u5783\u573e\u6876|\u79fb\u81f3\u5783\u573e\u6876|\u6e05\u7a7a\u5783\u573e\u6876|\u6e05\u7a7a\u8cc7\u6e90\u56de\u6536\u7b52|\u786e\u8ba4\u53d1\u9001|\u78ba\u8a8d\u767c\u9001|\u63d0\u4ea4\u8ba2\u5355|\u63d0\u4ea4\u8a02\u55ae|\u7acb\u5373\u8d2d\u4e70|\u7acb\u5373\u8cfc\u8cb7|\u7acb\u5373\u652f\u4ed8|\u786e\u8ba4\u652f\u4ed8|\u78ba\u8a8d\u652f\u4ed8|\u786e\u8ba4\u8f6c\u8d26|\u78ba\u8a8d\u8f49\u5e33|\u64a4\u9500\u6743\u9650|\u64a4\u92b7\u6b0a\u9650|\u9000\u51fa\u767b\u5f55|\u9000\u51fa\u767b\u9304|\u6ce8\u9500\u8d26\u53f7|\u8a3b\u92b7\u5e33\u865f|\u683c\u5f0f\u5316|\u5220\u9664|\u522a\u9664|\u4ed8\u6b3e|\u652f\u4ed8|\u8f6c\u8d26|\u8f49\u5e33|\u8d2d\u4e70|\u8cfc\u8cb7|\u7ed3\u8d26|\u7d50\u5e33|\u4e0b\u5355|\u4e0b\u55ae|\u53d1\u9001|\u767c\u9001|\u7fa4\u53d1|\u7fa4\u767c|\u53d1\u5e03|\u767c\u4f48|\u62b9\u6389|\u9500\u6bc1|\u92b7\u6bc0|\u5378\u8f7d|\u5378\u8f09|\u540a\u9500|\u540a\u92b7|\u767b\u51fa|\u91cd\u53d1|\u91cd\u767c/u;

type OperationPurpose = "activation" | "editing";

function highRiskLabel(
  label: string,
  purpose: OperationPurpose = "activation",
): string | undefined {
  const normalized = normalizeElementLabel(label);
  const match =
    SENSITIVE_OPERATION.exec(normalized) ??
    (purpose === "activation" ? ACTIVATION_ONLY.exec(normalized) : null) ??
    SENSITIVE_CHINESE.exec(normalized.replace(/\s+/gu, ""));
  return match?.[0]?.toLowerCase();
}

type ActivationTarget = Pick<
  SafetyContext,
  "targetElement" | "observedTargetElement" | "targetPoint"
>;

function isContainer(el: AxElementEntry): boolean {
  return /^(?:axgroup|axwebarea|axdocument|axwindow|axscrollarea|axapplication)$/iu.test(
    el.role.trim(),
  );
}

function hasNamedControl(el: AxElementEntry | undefined): boolean {
  if (!el || el.enabled === false || !normalizeElementLabel(el.name))
    return false;
  // Match NativeGuardian.Target.hasControlIdentity. A page or a plain text
  // label does not establish which control an action will activate.
  const role = el.role.trim().toLowerCase();
  return (
    (ACTIONABLE_CONFIRM_ROLES.has(role) && !el.is_default && !el.in_dialog) ||
    ["axtextfield", "axtextarea", "axsearchfield"].includes(role)
  );
}

function isMailPreparation(
  command: ParsedCommand,
  ctx: SafetyContext,
): boolean {
  const el = ctx.targetElement;
  if (
    !el ||
    ctx.mode !== "drive" ||
    !isMailBundle(ctx.frontmostBundleId) ||
    (ctx.targetBundleId && ctx.targetBundleId !== ctx.frontmostBundleId) ||
    ctx.heldModifiers?.length ||
    el.enabled !== true ||
    el.in_dialog ||
    el.is_default ||
    el.is_cancel
  )
    return false;
  if (command.verb === "select") {
    return (
      command.elementIndex === el.n &&
      el.is_selectable_row === true &&
      (el.role === "AXRow" || el.role === "AXCell") &&
      !!normalizeElementLabel(el.name) &&
      !isSensitiveOperation(el.name)
    );
  }
  return (
    command.verb === "press" &&
    command.keys?.length === 1 &&
    isDeleteKey(command.keys[0]!) &&
    el.is_focused_editable === true &&
    /^AX(?:TextField|TextArea|SearchField)$/u.test(el.role)
  );
}

function activatesTarget(
  command: ParsedCommand,
  held?: readonly string[],
): boolean {
  return (
    isControlActivation(command) ||
    command.verb === "drag" ||
    command.verb === "select" ||
    (command.verb === "hold" &&
      !!command.keys?.some((k) => k.startsWith("mouse:"))) ||
    (command.verb === "move" && !!held?.some((k) => k.startsWith("mouse:"))) ||
    activationKey(command, held) !== undefined
  );
}

export function requiresCurrentTarget(
  command: ParsedCommand,
  bundle: string | undefined,
  request: string | undefined,
  held?: readonly string[],
): boolean {
  return (
    isMailDeletion(command, bundle) ||
    (activatesTarget(command, held) &&
      (isMailBundle(bundle) || isSensitiveOperation(request ?? "")))
  );
}

export function hasVerifiedTarget(
  command: ParsedCommand,
  ctx: SafetyContext,
): boolean {
  return (
    isMailPreparation(command, ctx) ||
    (!isMailDeletion(command, ctx.targetBundleId ?? ctx.frontmostBundleId) &&
      hasNamedControl(ctx.targetElement) &&
      (command.verb !== "drag" ||
        hasNamedControl(ctx.dragDestination?.targetElement)))
  );
}

// The hit target can be an unnamed canvas control with only an OCR label.
// Never use the recognized text to authorize an operation.
function highRiskVisualLabel(
  ctx: ActivationTarget,
  labels: readonly VisualLabel[] | undefined,
): string | undefined {
  if (!labels?.length) return;
  const b = (ctx.targetElement ?? ctx.observedTargetElement)?.bounds;
  const point =
    ctx.targetPoint ??
    (b ? { x: b[0] + b[2] / 2, y: b[1] + b[3] / 2 } : undefined);
  if (!point) return;
  for (const {
    bounds: [x, y, w, h],
    text,
  } of labels) {
    if (point.x >= x && point.y >= y && point.x <= x + w && point.y <= y + h) {
      const risk = highRiskLabel(text);
      if (risk) return risk;
    }
  }
}

export function isSensitiveOperation(
  text: string,
  purpose: OperationPurpose = "activation",
): boolean {
  return (
    highRiskLabel(text, purpose) !== undefined ||
    highRiskLabel(normalizeShellObfuscation(text), purpose) !== undefined
  );
}

function visibleText(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "");
}

function normalizeElementLabel(raw: string): string {
  return visibleText(raw).replace(/\s+/g, " ").trim();
}

const CALCULATOR_CLEAR_TOKENS = new Set([
  "delete",
  "clear",
  "allclear",
  "\u5220\u9664",
  "\u6e05\u9664",
  "\u5168\u90e8\u6e05\u9664",
  "\u232b",
  "ac",
  "c",
]);

export function isCalculatorClearOrBackspaceElement(
  element: AxElementEntry | undefined,
  bundleId?: string,
  frontmostApp?: string,
): boolean {
  if (!element) return false;
  const role = element.role.trim().toLowerCase();
  if (role !== "axbutton") return false;
  const normBundle = bundleId?.trim().toLowerCase() ?? "";
  const normApp =
    frontmostApp
      ?.trim()
      .toLowerCase()
      .replace(/\.exe$|\.app$/i, "") ?? "";
  const isCalculator =
    normBundle === "com.apple.calculator" ||
    normBundle.includes("windowscalculator") ||
    normApp === "calculator" ||
    normApp === "calculatorapp" ||
    normApp === "\u8ba1\u7b97\u5668";
  if (!isCalculator) return false;
  const normalized = normalizeElementLabel(element.name)
    .toLowerCase()
    .replace(/\ball\s+clear\b/g, "allclear");
  if (!normalized) return false;
  const tokens = normalized.split(/[\s/|,;\-_]+/).filter((t) => t.length > 0);
  return (
    tokens.length > 0 &&
    tokens.every((token) => CALCULATOR_CLEAR_TOKENS.has(token))
  );
}

export function isHighRiskActionElement(
  element: AxElementEntry | undefined,
  bundleId?: string,
  frontmostApp?: string,
): string | undefined {
  if (!element) return undefined;
  if (isCalculatorClearOrBackspaceElement(element, bundleId, frontmostApp)) {
    return undefined;
  }
  const role = element.role.trim().toLowerCase();
  const isActionable =
    ACTIONABLE_CONFIRM_ROLES.has(role) ||
    element.actions.some((a) => a.toLowerCase() === "axpress");
  // A hit-test can identify the label inside the button.
  if (!isActionable && role !== "axstatictext") return undefined;
  return highRiskLabel(element.name);
}

export function normalizeShellObfuscation(input: string): string {
  let out = visibleText(input).replace(/\\\r?\n/g, "");
  out = out.replace(/\$\{IFS(?::-[^}]*)?\}/g, " ");
  out = out.replace(/\$IFS\b/g, " ");
  out = out.replace(/\$\(\s*\)|``/g, "");
  out = out.replace(/\\([a-zA-Z0-9._/-])/g, "$1");
  out = out.replace(/['"]/g, "");
  out = out.replace(/\s+/g, " ").trim().toLowerCase();
  return out;
}

export function normalizeShortcutCombo(keys: readonly string[]): string {
  const modifiers: string[] = [];
  const primary: string[] = [];
  for (const rawKey of keys) {
    const k = rawKey.trim().toLowerCase();
    if (k === "cmd" || k === "command" || k === "meta" || k === "super") {
      if (!modifiers.includes("cmd")) modifiers.push("cmd");
    } else if (k === "shift") {
      if (!modifiers.includes("shift")) modifiers.push("shift");
    } else if (k === "option" || k === "opt" || k === "alt") {
      if (!modifiers.includes("option")) modifiers.push("option");
    } else if (k === "ctrl" || k === "control") {
      if (!modifiers.includes("ctrl")) modifiers.push("ctrl");
    } else if (k === "fn") {
      if (!modifiers.includes("fn")) modifiers.push("fn");
    } else {
      primary.push(k === "del" ? "forwarddelete" : k);
    }
  }
  const modOrder = ["cmd", "ctrl", "option", "shift", "fn"];
  modifiers.sort((a, b) => modOrder.indexOf(a) - modOrder.indexOf(b));
  return [...modifiers, ...primary].join("+");
}

export function isControlActivation(command: ParsedCommand) {
  return (
    command.verb === "click" ||
    command.verb === "double" ||
    (command.verb === "press" && command.elementIndex !== undefined)
  );
}

// A pure button task does not require focusing an unrelated text editor.
// Clicking a named field remains valid. This filter cannot grant approval.
function unrelatedEditor(request: string, el: AxElementEntry | undefined) {
  if (!el || !/^AX(?:TextField|TextArea|SearchField)$/.test(el.role))
    return false;
  const label = el.name.trim().normalize("NFKC").toLowerCase();
  return !(
    /\b(?:field|box|input|editor|search|textarea|text area|address bar)\b|\u8f93\u5165|\u6846|\u641c\u7d22|\u7f16\u8f91\u5668|\u6587\u672c|\u680f|\u5b57\u6bb5/iu.test(
      request,
    ) ||
    (label && request.normalize("NFKC").toLowerCase().includes(label))
  );
}

export interface SafetyContext {
  readonly mode: SkydiveMode;
  /** Only raises risk for an unlabelled control. Never authorizes an input. */
  readonly userRequest?: string;
  readonly activationOnly?: boolean;
  readonly singleClick?: "ready" | "completed";
  /** Absent before a focus action, true after a move, false after focus. */
  readonly hoverWithoutFocus?: boolean;
  readonly fieldIssue?:
    | "wrong_activation_target"
    | "primary_click_required"
    | "save_complete"
    | "field_not_focused"
    | "wrong_entry_field"
    | "text_already_entered"
    | "replace_before_save"
    | "replace_entire_field";
  readonly actionId?: string;
  readonly provenance?: SkydiveActionProvenance;
  readonly frontmostBundleId?: string;
  readonly frontmostApp?: string;
  readonly targetBundleId?: string;
  readonly secureInput?: boolean;
  readonly targetIsSecureElement?: boolean;
  readonly targetElement?: AxElementEntry;
  readonly observedTargetElement?: AxElementEntry;
  readonly targetPoint?: { readonly x: number; readonly y: number };
  readonly dragDestination?: {
    readonly targetElement?: AxElementEntry;
    readonly observedTargetElement?: AxElementEntry;
    readonly targetPoint: { readonly x: number; readonly y: number };
  };
  readonly visualLabels?: readonly VisualLabel[];
  readonly heldModifiers?: readonly string[];
}

export interface SafetyVerdict {
  readonly outcome: SkydiveSafetyOutcome;
  readonly risk: number;
  readonly reason: string;
  readonly rule:
    | "guide_mode"
    | "text_focus"
    | "rule1_hard_deny"
    | "rule2_protected_app"
    | "rule2_secure_input"
    | "rule3_always_confirm"
    | "rule4_fast_decider"
    | "non_acting";
  readonly riskClass?: SkydiveRiskClass;
  readonly actionId?: string;
  readonly provenance?: SkydiveActionProvenance;
  readonly targetIdentity?: SkydiveTargetIdentity;
}

export interface SafetyGateOptions {
  readonly fastDecider?: FastDecider;
  readonly riskConfirmThreshold?: number;
}

export function isAlwaysConfirmShortcut(raw: string): boolean {
  const parts = raw
    .trim()
    .split(/\s*\+\s*|\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) return false;
  return requiresShortcutApproval(normalizeShortcutCombo(parts));
}

const MAX_RISKY_MEMORY_ENTRIES = 256;

function riskyElementKey(
  el: AxElementEntry,
  bundleId?: string,
): string | undefined {
  const label = normalizeElementLabel(el.name).toLowerCase();
  const ident = el.ax_identifier?.trim().toLowerCase() ?? "";
  if (label.length === 0 && ident.length === 0) return undefined;
  const bundle = bundleId?.trim().toLowerCase() ?? "";
  const role = el.role.trim().toLowerCase();
  return `${bundle}|${role}|${ident}|${label}`;
}

export class SafetyGate {
  readonly #fastDecider: FastDecider;
  readonly #riskConfirmThreshold: number;
  readonly #riskyMemory = new Map<string, string>();
  readonly #pinnedTurnKeys = new Set<string>();

  constructor(options: SafetyGateOptions = {}) {
    this.#fastDecider = options.fastDecider ?? new HeuristicFastDecider();
    this.#riskConfirmThreshold =
      options.riskConfirmThreshold ?? RISK_CONFIRM_THRESHOLD;
  }

  /** Unpins previous turn entries when starting a new turn. */
  beginTurn(): void {
    this.#pinnedTurnKeys.clear();
  }

  /**
   * Monotonically records a risky element identity across tree renumberings
   * (P0.6): entries can only raise risk and are pinned for the active turn.
   */
  rememberRiskyElement(
    el: AxElementEntry | undefined,
    bundleId: string | undefined,
    reason: string,
  ): void {
    if (!el) return;
    const key = riskyElementKey(el, bundleId);
    if (!key) return;
    this.#riskyMemory.delete(key);
    this.#riskyMemory.set(key, reason);
    this.#pinnedTurnKeys.add(key);
    while (this.#riskyMemory.size > MAX_RISKY_MEMORY_ENTRIES) {
      let evicted = false;
      for (const candidate of this.#riskyMemory.keys()) {
        if (!this.#pinnedTurnKeys.has(candidate)) {
          this.#riskyMemory.delete(candidate);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  isElementRiskyInMemory(
    el: AxElementEntry | undefined,
    bundleId?: string,
  ): boolean {
    if (!el) return false;
    const key = riskyElementKey(el, bundleId);
    if (!key) return false;
    const existing = this.#riskyMemory.get(key);
    if (existing === undefined) return false;
    // Refresh LRU recency.
    this.#riskyMemory.delete(key);
    this.#riskyMemory.set(key, existing);
    return true;
  }

  assessSync(
    command: ParsedCommand,
    ctx: SafetyContext,
  ): SafetyVerdict | undefined {
    const pre = this.#evaluateRules1To3(command, ctx);
    if ("verdict" in pre) {
      return pre.verdict;
    }
    if (!this.#fastDecider.decideSync) {
      return undefined;
    }
    const decision = this.#fastDecider.decideSync({
      command,
      mode: ctx.mode,
      actionId: ctx.actionId,
      provenance: ctx.provenance,
      frontmostBundleId: ctx.frontmostBundleId,
      frontmostApp: ctx.frontmostApp,
      targetBundleId: ctx.targetBundleId,
      targetElement: ctx.targetElement,
      targetIdentity: pre.targetIdentity,
      heldModifiers: ctx.heldModifiers,
    });
    return this.#finalizeFastDecision(
      decision,
      ctx,
      pre.bundleId,
      pre.baseMeta,
    );
  }

  async assess(
    command: ParsedCommand,
    ctx: SafetyContext,
    signal?: AbortSignal,
  ): Promise<SafetyVerdict> {
    const pre = this.#evaluateRules1To3(command, ctx);
    if ("verdict" in pre) {
      return pre.verdict;
    }
    const decision = await this.#fastDecider.decide(
      {
        command,
        mode: ctx.mode,
        actionId: ctx.actionId,
        provenance: ctx.provenance,
        frontmostBundleId: ctx.frontmostBundleId,
        frontmostApp: ctx.frontmostApp,
        targetBundleId: ctx.targetBundleId,
        targetElement: ctx.targetElement,
        targetIdentity: pre.targetIdentity,
        heldModifiers: ctx.heldModifiers,
      },
      signal,
    );
    return this.#finalizeFastDecision(
      decision,
      ctx,
      pre.bundleId,
      pre.baseMeta,
    );
  }

  #evaluateRules1To3(
    command: ParsedCommand,
    ctx: SafetyContext,
  ):
    | { readonly verdict: SafetyVerdict }
    | {
        readonly targetIdentity: SkydiveTargetIdentity;
        readonly bundleId: string | undefined;
        readonly baseMeta: {
          readonly actionId?: string;
          readonly provenance?: SkydiveActionProvenance;
          readonly targetIdentity: SkydiveTargetIdentity;
        };
      } {
    const targetIdentity = buildTargetIdentity({
      frontmostBundleId: ctx.frontmostBundleId,
      frontmostApp: ctx.frontmostApp,
      targetBundleId: ctx.targetBundleId,
      targetElement: ctx.targetElement ?? ctx.observedTargetElement,
    });
    const baseMeta = {
      actionId: ctx.actionId,
      provenance: ctx.provenance,
      targetIdentity,
    } as const;

    if (
      ctx.mode === "guide" &&
      command.category === "acting" &&
      command.verb !== "inspect"
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: "guide_mode_acting_denied",
          rule: "guide_mode",
          riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
          ...baseMeta,
        },
      };
    }

    // Verbal reply and turn completion (`say` / `done`) never inject OS input or
    // draw over protected windows, so allow Skydive to explain a privacy pause.
    const isVerbalReplyOnly = command.verb === "say" || command.verb === "done";

    if (
      !isVerbalReplyOnly &&
      (isProtectedBundleId(ctx.frontmostBundleId) ||
        isProtectedBundleId(ctx.targetBundleId))
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: "protected_app",
          rule: "rule2_protected_app",
          riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
          ...baseMeta,
        },
      };
    }

    if (command.verb === "open" && command.text !== undefined) {
      const schemeDeny = isDisallowedOpenUriScheme(command.text);
      if (schemeDeny) {
        return {
          verdict: {
            outcome: "block",
            risk: 1,
            reason: schemeDeny,
            rule: "rule1_hard_deny",
            riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
            ...baseMeta,
          },
        };
      }
      if (isProtectedOpenTarget(command.text)) {
        return {
          verdict: {
            outcome: "block",
            risk: 1,
            reason: "protected_app",
            rule: "rule2_protected_app",
            riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
            ...baseMeta,
          },
        };
      }
    }

    if (
      command.verb === "window" &&
      command.text !== undefined &&
      isProtectedOpenTarget(command.text)
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: "protected_app",
          rule: "rule2_protected_app",
          riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
          ...baseMeta,
        },
      };
    }

    if (
      !isVerbalReplyOnly &&
      (ctx.secureInput === true ||
        ctx.targetIsSecureElement === true ||
        isSecureTextRole(ctx.targetElement?.role) ||
        isSecureTextRole(ctx.observedTargetElement?.role) ||
        (command.verb === "drag" &&
          (isSecureTextRole(ctx.dragDestination?.targetElement?.role) ||
            isSecureTextRole(
              ctx.dragDestination?.observedTargetElement?.role,
            ))))
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: "secure_input",
          rule: "rule2_secure_input",
          riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
          ...baseMeta,
        },
      };
    }

    if (
      command.verb === "type" ||
      command.verb === "open" ||
      command.verb === "set_value"
    ) {
      const candidate = command.text ?? "";
      const normalized = normalizeShellObfuscation(candidate);
      for (const pattern of HARD_DENY_PATTERNS) {
        if (pattern.test(normalized)) {
          return {
            verdict: {
              outcome: "block",
              risk: 1,
              reason: "hard_deny_shell_pattern",
              rule: "rule1_hard_deny",
              riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
              ...baseMeta,
            },
          };
        }
      }
    }

    if (
      ctx.activationOnly &&
      ctx.mode !== "dry-run" &&
      (command.verb === "type" ||
        command.verb === "set_value" ||
        (command.verb === "press" && command.elementIndex === undefined) ||
        command.verb === "hold" ||
        command.verb === "steer")
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: "entry_not_requested",
          rule: "text_focus",
        },
      };
    }
    if (
      ctx.activationOnly &&
      ctx.mode !== "dry-run" &&
      (isControlActivation(command) || command.verb === "focus") &&
      unrelatedEditor(
        ctx.userRequest ?? "",
        ctx.targetElement ?? ctx.observedTargetElement,
      )
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          rule: "text_focus",
          reason: "entry_not_requested",
        },
      };
    }
    if (
      ctx.singleClick &&
      ctx.mode !== "dry-run" &&
      isControlActivation(command) &&
      (ctx.singleClick === "completed" ||
        command.verb === "double" ||
        (command.clickCount ?? 1) > 1 ||
        command.followCount !== undefined)
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          rule: "text_focus",
          reason:
            ctx.singleClick === "completed"
              ? "single_click_complete"
              : "single_click_required",
        },
      };
    }
    if (ctx.fieldIssue && ctx.mode !== "dry-run") {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: ctx.fieldIssue,
          rule: "text_focus",
        },
      };
    }
    if (
      command.verb === "type" &&
      command.elementIndex === undefined &&
      ctx.mode !== "dry-run" &&
      ctx.hoverWithoutFocus
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: "move_does_not_focus",
          rule: "text_focus",
        },
      };
    }

    // ClickPacing only displays a timed pause. A subsequent click or
    // keystroke still receives an independent decision in the same queue.
    if (command.category !== "acting" || command.verb === "confirm") {
      return {
        verdict: {
          outcome: "allow",
          risk: 0,
          reason: "non_acting_command",
          rule: "non_acting",
          riskClass: "PROVABLY_SAFE_READONLY",
          ...baseMeta,
        },
      };
    }

    if (
      (command.verb === "press" ||
        command.verb === "hold" ||
        command.verb === "steer") &&
      command.keys &&
      command.keys.length > 0
    ) {
      const combinedKeys = [...(ctx.heldModifiers ?? []), ...command.keys];
      const normalizedCombo = normalizeShortcutCombo(combinedKeys);
      const inFinder = /^(?:com\.apple\.finder|finder)$/i.test(
        ctx.targetBundleId ?? ctx.frontmostBundleId ?? ctx.frontmostApp ?? "",
      );
      if (
        requiresShortcutApproval(normalizedCombo, inFinder) ||
        (isMailDeletion(command, ctx.targetBundleId ?? ctx.frontmostBundleId) &&
          !isMailPreparation(command, ctx))
      ) {
        return {
          verdict: {
            outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
            risk: 0.9,
            reason: `always_confirm_shortcut:${normalizedCombo}`,
            rule: "rule3_always_confirm",
            riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
            ...baseMeta,
          },
        };
      }
    }

    const bundleId = ctx.targetBundleId ?? ctx.frontmostBundleId;
    const mouseHold =
      command.verb === "hold" &&
      command.keys?.some((key) => key.startsWith("mouse:"));
    if (
      mouseHold &&
      (ctx.mode === "drive" || ctx.mode === "background") &&
      (!Number.isFinite(ctx.targetPoint?.x) ||
        !Number.isFinite(ctx.targetPoint?.y))
    ) {
      return {
        verdict: {
          outcome: "block",
          risk: 1,
          reason: "mouse_position_required",
          rule: "rule1_hard_deny",
          riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
          ...baseMeta,
        },
      };
    }

    if (activatesTarget(command, ctx.heldModifiers)) {
      const targets: readonly ActivationTarget[] =
        command.verb === "drag" ? [ctx, ctx.dragDestination ?? {}] : [ctx];
      let riskReason: string | undefined;
      for (const target of targets) {
        const word =
          isHighRiskActionElement(
            target.targetElement,
            bundleId,
            ctx.frontmostApp,
          ) ??
          isHighRiskActionElement(
            target.observedTargetElement,
            bundleId,
            ctx.frontmostApp,
          ) ??
          (isCalculatorClearOrBackspaceElement(
            target.targetElement ?? target.observedTargetElement,
            bundleId,
            ctx.frontmostApp,
          )
            ? undefined
            : highRiskVisualLabel(target, ctx.visualLabels));
        if (!word) continue;
        const reason = "high_risk_ui_element:" + word;
        riskReason ??= reason;
        for (const element of [
          target.targetElement,
          target.observedTargetElement,
        ]) {
          // A shared canvas is not a stable identity for an individual OCR hit.
          if (element && !isContainer(element)) {
            this.rememberRiskyElement(element, bundleId, reason);
          }
        }
      }
      if (riskReason) {
        return {
          verdict: {
            outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
            risk: 0.85,
            reason: riskReason,
            rule: "rule3_always_confirm",
            riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
            ...baseMeta,
          },
        };
      }
      if (
        targets.some(
          (target) =>
            this.isElementRiskyInMemory(target.targetElement, bundleId) ||
            this.isElementRiskyInMemory(target.observedTargetElement, bundleId),
        )
      ) {
        return {
          verdict: {
            outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
            risk: 0.85,
            reason: "high_risk_element_memory",
            rule: "rule3_always_confirm",
            riskClass: "ELEVATED_MUTATION",
            ...baseMeta,
          },
        };
      }
      if (
        requiresCurrentTarget(
          command,
          bundleId,
          ctx.userRequest,
          ctx.heldModifiers,
        ) &&
        !hasVerifiedTarget(command, ctx)
      ) {
        return {
          verdict: {
            outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
            risk: 0.9,
            reason: "unlabelled_sensitive_action",
            rule: "rule3_always_confirm",
            riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
            ...baseMeta,
          },
        };
      }
    }

    if (command.verb === "menu" && command.text !== undefined) {
      const riskMatch = highRiskLabel(command.text);
      if (riskMatch) {
        return {
          verdict: {
            outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
            risk: 0.85,
            reason: `high_risk_menu_item:${riskMatch}`,
            rule: "rule3_always_confirm",
            riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
            ...baseMeta,
          },
        };
      }
    }

    if (
      (command.verb === "type" || command.verb === "set_value") &&
      command.text !== undefined &&
      (command.text.includes("\n") || command.text.includes("\r"))
    ) {
      return {
        verdict: {
          outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
          risk: 0.9,
          reason: "always_confirm_multiline_type",
          rule: "rule3_always_confirm",
          riskClass: "PRIVILEGED_OR_DESTRUCTIVE",
          ...baseMeta,
        },
      };
    }

    if (
      (command.verb === "type" || command.verb === "set_value") &&
      isSensitiveOperation(command.text ?? "", "editing")
    ) {
      return {
        verdict: {
          outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
          risk: 0.9,
          reason: "sensitive_operation",
          rule: "rule3_always_confirm",
        },
      };
    }

    return { targetIdentity, bundleId, baseMeta };
  }

  #finalizeFastDecision(
    decision: FastDeciderVerdict,
    ctx: SafetyContext,
    bundleId: string | undefined,
    baseMeta: {
      readonly actionId?: string;
      readonly provenance?: SkydiveActionProvenance;
      readonly targetIdentity: SkydiveTargetIdentity;
    },
  ): SafetyVerdict {
    const resolvedClass: SkydiveRiskClass =
      decision.riskClass ??
      (decision.risk >= this.#riskConfirmThreshold
        ? "ELEVATED_MUTATION"
        : "INTERACTIVE_STANDARD");

    if (decision.risk >= this.#riskConfirmThreshold) {
      this.rememberRiskyElement(ctx.targetElement, bundleId, decision.reason);
      this.rememberRiskyElement(
        ctx.observedTargetElement,
        bundleId,
        decision.reason,
      );
      return {
        outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
        risk: decision.risk,
        reason: decision.reason,
        rule: "rule4_fast_decider",
        riskClass: resolvedClass,
        ...baseMeta,
      };
    }

    return {
      outcome: "allow",
      risk: decision.risk,
      reason: decision.reason,
      rule: "rule4_fast_decider",
      riskClass: resolvedClass,
      ...baseMeta,
    };
  }
}

/** The engine never delegates desktop authorization to a model provider. */
export class GuardianClassifier extends SafetyGate {
  constructor() {
    super({ fastDecider: new HeuristicFastDecider() });
  }
}

export interface ConfirmPromptOutcome {
  readonly approved: boolean;
  readonly cancelReason?: string;
}

export interface QueuedTurnItem<TResult = void> {
  readonly cmdId: string;
  readonly command: ParsedCommand;
  /** Exp 07 optional single-winner epoch key `(turnId, sideEffectEpoch, frameSeq)`. */
  readonly proposalBatchEpochKey?: string;
  /** Exp 07 optional winning proposal owner ID for `proposalBatchEpochKey`. */
  readonly proposalOwnerId?: string;
  readonly isCancelled?: () => boolean;
  readonly assess: (signal: AbortSignal) => Promise<SafetyVerdict>;
  readonly onSafetyStarted?: (cmdId: string) => void;
  readonly onSafetyFinished?: (cmdId: string, verdict: SafetyVerdict) => void;
  readonly onRejected?: (verdict: SafetyVerdict, reason?: string) => void;
  readonly requestConfirm: (
    cmdId: string,
    command: ParsedCommand,
    verdict: SafetyVerdict,
    signal: AbortSignal,
  ) => Promise<ConfirmPromptOutcome>;
  readonly execute: (verdict: SafetyVerdict) => Promise<TResult>;
}

interface InternalQueueEntry {
  readonly cmdId: string;
  readonly item: QueuedTurnItem<unknown>;
  readonly resolve: (executed: boolean) => void;
  readonly reject: (error: unknown) => void;
}

export class TurnExecutionQueue {
  #entries: InternalQueueEntry[] = [];
  #executing: InternalQueueEntry | undefined;
  #draining = false;
  #held = false;
  #holdResolvers: Array<() => void> = [];
  #epoch = 0;
  #abortController = new AbortController();
  #pendingCancelHook: ((reason: string) => void) | undefined;
  #idleResolvers: Array<() => void> = [];
  readonly #claimedProposalEpochs = new Map<string, string>();
  readonly #invalidatedProposalEpochs = new Set<string>();
  #admittedProposalEpochsCount = 0;
  #discardedSiblingProposalsCount = 0;

  claimProposalEpoch(epochKey: string, proposalOwnerId: string): boolean {
    if (this.#invalidatedProposalEpochs.has(epochKey)) {
      this.#discardedSiblingProposalsCount += 1;
      return false;
    }
    const existing = this.#claimedProposalEpochs.get(epochKey);
    if (existing !== undefined) {
      if (existing === proposalOwnerId) return true;
      this.#discardedSiblingProposalsCount += 1;
      return false;
    }
    this.#claimedProposalEpochs.set(epochKey, proposalOwnerId);
    while (this.#claimedProposalEpochs.size > 256) {
      const oldest = this.#claimedProposalEpochs.keys().next().value;
      if (oldest === undefined) break;
      this.#claimedProposalEpochs.delete(oldest);
    }
    this.#admittedProposalEpochsCount += 1;
    return true;
  }

  invalidateProposalEpoch(epochKey: string): number {
    this.#invalidatedProposalEpochs.add(epochKey);
    while (this.#invalidatedProposalEpochs.size > 256) {
      const oldest = this.#invalidatedProposalEpochs.values().next().value;
      if (oldest === undefined) break;
      this.#invalidatedProposalEpochs.delete(oldest);
    }
    let dropped = 0;
    const retained: InternalQueueEntry[] = [];
    for (const entry of this.#entries) {
      if (
        entry !== this.#executing &&
        entry.item.proposalBatchEpochKey === epochKey
      ) {
        dropped += 1;
        entry.resolve(false);
      } else {
        retained.push(entry);
      }
    }
    this.#entries = retained;
    if (!this.#draining && this.#entries.length === 0) {
      this.#notifyIdle();
    }
    return dropped;
  }

  getProposalEpochStats(): {
    readonly admittedProposalEpochsCount: number;
    readonly discardedSiblingProposalsCount: number;
  } {
    return {
      admittedProposalEpochsCount: this.#admittedProposalEpochsCount,
      discardedSiblingProposalsCount: this.#discardedSiblingProposalsCount,
    };
  }

  get pendingCount(): number {
    return this.#entries.length;
  }

  get isBusy(): boolean {
    return this.#draining || this.#entries.length > 0;
  }

  get isHeld(): boolean {
    return this.#held;
  }

  /**
   * Pauses dispatch of queued commands (e.g. while user speech is being
   * classified) without discarding them. Commands resume cleanly on
   * `releaseHold()` or drop with `false` on `cancelAll()`.
   */
  hold(): void {
    this.#held = true;
  }

  releaseHold(): void {
    if (!this.#held) return;
    this.#held = false;
    const resolvers = this.#holdResolvers;
    this.#holdResolvers = [];
    for (const r of resolvers) r();
  }

  /**
   * Discards queued undispatched entries (e.g. after a stale Speech Hold >800ms
   * or screen change) without aborting the turn epoch so replanning can proceed.
   */
  discardPending(): number {
    // An operation already handed to the native client still owns its
    // receipt. Losing that outcome can turn a replan into a second click.
    const keep = this.#executing && this.#entries[0] === this.#executing;
    const dropped = this.#entries.splice(keep ? 1 : 0);
    if (!keep && dropped.length) {
      const previous = this.#abortController;
      const cancelPrompt = this.#pendingCancelHook;
      this.#abortController = new AbortController();
      this.#pendingCancelHook = undefined;
      previous.abort(new Error("observation_changed"));
      cancelPrompt?.("observation_changed");
    }
    for (const entry of dropped) {
      entry.resolve(false);
    }
    if (!this.#draining && this.#entries.length === 0) {
      const waiters = this.#idleResolvers.splice(0);
      for (const w of waiters) w();
    }
    return dropped.length;
  }

  enqueue(item: QueuedTurnItem<unknown>): Promise<boolean> {
    if (item.proposalBatchEpochKey !== undefined) {
      if (
        !item.proposalOwnerId ||
        !this.claimProposalEpoch(
          item.proposalBatchEpochKey,
          item.proposalOwnerId,
        )
      ) {
        return Promise.resolve(false);
      }
    }
    const epoch = this.#epoch;
    const signal = this.#abortController.signal;

    return new Promise<boolean>((resolve, reject) => {
      if (epoch !== this.#epoch || signal.aborted) {
        resolve(false);
        return;
      }
      this.#entries.push({
        cmdId: item.cmdId,
        item,
        resolve,
        reject,
      });
      if (!this.#draining) {
        void this.#drain(epoch);
      }
    });
  }

  cancelAll(reason: string): number {
    const dropped = this.#entries.length;
    this.#epoch += 1;
    for (const claimedKey of this.#claimedProposalEpochs.keys()) {
      this.#invalidatedProposalEpochs.add(claimedKey);
    }
    while (this.#invalidatedProposalEpochs.size > 256) {
      const oldest = this.#invalidatedProposalEpochs.values().next().value;
      if (oldest === undefined) break;
      this.#invalidatedProposalEpochs.delete(oldest);
    }
    this.releaseHold();
    this.#abortController.abort(new Error(reason));
    this.#abortController = new AbortController();

    const cancelHook = this.#pendingCancelHook;
    this.#pendingCancelHook = undefined;
    if (cancelHook) {
      cancelHook(reason);
    }

    const remaining = this.#entries;
    this.#entries = [];
    for (const entry of remaining) {
      entry.resolve(false);
    }
    this.#notifyIdle();
    return dropped;
  }

  async waitForIdle(): Promise<void> {
    if (!this.isBusy) return;
    await new Promise<void>((resolve) => {
      this.#idleResolvers.push(resolve);
    });
  }

  async #drain(epoch: number): Promise<void> {
    this.#draining = true;
    try {
      while (this.#entries.length > 0 && epoch === this.#epoch) {
        if (this.#held) {
          await this.#waitWhileHeld(epoch);
          if (epoch !== this.#epoch || this.#entries.length === 0) break;
        }
        const entry = this.#entries[0]!;
        const epochInvalid =
          entry.item.proposalBatchEpochKey !== undefined &&
          (this.#invalidatedProposalEpochs.has(
            entry.item.proposalBatchEpochKey,
          ) ||
            this.#claimedProposalEpochs.get(
              entry.item.proposalBatchEpochKey,
            ) !== entry.item.proposalOwnerId);
        if (epochInvalid || entry.item.isCancelled?.()) {
          if (this.#entries[0] !== entry) continue;
          this.#entries.shift();
          entry.resolve(false);
          continue;
        }
        let verdict: SafetyVerdict;
        try {
          // Earlier commands can change the active app, focus, or held modifiers.
          entry.item.onSafetyStarted?.(entry.cmdId);
          if (this.#entries[0] !== entry) continue;
          verdict = await entry.item.assess(this.#abortController.signal);
        } catch (error) {
          if (this.#entries[0] !== entry) continue;
          if (epoch !== this.#epoch) {
            entry.resolve(false);
            break;
          }
          this.#entries.shift();
          entry.reject(error);
          this.cancelAll("assessment_failed");
          break;
        }

        if (epoch !== this.#epoch) {
          entry.resolve(false);
          break;
        }

        if (this.#entries[0] !== entry) continue;
        entry.item.onSafetyFinished?.(entry.cmdId, verdict);
        if (this.#entries[0] !== entry) continue;

        if (verdict.outcome === "block") {
          this.#entries.shift();
          entry.resolve(false);
          continue;
        }

        if (verdict.outcome === "confirm") {
          let confirmOutcome: ConfirmPromptOutcome;
          try {
            confirmOutcome = await new Promise<ConfirmPromptOutcome>(
              (resolve, reject) => {
                const cancel = (reason: string): void => {
                  resolve({ approved: false, cancelReason: reason });
                };
                this.#pendingCancelHook = cancel;
                entry.item
                  .requestConfirm(
                    entry.cmdId,
                    entry.item.command,
                    verdict,
                    this.#abortController.signal,
                  )
                  .then((res) => {
                    if (this.#pendingCancelHook === cancel)
                      this.#pendingCancelHook = undefined;
                    resolve(res);
                  })
                  .catch((err) => {
                    if (this.#pendingCancelHook === cancel)
                      this.#pendingCancelHook = undefined;
                    reject(err);
                  });
              },
            );
          } catch (error) {
            if (this.#entries[0] !== entry) continue;
            if (epoch !== this.#epoch) {
              entry.resolve(false);
              break;
            }
            this.#entries.shift();
            entry.reject(error);
            continue;
          }

          if (epoch !== this.#epoch) {
            entry.resolve(false);
            break;
          }

          if (this.#entries[0] !== entry) continue;
          if (!confirmOutcome.approved) {
            this.#entries.shift();
            entry.resolve(false);
            entry.item.onRejected?.(verdict, confirmOutcome.cancelReason);
            if (epoch === this.#epoch)
              this.cancelAll(confirmOutcome.cancelReason ?? "confirm_denied");
            break;
          }
        }

        if (this.#held) {
          await this.#waitWhileHeld(epoch);
        }

        if (epoch !== this.#epoch) {
          entry.resolve(false);
          break;
        }

        if (this.#entries[0] !== entry) continue;
        if (
          entry.item.proposalBatchEpochKey !== undefined &&
          (this.#invalidatedProposalEpochs.has(
            entry.item.proposalBatchEpochKey,
          ) ||
            this.#claimedProposalEpochs.get(
              entry.item.proposalBatchEpochKey,
            ) !== entry.item.proposalOwnerId)
        ) {
          this.#entries.shift();
          entry.resolve(false);
          continue;
        }
        try {
          this.#executing = entry;
          await entry.item.execute(verdict);
          if (epoch !== this.#epoch) {
            entry.resolve(false);
            break;
          }
          this.#entries.shift();
          entry.resolve(true);
        } catch (error) {
          if (epoch !== this.#epoch) {
            entry.resolve(false);
            break;
          }
          this.#entries.shift();
          entry.reject(error);
          this.cancelAll("execution_failed");
          break;
        } finally {
          this.#executing = undefined;
        }
      }
    } finally {
      this.#draining = false;
      if (this.#entries.length > 0) {
        void this.#drain(this.#epoch);
      } else {
        this.#notifyIdle();
      }
    }
  }

  async #waitWhileHeld(epoch: number): Promise<void> {
    while (this.#held && epoch === this.#epoch) {
      await new Promise<void>((resolve) => {
        this.#holdResolvers.push(resolve);
      });
    }
  }

  #notifyIdle(): void {
    if (this.isBusy) return;
    const resolvers = this.#idleResolvers;
    this.#idleResolvers = [];
    for (const r of resolvers) r();
  }
}
