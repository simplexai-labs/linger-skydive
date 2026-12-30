/**
 * Mid-utterance speculative pre-action controller.
 *
 * Filters bare ASR noise and incomplete lead-in prefixes, enforces a strict
 * reversible-verb allowlist, blocks destructive or irreversible utterances,
 * performs OS-aware Tier-0 instant matching (macOS and Windows only),
 * coalesces queued partial probes, and supports soft barge-in pause without
 * losing conversation history.
 */

import { isProtectedBundleId } from "../protocol/types.js";
import { normalizedHttpUrl, openUrlKey } from "../live/open-target.js";

export type SpeculativePlatform = "macos" | "windows";

export type SpeculativeSafeVerb =
  | "say"
  | "open_app"
  | "open_url"
  | "move"
  | "click"
  | "double_click"
  | "scroll"
  | "wait"
  | "noop"
  | "pen"
  | "marker"
  | "label"
  | "caption"
  | "clear";

export type SpeculativeDeferredVerb =
  | "done"
  | "type"
  | "press"
  | "hotkey"
  | "drag";

export const SPECULATIVE_SAFE_VERBS: ReadonlySet<string> = new Set<string>([
  "say",
  "open_app",
  "open_url",
  "move",
  "click",
  "double_click",
  "scroll",
  "wait",
  "noop",
  "pen",
  "marker",
  "label",
  "caption",
  "clear",
]);

export const SPECULATIVE_DEFERRED_VERBS: ReadonlySet<string> = new Set<string>([
  "done",
  "type",
  "press",
  "hotkey",
  "drag",
]);

export interface SpeculativeAction {
  readonly verb: string;
  readonly args?: readonly string[];
  readonly target?: string;
  readonly raw?: string;
}

export interface FilteredSpeculativeActions {
  readonly allowed: readonly SpeculativeAction[];
  readonly deferred: readonly SpeculativeAction[];
}

export interface Tier0MatchResult {
  readonly key: string;
  readonly kind: "overlay_clear" | "open_app" | "open_url";
  readonly action: SpeculativeAction;
}

export interface SpeculativePartialControllerOptions {
  readonly platform?: SpeculativePlatform;
  readonly enabled?: boolean;
  readonly minChars?: number;
  readonly minPartialChars?: number;
  readonly maxPerUtterance?: number;
  readonly runSpeculativeProbe?: (
    partialText: string,
    signal: AbortSignal,
  ) => Promise<readonly SpeculativeAction[]>;
  readonly dispatchAction: (
    action: SpeculativeAction,
    source: "tier0" | "probe",
  ) => Promise<void> | void;
  readonly onDeferredActions?: (
    deferred: readonly SpeculativeAction[],
    partialText: string,
  ) => void;
}

export interface SpeculativePartialOutcome {
  readonly status:
    | "disabled"
    | "limit_reached"
    | "filtered_noise"
    | "blocked_destructive"
    | "deduplicated"
    | "paused"
    | "executed_tier0"
    | "queued_pending"
    | "probed"
    | "no_probe"
    | "superseded";
  readonly action?: SpeculativeAction;
  readonly allowedActions?: readonly SpeculativeAction[];
  readonly deferredActions?: readonly SpeculativeAction[];
}

interface PausedDispatchItem {
  readonly action: SpeculativeAction;
  readonly source: "tier0" | "probe";
  readonly generation: number;
}

const DESTRUCTIVE_EN_RE =
  /(?<![a-z0-9_])(?:delete|remove|erase|trash|rm|rmdir|unlink|send|resend|pay|payment|checkout|purchase|buy|transfer|wire|submit|publish|quit|close|exit|kill|uninstall|shutdown|shut\s+down|reboot|restart|format|destroy|wipe|revoke|drop|truncate|sudo|log\s*out|sign\s*out|empty\s+(?:trash|bin))(?![a-z0-9_])/iu;

