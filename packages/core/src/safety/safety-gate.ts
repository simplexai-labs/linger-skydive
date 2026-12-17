import path from "node:path";
import type { ParsedCommand } from "../parser/line-parser.js";
import {
  isProtectedBundleId,
  type AxElementEntry,
  type SkydiveMode,
  type SkydiveSafetyOutcome,
} from "../protocol/types.js";
import { HeuristicFastDecider, type FastDecider } from "./fast-decider.js";

export const RISK_CONFIRM_THRESHOLD = 0.6;

const PROTECTED_APP_NAMES = new Set([
  "keychain access",
  "system preferences",
  "system settings",
  "securityagent",
  "usernotificationcenter",
  "passwords",
  "com.apple.passwords",
]);

function isProtectedOpenTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) return false;
  if (isProtectedBundleId(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  if (PROTECTED_APP_NAMES.has(lower)) return true;
  const base = path.posix
    .basename(trimmed.replace(/\\/g, "/").replace(/\/+$/, ""))
    .toLowerCase();
  const withoutApp = base.endsWith(".app") ? base.slice(0, -4) : base;
  return (
    PROTECTED_APP_NAMES.has(base) ||
    PROTECTED_APP_NAMES.has(withoutApp) ||
    isProtectedBundleId(base) ||
    isProtectedBundleId(withoutApp)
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

const ALWAYS_CONFIRM_SHORTCUTS = new Set([
  "cmd+delete",
  "cmd+shift+delete",
  "cmd+option+delete",
  "shift+forwarddelete",
  "cmd+return",
  "cmd+enter",
  "cmd+shift+d",
]);

const ACTIONABLE_CONFIRM_ROLES = new Set([
  "axbutton",
  "axlink",
  "axmenuitem",
  "axpopupbutton",
  "axmenubutton",
  "axradiobutton",
  "axcheckbox",
]);

const HIGH_RISK_ELEMENT_PATTERN =
  /\b(?:send|resend|delete|erase|trash|empty\s+trash|format|pay|purchase|buy\s+now|checkout|transfer|wire|destroy|uninstall|revoke|publish|sign\s+out|log\s+out)\b/i;

function normalizeElementLabel(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isHighRiskActionElement(
  element: AxElementEntry | undefined,
): string | undefined {
  if (!element) return undefined;
  const role = element.role.trim().toLowerCase();
  const isActionable =
    ACTIONABLE_CONFIRM_ROLES.has(role) ||
    element.actions.some((a) => a.toLowerCase() === "axpress");
  if (!isActionable) return undefined;
  const label = normalizeElementLabel(element.name);
  if (label.length === 0) return undefined;
  const match = HIGH_RISK_ELEMENT_PATTERN.exec(label);
  return match?.[0]?.toLowerCase();
}

export function normalizeShellObfuscation(input: string): string {
  let out = input.replace(/\\\r?\n/g, "");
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
      primary.push(k);
    }
  }
  const modOrder = ["cmd", "ctrl", "option", "shift", "fn"];
  modifiers.sort((a, b) => modOrder.indexOf(a) - modOrder.indexOf(b));
  return [...modifiers, ...primary].join("+");
}

export interface SafetyContext {
  readonly mode: SkydiveMode;
  readonly frontmostBundleId?: string;
  readonly frontmostApp?: string;
  readonly targetBundleId?: string;
  readonly secureInput?: boolean;
  readonly targetIsSecureElement?: boolean;
  readonly targetElement?: AxElementEntry;
  readonly observedTargetElement?: AxElementEntry;
  readonly heldModifiers?: readonly string[];
}

export interface SafetyVerdict {
  readonly outcome: SkydiveSafetyOutcome;
  readonly risk: number;
  readonly reason: string;
  readonly rule:
    | "guide_mode"
    | "rule1_hard_deny"
    | "rule2_protected_app"
    | "rule2_secure_input"
    | "rule3_always_confirm"
    | "rule4_fast_decider"
    | "non_acting";
}

export interface SafetyGateOptions {
  readonly fastDecider?: FastDecider;
  readonly riskConfirmThreshold?: number;
}

export class SafetyGate {
  readonly #fastDecider: FastDecider;
  readonly #riskConfirmThreshold: number;

  constructor(options: SafetyGateOptions = {}) {
    this.#fastDecider = options.fastDecider ?? new HeuristicFastDecider();
    this.#riskConfirmThreshold =
      options.riskConfirmThreshold ?? RISK_CONFIRM_THRESHOLD;
  }

  async assess(
    command: ParsedCommand,
    ctx: SafetyContext,
    signal?: AbortSignal,
  ): Promise<SafetyVerdict> {
    if (
      ctx.mode === "guide" &&
      command.category === "acting" &&
      command.verb !== "inspect"
    ) {
      return {
        outcome: "block",
        risk: 1,
        reason: "guide_mode_acting_denied",
        rule: "guide_mode",
      };
    }

    if (
      isProtectedBundleId(ctx.frontmostBundleId) ||
      isProtectedBundleId(ctx.targetBundleId)
    ) {
      return {
        outcome: "block",
        risk: 1,
        reason: "protected_app",
        rule: "rule2_protected_app",
      };
    }

    if (
      command.verb === "open" &&
      command.text !== undefined &&
      isProtectedOpenTarget(command.text)
    ) {
      return {
        outcome: "block",
        risk: 1,
        reason: "protected_app",
        rule: "rule2_protected_app",
      };
    }

    if (
      ctx.secureInput === true ||
      ctx.targetIsSecureElement === true ||
      ctx.targetElement?.role.trim().toLowerCase() === "axsecuretextfield" ||
      ctx.observedTargetElement?.role.trim().toLowerCase() ===
        "axsecuretextfield"
    ) {
      return {
        outcome: "block",
        risk: 1,
        reason: "secure_input",
        rule: "rule2_secure_input",
      };
    }

    if (command.verb === "type" || command.verb === "open") {
      const candidate = command.text ?? "";
      const normalized = normalizeShellObfuscation(candidate);
      for (const pattern of HARD_DENY_PATTERNS) {
        if (pattern.test(normalized)) {
          return {
            outcome: "block",
            risk: 1,
            reason: "hard_deny_shell_pattern",
            rule: "rule1_hard_deny",
          };
        }
      }
    }

    if (command.category !== "acting") {
      return {
        outcome: "allow",
        risk: 0,
        reason: "non_acting_command",
        rule: "non_acting",
      };
    }

    if (command.verb === "press" && command.keys && command.keys.length > 0) {
      const combinedKeys = [...(ctx.heldModifiers ?? []), ...command.keys];
      const normalizedCombo = normalizeShortcutCombo(combinedKeys);
      if (ALWAYS_CONFIRM_SHORTCUTS.has(normalizedCombo)) {
        return {
          outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
          risk: 0.9,
          reason: `always_confirm_shortcut:${normalizedCombo}`,
          rule: "rule3_always_confirm",
        };
      }
    }

    if (
      command.verb === "click" ||
      command.verb === "double" ||
      (command.verb === "press" && command.elementIndex !== undefined)
    ) {
      const riskWord =
        isHighRiskActionElement(ctx.targetElement) ??
        isHighRiskActionElement(ctx.observedTargetElement);
      if (riskWord) {
        return {
          outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
          risk: 0.85,
          reason: `high_risk_ui_element:${riskWord}`,
          rule: "rule3_always_confirm",
        };
      }
    }

    if (
      command.verb === "type" &&
      command.text !== undefined &&
      (command.text.includes("\n") || command.text.includes("\r"))
    ) {
      return {
        outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
        risk: 0.9,
        reason: "always_confirm_multiline_type",
        rule: "rule3_always_confirm",
      };
    }

    const decision = await this.#fastDecider.decide(
      {
        command,
        mode: ctx.mode,
        frontmostBundleId: ctx.frontmostBundleId,
        frontmostApp: ctx.frontmostApp,
        targetElement: ctx.targetElement,
        heldModifiers: ctx.heldModifiers,
      },
      signal,
    );

    if (decision.risk >= this.#riskConfirmThreshold) {
      return {
        outcome: ctx.mode === "dry-run" ? "would_confirm" : "confirm",
        risk: decision.risk,
        reason: decision.reason,
        rule: "rule4_fast_decider",
      };
    }

    return {
      outcome: "allow",
      risk: decision.risk,
      reason: decision.reason,
      rule: "rule4_fast_decider",
    };
  }
}

export interface ConfirmPromptOutcome {
  readonly approved: boolean;
  readonly cancelReason?: string;
}

export interface QueuedTurnItem<TResult = void> {
  readonly cmdId: string;
  readonly command: ParsedCommand;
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
  #draining = false;
  #epoch = 0;
  #abortController = new AbortController();
  #pendingCancelHook: ((reason: string) => void) | undefined;
  #idleResolvers: Array<() => void> = [];

  get pendingCount(): number {
    return this.#entries.length;
  }

  get isBusy(): boolean {
    return this.#draining || this.#entries.length > 0;
  }

  enqueue(item: QueuedTurnItem<unknown>): Promise<boolean> {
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
        const entry = this.#entries[0]!;
        if (entry.item.isCancelled?.()) {
          this.#entries.shift();
          entry.resolve(false);
          continue;
        }
        let verdict: SafetyVerdict;
        try {
          // Earlier commands can change the active app, focus, or held modifiers.
          entry.item.onSafetyStarted?.(entry.cmdId);
          verdict = await entry.item.assess(this.#abortController.signal);
        } catch (error) {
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

        entry.item.onSafetyFinished?.(entry.cmdId, verdict);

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
                this.#pendingCancelHook = (reason: string): void => {
                  resolve({ approved: false, cancelReason: reason });
                };
                entry.item
                  .requestConfirm(
                    entry.cmdId,
                    entry.item.command,
                    verdict,
                    this.#abortController.signal,
                  )
                  .then((res) => {
                    this.#pendingCancelHook = undefined;
                    resolve(res);
                  })
                  .catch((err) => {
                    this.#pendingCancelHook = undefined;
                    reject(err);
                  });
              },
            );
          } catch (error) {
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

          if (!confirmOutcome.approved) {
            this.#entries.shift();
            entry.resolve(false);
            entry.item.onRejected?.(verdict, confirmOutcome.cancelReason);
            if (epoch === this.#epoch)
              this.cancelAll(confirmOutcome.cancelReason ?? "confirm_denied");
            break;
          }
        }

        if (epoch !== this.#epoch) {
          entry.resolve(false);
          break;
        }

        try {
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

  #notifyIdle(): void {
    if (this.isBusy) return;
    const resolvers = this.#idleResolvers;
    this.#idleResolvers = [];
    for (const r of resolvers) r();
  }
}