const DESTRUCTIVE_ZH_RE =
  /(?:\u5220\u9664|\u5220\u6389|\u79fb\u9664|\u62b9\u6389|\u6e05\u7a7a\u5e9f\u7eb8\u7bd3|\u6e05\u7a7a\u56de\u6536\u7ad9|\u6e05\u5012\u5e9f\u7eb8\u7bd3|\u53d1\u9001|\u53d1\u51fa\u53bb|\u7fa4\u53d1|\u4ed8\u6b3e|\u652f\u4ed8|\u4e70\u5355|\u7ed3\u8d26|\u4e0b\u5355|\u8d2d\u4e70|\u8f6c\u8d26|\u63d0\u4ea4|\u53d1\u5e03|\u9000\u51fa|\u5173\u95ed|\u5173\u6389|\u5173\u673a|\u91cd\u542f|\u5378\u8f7d|\u683c\u5f0f\u5316|\u9500\u6bc1|\u6ce8\u9500|\u767b\u51fa)/u;

const LEADING_FILLER_RE =
  /^(?:(?:u+m+|u+h+|e+r+m*|h+m+m*|a+h+|o+h+|like|well|so|okay|ok|hey|hi|hello|yo|please|pls|just|actually|hey\s+skydive|skydive)\b|(?:\u55ef+|\u5443+|\u989d+|\u554a+|\u54e6+|\u54ce+|\u5509+|\u90a3\u4e2a|\u5c31\u662f|\u7136\u540e|\u8fd9\u4e2a|\u597d\u7684|\u597d\u5427|\u4f60\u597d|\u60a8\u597d|\u55e8|\u54c8\u55bd|\u5582|\u8bf7|\u9ebb\u70e6))[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a-]*/iu;

const INCOMPLETE_LEADIN_RE =
  /^(?:(?:can|could|would|will)\s+you(?:\s+(?:please\s+)?(?:help\s+me(?:\s+to)?|open|launch|click|show|find|search|go\s+to|scroll|check))?|help\s+me(?:\s+to)?(?:\s+(?:open|launch|click|show|find|search|go\s+to|scroll|check))?|i\s+(?:want|need)\s+to(?:\s+(?:open|launch|click|find|search|go\s+to|check))?|let\s+me|show\s+me|go\s+to|open|launch|start|switch\s+to|click|scroll|search|find|check|\u5e2e\u6211(?:\u4e00\u4e0b|\u6253\u5f00|\u542f\u52a8|\u70b9\u4e00\u4e0b|\u70b9\u51fb|\u70b9|\u770b\u4e00\u4e0b|\u770b|\u641c\u7d22|\u627e|\u67e5\u4e00\u4e0b|\u67e5)?|\u8bf7\u5e2e\u6211(?:\u6253\u5f00|\u70b9\u51fb|\u770b)?|\u4f60\u80fd\u5e2e\u6211|\u53ef\u4ee5\u5e2e\u6211|\u7ed9\u6211(?:\u6253\u5f00|\u770b)?|\u6211\u60f3(?:\u6253\u5f00|\u770b)?|\u6211\u8981(?:\u6253\u5f00|\u770b)?|\u6253\u5f00|\u542f\u52a8|\u5207\u6362\u5230|\u70b9\u4e00\u4e0b|\u70b9\u51fb|\u770b\u4e00\u4e0b|\u641c\u7d22)$/iu;

const STRIP_EDGE_PUNCT_RE =
  /^[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a-]+|[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a-]+$/gu;

const STANDALONE_OVERLAY_CLEAR_RE =
  /^(?:(?:please|can\s+you|could\s+you|help\s+me(?:\s+to)?)\s+)*(?:clear(?:\s+(?:the\s+)?(?:overlay|overlays|screen|drawing|drawings|annotations|canvas|markup))?|hide\s+(?:the\s+)?overlay)$|^(?:(?:\u8bf7|\u5e2e\u6211|\u8bf7\u5e2e\u6211|\u9ebb\u70e6)?(?:\u6e05\u5c4f|\u6e05\u9664\u6807\u6ce8|\u6e05\u9664\u753b\u5e03|\u6e05\u9664\u753b\u677f|\u6e05\u9664\u6d82\u9e26|\u6e05\u9664\u53e0\u52a0\u5c42|\u6e05\u7a7a\u6807\u6ce8|\u6e05\u7a7a\u753b\u677f))$/iu;

const OPEN_INTENT_EN_RE =
  /^(?:(?:please|can\s+you|could\s+you|help\s+me(?:\s+to)?)\s+)*(?:open|launch|start|switch\s+to)\s+(?:the\s+)?(.+)$/iu;

const OPEN_INTENT_ZH_RE =
  /^(?:(?:\u8bf7|\u5e2e\u6211|\u8bf7\u5e2e\u6211|\u9ebb\u70e6|\u9ebb\u70e6\u5e2e\u6211)?)(?:\u6253\u5f00|\u542f\u52a8|\u5207\u6362\u5230)\s*(.+)$/u;

const PROTECTED_INSTANT_APP_BLOCKLIST = new Set<string>([
  "settings",
  "windows settings",
  "system settings",
  "system preferences",
  "设置",
  "系统设置",
  "系统偏好设置",
  "control panel",
  "控制面板",
  "keychain",
  "keychain access",
  "钥匙串",
  "钥匙串访问",
  "passwords",
  "密码",
  "1password",
  "1password 7",
  "bitwarden",
  "keepass",
  "keepassxc",
  "lastpass",
  "dashlane",
  "windowssecurity",
  "sechealthui",
  "regedit",
  "registry editor",
  "注册表",
  "注册表编辑器",
  "powershell",
  "pwsh",
  "cmd",
  "taskmgr",
  "task manager",
  "任务管理器",
  "activity monitor",
  "活动监视器",
]);

function normalizeInstantAppKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\.(?:app|exe)$/i, "")
    .replace(/\s+/gu, " ")
    .trim();
}

export function isProtectedInstantAppTarget(rawApp: string): boolean {
  const trimmed = rawApp.trim();
  if (!trimmed) return false;
  if (isProtectedBundleId(trimmed)) return true;
  const normalized = normalizeInstantAppKey(trimmed);
  if (
    PROTECTED_INSTANT_APP_BLOCKLIST.has(normalized) ||
    isProtectedBundleId(normalized)
  ) {
    return true;
  }
  const baseRaw =
    trimmed.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? "";
  if (!baseRaw) return false;
  const baseNormalized = normalizeInstantAppKey(baseRaw);
  return (
    PROTECTED_INSTANT_APP_BLOCKLIST.has(baseNormalized) ||
    isProtectedBundleId(baseRaw) ||
    isProtectedBundleId(baseNormalized)
  );
}

interface PlatformAppEntry {
  readonly macos?: string;
  readonly windows?: string;
}

const SAFE_APP_CATALOG: Readonly<Record<string, PlatformAppEntry>> = {
  safari: { macos: "Safari" },
  finder: { macos: "Finder" },
  "\u8bbf\u8fbe": { macos: "Finder" },
  explorer: { windows: "Explorer" },
  "file explorer": { windows: "Explorer" },
  "\u6587\u4ef6\u8d44\u6e90\u7ba1\u7406\u5668": { windows: "Explorer" },
  "\u8d44\u6e90\u7ba1\u7406\u5668": { windows: "Explorer" },
  chrome: { macos: "Google Chrome", windows: "Google Chrome" },
  "google chrome": { macos: "Google Chrome", windows: "Google Chrome" },
  "\u8c37\u6b4c\u6d4f\u89c8\u5668": {
    macos: "Google Chrome",
    windows: "Google Chrome",
  },
  edge: { macos: "Microsoft Edge", windows: "Microsoft Edge" },
  "microsoft edge": { macos: "Microsoft Edge", windows: "Microsoft Edge" },
  notes: { macos: "Notes", windows: "Notepad" },
  "\u5907\u5fd8\u5f55": { macos: "Notes", windows: "Notepad" },
  notepad: { windows: "Notepad" },
  "\u8bb0\u4e8b\u672c": { windows: "Notepad" },
  calculator: { macos: "Calculator", windows: "Calculator" },
  "\u8ba1\u7b97\u5668": { macos: "Calculator", windows: "Calculator" },
  calendar: { macos: "Calendar", windows: "Outlook" },
  "\u65e5\u5386": { macos: "Calendar", windows: "Outlook" },
  slack: { macos: "Slack", windows: "Slack" },
  spotify: { macos: "Spotify", windows: "Spotify" },
  notion: { macos: "Notion", windows: "Notion" },
  wechat: { macos: "WeChat", windows: "WeChat" },
  "\u5fae\u4fe1": { macos: "WeChat", windows: "WeChat" },
  lark: { macos: "Lark", windows: "Lark" },
  feishu: { macos: "Feishu", windows: "Feishu" },
  "\u98de\u4e66": { macos: "Lark", windows: "Lark" },
  freeform: { macos: "Freeform" },
  "\u65e0\u8fb9\u8bb0": { macos: "Freeform" },
  paint: { windows: "Paint" },
  "\u753b\u56fe": { windows: "Paint" },
  "\u753b\u677f": { macos: "Freeform", windows: "Paint" },
  browser: { macos: "Google Chrome", windows: "Google Chrome" },
  "\u6d4f\u89c8\u5668": { macos: "Google Chrome", windows: "Google Chrome" },
  vscode: { macos: "Visual Studio Code", windows: "Visual Studio Code" },
  "vs code": { macos: "Visual Studio Code", windows: "Visual Studio Code" },
  "visual studio code": {
    macos: "Visual Studio Code",
    windows: "Visual Studio Code",
  },
  mail: { macos: "Mail", windows: "Outlook" },
  "\u90ae\u4ef6": { macos: "Mail", windows: "Outlook" },
  music: { macos: "Music" },
  messages: { macos: "Messages" },
  terminal: { macos: "Terminal", windows: "Windows Terminal" },
  "windows terminal": { windows: "Windows Terminal" },
  "\u7ec8\u7aef": { macos: "Terminal", windows: "Windows Terminal" },
};

const SAFE_SITE_CATALOG: Readonly<Record<string, string>> = {
  github: "https://github.com",
  google: "https://www.google.com",
  youtube: "https://www.youtube.com",
  gmail: "https://mail.google.com",
  wikipedia: "https://www.wikipedia.org",
  linear: "https://linear.app",
  figma: "https://www.figma.com",
  bilibili: "https://www.bilibili.com",
  "b\u7ad9": "https://www.bilibili.com",
  baidu: "https://www.baidu.com",
  "\u767e\u5ea6": "https://www.baidu.com",
  zhihu: "https://www.zhihu.com",
  "\u77e5\u4e4e": "https://www.zhihu.com",
  arxiv: "https://arxiv.org",
};

function stripLeadingFillers(text: string): string {
  let current = text.trim();
  for (let i = 0; i < 8; i += 1) {
    const next = current.replace(LEADING_FILLER_RE, "").trim();
    if (next === current) break;
    current = next;
  }
  return /https?:\/\//iu.test(current)
    ? current.trim()
    : current.replace(STRIP_EDGE_PUNCT_RE, "").trim();
}

export function isDestructiveOrIrreversibleUtterance(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return false;
  return (
    DESTRUCTIVE_EN_RE.test(normalized) || DESTRUCTIVE_ZH_RE.test(normalized)
  );
}

export function isNoiseOrIncompletePartial(
  text: string,
  minPartialChars = 2,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const cleaned = stripLeadingFillers(trimmed);
  if (!cleaned) return true;
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= 18 && !/[A-Za-z0-9\u4e00-\u9fff]/u.test(cleaned)) {
    return true;
  }
  if (INCOMPLETE_LEADIN_RE.test(cleaned)) return true;
  const compactLen = cleaned.replace(/\s+/g, "").length;
  if (compactLen < Math.max(1, minPartialChars)) {
    return true;
  }
  return false;
}

export function isSafeSpeculativeUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return false;
    }
    return parsed.hostname.length > 0 && parsed.hostname.includes(".");
  } catch {
    return false;
  }
}

export function isSpeculativeVerbAllowed(verb: string): boolean {
  const normalized = verb.trim().toLowerCase();
  if (!normalized) return false;
  if (SPECULATIVE_DEFERRED_VERBS.has(normalized)) return false;
  return SPECULATIVE_SAFE_VERBS.has(normalized);
}

export function filterSpeculativeActions(
  actions: readonly SpeculativeAction[],
): FilteredSpeculativeActions {
  const allowed: SpeculativeAction[] = [];
  const deferred: SpeculativeAction[] = [];
  for (const action of actions) {
    const verb = action.verb.trim().toLowerCase();
    if (!isSpeculativeVerbAllowed(verb)) {
      deferred.push(action);
      continue;
    }
    if (verb === "open_url") {
      const url = action.target ?? action.args?.[0] ?? "";
      if (!isSafeSpeculativeUrl(url)) {
        deferred.push(action);
        continue;
      }
    }
    if (verb === "open_app") {
      const appName = (action.target ?? action.args?.[0] ?? "").trim();
      if (!appName || isProtectedInstantAppTarget(appName)) {
        deferred.push(action);
        continue;
      }
    }
    allowed.push({ ...action, verb });
  }
  return { allowed, deferred };
}

function normalizeExplicitUrl(rawTarget: string): string | undefined {
  const trimmed = rawTarget.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z]{2,})+(?:\/[^\s]*)?$/i.test(
          trimmed,
        )
      ? `https://${trimmed}`
      : undefined;
  if (!candidate) return undefined;
  if (!isSafeSpeculativeUrl(candidate)) return undefined;
  return normalizedHttpUrl(candidate);
}

export function matchSpeculativeTier0(
  text: string,
  platform: SpeculativePlatform,
): Tier0MatchResult | undefined {
  const trimmed = text.trim();
  if (!trimmed || isDestructiveOrIrreversibleUtterance(trimmed)) {
    return undefined;
  }
  const normalized = stripLeadingFillers(trimmed);
  if (!normalized) return undefined;

  if (STANDALONE_OVERLAY_CLEAR_RE.test(normalized)) {
    return {
      key: "clear:overlay",
      kind: "overlay_clear",
      action: { verb: "clear" },
    };
  }

  const openMatch =
    OPEN_INTENT_EN_RE.exec(normalized) ?? OPEN_INTENT_ZH_RE.exec(normalized);
  if (!openMatch?.[1]) {
    return undefined;
  }

  const rawTarget =
    normalizeExplicitUrl(openMatch[1]) ??
    openMatch[1].replace(STRIP_EDGE_PUNCT_RE, "").trim();
  if (!rawTarget) return undefined;
  // Reject compound multi-step phrases so Tier-0 only fires for unambiguous standalone opens.
  if (
    !normalizeExplicitUrl(rawTarget) &&
    /\b(?:and|then|or|to\s+delete|to\s+send)\b|(?:\u7136\u540e|\u5e76\u4e14|\u518d|\u63a5\u7740)/iu.test(
      rawTarget,
    )
  ) {
    return undefined;
  }

  const lowerTarget = rawTarget.replace(/\s+/gu, " ").toLowerCase();
  if (isProtectedInstantAppTarget(rawTarget)) {
    return undefined;
  }

  const appEntry = Object.hasOwn(SAFE_APP_CATALOG, lowerTarget)
    ? SAFE_APP_CATALOG[lowerTarget]
    : undefined;
  if (appEntry) {
    const resolvedApp = appEntry[platform];
    if (!resolvedApp || isProtectedInstantAppTarget(resolvedApp)) {
      return undefined;
    }
    return {
      key: `open_app:${platform}:${resolvedApp.toLowerCase()}`,
      kind: "open_app",
      action: {
        verb: "open_app",
        target: resolvedApp,
        args: [resolvedApp],
      },
    };
  }

  const catalogSite = Object.hasOwn(SAFE_SITE_CATALOG, lowerTarget)
    ? SAFE_SITE_CATALOG[lowerTarget]
    : undefined;
  if (catalogSite) {
    return {
      key: `open_url:${openUrlKey(catalogSite)}`,
      kind: "open_url",
      action: {
        verb: "open_url",
        target: catalogSite,
        args: [catalogSite],
      },
    };
  }

  const explicitUrl = normalizeExplicitUrl(rawTarget);
  if (explicitUrl) {
    return {
      key: `open_url:${openUrlKey(explicitUrl)}`,
      kind: "open_url",
      action: {
        verb: "open_url",
        target: explicitUrl,
        args: [explicitUrl],
      },
    };
  }

  return undefined;
}

function buildActionDedupKey(action: SpeculativeAction): string {
  const verb = action.verb.trim().toLowerCase();
  if (verb === "open_url")
    return "open_url:" + openUrlKey(action.target ?? action.args?.[0] ?? "");
  const target = (action.target ?? "").trim().toLowerCase();
  const args = (action.args ?? []).map((a) => a.trim().toLowerCase()).join("|");
  return `${verb}:${target}:${args}`;
}

export class SpeculativePartialController {
  readonly #platform: SpeculativePlatform;
  readonly #enabled: boolean;
  readonly #minPartialChars: number;
  readonly #maxPerUtterance: number | undefined;
  readonly #runSpeculativeProbe:
    | ((
        partialText: string,
        signal: AbortSignal,
      ) => Promise<readonly SpeculativeAction[]>)
    | undefined;
  readonly #dispatchAction: (
    action: SpeculativeAction,
    source: "tier0" | "probe",
  ) => Promise<void> | void;
  readonly #onDeferredActions:
    | ((deferred: readonly SpeculativeAction[], partialText: string) => void)
    | undefined;

  #softPaused = false;
  #inFlight = false;
  #flushingPaused = false;
  #pendingPartial: string | undefined;
  #activeAbort: AbortController | undefined;
  #utteranceGeneration = 0;
  #dispatchedInUtterance = 0;
  readonly #executedKeys = new Set<string>();
  #pausedDispatches: PausedDispatchItem[] = [];
  readonly #conversationHistory: string[] = [];
  readonly #idleWaiters = new Set<() => void>();

  constructor(options: SpeculativePartialControllerOptions) {
    this.#platform = options.platform ?? "macos";
    this.#enabled = options.enabled ?? true;
    this.#minPartialChars = Math.max(
      1,
      options.minChars ?? options.minPartialChars ?? 2,
    );
    this.#maxPerUtterance =
      options.maxPerUtterance !== undefined &&
      Number.isFinite(options.maxPerUtterance)
        ? Math.max(0, Math.floor(options.maxPerUtterance))
        : undefined;
    this.#runSpeculativeProbe = options.runSpeculativeProbe;
    this.#dispatchAction = options.dispatchAction;
    this.#onDeferredActions = options.onDeferredActions;
  }

  get platform(): SpeculativePlatform {
    return this.#platform;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get minChars(): number {
    return this.#minPartialChars;
  }

  get maxPerUtterance(): number | undefined {
    return this.#maxPerUtterance;
  }

  get isSoftPaused(): boolean {
    return this.#softPaused;
  }

  get isProbeInFlight(): boolean {
    return this.#inFlight;
  }

  get pendingPartial(): string | undefined {
    return this.#pendingPartial;
  }

  get executedActionKeys(): readonly string[] {
    return [...this.#executedKeys];
  }

  get pausedActionCount(): number {
    return this.#pausedDispatches.length;
  }

  get conversationHistory(): readonly string[] {
    return [...this.#conversationHistory];
  }

  /**
   * Pauses or resumes pending action dispatch during human barge-in without
   * clearing conversation history.
   */
  setSoftPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (this.#softPaused === next) return;
    this.#softPaused = next;
    if (!next && this.#pausedDispatches.length > 0) {
      void this.#flushPausedDispatches();
    }
  }

  beginUtterance(): void {
    this.#utteranceGeneration += 1;
    this.#dispatchedInUtterance = 0;
    this.#activeAbort?.abort();
    this.#activeAbort = undefined;
    this.#pendingPartial = undefined;
    this.#pausedDispatches = [];
    this.#executedKeys.clear();
  }

  async onPartial(text: string): Promise<SpeculativePartialOutcome> {
    if (!this.#enabled) {
      return { status: "disabled" };
    }
    if (
      this.#maxPerUtterance !== undefined &&
      this.#dispatchedInUtterance >= this.#maxPerUtterance
    ) {
      return { status: "limit_reached" };
    }
    const trimmed = text.trim();
    if (isNoiseOrIncompletePartial(trimmed, this.#minPartialChars)) {
      return { status: "filtered_noise" };
    }
    if (isDestructiveOrIrreversibleUtterance(trimmed)) {
      this.#pendingPartial = undefined;
      return { status: "blocked_destructive" };
    }

    const generation = this.#utteranceGeneration;

    const tier0 = matchSpeculativeTier0(trimmed, this.#platform);
    if (tier0) {
      if (this.#executedKeys.has(tier0.key)) {
        return { status: "deduplicated", action: tier0.action };
      }
      this.#executedKeys.add(tier0.key);
      if (this.#softPaused) {
        this.#pausedDispatches.push({
          action: tier0.action,
          source: "tier0",
          generation,
        });
        return { status: "paused", action: tier0.action };
      }
      this.#dispatchedInUtterance += 1;
      await this.#dispatchAction(tier0.action, "tier0");
      return { status: "executed_tier0", action: tier0.action };
    }

    if (!this.#runSpeculativeProbe) {
      return { status: "no_probe" };
    }

    if (this.#inFlight) {
      // Coalesce: keep only the newest partial transcript for the post-probe pass.
      this.#pendingPartial = trimmed;
      return { status: "queued_pending" };
    }

    return this.#runProbeLoop(trimmed, generation);
  }

  onFinalSpeech(finalText: string): void {
    const trimmed = finalText.trim();
    if (trimmed) {
      this.#conversationHistory.push(trimmed);
    }
    this.beginUtterance();
  }

  cancel(): void {
    this.beginUtterance();
  }

  async waitForIdle(): Promise<void> {
    if (!this.#inFlight && !this.#flushingPaused) return;
    await new Promise<void>((resolve) => {
      this.#idleWaiters.add(resolve);
    });
  }

  async #runProbeLoop(
    initialPartial: string,
    generation: number,
  ): Promise<SpeculativePartialOutcome> {
    const runProbe = this.#runSpeculativeProbe;
    if (!runProbe) {
      return { status: "no_probe" };
    }

    let current: string | undefined = initialPartial;
    let lastAllowed: readonly SpeculativeAction[] = [];
    let lastDeferred: readonly SpeculativeAction[] = [];
    this.#inFlight = true;

    try {
      while (current !== undefined) {
        if (generation !== this.#utteranceGeneration) {
          return { status: "superseded" };
        }
        const ac = new AbortController();
        this.#activeAbort = ac;

        let rawActions: readonly SpeculativeAction[];
        try {
          rawActions = await runProbe(current, ac.signal);
        } catch {
          if (ac.signal.aborted || generation !== this.#utteranceGeneration) {
            return { status: "superseded" };
          }
          rawActions = [];
        } finally {
          if (this.#activeAbort === ac) {
            this.#activeAbort = undefined;
          }
        }

        if (ac.signal.aborted || generation !== this.#utteranceGeneration) {
          return { status: "superseded" };
        }

        const { allowed, deferred } = filterSpeculativeActions(rawActions);
        lastAllowed = allowed;
        lastDeferred = deferred;
        if (deferred.length > 0) {
          this.#onDeferredActions?.(deferred, current);
        }

        for (const action of allowed) {
          if (generation !== this.#utteranceGeneration) {
            return { status: "superseded" };
          }
          if (action.verb === "noop") continue;
          if (
            this.#maxPerUtterance !== undefined &&
            this.#dispatchedInUtterance >= this.#maxPerUtterance
          ) {
            break;
          }
          const key = buildActionDedupKey(action);
          if (this.#executedKeys.has(key)) continue;
          this.#executedKeys.add(key);

          if (this.#softPaused) {
            this.#pausedDispatches.push({
              action,
              source: "probe",
              generation,
            });
          } else {
            this.#dispatchedInUtterance += 1;
            await this.#dispatchAction(action, "probe");
          }
        }

        if (generation !== this.#utteranceGeneration) {
          return { status: "superseded" };
        }

        const nextPending = this.#pendingPartial;
        this.#pendingPartial = undefined;
        if (
          nextPending &&
          !isNoiseOrIncompletePartial(nextPending, this.#minPartialChars) &&
          !isDestructiveOrIrreversibleUtterance(nextPending)
        ) {
          current = nextPending;
        } else {
          current = undefined;
        }
      }

      return {
        status: "probed",
        allowedActions: lastAllowed,
        deferredActions: lastDeferred,
      };
    } finally {
      this.#inFlight = false;
      this.#notifyIdleIfReady();
    }
  }

  async #flushPausedDispatches(): Promise<void> {
    if (this.#flushingPaused) return;
    this.#flushingPaused = true;
    try {
      while (!this.#softPaused && this.#pausedDispatches.length > 0) {
        const next = this.#pausedDispatches.shift();
        if (!next) break;
        if (next.generation !== this.#utteranceGeneration) continue;
        if (
          this.#maxPerUtterance !== undefined &&
          this.#dispatchedInUtterance >= this.#maxPerUtterance
        ) {
          this.#pausedDispatches = [];
          break;
        }
        this.#dispatchedInUtterance += 1;
        await this.#dispatchAction(next.action, next.source);
      }
    } finally {
      this.#flushingPaused = false;
      this.#notifyIdleIfReady();
    }
  }

  #notifyIdleIfReady(): void {
    if (
      !this.#inFlight &&
      !this.#flushingPaused &&
      this.#idleWaiters.size > 0
    ) {
      for (const resolve of [...this.#idleWaiters]) {
        this.#idleWaiters.delete(resolve);
        resolve();
      }
    }
  }
}
