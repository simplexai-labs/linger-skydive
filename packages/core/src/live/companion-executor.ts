/**
 * Companion executor (spec §12 & §15).
 *
 * Maps live grammar commands (`LiveCommand`) to companion wire messages:
 * - GUI verbs -> `computer.commands` with per-task actuator lease (`lease_epoch`),
 *   pixel-to-companion coordinate projection, AX element center snapping,
 *   target-swap pre-down guard, single retry on `stale_lease_epoch` / `stale_context`,
 *   and bounded 1500 ms non-blocking receipt waiting.
 * - Overlay verbs -> `ink.draw`, `ink.clear`, and `computer.label.updated`.
 * - Reply verb -> `say` + host TTS callback.
 * - Privacy -> blocks `type` while `secure_input` is active without pausing other operations.
 */

import { DemandAxCoordinator } from "./demand-ax.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  activeImageHeight,
  activeImageWidth,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import { buildAxCandidateTable } from "../engine/ax-candidate-selector.js";
import type { ParsedCommand } from "../parser/line-parser.js";
import { sanitizeAxElements } from "../protocol/codec.js";
import {
  DesktopActuatorLeaseManager,
  type ActuatorLeaseReleaseReason,
  type DesktopActuatorLease,
} from "../protocol/contracts.js";
import {
  createNoopLogger,
  isProtectedBundleId,
  isSecureTextRole,
  type AxElementEntry,
  type AxElementsData,
  type AxUnchangedData,
  type AxVerifiedData,
  type ComputerCommandItem,
  type ComputerCommandResultsData,
  type ComputerCommandTargetPoint,
  type ComputerCommandsData,
  type ComputerInputNackData,
  type ConfirmRequestData,
  type ConfirmResponseData,
  type DisplayInfo,
  type InkDrawData,
  type MediaFrameMetaData,
  type SkydiveBuddyState,
  type SkydiveLogger,
  type SkydiveMode,
  type SkydiveTileBudgetTier,
} from "../protocol/types.js";
import {
  SafetyGate,
  type SafetyContext,
  type SafetyVerdict,
} from "../safety/safety-gate.js";
import type { SkydiveCompanionTransport } from "../transport/companion-transport.js";
import {
  exactControl,
  exactControlLabel,
  permitsControl,
  selectedControl,
  controlEvidence,
  isControlText,
} from "./exact-control.js";
import {
  LIVE_SET_KEYS_DEFAULT_PULSE_MS,
  LIVE_SET_KEYS_DEFAULT_TTL_MS,
  LIVE_SET_KEYS_MAX_PULSE_MS,
  LIVE_SET_KEYS_MAX_TTL_MS,
  LIVE_SET_KEYS_MIN_PULSE_MS,
  LIVE_SET_KEYS_MIN_TTL_MS,
  movementPair,
  normalizeSafeControlKey,
  parseLiveCommand,
} from "./grammar.js";
import {
  explicitScrollDirection,
  planExplicitScroll,
  sameScrollSurface,
} from "./explicit-scroll.js";
import type { LiveMetrics } from "./metrics.js";
import { LIVE_PARAMS } from "./params.js";
import type {
  LiveActionResult,
  LiveClock,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  ObservationEvent,
} from "./types.js";

/**
 * Common Chinese/English macOS application aliases -> macOS `.app` bundle names.
 */
export const MAC_APP_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  微信: "WeChat",
  wechat: "WeChat",
  浏览器: "Google Chrome",
  谷歌浏览器: "Google Chrome",
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  safari: "Safari",
  safari浏览器: "Safari",
  访达: "Finder",
  finder: "Finder",
  终端: "Terminal",
  terminal: "Terminal",
  备忘录: "Notes",
  notes: "Notes",
  系统设置: "System Settings",
  设置: "System Settings",
  settings: "System Settings",
  "system settings": "System Settings",
  "system preferences": "System Settings",
  计算器: "Calculator",
  calculator: "Calculator",
  日历: "Calendar",
  calendar: "Calendar",
  邮件: "Mail",
  mail: "Mail",
  音乐: "Music",
  网易云音乐: "NeteaseMusic",
  飞书: "Lark",
  lark: "Lark",
  feishu: "Lark",
  钉钉: "DingTalk",
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code",
  code: "Visual Studio Code",
  预览: "Preview",
  preview: "Preview",
  活动监视器: "Activity Monitor",
  信息: "Messages",
  messages: "Messages",
  wps: "wpsoffice",
  "wps office": "wpsoffice",
  wpsoffice: "wpsoffice",
  powerpoint: "wpsoffice",
  ppt: "wpsoffice",
  无边记: "Freeform",
  freeform: "Freeform",
  画板: "Freeform",
  白板: "Freeform",
});

const PROTECTED_MAC_OPEN_NAMES = new Set([
  "keychain",
  "keychain access",
  "钥匙串",
  "钥匙串访问",
  "passwords",
  "密码",
  "system settings",
  "system preferences",
  "settings",
  "系统设置",
  "系统偏好设置",
  "设置",
  "1password",
  "1password 7",
  "bitwarden",
  "keepass",
  "keepassxc",
  "lastpass",
  "dashlane",
]);

export const WINDOWS_APP_ALIASES: Readonly<Record<string, string>> =
  Object.freeze({
    calc: "Calculator",
    calculator: "Calculator",
    计算器: "Calculator",
    notepad: "Notepad",
    记事本: "Notepad",
    备忘录: "Notepad",
    notes: "Notepad",
    mspaint: "Paint",
    paint: "Paint",
    "ms paint": "Paint",
    画图: "Paint",
    画板: "Paint",
    白板: "Paint",
    explorer: "Explorer",
    "file explorer": "Explorer",
    "windows explorer": "Explorer",
    文件资源管理器: "Explorer",
    资源管理器: "Explorer",
    访达: "Explorer",
    finder: "Explorer",
    chrome: "Google Chrome",
    "google chrome": "Google Chrome",
    谷歌浏览器: "Google Chrome",
    浏览器: "Google Chrome",
    browser: "Google Chrome",
    msedge: "Microsoft Edge",
    edge: "Microsoft Edge",
    "microsoft edge": "Microsoft Edge",
    code: "Visual Studio Code",
    vscode: "Visual Studio Code",
    "vs code": "Visual Studio Code",
    "visual studio code": "Visual Studio Code",
    wt: "Windows Terminal",
    "windows terminal": "Windows Terminal",
    终端: "Windows Terminal",
    terminal: "Windows Terminal",
    微信: "WeChat",
    wechat: "WeChat",
    飞书: "Lark",
    lark: "Lark",
    feishu: "Feishu",
    钉钉: "DingTalk",
    dingtalk: "DingTalk",
    slack: "Slack",
    spotify: "Spotify",
    notion: "Notion",
    outlook: "Outlook",
    olk: "Outlook",
    mail: "Outlook",
    邮件: "Outlook",
    calendar: "Outlook",
    日历: "Outlook",
    settings: "Settings",
    "windows settings": "Settings",
    "system settings": "Settings",
    "system preferences": "Settings",
    系统设置: "Settings",
    系统偏好设置: "Settings",
    设置: "Settings",
    control: "Control Panel",
    "control panel": "Control Panel",
    控制面板: "Control Panel",
  });

export function resolveWindowsAppName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return trimmed;
  const collapsed = trimmed.replace(/\s+/gu, " ");
  const lower = collapsed.toLowerCase();
  const direct = WINDOWS_APP_ALIASES[collapsed] ?? WINDOWS_APP_ALIASES[lower];
  if (direct) return direct;
  const noSuffix = collapsed.replace(/\.(?:exe|app)$/i, "").trim();
  const lowerNoSuffix = noSuffix.toLowerCase();
  const mapped =
    WINDOWS_APP_ALIASES[noSuffix] ?? WINDOWS_APP_ALIASES[lowerNoSuffix];
  if (mapped) return mapped;
  if (
    /\.(?:exe|app)$/i.test(collapsed) &&
    !/[/\\:]/.test(collapsed) &&
    noSuffix.length > 0
  ) {
    return noSuffix;
  }
  return trimmed;
}

export function resolveMacAppName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return trimmed;
  const direct =
    MAC_APP_ALIASES[trimmed] ?? MAC_APP_ALIASES[trimmed.toLowerCase()];
  if (direct) return direct;
  const noSuffix = trimmed.replace(/\.app$/i, "").trim();
  const mapped =
    MAC_APP_ALIASES[noSuffix] ?? MAC_APP_ALIASES[noSuffix.toLowerCase()];
  return mapped ?? trimmed;
}

// URL parsers can silently repair missing slashes, whitespace and backslashes.
// An open_url command must already identify a web destination on the wire.
function isExplicitWebUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const url = value.trim();
  if (!/^https?:\/\/[^/?#]/i.test(url) || /[\s\p{Cc}\\]/u.test(url))
    return false;
  try {
    return Boolean(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isProtectedMacOpenTarget(rawName: string): boolean {
  const lower = rawName
    .trim()
    .toLowerCase()
    .replace(/\.app$/i, "");
  if (PROTECTED_MAC_OPEN_NAMES.has(lower)) return true;
  if (isProtectedBundleId(rawName.trim())) return true;
  return false;
}

function execFileAsync(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ readonly ok: boolean; readonly stderr: string }> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ ok: false, stderr: "aborted" });
      return;
    }
    const child = execFile(
      file,
      [...args],
      { timeout: timeoutMs },
      (err, _stdout, stderr) => {
        signal.removeEventListener("abort", onAbort);
        resolve({
          ok: err === null,
          stderr: typeof stderr === "string" ? stderr.trim() : "",
        });
      },
    );
    const onAbort = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      resolve({ ok: false, stderr: "aborted" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const DEFAULT_TASK_LEASE_TTL_MS = 60_000;
const DEFAULT_CONFIRM_COUNTDOWN_S = 15;
const AX_GOAL_ASCII_STOPWORDS = new Set([
  "click",
  "double",
  "right",
  "tap",
  "press",
  "hit",
  "select",
  "choose",
  "open",
  "close",
  "toggle",
  "check",
  "uncheck",
  "focus",
  "locate",
  "the",
  "this",
  "that",
  "on",
  "in",
  "at",
  "to",
  "for",
  "and",
  "or",
  "button",
  "icon",
  "tab",
  "link",
  "menu",
  "item",
  "bar",
  "folder",
  "bookmark",
  "bookmarks",
  "please",
  "now",
  "here",
  "there",
  "inside",
  "target",
  "request",
  "objective",
]);

function extractGoalAsciiTargetTokens(goal: string): readonly string[] {
  const lower = goal.toLowerCase();
  const out: string[] = [];
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]{1,31}/g)) {
    const tok = m[0];
    if (!AX_GOAL_ASCII_STOPWORDS.has(tok) && !/^\d+$/.test(tok)) {
      out.push(tok);
    }
  }
  return out;
}

function extractGoalCjkTargetTokens(goal: string): readonly string[] {
  const cleaned = goal
    .replace(
      /(?:请|帮我|给我|把|一下|点开|点击|双击|右键|打开|选中|按一下|点一下|那个|这个|里的|里面|里面的|收藏夹|书签|按钮|图标|菜单|栏|内了|了吧|吧|的|了)/g,
      " ",
    )
    .trim();
  const out: string[] = [];
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,12}/g)) {
    const phrase = m[0];
    if (phrase.length <= 4) {
      out.push(phrase);
    } else {
      for (let i = 0; i <= phrase.length - 2; i += 2) {
        out.push(phrase.slice(i, i + 2));
      }
    }
  }
  return out;
}

const DEFAULT_OVERLAY_TTL_MS = 4_000;
const DEFAULT_STALE_CONTEXT_META_WAIT_MS = 650;
const DEFAULT_POST_OPEN_META_WAIT_MS = 350;
const DEFAULT_POST_OPEN_AX_ALIGN_WAIT_MS = 40;
const HOLD_KEY_MIN_MS = 50;
const HOLD_KEY_MAX_MS = 10_000;
const HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS = 400;
const MAX_AX_HISTORY_FRAMES = 32;
const MAX_INK_POINTS = 256;
const MAX_DRAG_WAYPOINTS = 256;
const DEFAULT_SHAPE_SEGMENTS = 40;

const PALETTE_HEX: Readonly<Record<string, string>> = Object.freeze({
  coral: "#ff6b6b",
  rose: "#f43f5e",
  amber: "#f59e0b",
  gold: "#eab308",
  sky: "#38bdf8",
  mint: "#34d399",
  violet: "#a78bfa",
  white: "#ffffff",
  ink: "#1e293b",
});

const CONTAINER_AX_ROLES = new Set([
  "AXApplication",
  "AXWindow",
  "AXScrollArea",
  "AXWebArea",
  "AXGroup",
  "AXSplitGroup",
  "AXLayoutArea",
  "AXList",
  "AXTable",
  "AXOutline",
  "AXToolbar",
]);

// An element hit identifies the control, but only some controls have
// interchangeable click positions. Keep the AX binding for pre-down checks.
const POSITIONAL_AX_ROLES = new Set([
  "AXSlider",
  "AXIncrementor",
  "AXTextField",
  "AXSearchField",
  "AXTextArea",
  "AXComboBox",
  "AXCell",
  "AXRow",
]);

const CLICKABLE_AX_ROLES = new Set([
  "AXButton",
  "AXLink",
  "AXMenuItem",
  "AXMenuButton",
  "AXMenuBarItem",
  "AXPopUpButton",
  "AXComboBox",
  "AXCheckBox",
  "AXRadioButton",
  "AXTab",
  "AXDisclosureTriangle",
  "AXTextField",
  "AXSearchField",
  "AXTextArea",
  "AXRow",
  "AXCell",
  "AXIncrementor",
  "AXSlider",
]);

const PRESSABLE_AX_ACTIONS = new Set([
  "AXPress",
  "AXConfirm",
  "AXOpen",
  "AXPick",
  "AXShowMenu",
  "AXSelect",
]);

export interface CompanionExecutorTransport {
  readonly isClientConnected: boolean;
  sendJson<TData extends object>(
    type: string,
    data: TData,
    id?: string,
  ): boolean;
}

export interface CompanionExecutorOptions {
  readonly onDemandAx?: () => boolean;
  readonly onAxObservation?: (
    event: Extract<ObservationEvent, `ax${string}`>,
  ) => void;
  /** Ephemeral evidence for progress replies. Never added to the action ledger. */
  readonly onVoiceReceipt?: (
    command: LiveCommand,
    outcome: "ok" | "failed" | "unknown",
    button?: string,
  ) => void;
  readonly transport: SkydiveCompanionTransport | CompanionExecutorTransport;
  readonly targetOs?: "macos" | "windows";
  readonly getMode?: () => SkydiveMode;
  readonly getSessionId?: () => string;
  readonly getActiveTurnId?: () => string;
  /** Coordinate space emitted by the planner (`"pixels"` or `"norm1000"`). Defaults to `"pixels"`. */
  readonly getCoordinateSpace?: () => ResolvedCoordinateSpace;
  readonly safetyGate?: SafetyGate;
  readonly confirmCountdownSeconds?: number;
  readonly supportsCompanionConfirm?: () => boolean;
  readonly onConfirmRequested?: (request: ConfirmRequestData) => void;
  readonly onConfirmResolved?: (response: ConfirmResponseData) => void;
  readonly onExternalConfirmRequest?: (
    request: ConfirmRequestData,
    signal: AbortSignal,
  ) => Promise<boolean> | undefined;
  readonly leaseManager?: DesktopActuatorLeaseManager;
  readonly leaseTtlMs?: number;
  readonly preemptLease?: boolean;
  readonly shouldSendSessionLease?: () => boolean;
  readonly receiptTimeoutMs?: number;
  readonly staleContextFreshMetaTimeoutMs?: number;
  readonly postOpenFreshMetaTimeoutMs?: number;
  readonly isSecureInputActive?: () => boolean;
  readonly isScreenCaptureAvailable?: () => boolean;
  /**
   * When true on macOS, executes `open_app` / `open_url` directly on the Host
   * via `open -a` + AppleScript activation, bypassing companion speech-hold /
   * ownsKeyboard / Accessibility gates while still enforcing protected-app
   * checks, updating the status label, and waiting for a fresh post-open frame.
   */
  readonly enableHostDirectOpen?: boolean;
  readonly onRequestWakeCapture?: (reason: string) => void;
  /**
   * Optional async pre-dispatch barrier invoked immediately before any
   * physical desktop input (`drive` mode) is written to the companion. Used in
   * thin-host mode to acquire/confirm the external foreground lease when
   * background CUA/Browser-Use tasks are active.
   */
  readonly onBeforePhysicalInput?: (info: {
    readonly cmdId: string;
    readonly summary: string;
    readonly mode: SkydiveMode;
    readonly signal: AbortSignal;
  }) =>
    | Promise<{ readonly allowed: boolean; readonly reason?: string } | void>
    | { readonly allowed: boolean; readonly reason?: string }
    | void;
  readonly onBeforeDispatch?: (cmdId: string, summary: string) => void;
  readonly onAbortDispatch?: (cmdId: string) => void;
  readonly onSay?: (text: string) => void | Promise<void>;
  readonly onCaption?: (text: string, ttlMs?: number) => void;
  readonly onStatusLabel?: (
    state: SkydiveBuddyState,
    label: string,
    frameSeq?: number,
    axTableId?: string,
  ) => void;
  readonly metrics?: Pick<
    LiveMetrics,
    "recordCommandDispatched" | "recordLeaseAcquired"
  >;
  readonly logger?: SkydiveLogger;
  readonly clock?: LiveClock;
  readonly randomId?: () => string;
}

interface PendingReceiptOutcome {
  readonly receipt: ComputerCommandResultsData;
  readonly settledByCompanion: boolean;
}

interface PendingReceiptWaiter {
  readonly resolve: (outcome: PendingReceiptOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface FreshMetaWaiter {
  readonly prevSeq: number;
  readonly prevGen: number;
  readonly prevMono: number | undefined;
  readonly requiredDisplayId?: number;
  readonly resolve: (fresh: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface SecondaryPeekWaiter {
  readonly requestId: string;
  readonly displayId: number;
  readonly resolve: (meta: MediaFrameMetaData | undefined) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface FreshAxWaiter {
  readonly expectedBundleId: string;
  readonly resolve: (aligned: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface PendingConfirmWaiter {
  readonly confirmId: string;
  readonly cmdId: string;
  readonly checkId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly actionId: string;
  readonly expectedFrameGen: number;
  readonly expectedBundleId: string | undefined;
  readonly expiresAtMs: number;
  readonly resolve: (outcome: {
    readonly approved: boolean;
    readonly reason?: string;
  }) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface ApprovedGuardianGrant {
  readonly cmdId: string;
  readonly checkId: string;
  readonly frameSeq: number;
  readonly frameGen: number;
  readonly inputCapturePid: number | undefined;
  readonly targetBundleId: string | undefined;
  readonly command: ComputerCommandItem;
}

interface ProjectedPoint {
  readonly gx: number;
  readonly gy: number;
  readonly frameX: number;
  readonly frameY: number;
  readonly displayId?: number;
}

interface BuiltGuiCommands {
  readonly observedButton?: string;
  readonly cmds: readonly ComputerCommandItem[];
  readonly compoundCenter?: ComputerCommandTargetPoint;
  readonly landing?: [number, number];
  readonly holdsInput: boolean;
  readonly releasesMouse: boolean;
  readonly preDownTarget?: { readonly gx: number; readonly gy: number };
}

function frameIndex(
  point: number,
  origin: number,
  extent: number,
  pixels: number,
): number {
  return Math.max(
    0,
    Math.min(pixels - 1, Math.round(((point - origin) / extent) * pixels)),
  );
}

// Match Rust f64::round in the Windows helper, including negative origins.
function windowsPixel(n: number): number {
  return n < 0 ? -Math.round(-n) : Math.round(n);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function resolveHexColor(raw: unknown): string {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(lower)) return lower;
    const mapped = PALETTE_HEX[lower];
    if (mapped) return mapped;
  }
  return PALETTE_HEX.coral ?? "#ff6b6b";
}

function resolvePenTool(widthArg: unknown): string {
  if (typeof widthArg !== "number" || !Number.isFinite(widthArg)) return "pen";
  const w = Math.round(widthArg);
  if (w <= 2) return "pen";
  if (w === 3) return "pen2";
  if (w === 4) return "pen3";
  if (w === 5) return "pen4";
  if (w === 6) return "pen5";
  if (w === 7) return "pen6";
  return "pen7";
}

function isClickableAxControl(el: AxElementEntry): boolean {
  if (el.enabled === false) return false;
  if (isSecureTextRole(el.role)) return false;
  const [x, y, w, h] = el.bounds;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    return false;
  }
  const hasPressAction = el.actions.some((a) => PRESSABLE_AX_ACTIONS.has(a));
  if (el.is_selectable_row || el.is_focused_editable) return true;
  if (el.role === "AXStaticText") return hasPressAction;
  if (CONTAINER_AX_ROLES.has(el.role)) return false;
  return CLICKABLE_AX_ROLES.has(el.role) || hasPressAction;
}

function isAxElementTargetFailure(
  code: string | undefined,
  error: string | undefined,
): boolean {
  const candidates = [code, error].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  for (const raw of candidates) {
    const normalized = raw.trim().toLowerCase();
    if (
      normalized === "stale_target" ||
      normalized.startsWith("stale_target:") ||
      normalized === "outside_window" ||
      normalized === "unknown_element_ref" ||
      normalized === "element_not_found" ||
      normalized === "ax_action_failed"
    ) {
      return true;
    }
  }
  return false;
}

function axElementSignature(el: AxElementEntry): string {
  return `${el.role}|${el.ax_identifier ?? ""}|${el.name.trim()}`;
}

export interface CoalescedClickBaseline {
  readonly ax: AxElementsData;
  readonly targetBundleId: string;
  readonly targetPid: number;
  readonly frontmostBundleId?: string;
  readonly capturePid?: number;
  readonly displayId?: number;
}

export interface CoalescedButtonTarget {
  readonly gx: number;
  readonly gy: number;
  readonly upfrontBounds: readonly [number, number, number, number];
  readonly windowId?: number;
}

export const K2_EDITABLE_AX_ROLES: ReadonlySet<string> = new Set([
  "AXTextField",
  "AXSearchField",
  "AXTextArea",
  "AXComboBox",
]);

export interface CoalescedFormTarget {
  readonly gx: number;
  readonly gy: number;
  readonly upfrontBounds: readonly [number, number, number, number];
  readonly windowId: number;
  readonly role: string;
  readonly axIdentifier?: string;
  readonly name: string;
}

export type CoalescedFormStage =
  | "init"
  | "clicked"
  | "selected_all"
  | "typed"
  | "submitted";

function normalizeShortcutKeyString(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .toLowerCase()
    .split("+")
    .map((part) => {
      const p = part.trim();
      if (p === "command" || p === "meta" || p === "super") return "cmd";
      if (p === "control") return "ctrl";
      if (p === "option") return "opt";
      return p;
    })
    .filter(Boolean)
    .join("+");
}

export function isSelectAllCommand(cmd: LiveCommand): boolean {
  if (cmd.kind !== "gui") return false;
  if (cmd.verb === "hotkey") {
    const combo = normalizeShortcutKeyString(cmd.args.keys);
    return combo === "cmd+a" || combo === "ctrl+a";
  }
  if (cmd.verb === "press") {
    const combo = normalizeShortcutKeyString(cmd.args.key);
    return combo === "cmd+a" || combo === "ctrl+a";
  }
  return false;
}

export function isFormSubmitOrAdvanceKey(cmd: LiveCommand): boolean {
  if (cmd.kind !== "gui") return false;
  const raw =
    cmd.verb === "press"
      ? cmd.args.key
      : cmd.verb === "hotkey"
        ? cmd.args.keys
        : undefined;
  const key = normalizeShortcutKeyString(raw);
  return key === "enter" || key === "return" || key === "tab";
}

export function isPlainFormTypeCommand(cmd: LiveCommand): boolean {
  if (cmd.kind !== "gui" || cmd.verb !== "type") return false;
  const text = cmd.args.text;
  if (typeof text !== "string") return false;
  return !text.includes("\n") && !text.includes("\r");
}

/**
 * Validates deterministic 2–4 step form sequence transitions (`K2` extended):
 * `click -> [press/hotkey cmd+a|ctrl+a] -> [type] -> [press Enter|Return|Tab]`.
 */
export function classifyFormSequenceStep(
  cmd: LiveCommand,
  currentStage: CoalescedFormStage,
): CoalescedFormStage | undefined {
  if (cmd.kind !== "gui") return undefined;
  switch (currentStage) {
    case "init":
      return cmd.verb === "click" &&
        (cmd.args.button === undefined ||
          String(cmd.args.button).toLowerCase() === "left")
        ? "clicked"
        : undefined;
    case "clicked":
      if (isSelectAllCommand(cmd)) return "selected_all";
      if (isPlainFormTypeCommand(cmd)) return "typed";
      if (isFormSubmitOrAdvanceKey(cmd)) return "submitted";
      return undefined;
    case "selected_all":
      if (isPlainFormTypeCommand(cmd)) return "typed";
      return undefined;
    case "typed":
      if (isFormSubmitOrAdvanceKey(cmd)) return "submitted";
      return undefined;
    case "submitted":
      return undefined;
  }
}

function isEditableFormControl(el: AxElementEntry): boolean {
  if (el.enabled === false) return false;
  if (el.in_dialog === true) return false;
  if (el.is_default === true || el.is_cancel === true) return false;
  if (isSecureTextRole(el.role)) return false;
  return K2_EDITABLE_AX_ROLES.has(el.role) || el.is_focused_editable === true;
}

function boundsWithin2Pt(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): boolean {
  for (let k = 0; k < 4; k += 1) {
    if (Math.abs((a[k] ?? 0) - (b[k] ?? 0)) > 2) return false;
  }
  return true;
}

function hitTestAxControlsDirect(
  ax: AxElementsData,
  gx: number,
  gy: number,
  owner?: AxElementEntry,
): AxElementEntry | undefined {
  let best: { readonly el: AxElementEntry; readonly area: number } | undefined;
  for (const el of ax.elements) {
    if (!isClickableAxControl(el) || (owner && isControlText(el, owner)))
      continue;
    const [bx, by, bw, bh] = el.bounds;
    if (gx >= bx && gx < bx + bw && gy >= by && gy < by + bh) {
      const area = bw * bh;
      if (!best || area < best.area) {
        best = { el, area };
      }
    }
  }
  return best?.el;
}

function hitTestAxSnapshot(
  ax: AxElementsData,
  gx: number,
  gy: number,
  meta: MediaFrameMetaData | undefined,
): AxElementEntry | undefined {
  // First consult the canonical AX candidate table when frame_seq aligns so
  // security filtering and active-display bounds remain consistent.
  const candidateTable =
    meta && ax.frame_seq === meta.seq
      ? buildAxCandidateTable({
          userText: "",
          frameMeta: meta,
          axElements: ax,
        })
      : undefined;
  const pool: readonly AxElementEntry[] = candidateTable
    ? candidateTable.sanitizedAx.elements
    : ax.elements;

  let best: { readonly el: AxElementEntry; readonly area: number } | undefined;
  for (const el of pool) {
    if (!isClickableAxControl(el)) continue;
    const [bx, by, bw, bh] = el.bounds;
    if (gx >= bx && gx < bx + bw && gy >= by && gy < by + bh) {
      const area = bw * bh;
      if (!best || area < best.area) {
        best = { el, area };
      }
    }
  }
  return best?.el;
}

/**
 * Interpolates a 2D polyline using chord-length centripetal Catmull-Rom splines
 * (`alpha = 0.5`, Barry-Goldman pyramidal evaluation) so hand-drawn brush strokes
 * and multi-point paths are cusp-free and self-intersection-free.
 */
export function interpolateCentripetalCatmullRom(
  points: ReadonlyArray<readonly [number, number]>,
  options?: {
    readonly stepPx?: number;
    readonly alpha?: number;
    readonly maxPoints?: number;
  },
): Array<[number, number]> {
  if (points.length === 0) return [];
  if (points.length === 1) {
    const p = points[0]!;
    return [[round2(p[0]), round2(p[1])]];
  }

  const stepPx = Math.max(4, Math.min(32, options?.stepPx ?? 10));
  const alpha = options?.alpha ?? 0.5;
  const maxPoints = Math.max(
    8,
    Math.min(512, options?.maxPoints ?? MAX_DRAG_WAYPOINTS),
  );

  // Deduplicate adjacent nearly-coincident points (< 0.25px) to prevent singular knot intervals.
  const cleaned: Array<[number, number]> = [[points[0]![0], points[0]![1]]];
  for (let i = 1; i < points.length; i += 1) {
    const prev = cleaned[cleaned.length - 1]!;
    const curr = points[i]!;
    if (
      Math.hypot(curr[0] - prev[0], curr[1] - prev[1]) >= 0.25 ||
      i === points.length - 1
    ) {
      cleaned.push([curr[0], curr[1]]);
    }
  }

  if (cleaned.length < 2) {
    const p = cleaned[0]!;
    return [[round2(p[0]), round2(p[1])]];
  }

  if (cleaned.length === 2) {
    const [a, b] = [cleaned[0]!, cleaned[1]!];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(2, Math.min(32, Math.round(dist / stepPx)));
    const out: Array<[number, number]> = [];
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      out.push([
        round2(a[0] + (b[0] - a[0]) * t),
        round2(a[1] + (b[1] - a[1]) * t),
      ]);
    }
    return out;
  }

  const first = cleaned[0]!;
  const last = cleaned[cleaned.length - 1]!;
  const isClosed =
    cleaned.length >= 4 &&
    Math.hypot(first[0] - last[0], first[1] - last[1]) < 4.0;
  const m = cleaned.length;
  const rawOut: Array<[number, number]> = [
    [round2(first[0]), round2(first[1])],
  ];

  const knotInterval = (
    pa: readonly [number, number],
    pb: readonly [number, number],
  ): number => {
    const d = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
    return Math.max(1e-3, Math.pow(d, alpha));
  };

  const lerpPt = (
    pa: readonly [number, number],
    pb: readonly [number, number],
    ta: number,
    tb: number,
    t: number,
  ): [number, number] => {
    const denom = tb - ta;
    if (Math.abs(denom) < 1e-6) return [pa[0], pa[1]];
    const wA = (tb - t) / denom;
    const wB = (t - ta) / denom;
    return [pa[0] * wA + pb[0] * wB, pa[1] * wA + pb[1] * wB];
  };

  for (let i = 0; i < m - 1; i += 1) {
    const p1 = cleaned[i]!;
    const p2 = cleaned[i + 1]!;
    const p0: readonly [number, number] =
      i === 0
        ? isClosed
          ? cleaned[m - 2]!
          : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]]
        : cleaned[i - 1]!;
    const p3: readonly [number, number] =
      i === m - 2
        ? isClosed
          ? cleaned[1]!
          : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]]
        : cleaned[i + 2]!;

    const t0 = 0;
    const t1 = t0 + knotInterval(p0, p1);
    const t2 = t1 + knotInterval(p1, p2);
    const t3 = t2 + knotInterval(p2, p3);

    const segDist = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const steps = Math.max(3, Math.min(24, Math.round(segDist / stepPx)));

    for (let s = 1; s <= steps; s += 1) {
      if (s === steps) {
        rawOut.push([round2(p2[0]), round2(p2[1])]);
        continue;
      }
      const t = t1 + ((t2 - t1) * s) / steps;
      const a1 = lerpPt(p0, p1, t0, t1, t);
      const a2 = lerpPt(p1, p2, t1, t2, t);
      const a3 = lerpPt(p2, p3, t2, t3, t);
      const b1 = lerpPt(a1, a2, t0, t2, t);
      const b2 = lerpPt(a2, a3, t1, t3, t);
      const c = lerpPt(b1, b2, t1, t2, t);
      rawOut.push([round2(c[0]), round2(c[1])]);
    }
  }

  if (rawOut.length <= maxPoints) {
    return rawOut;
  }

  // Uniformly subsample while preserving exact start and end endpoints.
  const sampled: Array<[number, number]> = [];
  for (let k = 0; k < maxPoints; k += 1) {
    const idx = Math.round((k * (rawOut.length - 1)) / (maxPoints - 1));
    sampled.push(rawOut[idx]!);
  }
  return sampled;
}

function sampleCircleFramePoints(
  cx: number,
  cy: number,
  r: number,
  segmentsArg: unknown,
): Array<[number, number]> {
  const segs =
    typeof segmentsArg === "number" && Number.isFinite(segmentsArg)
      ? Math.min(64, Math.max(8, Math.round(segmentsArg)))
      : DEFAULT_SHAPE_SEGMENTS;
  const radius = Math.max(1, r);
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= segs; i += 1) {
    const theta = (2 * Math.PI * i) / segs;
    out.push([cx + radius * Math.cos(theta), cy + radius * Math.sin(theta)]);
  }
  return out;
}

function sampleEllipseFramePoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  angleDegArg: unknown,
  segments = 32,
): Array<[number, number]> {
  const a = Math.max(1, rx);
  const b = Math.max(1, ry);
  const rot =
    typeof angleDegArg === "number" && Number.isFinite(angleDegArg)
      ? (angleDegArg * Math.PI) / 180
      : 0;
  const cosR = Math.cos(rot);
  const sinR = Math.sin(rot);
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= segments; i += 1) {
    const theta = (2 * Math.PI * i) / segments;
    const lx = a * Math.cos(theta);
    const ly = b * Math.sin(theta);
    out.push([cx + lx * cosR - ly * sinR, cy + lx * sinR + ly * cosR]);
  }
  return out;
}

export class CompanionExecutor implements LiveExecutor {
  readonly #transport: CompanionExecutorTransport;
  readonly #targetOs: "macos" | "windows";
  readonly #getMode: () => SkydiveMode;
  readonly #getSessionId: () => string;
  readonly #getActiveTurnId: () => string;
  readonly #getCoordinateSpace: () => ResolvedCoordinateSpace;
  readonly #safetyGate: SafetyGate;
  readonly #confirmCountdownSeconds: number;
  readonly #supportsCompanionConfirm: () => boolean;
  readonly #onConfirmRequested:
    | ((request: ConfirmRequestData) => void)
    | undefined;
  readonly #onConfirmResolved:
    | ((response: ConfirmResponseData) => void)
    | undefined;
  readonly #onExternalConfirmRequest:
    | ((
        request: ConfirmRequestData,
        signal: AbortSignal,
      ) => Promise<boolean> | undefined)
    | undefined;
  readonly #leaseManager: DesktopActuatorLeaseManager;
  readonly #ownsLeaseManager: boolean;
  readonly #leaseTtlMs: number;
  readonly #preemptLease: boolean;
  readonly #shouldSendSessionLease: () => boolean;
  readonly #receiptTimeoutMs: number;
  readonly #staleContextFreshMetaTimeoutMs: number;
  readonly #postOpenFreshMetaTimeoutMs: number;
  readonly #isExternalSecureInput: (() => boolean) | undefined;
  readonly #isScreenCaptureAvailable: (() => boolean) | undefined;
  readonly #enableHostDirectOpen: boolean;
  readonly #onRequestWakeCapture: ((reason: string) => void) | undefined;
  readonly #onBeforePhysicalInput:
    | CompanionExecutorOptions["onBeforePhysicalInput"]
    | undefined;
  readonly #onBeforeDispatch:
    | ((cmdId: string, summary: string) => void)
    | undefined;
  readonly #onVoiceReceipt: CompanionExecutorOptions["onVoiceReceipt"];
  readonly #onAbortDispatch: ((cmdId: string) => void) | undefined;
  readonly #onSay: ((text: string) => void | Promise<void>) | undefined;
  readonly #onCaption: ((text: string, ttlMs?: number) => void) | undefined;
  readonly #onStatusLabel:
    | ((
        state: SkydiveBuddyState,
        label: string,
        frameSeq?: number,
        axTableId?: string,
      ) => void)
    | undefined;
  readonly #metrics:
    | Pick<LiveMetrics, "recordCommandDispatched" | "recordLeaseAcquired">
    | undefined;
  readonly #logger: SkydiveLogger;
  readonly #clock: LiveClock;
  readonly #randomId: () => string;

  #latestMeta: MediaFrameMetaData | undefined;
  #latestAx: AxElementsData | undefined;
  #lastExplicitSwitchDisplay:
    | {
        readonly displayId: number;
        readonly atMs: number;
        readonly frontmostApp?: string;
      }
    | undefined;
  readonly #onDemandAx: () => boolean;
  readonly #onAxObservation: CompanionExecutorOptions["onAxObservation"];
  // Count a consulted/decision-bearing table once, regardless of how many
  // hit tests or safety checks looked at it. Weak keys never retain AX data.
  readonly #consulted = new WeakSet<AxElementsData>();
  readonly #effective = new WeakSet<AxElementsData>();

  #useAx(ax: AxElementsData, decision = false): void {
    if (!this.#consulted.has(ax)) {
      this.#consulted.add(ax);
      this.#onAxObservation?.("axTablesConsulted");
    }
    if (decision && !this.#effective.has(ax)) {
      this.#effective.add(ax);
      this.#onAxObservation?.("axTablesEffective");
    }
  }

  #actionBasis: { frame: LiveFrame; ax: AxElementsData } | undefined;
  #pinnedPlanningFrameSeq: number | undefined;
  // One-use local binding. Any new observation invalidates the old reference,
  // even if its producer reused frame sequence, table id and element index.
  #controlBinding?: {
    target: NonNullable<LiveCommand["exactControl"]>;
    claimed?: boolean;
    current: () => boolean;
  };
  #everReceivedAx = false;
  readonly #axByCompanionSeq = new Map<number, AxElementsData>();
  #secureInputFlag = false;

  #taskActive = false;
  #taskSurfaceRefreshedCaptureMs: number | undefined;
  #displayLocked = false;
  #lockedDisplayId: number | undefined;
  #switchingDisplayToId: number | undefined;
  #suppressedDisplayMismatchSeq: number | undefined;
  #lastSecondaryPeekMeta: MediaFrameMetaData | undefined;
  #taskLease: DesktopActuatorLease | undefined;
  #lastLeaseRefreshClockMs = 0;
  #leaseHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #batchSeq = 0;
  #mouseHeld = false;
  #anyHeldDuringTask = false;
  #calculatorEvaluatedByTypeAtMs: number | undefined;
  readonly #heldModifiers = new Set<string>();
  readonly #activeHeldKeys = new Set<string>();
  readonly #leasedKeys = new Set<string>();
  readonly #leasedKeyAssertedAtMs = new Map<string, number>();
  readonly #pulsedKeys = new Set<string>();
  readonly #pulsedKeyStartedAtMs = new Map<string, number>();
  readonly #pulsedKeyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #inFlightPulseReleases = new Map<string, Promise<void>>();
  #keyLeaseGeneration = 0;
  #keyLeaseTimer: ReturnType<typeof setTimeout> | undefined;
  #keyLeaseContext:
    | {
        readonly sessionId: string;
        readonly leaseEpoch: number;
        readonly capturePid?: number;
        readonly frontmostBundleId?: string;
        readonly displayId?: number;
        readonly frameGen?: number;
      }
    | undefined;
  #pendingConfirm: PendingConfirmWaiter | undefined;
  readonly #pendingReceipts = new Map<string, PendingReceiptWaiter>();
  readonly #frameMetaWaiters = new Set<FreshMetaWaiter>();
  readonly #secondaryPeekWaiters = new Set<SecondaryPeekWaiter>();
  readonly #axAlignWaiters = new Set<FreshAxWaiter>();
  readonly #axUpdateWaiters = new Set<() => void>();
  readonly #unsettledInputsBySession = new Map<string, Set<() => void>>();
  readonly #unsettledByCmdId = new Map<
    string,
    { readonly sessionId: string; readonly releaseInput: () => void }
  >();

  constructor(options: CompanionExecutorOptions) {
    this.#transport = options.transport;
    this.#onVoiceReceipt = options.onVoiceReceipt;
    this.#targetOs =
      options.targetOs ?? (process.platform === "win32" ? "windows" : "macos");
    this.#getMode = options.getMode ?? (() => "drive");
    this.#getSessionId = options.getSessionId ?? (() => "live-session");
    this.#getActiveTurnId = options.getActiveTurnId ?? (() => "live-turn");
    this.#getCoordinateSpace = options.getCoordinateSpace ?? (() => "pixels");
    this.#safetyGate = options.safetyGate ?? new SafetyGate();
    const rawCountdown =
      options.confirmCountdownSeconds ?? DEFAULT_CONFIRM_COUNTDOWN_S;
    this.#confirmCountdownSeconds = Math.min(
      30,
      Math.max(1, Math.round(rawCountdown)),
    );
    this.#supportsCompanionConfirm =
      options.supportsCompanionConfirm ?? (() => false);
    this.#onConfirmRequested = options.onConfirmRequested;
    this.#onConfirmResolved = options.onConfirmResolved;
    this.#onExternalConfirmRequest = options.onExternalConfirmRequest;
    this.#leaseTtlMs = options.leaseTtlMs ?? DEFAULT_TASK_LEASE_TTL_MS;
    this.#preemptLease = options.preemptLease ?? false;
    this.#ownsLeaseManager = options.leaseManager === undefined;
    this.#leaseManager =
      options.leaseManager ??
      new DesktopActuatorLeaseManager({
        defaultTtlMs: this.#leaseTtlMs,
        ...(options.clock
          ? {
              now: options.clock,
              wallClockNow: options.clock,
              enableExpiryTimer: false,
            }
          : {}),
      });
    this.#shouldSendSessionLease =
      options.shouldSendSessionLease ?? (() => true);
    this.#receiptTimeoutMs =
      options.receiptTimeoutMs ?? LIVE_PARAMS.receiptTimeoutMs;
    this.#staleContextFreshMetaTimeoutMs =
      options.staleContextFreshMetaTimeoutMs ??
      DEFAULT_STALE_CONTEXT_META_WAIT_MS;
    this.#postOpenFreshMetaTimeoutMs =
      options.postOpenFreshMetaTimeoutMs ?? DEFAULT_POST_OPEN_META_WAIT_MS;
    this.#isExternalSecureInput = options.isSecureInputActive;
    this.#isScreenCaptureAvailable = options.isScreenCaptureAvailable;
    this.#enableHostDirectOpen = options.enableHostDirectOpen ?? false;
    this.#onRequestWakeCapture = options.onRequestWakeCapture;
    this.#onBeforePhysicalInput = options.onBeforePhysicalInput;
    this.#onBeforeDispatch = options.onBeforeDispatch;
    this.#onAbortDispatch = options.onAbortDispatch;
    this.#onSay = options.onSay;
    this.#onCaption = options.onCaption;
    this.#onStatusLabel = options.onStatusLabel;
    this.#metrics = options.metrics;
    this.#onDemandAx = options.onDemandAx ?? (() => false);
    this.#onAxObservation = options.onAxObservation;
    this.#logger = options.logger ?? createNoopLogger();
    this.#clock = options.clock ?? Date.now;
    this.#randomId = options.randomId ?? randomUUID;
  }

  get activeLease(): DesktopActuatorLease | undefined {
    return this.#taskLease;
  }

  // A duplicate scan confirms a frame only for the scroll shortcut. Never
  // relabel the original table or grant freshness to AX presses / typing.
  #scrollMeta?: MediaFrameMetaData;
  // Extends read-only hint freshness for `hasHighConfidenceAxHit` (never native AX actuation).
  #verifiedAxFrameSeq?: number;

  onAxVerified(proof: AxVerifiedData): void {
    const ax = this.#latestAx;
    if (
      !ax ||
      ax.table_id !== proof.table_id ||
      ax.target_pid !== proof.target_pid ||
      ax.target_bundle_id !== proof.target_bundle_id
    ) {
      return;
    }
    if (
      this.#verifiedAxFrameSeq === undefined ||
      proof.frame_seq > this.#verifiedAxFrameSeq
    ) {
      this.#verifiedAxFrameSeq = proof.frame_seq;
    }
  }

  onAxUnchanged(proof: AxUnchangedData): void {
    const meta = this.#latestMeta,
      ax = this.#latestAx;
    if (
      !meta ||
      !ax ||
      !this.#scrollMeta ||
      ax.truncated ||
      meta.seq !== proof.frame_seq ||
      ax.frame_seq !== proof.table_frame_seq ||
      ax.table_id !== proof.table_id ||
      ax.frame_seq >= meta.seq ||
      ax.target_pid !== proof.target_pid ||
      ax.target_bundle_id !== proof.target_bundle_id ||
      !sameScrollSurface(this.#scrollMeta, meta)
    )
      return;
    this.#scrollMeta = meta;
  }

  // Only commands prepared here carry a binding. Never infer one from model text.
  readonly #localScroll = new WeakMap<
    LiveCommand,
    { pid: number; current: (frame: LiveFrame | undefined) => boolean }
  >();

  readonly #demand = new DemandAxCoordinator();

  expectsTable(table: AxElementsData) {
    return this.#demand.matches(table, this.#latestMeta);
  }

  rejectTable(table: AxElementsData) {
    if (this.expectsTable(table)) this.#demand.cancel();
  }

  // Only a whole-utterance local shortcut needs structural discovery before
  // planning. A miss, lost frame or unsupported peer leaves Fast untouched.
  prepareLocalTable(goal: string, frame: LiveFrame, signal: AbortSignal) {
    if (
      !this.#onDemandAx() ||
      (!explicitScrollDirection(goal) &&
        !exactControlLabel(goal, this.#latestMeta?.frontmost_app))
    )
      return;
    return this.#requestTable(frame, signal);
  }

  #requestTable(frame: LiveFrame, signal: AbortSignal) {
    const meta = this.#latestMeta;
    if (
      !this.#onDemandAx() ||
      this.#targetOs !== "macos" ||
      this.#getMode() !== "drive" ||
      signal.aborted ||
      this.hasPendingConfirmation ||
      this.hasHeldInput ||
      !this.#transport.isClientConnected ||
      this.#isSecureInputActive(frame) ||
      this.#isScreenCaptureAvailable?.() === false ||
      !meta?.capture_pid ||
      isProtectedBundleId(meta.frontmost_bundle_id) ||
      isProtectedBundleId(meta.capture_bundle_id) ||
      meta.seq !== frame.companionSeq ||
      meta.frame_gen !== frame.frameGen ||
      this.#latestAx?.frame_seq === meta.seq
    )
      return;
    return this.#demand.request(meta, signal, this.#randomId, (id) => {
      const sent = this.#transport.sendJson("computer.inspect.request", {
        request_id: id,
        tier: "standard",
        ax_frame_seq: meta.seq,
      });
      if (sent) this.#onAxObservation?.("axTableRequests");
      return sent;
    });
  }

  isLocalCommand(command: LiveCommand): boolean {
    return !!command.exactControl || this.#localScroll.has(command);
  }

  discardLocalCommand(command: LiveCommand): void {
    if (
      command.exactControl &&
      this.#controlBinding?.target === command.exactControl
    )
      this.#controlBinding = undefined;
    // Keep the identity so replay cannot turn it into an unbound model scroll.
    const scroll = this.#localScroll.get(command);
    if (scroll) scroll.current = () => false;
  }

  prepareScroll(goal: string, frame: LiveFrame, permitted = () => true) {
    const meta = this.#latestMeta,
      ax = this.#latestAx;
    const space = this.#getCoordinateSpace();
    if (
      !meta?.capture_pid ||
      meta !== this.#scrollMeta ||
      !ax ||
      this.#targetOs !== "macos"
    )
      return;
    const session = this.#getSessionId();
    const eligible = () => {
      const now = this.#clock();
      return (
        this.#getMode() === "drive" &&
        this.#getSessionId() === session &&
        this.#suppressedDisplayMismatchSeq === undefined &&
        !this.#isSecureInputActive(frame) &&
        this.#isScreenCaptureAvailable?.() !== false &&
        this.#transport.isClientConnected &&
        now - frame.ts <= 500 &&
        now >= frame.ts &&
        (meta.capture_ntp_ms === undefined ||
          Math.abs(now - meta.capture_ntp_ms) <= 500) &&
        !this.hasPendingConfirmation &&
        !this.hasHeldInput &&
        !this.hasActiveHeldInput
      );
    };
    if (!eligible() || !permitted()) return;
    if (!explicitScrollDirection(goal)) return;
    this.#useAx(ax);
    const plan = planExplicitScroll(goal, frame, this.#scrollMeta, ax, space);
    if (!plan) return;
    this.#onAxObservation?.("axLocalPlans");
    const contextCurrent = () =>
      eligible() &&
      this.#latestMeta === meta &&
      this.#scrollMeta === meta &&
      this.#latestAx === ax &&
      this.#getCoordinateSpace() === space;
    this.#localScroll.set(plan.command, {
      pid: meta.capture_pid,
      current: (executionFrame) =>
        executionFrame === frame && contextCurrent() && permitted(),
    });
    return {
      command: plan.command,
      contextCurrent,
      requestEvidence: (after: LiveFrame, signal: AbortSignal) =>
        permitted() ? this.#requestTable(after, signal) : undefined,
      verified: (after: LiveFrame) => {
        // A luma shift cannot extend a pre-action window binding. In demand
        // mode the only valid post-action geometry is the requested table.
        if (
          this.#onDemandAx() &&
          (this.#latestAx === ax ||
            this.#latestAx?.frame_seq !== after.companionSeq)
        )
          return false;
        if (this.#latestAx) this.#useAx(this.#latestAx);
        const ok =
          this.#getSessionId() === session &&
          this.#getMode() === "drive" &&
          this.#transport.isClientConnected &&
          this.#suppressedDisplayMismatchSeq === undefined &&
          !!this.#latestMeta &&
          !!this.#latestAx &&
          !this.#isSecureInputActive(after) &&
          this.#isScreenCaptureAvailable?.() !== false &&
          permitted() &&
          plan.verified(
            after,
            this.#latestMeta,
            this.#latestAx,
            this.#scrollMeta === this.#latestMeta,
          );
        if (ok && this.#latestAx) {
          this.#useAx(ax, true);
          this.#useAx(this.#latestAx, true);
          this.#onAxObservation?.("axLocalConfirmed");
        }
        return ok;
      },
    };
  }

  get latestFrameMeta(): MediaFrameMetaData | undefined {
    return this.#latestMeta;
  }

  get latestAxElements(): AxElementsData | undefined {
    return this.#latestAx;
  }

  get isDisplayLocked(): boolean {
    return this.#displayLocked;
  }

  get lockedDisplayId(): number | undefined {
    return this.#displayLocked ? this.#lockedDisplayId : undefined;
  }

  get lastSecondaryPeekMeta(): MediaFrameMetaData | undefined {
    return this.#lastSecondaryPeekMeta;
  }

  get hasHeldInput(): boolean {
    return (
      this.#mouseHeld ||
      this.#anyHeldDuringTask ||
      this.#leasedKeys.size > 0 ||
      this.#pulsedKeys.size > 0
    );
  }

  get hasActiveHeldInput(): boolean {
    return (
      this.#mouseHeld ||
      this.#heldModifiers.size > 0 ||
      this.#activeHeldKeys.size > 0 ||
      this.#leasedKeys.size > 0 ||
      this.#pulsedKeys.size > 0
    );
  }

  get activeLeasedKeys(): readonly string[] {
    return [...this.#leasedKeys];
  }

  get isMouseHeld(): boolean {
    return this.#mouseHeld;
  }

  get inFlightReceiptCount(): number {
    return this.#pendingReceipts.size;
  }

  get hasPendingConfirmation(): boolean {
    return this.#pendingConfirm !== undefined;
  }

  hasUnsettledInput(sessionId?: string): boolean {
    if (sessionId !== undefined) {
      return (this.#unsettledInputsBySession.get(sessionId)?.size ?? 0) > 0;
    }
    for (const set of this.#unsettledInputsBySession.values()) {
      if (set.size > 0) return true;
    }
    return false;
  }

  createInputRecoveryConfirm(sessionId: string): (() => boolean) | undefined {
    const pending = this.#unsettledInputsBySession.get(sessionId);
    if (!pending || pending.size === 0) {
      return undefined;
    }
    return () => {
      for (const [cmdId, entry] of this.#unsettledByCmdId) {
        if (entry.sessionId === sessionId) {
          this.#unsettledByCmdId.delete(cmdId);
        }
      }
      const current = this.#unsettledInputsBySession.get(sessionId);
      if (current) {
        this.#unsettledInputsBySession.delete(sessionId);
        for (const release of current) {
          release();
        }
      }
      return true;
    };
  }

  dispose(): void {
    this.#stopLeaseHeartbeatTimer();
    this.#clearKeyLeaseTimers();
    this.#cancelPendingConfirm("shutdown");
    this.#flushAllReceipts("shutdown");
    this.#flushAllMetaAndAxWaiters();
    this.#settleAllInputs();
    this.#heldModifiers.clear();
    this.#activeHeldKeys.clear();
    this.#releaseTaskLease("shutdown");
    if (this.#ownsLeaseManager) {
      this.#leaseManager.dispose();
    }
  }

  setSecureInput(active: boolean): void {
    this.#secureInputFlag = active;
    if (active) {
      this.#controlBinding = undefined;
      this.#scrollMeta = undefined;
      this.#cancelPendingConfirm("secure_input");
      if (
        this.#leasedKeys.size > 0 ||
        this.#pulsedKeys.size > 0 ||
        this.hasActiveHeldInput
      ) {
        void this.#releaseHeldInput("drive");
      }
    }
  }

  onFrameMeta(meta: MediaFrameMetaData): void {
    this.#controlBinding = undefined;
    this.#secureInputFlag = Boolean(meta.secure_input);
    if (this.#pendingConfirm) {
      const pending = this.#pendingConfirm;
      const bundleChanged =
        pending.expectedBundleId !== undefined &&
        meta.frontmost_bundle_id !== undefined &&
        meta.frontmost_bundle_id !== pending.expectedBundleId;
      if (
        meta.frame_gen !== pending.expectedFrameGen ||
        bundleChanged ||
        Boolean(meta.secure_input)
      ) {
        this.#cancelPendingConfirm("confirm_stale_context");
      }
    }
    if (meta.roi_native_1x === true || meta.roi_rect !== undefined) {
      // ROI crop inspect frames do not replace the full-screen click-authorizing snapshot.
      return;
    }
    if (meta.peek_static === true) {
      // Non-destructive secondary display static peek preserves the primary display snapshot.
      this.#lastSecondaryPeekMeta = meta;
      for (const waiter of [...this.#secondaryPeekWaiters]) {
        if (
          waiter.displayId === meta.display_id &&
          (meta.request_id === undefined ||
            meta.request_id === waiter.requestId)
        ) {
          this.#secondaryPeekWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.cleanupAbort();
          waiter.resolve(meta);
        }
      }
      return;
    }
    if (
      this.#keyLeaseContext !== undefined &&
      (this.#leasedKeys.size > 0 || this.#pulsedKeys.size > 0) &&
      (this.#keyLeaseContext.capturePid !== meta.capture_pid ||
        this.#keyLeaseContext.frontmostBundleId !== meta.frontmost_bundle_id ||
        this.#keyLeaseContext.displayId !== meta.display_id ||
        this.#keyLeaseContext.frameGen !== meta.frame_gen ||
        this.#isSecureInputActive())
    ) {
      this.#logger.info("skydive.live.async_key_lease", {
        phase: "context_changed_release",
        released: [...this.#leasedKeys, ...this.#pulsedKeys],
      });
      void this.#releaseHeldInput("drive");
    }
    if (
      this.#displayLocked &&
      this.#lockedDisplayId !== undefined &&
      meta.display_id !== this.#lockedDisplayId &&
      this.#switchingDisplayToId !== meta.display_id
    ) {
      // Suppress accidental mid-task cursor-triggered display switches while locked,
      // but record the seq so K2 coalesced batches still detect display changes.
      this.#scrollMeta = undefined;
      this.#suppressedDisplayMismatchSeq = meta.seq;
      return;
    }
    this.#suppressedDisplayMismatchSeq = undefined;
    if (this.#displayLocked && this.#lockedDisplayId === undefined) {
      this.#lockedDisplayId = meta.display_id;
    }
    if (this.#scrollMeta && !sameScrollSurface(this.#scrollMeta, meta))
      this.#scrollMeta = undefined;
    this.#demand.cancel();
    // Retain the original basis only for a possible safety veto. Never map
    // the old table onto a fresh (even pixel-identical) companion sequence.
    if (this.#onDemandAx()) this.invalidateAx();
    // A preflight capture supplies live pixels to compare against the plan.
    // It never sends a new thinking label, so Swift still holds the original
    // reference even when the capture gets a new sequence for identical pixels.
    this.#latestMeta = meta;
    if (
      this.#latestAx &&
      !this.#axByCompanionSeq.has(meta.seq) &&
      (meta.capture_pid === undefined ||
        this.#latestAx.target_pid === meta.capture_pid) &&
      (meta.frontmost_bundle_id === undefined ||
        this.#latestAx.target_bundle_id === meta.frontmost_bundle_id)
    ) {
      this.#rememberAxForSeq(meta.seq, this.#latestAx);
    }
    if (this.#frameMetaWaiters.size > 0) {
      for (const waiter of [...this.#frameMetaWaiters]) {
        if (
          (waiter.requiredDisplayId === undefined ||
            meta.display_id === waiter.requiredDisplayId) &&
          this.#isMetaNewer(
            meta,
            waiter.prevSeq,
            waiter.prevGen,
            waiter.prevMono,
          )
        ) {
          this.#frameMetaWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.cleanupAbort();
          waiter.resolve(true);
        }
      }
    }
  }

  onAxElements(ax: AxElementsData): void {
    if (this.#onDemandAx() && !this.expectsTable(ax)) return;
    this.#demand.cancel();
    this.#controlBinding = undefined;
    if (isProtectedBundleId(ax.target_bundle_id)) return;
    const sanitized = sanitizeAxElements(ax);
    this.#everReceivedAx = true;
    this.#latestAx = sanitized;
    this.#verifiedAxFrameSeq = sanitized.frame_seq;
    this.#scrollMeta =
      this.#latestMeta?.seq === sanitized.frame_seq
        ? this.#latestMeta
        : undefined;
    this.#rememberAxForSeq(sanitized.frame_seq, sanitized);
    if (this.#latestMeta && this.#latestMeta.seq !== sanitized.frame_seq) {
      this.#rememberAxForSeq(this.#latestMeta.seq, sanitized);
    }
    if (this.#axAlignWaiters.size > 0) {
      for (const waiter of [...this.#axAlignWaiters]) {
        if (sanitized.target_bundle_id === waiter.expectedBundleId) {
          this.#axAlignWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.cleanupAbort();
          waiter.resolve(true);
        }
      }
    }
    if (this.#axUpdateWaiters.size > 0) {
      for (const notify of [...this.#axUpdateWaiters]) {
        this.#axUpdateWaiters.delete(notify);
        notify();
      }
    }
  }

  planExactControl(goal: string, frame: LiveFrame, permitted = () => true) {
    if (
      this.#targetOs !== "macos" ||
      this.#getMode() !== "drive" ||
      this.#suppressedDisplayMismatchSeq !== undefined ||
      this.hasPendingConfirmation ||
      this.#heldModifiers.size ||
      this.#mouseHeld ||
      !this.#transport.isClientConnected
    )
      return;
    const name = exactControlLabel(goal, this.#latestMeta?.frontmost_app);
    if (!name) return;
    const meta = this.#latestMeta,
      ax = this.captureCoalescedClickBaseline(frame)?.ax;
    if (!meta || !ax) return;
    this.#useAx(ax);
    const control = exactControl(name, frame, meta, ax);
    if (!control) return;
    const [left, top, w, h] = control.bounds;
    const [x, y] = this.#unprojectGlobalPoint(left + w / 2, top + h / 2, frame);
    const space = this.#getCoordinateSpace();
    const norm = space === "norm1000";
    const click = parseLiveCommand(
      "click " +
        (norm ? Math.round((1000 * x) / frame.width) : x) +
        " " +
        (norm ? Math.round((1000 * y) / frame.height) : y),
    );
    if (!click) return;
    const binding = {
      tableId: ax.table_id,
      index: control.n,
      role: control.role,
      seq: meta.seq,
      pid: ax.target_pid,
    };
    const boundClick = { ...click, exactControl: binding };
    const built = this.#buildGuiCommands(boundClick, frame);
    const target = built?.cmds[0]?.element;
    if (
      !target ||
      target.table_id !== ax.table_id ||
      target.index !== control.n ||
      !permitsControl(this.assessCommandSafetySync(boundClick, frame, built))
    )
      return;
    const alreadySelected = selectedControl(control);
    const command: LiveCommand = alreadySelected
      ? { ...parseLiveCommand("done")!, exactControl: binding }
      : boundClick;
    const session = this.#getSessionId();
    const contextCurrent = () =>
      this.#getSessionId() === session &&
      this.#getCoordinateSpace() === space &&
      this.#latestMeta === meta &&
      this.#latestAx === ax &&
      this.#suppressedDisplayMismatchSeq === undefined &&
      this.#getMode() === "drive" &&
      this.#transport.isClientConnected &&
      !this.#isSecureInputActive(frame) &&
      this.#isScreenCaptureAvailable?.() !== false &&
      !this.hasPendingConfirmation &&
      !this.hasActiveHeldInput;
    if (!alreadySelected) {
      this.#controlBinding = {
        target: binding,
        current: () => contextCurrent() && permitted(),
      };
    }
    this.#onAxObservation?.("axLocalPlans");
    // Only a still-bound, safe observation can be pending. A different
    // window, task epoch or permission state must never be retried.
    const evidence = (after: LiveFrame) => {
      const next = this.#latestMeta;
      if (
        this.#getMode() !== "drive" ||
        !this.#transport.isClientConnected ||
        !next ||
        this.#isSecureInputActive(after) ||
        this.#getSessionId() !== session ||
        this.#suppressedDisplayMismatchSeq !== undefined ||
        next.frame_gen !== meta.frame_gen ||
        next.display_id !== meta.display_id ||
        !next.active_display_rect.every(
          (v, i) => v === meta.active_display_rect[i],
        ) ||
        next.exclusion_epoch !== meta.exclusion_epoch ||
        next.interruption_revision !== meta.interruption_revision ||
        next.capture_pid !== ax.target_pid ||
        next.frontmost_bundle_id !== ax.target_bundle_id ||
        (!alreadySelected && next.seq <= ax.frame_seq)
      )
        return "invalid";
      if (
        next.seq > after.companionSeq ||
        (this.#latestAx?.frame_seq ?? -1) < next.seq
      )
        return "waiting";
      const fresh = this.captureCoalescedClickBaseline(after)?.ax;
      if (
        !fresh ||
        fresh.target_pid !== ax.target_pid ||
        fresh.target_bundle_id !== ax.target_bundle_id
      )
        return "invalid";
      this.#useAx(fresh);
      return controlEvidence(control, frame, ax, after, next, fresh);
    };
    return {
      command,
      contextCurrent,
      waitForPostAx: async (
        latest: () => LiveFrame | undefined,
        signal: AbortSignal,
      ) => {
        if (this.#onDemandAx()) {
          const after = latest();
          if (after && evidence(after) === "waiting") {
            const wait = this.#requestTable(after, signal);
            if (wait) await wait;
          }
          return;
        }
        // A burst of paint events must not exhaust the navigation budget
        // before the destination arrives. Read early, inspect only on timeout.
        const schedule =
          control.role === "AXLink" ? [120, 300, 470, 600] : [100, 250, 350];
        for (const [i, delay] of schedule.entries()) {
          const deadline = performance.now() + delay;
          let first = true;
          while (!signal.aborted && performance.now() < deadline) {
            const after = latest();
            if (!after) return;
            const state = evidence(after);
            if (state === "confirmed" || state === "invalid") return;
            const seq = after.companionSeq;
            if (i > 0 && first) {
              this.#transport.sendJson("computer.inspect.request", {
                request_id: this.#randomId(),
                tier: "standard",
                ...(state === "waiting" ? { ax_frame_seq: seq } : {}),
              });
            }
            first = false;
            await this.#waitForPostAx(
              Math.max(
                seq + (state === "pending" ? 1 : 0),
                (this.#latestAx?.frame_seq ?? -1) + 1,
              ),
              signal,
              Math.max(1, deadline - performance.now()),
            );
          }
        }
      },
      verified: (after: LiveFrame) => {
        if (evidence(after) !== "confirmed") return false;
        this.#useAx(ax, true);
        if (this.#latestAx) this.#useAx(this.#latestAx, true);
        this.#onAxObservation?.("axLocalConfirmed");
        return true;
      },
    };
  }

  async #waitForPostAx(
    minSeq: number,
    signal: AbortSignal,
    delay: number,
  ): Promise<void> {
    const pending = () =>
      !signal.aborted &&
      (this.#latestAx?.frame_seq ?? -1) <
        Math.max(minSeq, this.#latestMeta?.seq ?? -1) &&
      this.#transport.isClientConnected;
    if (!pending()) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#axUpdateWaiters.delete(check);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const check = () => {
        if (pending()) this.#axUpdateWaiters.add(check);
        else done();
      };
      const timer = setTimeout(done, delay);
      timer.unref?.();
      this.#axUpdateWaiters.add(check);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * Captures an upfront AX/UIA geometry baseline at the start of a Fast turn
   * for `K2` static button-grid click coalescing (up to 6 clicks). Returns
   * `undefined` (forcing fallback to 1 action/turn) when AX/UIA is unavailable,
   * secure/protected, unaligned with the latest frame, or inside a modal dialog.
   */
  captureCoalescedClickBaseline(
    frame?: LiveFrame,
  ): CoalescedClickBaseline | undefined {
    const ax = this.#latestAx;
    const meta = this.#latestMeta;
    if (!ax || ax.elements.length === 0 || this.#isSecureInputActive(frame)) {
      return undefined;
    }
    if (
      isProtectedBundleId(ax.target_bundle_id) ||
      isProtectedBundleId(meta?.frontmost_bundle_id) ||
      isProtectedBundleId(meta?.capture_bundle_id)
    ) {
      return undefined;
    }
    if (meta?.capture_pid !== undefined && ax.target_pid !== meta.capture_pid) {
      return undefined;
    }
    const expectedBundle = meta?.capture_bundle_id ?? meta?.frontmost_bundle_id;
    if (expectedBundle && ax.target_bundle_id !== expectedBundle) {
      return undefined;
    }
    if (meta && ax.frame_seq !== meta.seq) {
      return undefined;
    }
    if (
      ax.elements.some(
        (e) =>
          e.in_dialog === true || e.role === "AXDialog" || e.role === "AXSheet",
      )
    ) {
      return undefined;
    }
    return {
      ax,
      targetBundleId: ax.target_bundle_id,
      targetPid: ax.target_pid,
      ...(meta?.frontmost_bundle_id !== undefined
        ? { frontmostBundleId: meta.frontmost_bundle_id }
        : {}),
      ...(meta?.capture_pid !== undefined
        ? { capturePid: meta.capture_pid }
        : {}),
      ...(meta?.display_id !== undefined ? { displayId: meta.display_id } : {}),
    };
  }

  /**
   * Hit-tests a candidate `click` command against the upfront Fast-turn AX/UIA
   * baseline. Only returns a target when `(x, y)` hits an enabled non-dialog
   * `AXButton` matching `expectedWindowId` (if already anchored by Click #1).
   */
  resolveCoalescedButtonInBaseline(
    baseline: CoalescedClickBaseline,
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    expectedWindowId?: { readonly anchored: boolean; readonly id?: number },
  ): CoalescedButtonTarget | undefined {
    if (
      cmd.kind !== "gui" ||
      cmd.verb !== "click" ||
      (cmd.args.button !== undefined &&
        String(cmd.args.button).toLowerCase() !== "left")
    ) {
      return undefined;
    }
    const pt = this.#projectPointerPoint(
      Number(cmd.args.x ?? 0),
      Number(cmd.args.y ?? 0),
      frame,
    );
    const hit = hitTestAxControlsDirect(baseline.ax, pt.gx, pt.gy);
    if (
      !hit ||
      hit.role !== "AXButton" ||
      hit.enabled === false ||
      hit.in_dialog === true ||
      typeof hit.window_id !== "number"
    ) {
      return undefined;
    }
    if (expectedWindowId?.anchored && hit.window_id !== expectedWindowId.id) {
      return undefined;
    }
    return {
      gx: pt.gx,
      gy: pt.gy,
      upfrontBounds: hit.bounds,
      windowId: hit.window_id,
    };
  }

  /**
   * Hit-tests a candidate `click` command against the upfront Fast-turn AX/UIA
   * baseline for extended `K2` deterministic form chunking (2–4 steps).
   * Only returns a target when `(x, y)` hits an enabled non-dialog,
   * non-secure editable field with a valid numeric `window_id`.
   */
  resolveCoalescedFormTargetInBaseline(
    baseline: CoalescedClickBaseline,
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
  ): CoalescedFormTarget | undefined {
    if (
      cmd.kind !== "gui" ||
      cmd.verb !== "click" ||
      (cmd.args.button !== undefined &&
        String(cmd.args.button).toLowerCase() !== "left")
    ) {
      return undefined;
    }
    const pt = this.#projectPointerPoint(
      Number(cmd.args.x ?? 0),
      Number(cmd.args.y ?? 0),
      frame,
    );
    const hit = hitTestAxControlsDirect(baseline.ax, pt.gx, pt.gy);
    if (
      !hit ||
      !isEditableFormControl(hit) ||
      typeof hit.window_id !== "number"
    ) {
      return undefined;
    }
    return {
      gx: pt.gx,
      gy: pt.gy,
      upfrontBounds: hit.bounds,
      windowId: hit.window_id,
      role: hit.role,
      ...(hit.ax_identifier !== undefined
        ? { axIdentifier: hit.ax_identifier }
        : {}),
      name: hit.name,
    };
  }

  async #waitForFreshCoalescedAxAndCheckContext(params: {
    readonly baseline: CoalescedClickBaseline;
    readonly prevAxRef: AxElementsData | undefined;
    readonly prevMetaSeq: number;
    readonly frame: LiveFrame | undefined;
    readonly maxWaitMs?: number;
    readonly signal: AbortSignal;
  }): Promise<
    | { readonly ok: true; readonly liveAx: AxElementsData }
    | { readonly ok: false; readonly reason: string }
  > {
    const budgetMs = Math.max(10, Math.min(250, params.maxWaitMs ?? 250));
    const deadlineMs = this.#clock() + budgetMs;
    const isFreshPostActionAx = (): boolean =>
      this.#latestAx !== undefined &&
      this.#latestAx !== params.prevAxRef &&
      (params.prevMetaSeq < 0 || this.#latestAx.frame_seq > params.prevMetaSeq);
    await Promise.resolve();
    while (!params.signal.aborted && !isFreshPostActionAx()) {
      const remainingMs = deadlineMs - this.#clock();
      if (remainingMs <= 0) break;
      let timerFired = false;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.#axUpdateWaiters.delete(done);
          params.signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(() => {
          timerFired = true;
          done();
        }, remainingMs);
        timer.unref?.();
        this.#axUpdateWaiters.add(done);
        params.signal.addEventListener("abort", done, { once: true });
      });
      if (timerFired) break;
    }

    if (params.signal.aborted) {
      return { ok: false, reason: "aborted" };
    }
    if (this.#isSecureInputActive(params.frame)) {
      return { ok: false, reason: "secure_input_activated" };
    }

    const liveAx = this.#latestAx;
    const liveMeta = this.#latestMeta;
    if (!liveAx || liveAx.elements.length === 0) {
      return { ok: false, reason: "ax_unavailable" };
    }
    if (!isFreshPostActionAx()) {
      return { ok: false, reason: "stale_ax_timeout" };
    }
    if (
      isProtectedBundleId(liveAx.target_bundle_id) ||
      isProtectedBundleId(liveMeta?.frontmost_bundle_id) ||
      isProtectedBundleId(liveMeta?.capture_bundle_id)
    ) {
      return { ok: false, reason: "protected_app" };
    }

    // Invariant 4: Frontmost app, PID, and display unchanged.
    if (
      liveAx.target_bundle_id !== params.baseline.targetBundleId ||
      liveAx.target_pid !== params.baseline.targetPid
    ) {
      return { ok: false, reason: "frontmost_target_changed" };
    }
    if (
      params.baseline.frontmostBundleId !== undefined &&
      liveMeta?.frontmost_bundle_id !== undefined &&
      liveMeta.frontmost_bundle_id !== params.baseline.frontmostBundleId
    ) {
      return { ok: false, reason: "frontmost_bundle_changed" };
    }
    if (
      params.baseline.capturePid !== undefined &&
      liveMeta?.capture_pid !== undefined &&
      liveMeta.capture_pid !== params.baseline.capturePid
    ) {
      return { ok: false, reason: "capture_pid_changed" };
    }
    if (
      (params.baseline.displayId !== undefined &&
        liveMeta?.display_id !== undefined &&
        liveMeta.display_id !== params.baseline.displayId) ||
      (this.#suppressedDisplayMismatchSeq !== undefined &&
        this.#suppressedDisplayMismatchSeq >= liveAx.frame_seq)
    ) {
      return { ok: false, reason: "display_changed" };
    }

    // Invariant 2a: No modal/sheet dialog appeared anywhere in the live tree.
    if (
      liveAx.elements.some(
        (e) =>
          e.in_dialog === true || e.role === "AXDialog" || e.role === "AXSheet",
      )
    ) {
      return { ok: false, reason: "modal_dialog_opened" };
    }

    return { ok: true, liveAx };
  }

  /**
   * Verifies all 4 `K2` AX/UIA geometry invariants after the previous click
   * (`<= 250 ms` observation budget) before dispatching Click #2..#6:
   *   1. Live hit role is still `AXButton` (never comparing `name`/`title`/`value` so `AC->C` continues);
   *   2. Same non-null `window_id` as Click #1 and zero active modal/sheet dialogs;
   *   3. Button `bounds` delta `<= 2pt` vs upfront snapshot;
   *   4. Frontmost app, PID, and display unchanged (and secure input inactive).
   *
   * Strictly fail-closed: always waits for a fresh post-click AX/UIA snapshot
   * (`this.#latestAx !== params.prevAxRef`) up to `maxWaitMs` and aborts
   * remaining clicks if no fresh snapshot arrives in time.
   */
  async verifyLiveCoalescedClickInvariants(params: {
    readonly baseline: CoalescedClickBaseline;
    readonly firstWindowId: number | undefined;
    readonly target: CoalescedButtonTarget;
    readonly prevAxRef: AxElementsData | undefined;
    readonly prevMetaSeq: number;
    readonly frame: LiveFrame | undefined;
    readonly maxWaitMs?: number;
    readonly signal: AbortSignal;
  }): Promise<
    { readonly ok: true } | { readonly ok: false; readonly reason: string }
  > {
    const pre = await this.#waitForFreshCoalescedAxAndCheckContext(params);
    if (!pre.ok) return pre;
    const liveAx = pre.liveAx;

    const liveHit = hitTestAxControlsDirect(
      liveAx,
      params.target.gx,
      params.target.gy,
    );
    // Invariant 1: Hit element is still an enabled AXButton (title/value ignored).
    if (!liveHit || liveHit.role !== "AXButton" || liveHit.enabled === false) {
      return { ok: false, reason: "target_not_button" };
    }
    // Invariant 2b: Owning window_id present and unchanged.
    if (
      params.firstWindowId === undefined ||
      liveHit.window_id !== params.firstWindowId ||
      liveHit.in_dialog === true
    ) {
      return { ok: false, reason: "window_id_changed" };
    }
    // Invariant 3: Button bounds shifted by <= 2pt across [x, y, width, height].
    if (!boundsWithin2Pt(liveHit.bounds, params.target.upfrontBounds)) {
      return { ok: false, reason: "button_bounds_shifted" };
    }
    return { ok: true };
  }

  /**
   * Verifies extended `K2` deterministic form-sequence invariants before steps
   * #2..#4 (`cmd+a/ctrl+a`, `type`, `Enter/Tab`). Aborts remaining queued steps
   * immediately if `window_id`, focused element, dialog/sheet/modal presence,
   * field bounds (>2pt), app bundle, PID, or display changes.
   */
  async verifyLiveFormSequenceInvariants(params: {
    readonly baseline: CoalescedClickBaseline;
    readonly target: CoalescedFormTarget;
    readonly prevAxRef: AxElementsData | undefined;
    readonly prevMetaSeq: number;
    readonly frame: LiveFrame | undefined;
    readonly maxWaitMs?: number;
    readonly signal: AbortSignal;
  }): Promise<
    { readonly ok: true } | { readonly ok: false; readonly reason: string }
  > {
    const pre = await this.#waitForFreshCoalescedAxAndCheckContext(params);
    if (!pre.ok) return pre;
    const liveAx = pre.liveAx;

    const liveHit = hitTestAxControlsDirect(
      liveAx,
      params.target.gx,
      params.target.gy,
    );
    if (!liveHit || !isEditableFormControl(liveHit)) {
      return { ok: false, reason: "target_not_editable" };
    }
    if (liveHit.window_id !== params.target.windowId) {
      return { ok: false, reason: "window_id_changed" };
    }
    if (
      params.target.axIdentifier !== undefined &&
      liveHit.ax_identifier !== params.target.axIdentifier
    ) {
      return { ok: false, reason: "focused_element_changed" };
    }
    if (!boundsWithin2Pt(liveHit.bounds, params.target.upfrontBounds)) {
      return { ok: false, reason: "field_bounds_shifted" };
    }
    if (liveHit.is_focused_editable === false) {
      return { ok: false, reason: "focused_element_changed" };
    }

    const focusedEditables = liveAx.elements.filter(
      (e) => e.is_focused_editable === true,
    );
    if (focusedEditables.length > 0) {
      const matchesTarget = focusedEditables.every(
        (f) =>
          f.window_id === params.target.windowId &&
          (f.n === liveHit.n ||
            ((params.target.axIdentifier === undefined ||
              f.ax_identifier === params.target.axIdentifier) &&
              boundsWithin2Pt(f.bounds, liveHit.bounds))),
      );
      if (!matchesTarget) {
        return { ok: false, reason: "focused_element_changed" };
      }
    } else if (
      params.prevAxRef?.elements.some((e) => e.is_focused_editable === true)
    ) {
      return { ok: false, reason: "focused_element_changed" };
    }

    return { ok: true };
  }

  onCommandResult(result: ComputerCommandResultsData): boolean {
    const code = result.code ?? result.error;
    const settledByCompanion =
      code !== "effect_unknown" && code !== "command_result_timeout";
    const waiter = this.#pendingReceipts.get(result.cmd_id);
    if (!waiter) {
      const late = this.#unsettledByCmdId.get(result.cmd_id);
      if (late && settledByCompanion) {
        this.#settleSessionInput(
          late.sessionId,
          late.releaseInput,
          result.cmd_id,
        );
        return true;
      }
      return false;
    }
    this.#pendingReceipts.delete(result.cmd_id);
    clearTimeout(waiter.timer);
    waiter.cleanupAbort();
    waiter.resolve({ receipt: result, settledByCompanion });
    return true;
  }

  onConfirmResponse(response: ConfirmResponseData): boolean {
    const pending = this.#pendingConfirm;
    if (!pending || pending.confirmId !== response.confirm_id) {
      return false;
    }
    this.#pendingConfirm = undefined;
    clearTimeout(pending.timer);
    pending.cleanupAbort();

    const nowMs = this.#clock();
    const hasStrictBoundTuple =
      response.session_id === pending.sessionId &&
      response.turn_id === pending.turnId &&
      response.action_id === pending.actionId;
    const bindingMatches =
      response.cmd_id === pending.cmdId &&
      response.check_id === pending.checkId &&
      hasStrictBoundTuple;
    const contextLive =
      nowMs < pending.expiresAtMs &&
      !this.#isSecureInputActive() &&
      (this.#latestMeta === undefined ||
        this.#latestMeta.frame_gen === pending.expectedFrameGen);
    const approved =
      response.approved === true &&
      response.source === "tab" &&
      bindingMatches &&
      contextLive;

    this.#onConfirmResolved?.({
      ...response,
      approved,
      ...(approved ? {} : { source: "cancel" }),
    });

    if (approved) {
      pending.resolve({ approved: true });
    } else {
      const reason =
        response.code === "stale_context" || !contextLive
          ? "confirm_stale_context"
          : "user_declined_confirmation";
      pending.resolve({ approved: false, reason });
    }
    return true;
  }

  respondPendingConfirmationFromHost(
    confirmId: string,
    approved: boolean,
  ): boolean {
    const pending = this.#pendingConfirm;
    if (!pending || pending.confirmId !== confirmId) {
      return false;
    }
    // When a native safety_guardian_v1 companion owns the Permit, only hardware Tab
    // on the companion can mint an approval; host IPC may only cancel.
    if (approved && this.#supportsCompanionConfirm()) {
      return false;
    }
    this.#pendingConfirm = undefined;
    clearTimeout(pending.timer);
    pending.cleanupAbort();
    const canApprove =
      approved &&
      this.#clock() < pending.expiresAtMs &&
      !this.#isSecureInputActive();
    this.#onConfirmResolved?.({
      confirm_id: pending.confirmId,
      cmd_id: pending.cmdId,
      check_id: pending.checkId,
      approved: canApprove,
      source: canApprove ? "tab" : "cancel",
      session_id: pending.sessionId,
      turn_id: pending.turnId,
      action_id: pending.actionId,
    });
    pending.resolve(
      canApprove
        ? { approved: true }
        : { approved: false, reason: "user_declined_confirmation" },
    );
    return true;
  }

  onInputNack(nack: ComputerInputNackData): void {
    if (nack.held_released.length > 0) {
      this.#clearKeyLeaseTimers();
      this.#heldModifiers.clear();
      this.#activeHeldKeys.clear();
      this.#mouseHeld = false;
    }
    if (nack.reason === "secure_input") {
      this.#clearKeyLeaseTimers();
      this.#secureInputFlag = true;
      this.#mouseHeld = false;
      this.#cancelPendingConfirm("secure_input");
    } else if (
      nack.reason === "escape_killswitch" ||
      nack.reason === "user_takeover" ||
      nack.reason === "user_stop" ||
      nack.reason === "protected_app"
    ) {
      this.#clearKeyLeaseTimers();
      this.#mouseHeld = false;
      this.#cancelPendingConfirm(`nack:${nack.reason}`);
    }
    if (nack.cmd_id) {
      const waiter = this.#pendingReceipts.get(nack.cmd_id);
      if (waiter) {
        this.#pendingReceipts.delete(nack.cmd_id);
        clearTimeout(waiter.timer);
        waiter.cleanupAbort();
        waiter.resolve({
          settledByCompanion: true,
          receipt: {
            cmd_id: nack.cmd_id,
            ok: false,
            error: nack.reason,
            status: "error",
            code:
              nack.reason === "stale_lease_epoch"
                ? "stale_lease_epoch"
                : nack.reason === "lease_preempted"
                  ? "lease_preempted"
                  : nack.reason === "stale_display_frame"
                    ? "stale_display_frame"
                    : nack.reason === "secure_input"
                      ? "secure_input"
                      : nack.reason === "protected_app"
                        ? "protected_app"
                        : nack.reason === "tcc_denied"
                          ? "tcc_denied"
                          : "execution_failed",
            ...(nack.lease_epoch !== undefined
              ? { lease_epoch: nack.lease_epoch }
              : {}),
          },
        });
      } else {
        const late = this.#unsettledByCmdId.get(nack.cmd_id);
        if (late) {
          this.#settleSessionInput(
            late.sessionId,
            late.releaseInput,
            nack.cmd_id,
          );
        }
      }
    }
  }

  // A second scan can replace a table on the very same capture. Freeze
  // the observation used for this step before any tokens are dispatched,
  // and pin `frame_seq` on the native visual buffer so F0 survives tail latency.
  freezeActionBasis(frame: LiveFrame): void {
    const ax = this.#latestAx;
    this.#actionBasis =
      ax?.scan && ax.frame_seq === frame.companionSeq
        ? { frame, ax }
        : undefined;
    this.#pinnedPlanningFrameSeq =
      frame.companionSeq > 0 ? frame.companionSeq : undefined;
    if (this.#transport.isClientConnected && frame.companionSeq > 0) {
      this.#onStatusLabel?.(
        "thinking",
        "Thinking...",
        frame.companionSeq,
        this.#actionBasis?.ax.table_id,
      );
    }
  }

  invalidateAx(): void {
    this.#demand.cancel();
    this.#controlBinding = undefined;
    this.#latestAx = undefined;
    this.#verifiedAxFrameSeq = undefined;
    this.#scrollMeta = undefined;
    // Keep historical AX evidence for pre-click target-swap checks.
  }

  invalidateCapture(): void {
    if (this.#leasedKeys.size > 0 || this.#pulsedKeys.size > 0) {
      void this.#releaseHeldInput("drive");
    } else {
      this.#clearKeyLeaseTimers();
    }
    this.#controlBinding = undefined;
    this.#actionBasis = undefined;
    this.#pinnedPlanningFrameSeq = undefined;
    this.#taskSurfaceRefreshedCaptureMs = undefined;
    this.#cancelPendingConfirm("confirm_stale_context");
    this.#flushAllMetaAndAxWaiters();
    this.#lastSecondaryPeekMeta = undefined;
    this.#lastExplicitSwitchDisplay = undefined;
    this.#latestMeta = undefined;
    this.#scrollMeta = undefined;
    this.#latestAx = undefined;
    this.#verifiedAxFrameSeq = undefined;
    this.#axByCompanionSeq.clear();
  }

  onDisconnected(): void {
    this.#controlBinding = undefined;
    this.#stopLeaseHeartbeatTimer();
    this.#cancelPendingConfirm("companion_disconnected");
    this.#flushAllReceipts("companion_disconnected");
    this.invalidateCapture();
    this.#unsettledByCmdId.clear();
    this.#releaseTaskLease("ipc_disconnected");
    this.#displayLocked = false;
    this.#lockedDisplayId = undefined;
    this.#switchingDisplayToId = undefined;
    this.#lastExplicitSwitchDisplay = undefined;
    this.#suppressedDisplayMismatchSeq = undefined;
    this.#batchSeq = 0;
    this.#clearKeyLeaseTimers();
    this.#mouseHeld = false;
    this.#anyHeldDuringTask = false;
    this.#calculatorEvaluatedByTypeAtMs = undefined;
    this.#heldModifiers.clear();
    this.#activeHeldKeys.clear();
    this.#everReceivedAx = false;
  }

  beginTask(): void {
    this.#clearKeyLeaseTimers();
    this.#controlBinding = undefined;
    this.#pinnedPlanningFrameSeq = undefined;
    this.#safetyGate.beginTurn();
    if (this.#taskActive && this.#taskLease) {
      this.#releaseTaskLease("completed");
    }
    this.#taskActive = true;
    this.#taskSurfaceRefreshedCaptureMs = undefined;
    this.#displayLocked = true;
    this.#lockedDisplayId = this.#latestMeta?.display_id;
    this.#switchingDisplayToId = undefined;
    this.#suppressedDisplayMismatchSeq = undefined;
    this.#mouseHeld = false;
    this.#anyHeldDuringTask = false;
    this.#calculatorEvaluatedByTypeAtMs = undefined;
    this.#heldModifiers.clear();
    this.#activeHeldKeys.clear();
  }

  async endTask(): Promise<void> {
    this.#actionBasis = undefined;
    this.#pinnedPlanningFrameSeq = undefined;
    this.#controlBinding = undefined;
    try {
      this.#cancelPendingConfirm("task_ended");
      const sessionId = this.#getSessionId();
      if (
        this.#mouseHeld ||
        this.#anyHeldDuringTask ||
        this.#leasedKeys.size > 0 ||
        this.#pulsedKeys.size > 0 ||
        this.hasUnsettledInput(sessionId)
      ) {
        await this.releaseAll();
      }
    } finally {
      const hadDisplayLock = this.#displayLocked;
      this.#clearKeyLeaseTimers();
      this.#taskActive = false;
      this.#taskSurfaceRefreshedCaptureMs = undefined;
      this.#displayLocked = false;
      this.#lockedDisplayId = undefined;
      this.#switchingDisplayToId = undefined;
      this.#suppressedDisplayMismatchSeq = undefined;
      this.#mouseHeld = false;
      this.#anyHeldDuringTask = false;
      this.#calculatorEvaluatedByTypeAtMs = undefined;
      this.#heldModifiers.clear();
      this.#activeHeldKeys.clear();
      this.#releaseTaskLease("completed", hadDisplayLock);
    }
  }

  async releaseAll(): Promise<void> {
    return this.#releaseHeldInput(this.#getMode());
  }

  #clearKeyLeaseTimers(): void {
    this.#keyLeaseGeneration += 1;
    if (this.#keyLeaseTimer !== undefined) {
      clearTimeout(this.#keyLeaseTimer);
      this.#keyLeaseTimer = undefined;
    }
    for (const timer of this.#pulsedKeyTimers.values()) {
      clearTimeout(timer);
    }
    this.#pulsedKeyTimers.clear();
    this.#pulsedKeys.clear();
    this.#pulsedKeyStartedAtMs.clear();
    this.#leasedKeys.clear();
    this.#leasedKeyAssertedAtMs.clear();
    this.#keyLeaseContext = undefined;
  }

  async #releaseHeldInput(mode: SkydiveMode): Promise<void> {
    const sessionId = this.#getSessionId();
    const hadUnsettled = this.hasUnsettledInput(sessionId);
    const hadLeasedOrPulsed =
      this.#leasedKeys.size > 0 || this.#pulsedKeys.size > 0;
    const shouldSend =
      this.#mouseHeld ||
      this.#anyHeldDuringTask ||
      this.#heldModifiers.size > 0 ||
      this.#activeHeldKeys.size > 0 ||
      hadLeasedOrPulsed ||
      hadUnsettled;
    this.#clearKeyLeaseTimers();
    this.#mouseHeld = false;
    this.#anyHeldDuringTask = false;
    this.#heldModifiers.clear();
    this.#activeHeldKeys.clear();
    if (!shouldSend) {
      return;
    }
    if (!this.#transport.isClientConnected) {
      return;
    }
    let effectiveMode = mode;
    if (effectiveMode !== "drive" && effectiveMode !== "background") {
      if (!hadLeasedOrPulsed) {
        this.createInputRecoveryConfirm(sessionId)?.();
        return;
      }
      // Mode switched away from drive while async keys were leased/pulsed:
      // still send held-input cleanup (`isHeldInputCleanup`) so keys cannot stick.
      effectiveMode = "drive";
    }
    const cmdId = this.#randomId();
    // Omit observation capture timestamps (`input_capture_monotonic_ms` /
    // `input_capture_ntp_ms`) so macOS `isHeldInputCleanup` accepts this
    // turn-final cleanup without requiring an active actuator lease epoch.
    const payload: ComputerCommandsData = {
      cmd_id: cmdId,
      mode: effectiveMode,
      frame_seq: this.#latestMeta?.seq ?? 0,
      frame_gen: this.#latestMeta?.frame_gen ?? 0,
      batch_seq: ++this.#batchSeq,
      ...(this.#taskLease ? { lease_epoch: this.#taskLease.epoch } : {}),
      cmds: [{ line: "release all", verb: "release", args: ["all"] }],
    };
    const releaseTimeout = Math.min(
      this.#receiptTimeoutMs,
      HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS,
    );
    const receiptPromise = this.#waitForReceipt(
      cmdId,
      new AbortController().signal,
      releaseTimeout,
    );
    const sent = this.#transport.sendJson("computer.commands", payload);
    if (!sent) {
      this.#cancelReceiptWaiter(cmdId);
      return;
    }
    const { receipt, settledByCompanion } = await receiptPromise;
    if (
      settledByCompanion &&
      receipt.ok &&
      receipt.status !== "skipped" &&
      receipt.status !== "error"
    ) {
      this.createInputRecoveryConfirm(sessionId)?.();
    }
  }

  async execute(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<LiveActionResult> {
    const startedAt = this.#clock();
    if (signal.aborted) {
      if (this.isLocalCommand(cmd))
        return this.#rejectLocalTarget(cmd, startedAt, "aborted");
      return this.#finishResult(cmd, startedAt, false, "aborted");
    }

    if (cmd.kind === "control") {
      return this.#finishResult(cmd, startedAt, true);
    }

    if (cmd.kind === "reply" || cmd.verb === "say") {
      return await this.#executeReply(cmd, startedAt);
    }

    if (cmd.kind === "overlay") {
      return this.#executeOverlay(cmd, frame, startedAt);
    }

    const bundleOrApp =
      `${this.#latestMeta?.capture_bundle_id ?? ""} ${this.#latestMeta?.frontmost_bundle_id ?? ""} ${this.#latestMeta?.frontmost_app ?? ""}`.toLowerCase();
    const isCalculatorTarget =
      bundleOrApp.includes("calculator") || bundleOrApp.includes("计算器");
    if (
      isCalculatorTarget &&
      this.#calculatorEvaluatedByTypeAtMs !== undefined &&
      startedAt - this.#calculatorEvaluatedByTypeAtMs <= 8_000
    ) {
      const redundantPressEnter =
        cmd.verb === "press" &&
        /^(?:return|enter|=|equals|equal)(?:\s+key)?$/iu.test(
          String(cmd.args.key ?? "").trim(),
        );
      const redundantTypeEquals =
        cmd.verb === "type" &&
        /^[=＝\r\n]+$/u.test(String(cmd.args.text ?? "").trim());
      let redundantClickEquals = false;
      if (
        cmd.verb === "click" &&
        (cmd.args.button === undefined ||
          String(cmd.args.button).toLowerCase() === "left")
      ) {
        const pt = this.#projectPointerPoint(
          Number(cmd.args.x ?? 0),
          Number(cmd.args.y ?? 0),
          frame,
        );
        const axHit = this.#resolveAxHit(pt.gx, pt.gy);
        const label =
          `${axHit?.element.name ?? ""} ${axHit?.element.ax_identifier ?? ""}`.trim();
        if (
          axHit?.element.role === "AXButton" &&
          /^(?:=|＝|equals|equal|等于)(?:\b|\s|$)/iu.test(label)
        ) {
          redundantClickEquals = true;
        }
      }
      if (redundantPressEnter || redundantTypeEquals || redundantClickEquals) {
        this.#calculatorEvaluatedByTypeAtMs = undefined;
        return this.#finishResult(cmd, startedAt, true);
      }
    }

    const guiRes = await this.#executeGui(cmd, frame, signal, startedAt);
    if (cmd.verb !== "move") {
      if (
        guiRes.ok &&
        isCalculatorTarget &&
        cmd.verb === "type" &&
        typeof cmd.args.text === "string" &&
        /[=＝\r\n]\s*$/u.test(cmd.args.text)
      ) {
        this.#calculatorEvaluatedByTypeAtMs = this.#clock();
      } else {
        this.#calculatorEvaluatedByTypeAtMs = undefined;
      }
    }
    return guiRes;
  }

  // ---------------------------------------------------------------------------
  // Reply & Overlay execution
  // ---------------------------------------------------------------------------

  async #executeReply(
    cmd: LiveCommand,
    startedAt: number,
  ): Promise<LiveActionResult> {
    const text = typeof cmd.args.text === "string" ? cmd.args.text.trim() : "";
    if (!text) {
      return this.#finishResult(cmd, startedAt, true);
    }
    try {
      if (this.#onSay) {
        await this.#onSay(text);
      } else if (this.#transport.isClientConnected) {
        this.#transport.sendJson("say", { text, speak: false });
      }
      return this.#finishResult(cmd, startedAt, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.#finishResult(cmd, startedAt, false, msg);
    }
  }

  #executeOverlay(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    startedAt: number,
  ): LiveActionResult {
    const ttlMs =
      typeof cmd.args.ttlMs === "number" && Number.isFinite(cmd.args.ttlMs)
        ? Math.max(100, Math.round(cmd.args.ttlMs))
        : DEFAULT_OVERLAY_TTL_MS;
    const color = resolveHexColor(cmd.args.color);

    // HUD messages have no render acknowledgement. Record only whether the
    // channel accepted the dispatch. An exception can follow a partial write.
    const dispatch = (send: () => boolean) => {
      let accepted = false;
      try {
        accepted = send();
      } catch {
        // Delivery is unknown. Do not expose transport details or resend.
      }
      return this.#finishResult(
        cmd,
        startedAt,
        accepted,
        accepted ? undefined : "overlay_dispatch_unconfirmed",
      );
    };
    const drawInk = (draw: InkDrawData) =>
      dispatch(
        () =>
          this.#transport.isClientConnected &&
          this.#transport.sendJson("ink.draw", draw),
      );

    switch (cmd.verb) {
      case "clear":
        return dispatch(
          () =>
            this.#transport.isClientConnected &&
            this.#transport.sendJson("ink.clear", {}),
        );

      case "caption": {
        const text =
          typeof cmd.args.text === "string" ? cmd.args.text.trim() : "";
        return dispatch(() => {
          if (this.#onCaption) {
            this.#onCaption(text, ttlMs);
            return true;
          }
          return (
            this.#transport.isClientConnected &&
            this.#transport.sendJson("computer.label.updated", {
              state: "working",
              label: text,
            })
          );
        });
      }

      case "pen":
      case "marker": {
        const rawPts = Array.isArray(cmd.args.points) ? cmd.args.points : [];
        const points = this.#projectPointPairs(rawPts, frame);
        if (points.length === 0) {
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            "invalid_overlay_points",
          );
        }
        const rect = this.#boundingRectOfPoints(points);
        const tool =
          cmd.verb === "marker" ? "marker" : resolvePenTool(cmd.args.width);
        const draw: InkDrawData = {
          shape: "ink",
          tool,
          gesture: "stroke",
          points,
          rect,
          color,
          ttl_ms: ttlMs,
        };
        return drawInk(draw);
      }

      case "circle": {
        const cx = Number(cmd.args.cx ?? 0);
        const cy = Number(cmd.args.cy ?? 0);
        const r = Math.max(1, Number(cmd.args.r ?? 16));
        const center = this.#projectPoint(cx, cy, frame);
        let gr: number;
        if (this.#getCoordinateSpace() === "norm1000") {
          const { activeRect } = this.#resolveFrameMosaicGeometry(frame);
          const minAxis = Math.max(1, Math.min(activeRect[2], activeRect[3]));
          gr = Math.max(2, round2((r / 1000) * minAxis));
        } else {
          const edge = this.#projectPoint(cx + r, cy, frame);
          gr = Math.max(2, round2(Math.abs(edge.gx - center.gx)));
        }
        const draw: InkDrawData = {
          shape: "circle",
          rect: [
            round2(center.gx - gr),
            round2(center.gy - gr),
            round2(gr * 2),
            round2(gr * 2),
          ],
          color,
          ttl_ms: ttlMs,
        };
        return drawInk(draw);
      }

      case "ellipse": {
        const cx = Number(cmd.args.cx ?? 0);
        const cy = Number(cmd.args.cy ?? 0);
        const rx = Math.max(1, Number(cmd.args.rx ?? 20));
        const ry = Math.max(1, Number(cmd.args.ry ?? 12));
        const sampled = sampleEllipseFramePoints(
          cx,
          cy,
          rx,
          ry,
          cmd.args.angle,
        );
        const points: Array<readonly [number, number]> = sampled.map(
          ([px, py]) => {
            const p = this.#projectPoint(px, py, frame);
            return [p.gx, p.gy] as const;
          },
        );
        const draw: InkDrawData = {
          shape: "polyline",
          points,
          rect: this.#boundingRectOfPoints(points),
          color,
          ttl_ms: ttlMs,
        };
        return drawInk(draw);
      }

      case "box": {
        const x = Number(cmd.args.x ?? 0);
        const y = Number(cmd.args.y ?? 0);
        const w = Math.max(1, Number(cmd.args.w ?? 20));
        const h = Math.max(1, Number(cmd.args.h ?? 20));
        const p1 = this.#projectPoint(x, y, frame);
        const p2 = this.#projectPoint(x + w, y + h, frame);
        const rx = round2(Math.min(p1.gx, p2.gx));
        const ry = round2(Math.min(p1.gy, p2.gy));
        const rw = Math.max(2, round2(Math.abs(p2.gx - p1.gx)));
        const rh = Math.max(2, round2(Math.abs(p2.gy - p1.gy)));
        const text =
          typeof cmd.args.text === "string" && cmd.args.text.trim().length > 0
            ? cmd.args.text.trim()
            : undefined;
        const draw: InkDrawData = {
          shape: "rect",
          rect: [rx, ry, rw, rh],
          ...(text !== undefined ? { text } : {}),
          color,
          ttl_ms: ttlMs,
        };
        return drawInk(draw);
      }

      case "arrow": {
        const x1 = Number(cmd.args.x1 ?? 0);
        const y1 = Number(cmd.args.y1 ?? 0);
        const x2 = Number(cmd.args.x2 ?? 0);
        const y2 = Number(cmd.args.y2 ?? 0);
        const p1 = this.#projectPoint(x1, y1, frame);
        const p2 = this.#projectPoint(x2, y2, frame);
        const points: Array<readonly [number, number]> = [
          [p1.gx, p1.gy],
          [p2.gx, p2.gy],
        ];
        const text =
          typeof cmd.args.text === "string" && cmd.args.text.trim().length > 0
            ? cmd.args.text.trim()
            : undefined;
        const draw: InkDrawData = {
          shape: "arrow",
          points,
          end: [p2.gx, p2.gy],
          // Native macOS OverlayUI and Windows overlay.rs anchor arrow start at (rect[0], rect[1]).
          rect: [p1.gx, p1.gy, 0, 0],
          ...(text !== undefined ? { text } : {}),
          color,
          ttl_ms: ttlMs,
        };
        return drawInk(draw);
      }

      case "label": {
        const x = Number(cmd.args.x ?? 0);
        const y = Number(cmd.args.y ?? 0);
        const text = typeof cmd.args.text === "string" ? cmd.args.text : "";
        const pt = this.#projectPoint(x, y, frame);
        const draw: InkDrawData = {
          shape: "label",
          rect: [pt.gx, pt.gy, 1, 1],
          text,
          ...(cmd.args.bg === false ? { tool: "no_bg" } : {}),
          color,
          ttl_ms: ttlMs,
        };
        return drawInk(draw);
      }

      default:
        return this.#finishResult(cmd, startedAt, true);
    }
  }

  // ---------------------------------------------------------------------------
  // GUI execution, lease management & single-retry rules
  // ---------------------------------------------------------------------------

  async #executeGui(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<LiveActionResult> {
    if (cmd.verb === "type" && this.#isSecureInputActive(frame)) {
      return this.#finishResult(cmd, startedAt, false, "secure_input_blocked");
    }

    if (cmd.verb === "switch_display") {
      return await this.#executeSwitchDisplay(cmd, frame, signal, startedAt);
    }

    // Local proposals are never retried. Only a refusal before transport
    // proves that no input was dispatched, regardless of any wire error code.
    const local = this.isLocalCommand(cmd);
    const refuse = (
      error: string,
      landing?: [number, number],
      verdict?: SafetyVerdict,
    ) =>
      local
        ? this.#rejectLocalTarget(cmd, startedAt, error, verdict)
        : this.#finishResult(cmd, startedAt, false, error, landing, verdict);
    const mode = this.#getMode();
    if (local && mode !== "drive") return refuse("mode_changed");
    if (mode === "guide") {
      if (cmd.verb === "circle" || cmd.verb === "ellipse") {
        const promoted: LiveCommand = {
          ...cmd,
          kind: "overlay",
          args: {
            ...cmd.args,
            color: cmd.args.color ?? "coral",
            width: cmd.args.width ?? 5,
            ttlMs: cmd.args.ttlMs ?? 10_000,
          },
        };
        return this.#executeOverlay(promoted, frame, startedAt);
      }
      const guideVerdict =
        this.assessCommandSafetySync(cmd, frame) ??
        (await this.assessCommandSafety(cmd, frame, signal));
      return refuse("guide_mode_readonly", undefined, guideVerdict);
    }

    // Validate while open_url is still distinct from open_app. Both become
    // "open" on the companion and a bare name can resolve to an application.
    if (cmd.verb === "open_url" && !isExplicitWebUrl(cmd.args.url)) {
      return refuse("invalid_open_url", undefined, {
        outcome: "block",
        rule: "rule1_hard_deny",
        reason: "invalid_open_url",
        risk: 1,
      });
    }

    const initialBuilt =
      cmd.verb === "hold_key"
        ? {
            cmds: [
              {
                line: `hold ${String(cmd.args.key ?? "")
                  .trim()
                  .toLowerCase()}`,
                verb: "hold",
                args: [
                  String(cmd.args.key ?? "")
                    .trim()
                    .toLowerCase(),
                ],
              },
            ],
            holdsInput: true,
            releasesMouse: false,
          }
        : this.#buildGuiCommands(cmd, frame);
    if (!initialBuilt) {
      return refuse(`unsupported_gui_verb:${cmd.verb}`);
    }
    let built = initialBuilt;

    if (
      cmd.exactControl &&
      (cmd.exactControl !== this.#controlBinding?.target ||
        this.#controlBinding.claimed)
    ) {
      return refuse("stale_control_target");
    }
    const initialAx = this.#latestAx;
    const initialMeta = this.#latestMeta;
    const actionId = this.#randomId();
    const safetyVerdict =
      this.assessCommandSafetySync(cmd, frame, built, actionId) ??
      (await this.assessCommandSafety(cmd, frame, signal, built, actionId));
    if (safetyVerdict.outcome === "block") {
      if (this.#transport.isClientConnected) {
        this.#transport.sendJson("computer.safety.finished", {
          cmd_id: this.#randomId(),
          outcome: "blocked",
          risk: safetyVerdict.risk,
          reason: safetyVerdict.reason,
        });
      }
      const legacyError =
        safetyVerdict.reason === "protected_app"
          ? "protected_app"
          : safetyVerdict.reason === "secure_input"
            ? "secure_input_blocked"
            : `safety_blocked:${safetyVerdict.reason}`;
      return refuse(legacyError, built.landing, safetyVerdict);
    }

    const requested = built.cmds[0];
    if (
      built.compoundCenter &&
      requested &&
      (requested.target?.x !== built.compoundCenter.x ||
        requested.target?.y !== built.compoundCenter.y)
    ) {
      // Each async check can yield between frame metadata and its UIA table.
      // Validate the pair before looking up either point. Probes are read-only.
      const probe = (point: "center" | "requested") => {
        const current = this.#currentCompoundCommand(
          built,
          frame,
          initialMeta,
          initialAx,
        );
        if (!current) return undefined;
        const candidate =
          point === "center"
            ? { ...current, target: built.compoundCenter }
            : current;
        const { parsed, ctx } = this.#buildSafetyEvaluationInput(
          cmd,
          mode,
          frame,
          { ...built, cmds: [candidate] },
        );
        const context: SafetyContext = {
          ...ctx,
          compoundProbe: {
            parentRequiringConfirmation:
              safetyVerdict.outcome === "confirm"
                ? current.element?.index
                : undefined,
          },
        };
        return (
          this.#safetyGate.assessSync(parsed, context) ??
          this.#safetyGate.assess(parsed, context, signal)
        );
      };
      const center = await probe("center");
      if (!center) return refuse("stale_control_target");

      // Memory still requires approval. Only a fresh warning on both points
      // can establish that a single confirmation covers the same risk.
      const remembered = "high_risk_element_memory";
      const primary =
        safetyVerdict.outcome === "confirm" &&
        safetyVerdict.reason === remembered &&
        center.outcome === "confirm" &&
        center.reason !== remembered
          ? await probe("requested")
          : safetyVerdict;
      if (!primary) return refuse("stale_control_target");
      const sameWarning =
        center.outcome === "confirm" &&
        primary.outcome === "confirm" &&
        center.reason !== remembered &&
        center.rule === primary.rule &&
        center.reason === primary.reason;
      if (center.outcome !== "allow" && !sameWarning) {
        return refuse("ambiguous_click_target");
      }
    }

    if (
      built.preDownTarget &&
      this.#didTargetSwapSinceFrame(
        frame,
        built.preDownTarget.gx,
        built.preDownTarget.gy,
      )
    ) {
      this.#onAxObservation?.("axTargetSwaps");
      if (frame && this.#actionBasis?.frame === frame)
        this.#useAx(this.#actionBasis.ax, true);
      if (this.#latestAx) this.#useAx(this.#latestAx, true);
      this.#logger.warn("skydive.live.target_swap_blocked", {
        verb: cmd.verb,
        frame_seq: frame?.companionSeq,
      });
      return refuse("target_swap_detected", undefined, safetyVerdict);
    }

    if (mode === "dry-run" && !this.#transport.isClientConnected) {
      return this.#finishResult(
        cmd,
        startedAt,
        true,
        undefined,
        built.landing,
        safetyVerdict,
      );
    }

    let approvedGrant: ApprovedGuardianGrant | undefined;
    const isHostDirectOpen =
      this.#enableHostDirectOpen &&
      this.#targetOs === "macos" &&
      process.platform === "darwin" &&
      mode !== "dry-run" &&
      (cmd.verb === "open_app" || cmd.verb === "open_url");
    const isModifierOrPointerHoldOnly =
      safetyVerdict.outcome === "confirm" &&
      safetyVerdict.rule === "rule4_fast_decider" &&
      ((safetyVerdict.reason === "persistent_key_hold" &&
        (cmd.verb === "key_down" ||
          cmd.verb === "hold_key" ||
          cmd.verb === "set_keys" ||
          cmd.verb === "mouse_down")) ||
        (safetyVerdict.reason === "privileged_app_launch" && isHostDirectOpen));
    const pairedMovement =
      cmd.verb === "hold_key"
        ? movementPair(String(cmd.args.key))
        : undefined;
    if (pairedMovement && mode !== "drive") {
      return refuse("paired_movement_requires_drive", undefined, safetyVerdict);
    }
    if (safetyVerdict.outcome === "confirm" && !isModifierOrPointerHoldOnly) {
      if (pairedMovement) {
        return refuse(
          "paired_movement_requires_confirmation",
          undefined,
          safetyVerdict,
        );
      }
      if (built.compoundCenter) {
        const current = this.#currentCompoundCommand(
          built,
          frame,
          initialMeta,
          initialAx,
        );
        if (!current) return refuse("stale_control_target");
        built = { ...built, cmds: [current] };
      }
      const confirmOutcome = await this.#requestHumanConfirmation({
        cmd,
        built,
        frame,
        mode,
        verdict: safetyVerdict,
        actionId,
        signal,
      });
      if (!confirmOutcome.approved) {
        return refuse(
          confirmOutcome.error ?? "user_declined_confirmation",
          built.landing,
          safetyVerdict,
        );
      }
      approvedGrant = confirmOutcome.grant;
    }

    if (cmd.verb === "set_keys") {
      const leaseRes = await this.#executeSetKeys(
        cmd,
        frame,
        signal,
        startedAt,
      );
      return { ...leaseRes, verdict: safetyVerdict };
    }

    // Release any async-leased keys cleanly before executing a discrete or
    // blocking GUI command (such as clicking a menu/modal or typing).
    if (this.#leasedKeys.size > 0 || this.#pulsedKeys.size > 0) {
      await this.#releaseHeldInput(mode);
    }

    if (cmd.verb === "hold_key") {
      if (pairedMovement) {
        if (this.hasActiveHeldInput)
          return refuse("input_already_held", undefined, safetyVerdict);
        const result = await this.#executeMovementPair(
          cmd,
          pairedMovement,
          frame,
          signal,
          startedAt,
        );
        return { ...result, verdict: safetyVerdict };
      }
      const holdRes = await this.#executeHoldKey(
        cmd,
        frame,
        signal,
        startedAt,
        approvedGrant,
      );
      return { ...holdRes, verdict: safetyVerdict };
    }

    if (
      this.#enableHostDirectOpen &&
      this.#targetOs === "macos" &&
      process.platform === "darwin" &&
      mode !== "dry-run" &&
      (cmd.verb === "open_app" || cmd.verb === "open_url")
    ) {
      const openRes = await this.#executeMacHostOpen(
        cmd,
        frame,
        signal,
        startedAt,
      );
      return { ...openRes, verdict: safetyVerdict };
    }

    if (!this.#transport.isClientConnected) {
      return refuse("companion_disconnected", undefined, safetyVerdict);
    }

    const needsLease = mode === "drive" || mode === "background";
    if (needsLease && !this.#ensureTaskLease()) {
      return refuse("lease_preempted", undefined, safetyVerdict);
    }

    const pinned = built.compoundCenter ? approvedGrant : undefined;
    this.#onStatusLabel?.(
      "working",
      this.#describeActionLabel(cmd),
      pinned?.frameSeq ?? this.#latestMeta?.seq,
      pinned?.command.element?.table_id ?? this.#latestAx?.table_id,
    );

    let retriedLease = false;
    let retriedContext = false;
    let retriedPixelProbe = false;
    let retriedAxFallback = false;

    while (true) {
      if (signal.aborted) {
        return refuse("aborted", undefined, safetyVerdict);
      }

      if (retriedContext) {
        // A one-time NativeGuardian Permit cannot be replayed across a new frame_gen.
        if (approvedGrant) {
          return refuse("confirm_stale_context", built.landing, safetyVerdict);
        }
        built =
          this.#buildGuiCommands(cmd, frame, {
            skipAxSnap: retriedAxFallback,
          }) ?? built;
        if (built.compoundCenter) return refuse("stale_control_target");
      }

      if (needsLease && !this.#ensureTaskLease()) {
        return refuse("lease_preempted", undefined, safetyVerdict);
      }

      const localScroll = this.#localScroll.get(cmd);
      if (localScroll && !localScroll.current(frame)) {
        return refuse("stale_scroll_target");
      }
      const cmdId = approvedGrant?.cmdId ?? this.#randomId();
      const sessionId = this.#getSessionId();
      let cmdsToSend = approvedGrant ? [approvedGrant.command] : built.cmds;
      // A control chosen locally is valid only for this live AX table. Never
      // substitute another hit, coordinate fallback, or replay after a nack.
      const binding = cmd.exactControl;
      if (
        binding &&
        (mode !== "drive" ||
          !permitsControl(safetyVerdict) ||
          binding !== this.#controlBinding?.target ||
          this.#controlBinding.claimed ||
          !this.#controlBinding.current() ||
          this.#latestMeta?.seq !== binding.seq ||
          this.#latestMeta.frame_gen !== frame?.frameGen ||
          this.#latestMeta.capture_pid !== binding.pid ||
          this.#latestAx?.frame_seq !== binding.seq ||
          this.#latestAx.table_id !== binding.tableId ||
          this.#isSecureInputActive(frame) ||
          cmdsToSend.length !== 1 ||
          cmdsToSend[0]?.element?.table_id !== binding.tableId ||
          cmdsToSend[0].element.index !== binding.index)
      ) {
        return refuse("stale_control_target");
      }
      // Reserve this one-shot binding before yielding. Denial, cancellation
      // and concurrent attempts must not enable a second use.
      if (binding && this.#controlBinding) this.#controlBinding.claimed = true;
      const leaseEpoch = this.#taskLease?.epoch;
      const summary = cmdsToSend.map((c) => c.line).join("; ") || cmd.raw;

      if (needsLease && mode === "drive" && this.#onBeforePhysicalInput) {
        const barrier = await this.#onBeforePhysicalInput({
          cmdId,
          summary,
          mode,
          signal,
        });
        if (signal.aborted) {
          return refuse("aborted");
        }
        if (this.#getMode() !== "drive") {
          return refuse("mode_changed");
        }
        if (barrier && barrier.allowed === false) {
          return refuse(barrier.reason ?? "foreground_lease_denied");
        }
      }

      // Report lease loss before checking for a superseded utterance. A new
      // goal cannot turn an expired reservation into a fresh model turn.
      if (
        local &&
        (leaseEpoch === undefined ||
          this.#leaseManager.currentSnapshot()?.epoch !== leaseEpoch)
      ) {
        return refuse("lease_preempted");
      }

      // The foreground lease handshake can outlive the observation. Never
      // pair the new frame number with a previously checked AX handle or PID.
      if (localScroll && !localScroll.current(frame)) {
        return refuse("stale_scroll_target");
      }
      if (built.compoundCenter) {
        const current = this.#currentCompoundCommand(
          built,
          frame,
          initialMeta,
          initialAx,
        );
        if (!current) return refuse("stale_control_target");
        // A grant pins the exact command and frame. Otherwise, the helper
        // requires the element table that belongs to the latest frame_seq.
        if (!approvedGrant) cmdsToSend = [current];
      }
      if (binding) {
        if (
          binding !== this.#controlBinding?.target ||
          !this.#controlBinding.current()
        ) {
          return refuse("stale_control_target");
        }
        this.#controlBinding = undefined;
      }
      if (needsLease && !this.#isCurrentInputLease(sessionId, leaseEpoch)) {
        return refuse("lease_preempted");
      }

      const frameSeq = this.#resolveDispatchFrameSeq(
        frame,
        cmdsToSend,
        approvedGrant,
        binding?.seq,
        retriedContext,
      );
      const frameGen =
        approvedGrant?.frameGen ??
        this.#latestMeta?.frame_gen ??
        frame?.frameGen ??
        0;
      const captureMonotonicMs = this.#resolveDispatchCaptureMonotonicMs(
        frame,
        retriedContext,
      );
      const preDispatchLatestMono =
        this.#latestMeta?.capture_monotonic_ms ?? captureMonotonicMs;
      const captureNtpMs = this.#latestMeta?.capture_ntp_ms;
      const preOpenBundleId = this.#latestMeta?.frontmost_bundle_id;
      const payload: ComputerCommandsData = {
        cmd_id: cmdId,
        ...(approvedGrant ? { check_id: approvedGrant.checkId } : {}),
        ...(approvedGrant?.inputCapturePid !== undefined
          ? { input_capture_pid: approvedGrant.inputCapturePid }
          : localScroll
            ? { input_capture_pid: localScroll.pid }
            : {}),
        mode,
        frame_seq: frameSeq,
        frame_gen: frameGen,
        batch_seq: ++this.#batchSeq,
        ...(captureMonotonicMs !== undefined &&
        Number.isFinite(captureMonotonicMs)
          ? { input_capture_monotonic_ms: captureMonotonicMs }
          : {}),
        ...(captureNtpMs !== undefined && Number.isFinite(captureNtpMs)
          ? { input_capture_ntp_ms: captureNtpMs }
          : {}),
        ...(needsLease && this.#taskLease
          ? { lease_epoch: this.#taskLease.epoch }
          : {}),
        ...(approvedGrant?.targetBundleId
          ? { target_bundle_id: approvedGrant.targetBundleId }
          : mode === "background" && this.#latestMeta?.frontmost_bundle_id
            ? { target_bundle_id: this.#latestMeta.frontmost_bundle_id }
            : {}),
        cmds: cmdsToSend,
      };

      const releaseInput =
        needsLease && this.#taskLease
          ? this.#leaseManager.reserveInput(this.#taskLease)
          : undefined;
      if (needsLease && !releaseInput) {
        return refuse("lease_preempted");
      }
      this.#pinSessionInput(sessionId, releaseInput, cmdId);
      this.#onBeforeDispatch?.(cmdId, summary);

      const receiptTimeoutOverride =
        cmd.verb === "open_app" || cmd.verb === "open_url"
          ? Math.max(this.#receiptTimeoutMs, 7_500)
          : undefined;
      const receiptPromise = this.#waitForReceipt(
        cmdId,
        signal,
        receiptTimeoutOverride,
      );
      // Only a command crossing the transport boundary can require cleanup.
      if (built.holdsInput) this.#anyHeldDuringTask = true;
      const sent = this.#transport.sendJson("computer.commands", payload);
      if (!sent) {
        this.#cancelReceiptWaiter(cmdId);
        this.#settleSessionInput(sessionId, releaseInput, cmdId);
        this.#onAbortDispatch?.(cmdId);
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          "companion_send_failed",
        );
      }

      const { receipt, settledByCompanion } = await receiptPromise;
      if (settledByCompanion) {
        this.#settleSessionInput(sessionId, releaseInput, cmdId);
      }
      const code = receipt.code ?? receipt.error;

      if (
        !receipt.ok &&
        code === "stale_context" &&
        (cmd.verb === "click" || cmd.verb === "double_click")
      ) {
        // Retain only known native reason codes. Observations can also contain
        // private window titles, input text or other application data.
        const via = receipt.observed?.via;
        const pixelCheck = receipt.observed?.pixel_check;
        this.#logger.warn("skydive.live.click_rejected", {
          plannedSeq: frame?.companionSeq,
          sentSeq: frameSeq,
          latestSeq: this.#latestMeta?.seq,
          cause:
            receipt.observed?.skipped_before_down === "image_superseded"
              ? "image_superseded"
              : via === "speech_hold" ||
                  via === "speech_onset_stale" ||
                  via === "external_input_stale"
                ? via
                : "stale_context",
          pixelCheck:
            pixelCheck &&
            [
              "changed",
              "context",
              "permission",
              "timeout",
              "unavailable",
            ].includes(pixelCheck)
              ? pixelCheck
              : undefined,
        });
      }

      if (
        !binding &&
        !receipt.ok &&
        !localScroll &&
        needsLease &&
        !retriedLease &&
        !signal.aborted &&
        (code === "stale_lease_epoch" || receipt.error === "stale_lease_epoch")
      ) {
        retriedLease = true;
        const reacquired = this.#acquireTaskLease(true);
        if (!reacquired) {
          return this.#finishResult(cmd, startedAt, false, "stale_lease_epoch");
        }
        continue;
      }

      if (
        !binding &&
        !receipt.ok &&
        !localScroll &&
        !built.compoundCenter &&
        !retriedAxFallback &&
        !approvedGrant &&
        !signal.aborted &&
        built.cmds.some((c) => c.element !== undefined) &&
        isAxElementTargetFailure(code, receipt.error)
      ) {
        retriedAxFallback = true;
        const directBuilt = this.#buildGuiCommands(cmd, frame, {
          skipAxSnap: true,
        });
        if (directBuilt) {
          built = directBuilt;
          continue;
        }
      }

      if (
        !binding &&
        !receipt.ok &&
        !localScroll &&
        !built.compoundCenter &&
        !retriedPixelProbe &&
        !retriedContext &&
        !approvedGrant &&
        !signal.aborted &&
        code === "stale_context" &&
        frame?.companionSeq !== undefined &&
        this.#pinnedPlanningFrameSeq === frame.companionSeq &&
        receipt.observed?.skipped_before_down === "image_superseded" &&
        (receipt.observed?.pixel_check === "unavailable" ||
          receipt.observed?.pixel_check === "timeout") &&
        (cmd.verb === "click" || cmd.verb === "double_click")
      ) {
        // Hovering onto a freshly activated or heavy browser window can
        // invalidate its AX privacy mask right before `checkBeforeDown`,
        // causing the 150 ms redaction scan to return `unavailable`/`timeout`
        // even when target pixels did not change. Wait briefly for the
        // in-flight scan to cache and retry ONCE while keeping `retriedContext`
        // false so `#resolveDispatchFrameSeq` preserves the exact pinned F0
        // `frame_seq` and pixel-freshness verification stays 100% intact.
        retriedPixelProbe = true;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, 140);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
        if (signal.aborted) {
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            "aborted",
            built.landing,
          );
        }
        if (
          this.#isSecureInputActive(frame) ||
          this.#latestMeta?.frame_gen !== frameGen ||
          this.#pinnedPlanningFrameSeq !== frame.companionSeq
        ) {
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            receipt.error ?? code ?? "stale_context",
            built.landing,
          );
        }
        continue;
      }

      if (
        !binding &&
        !receipt.ok &&
        !localScroll &&
        !built.compoundCenter &&
        !retriedContext &&
        !signal.aborted &&
        receipt.error !== "user_input_superseded_frame" &&
        receipt.observed?.skipped_before_down !== "image_superseded" &&
        (code === "stale_context" ||
          receipt.error === "stale_context" ||
          code === "stale_display_frame")
      ) {
        if (this.#isScreenCaptureAvailable?.() === false) {
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            "screen_recording_denied",
            built.landing,
          );
        }
        retriedContext = true;
        await this.#waitForFreshFrameMeta(
          frameSeq,
          frameGen,
          preDispatchLatestMono,
          this.#staleContextFreshMetaTimeoutMs,
          signal,
          code === "stale_display_frame"
            ? "stale_display_frame_retry"
            : "stale_context_retry",
        );
        continue;
      }

      if (receipt.ok) {
        this.#updateHeldModifiersAfterSuccess(cmd);
        if (cmd.verb === "mouse_down") {
          this.#mouseHeld = true;
        }
        if (built.releasesMouse) {
          this.#mouseHeld = false;
        }
      } else if (
        cmd.verb === "move" ||
        this.#targetOs === "windows" ||
        code === "user_takeover" ||
        code === "escape_killswitch" ||
        code === "user_stop" ||
        code === "secure_input" ||
        code === "protected_app"
      ) {
        // Native macOS `move` defer-releases held mouse on failure, Windows
        // helper calls `release_checked()` on any error, and takeover/stop
        // paths release all held buttons.
        this.#mouseHeld = false;
      }

      if (
        receipt.ok &&
        !signal.aborted &&
        (cmd.verb === "open_app" || cmd.verb === "open_url")
      ) {
        const waitStarted = this.#clock();
        const gotFresh = await this.#waitForFreshFrameMeta(
          frameSeq,
          frameGen,
          preDispatchLatestMono,
          this.#postOpenFreshMetaTimeoutMs,
          signal,
          "post_open_activation",
        );
        const newBundleId = this.#latestMeta?.frontmost_bundle_id;
        if (
          gotFresh &&
          !signal.aborted &&
          !this.#onDemandAx() &&
          this.#everReceivedAx &&
          newBundleId &&
          newBundleId !== preOpenBundleId &&
          this.#latestAx?.target_bundle_id !== newBundleId
        ) {
          const remainingBudget = Math.max(
            0,
            this.#postOpenFreshMetaTimeoutMs - (this.#clock() - waitStarted),
          );
          if (remainingBudget > 0) {
            await this.#waitForAxBundleAlign(
              newBundleId,
              Math.min(DEFAULT_POST_OPEN_AX_ALIGN_WAIT_MS, remainingBudget),
              signal,
            );
          }
        }
      }

      if (
        this.#onVoiceReceipt &&
        !signal.aborted &&
        !this.#isSecureInputActive()
      ) {
        const applied =
          receipt.ok &&
          receipt.status !== "skipped" &&
          receipt.status !== "error";
        this.#onVoiceReceipt(
          cmd,
          !settledByCompanion ? "unknown" : applied ? "ok" : "failed",
          settledByCompanion && !approvedGrant
            ? built.observedButton
            : undefined,
        );
      }
      const errorText = receipt.ok
        ? undefined
        : (receipt.error ?? receipt.code ?? "execution_failed");
      const result = this.#finishResult(
        cmd,
        startedAt,
        receipt.ok,
        errorText,
        built.landing,
        safetyVerdict,
        receipt.completed_monotonic_ms,
        receipt.post_state?.settled_frame_seq,
        {
          receivedMonotonicMs: receipt.received_monotonic_ms,
          startedMonotonicMs: receipt.started_monotonic_ms,
          observedMonotonicMs: receipt.observed_monotonic_ms,
        },
      );
      if (
        receipt.ok &&
        receipt.post_state?.menu_invoked === true &&
        (cmd.verb === "click" ||
          cmd.verb === "right_click" ||
          cmd.verb === "double_click")
      ) {
        result.menuOpened = true;
      }
      return result;
    }
  }

  async #executeMacHostOpen(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<LiveActionResult> {
    if (signal.aborted) {
      return this.#finishResult(cmd, startedAt, false, "aborted");
    }

    const frameSeq = this.#latestMeta?.seq ?? frame?.companionSeq ?? 0;
    const frameGen = this.#latestMeta?.frame_gen ?? frame?.frameGen ?? 0;
    const captureMonotonicMs =
      this.#latestMeta?.capture_monotonic_ms ?? frame?.captureMonotonicMs;

    if (cmd.verb === "open_url") {
      const url = String(cmd.args.url).trim();
      this.#onStatusLabel?.(
        "working",
        "Opening link...",
        this.#latestMeta?.seq,
        this.#latestAx?.table_id,
      );
      const urlTargetDisplay = this.#findOtherDisplayForBrowser();
      const res = await execFileAsync("open", [url], 5_000, signal);
      if (!res.ok) {
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          res.stderr || "open_url_failed",
        );
      }
      if (this.#transport.isClientConnected && !signal.aborted) {
        if (urlTargetDisplay !== undefined) {
          await this.#switchCaptureToDisplay(urlTargetDisplay, frame, signal);
        } else {
          await this.#waitForFreshFrameMeta(
            frameSeq,
            frameGen,
            captureMonotonicMs,
            this.#postOpenFreshMetaTimeoutMs,
            signal,
            "post_open_activation",
          );
        }
      }
      return this.#finishResult(
        cmd,
        startedAt,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        this.#latestMeta && this.#latestMeta.seq > frameSeq
          ? this.#latestMeta.seq
          : undefined,
      );
    }

    const rawApp = String(cmd.args.app ?? "").trim();
    if (!rawApp) {
      return this.#finishResult(cmd, startedAt, false, "missing_app");
    }
    const resolved = resolveMacAppName(rawApp);
    if (
      isProtectedMacOpenTarget(rawApp) ||
      isProtectedMacOpenTarget(resolved)
    ) {
      return this.#finishResult(cmd, startedAt, false, "protected_app");
    }

    this.#onStatusLabel?.(
      "working",
      `Opening ${resolved}...`,
      this.#latestMeta?.seq,
      this.#latestAx?.table_id,
    );

    const openRes = await execFileAsync(
      "open",
      ["-a", resolved],
      5_000,
      signal,
    );
    let launched = openRes.ok;
    if (!launched && !signal.aborted) {
      // Fallback: if `rawApp` was a bundle ID or path, try `open -b` / `open`
      const altArgs =
        resolved.includes(".") && !resolved.includes(" ")
          ? ["-b", resolved]
          : [resolved];
      const altRes = await execFileAsync("open", altArgs, 5_000, signal);
      launched = altRes.ok;
    }
    if (!launched && !signal.aborted) {
      const escaped = resolved.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const osaRes = await execFileAsync(
        "osascript",
        ["-e", `tell application "${escaped}" to activate`],
        5_000,
        signal,
      );
      launched = osaRes.ok;
    }
    if (!launched) {
      return this.#finishResult(
        cmd,
        startedAt,
        false,
        openRes.stderr || "open_app_failed",
      );
    }

    // Also bring window to foreground cleanly via AppleScript activation.
    if (!signal.aborted) {
      const escaped = resolved.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      await execFileAsync(
        "osascript",
        ["-e", `tell application "${escaped}" to activate`],
        1_500,
        signal,
      ).catch(() => undefined);
    }

    if (this.#transport.isClientConnected && !signal.aborted) {
      const appTargetDisplay = this.#findOtherDisplayForApp(resolved, rawApp);
      if (appTargetDisplay !== undefined) {
        await this.#switchCaptureToDisplay(appTargetDisplay, frame, signal);
      } else {
        await this.#waitForFreshFrameMeta(
          frameSeq,
          frameGen,
          captureMonotonicMs,
          this.#postOpenFreshMetaTimeoutMs,
          signal,
          "post_open_activation",
        );
      }
    }

    return this.#finishResult(
      cmd,
      startedAt,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      this.#latestMeta && this.#latestMeta.seq > frameSeq
        ? this.#latestMeta.seq
        : undefined,
    );
  }

  #findOtherDisplayForApp(
    resolved: string,
    rawApp: string,
  ): number | undefined {
    const meta = this.#latestMeta;
    const windows = meta?.other_display_windows;
    if (!meta || !windows || windows.length === 0) return undefined;
    const needles = [resolved, rawApp]
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0);
    for (const w of windows) {
      if (w.display_id === meta.display_id) continue;
      const appLower = w.app.trim().toLowerCase();
      if (
        needles.some(
          (n) => appLower === n || appLower.includes(n) || n.includes(appLower),
        )
      ) {
        return w.display_id;
      }
    }
    return undefined;
  }

  #findOtherDisplayForBrowser(): number | undefined {
    const meta = this.#latestMeta;
    const windows = meta?.other_display_windows;
    if (!meta || !windows || windows.length === 0) return undefined;
    const browsers = [
      "google chrome",
      "chrome",
      "safari",
      "arc",
      "firefox",
      "microsoft edge",
      "edge",
      "brave",
      "dia",
      "orion",
      "vivaldi",
      "opera",
    ];
    for (const w of windows) {
      if (w.display_id === meta.display_id) continue;
      const appLower = w.app.trim().toLowerCase();
      if (browsers.some((b) => appLower.includes(b))) {
        return w.display_id;
      }
    }
    return undefined;
  }

  /**
   * Non-destructive static peek of a secondary display (`peek_static: true`)
   * without tearing down or replacing the primary display stream.
   */
  async peekSecondaryDisplayStatic(
    targetDisplayId: number,
    signal: AbortSignal,
    options?: {
      readonly tier?: SkydiveTileBudgetTier;
      readonly timeoutMs?: number;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly meta?: MediaFrameMetaData;
    readonly preservedPrimaryDisplayId?: number;
  }> {
    const primaryDisplayId = this.#latestMeta?.display_id;
    if (
      signal.aborted ||
      !this.#transport.isClientConnected ||
      !Number.isInteger(targetDisplayId) ||
      targetDisplayId <= 0
    ) {
      return {
        ok: false,
        ...(primaryDisplayId !== undefined
          ? { preservedPrimaryDisplayId: primaryDisplayId }
          : {}),
      };
    }
    const meta = this.#latestMeta;
    const frameGen = meta?.frame_gen ?? 1;
    const requestId = `peek-static-${this.#randomId()}`;
    const timeoutMs = Math.max(
      50,
      Math.round(
        options?.timeoutMs ?? Math.max(1_500, this.#postOpenFreshMetaTimeoutMs),
      ),
    );
    const waitMeta = new Promise<MediaFrameMetaData | undefined>((resolve) => {
      const onAbort = (): void => {
        if (!this.#secondaryPeekWaiters.delete(waiter)) return;
        clearTimeout(timer);
        resolve(undefined);
      };
      const timer = setTimeout(() => {
        if (!this.#secondaryPeekWaiters.delete(waiter)) return;
        signal.removeEventListener("abort", onAbort);
        resolve(undefined);
      }, timeoutMs);
      timer.unref?.();

      const waiter: SecondaryPeekWaiter = {
        requestId,
        displayId: targetDisplayId,
        resolve,
        timer,
        cleanupAbort: () => signal.removeEventListener("abort", onAbort),
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#secondaryPeekWaiters.add(waiter);
    });

    const sent = this.#transport.sendJson("computer.inspect.request", {
      request_id: requestId,
      tier: options?.tier ?? "standard",
      peek_display_id: targetDisplayId,
      peek_static: true,
      source_frame_gen: frameGen,
    });
    if (!sent) {
      for (const w of [...this.#secondaryPeekWaiters]) {
        if (w.requestId === requestId) {
          this.#secondaryPeekWaiters.delete(w);
          clearTimeout(w.timer);
          w.cleanupAbort();
          w.resolve(undefined);
        }
      }
      return {
        ok: false,
        ...(primaryDisplayId !== undefined
          ? { preservedPrimaryDisplayId: primaryDisplayId }
          : {}),
      };
    }

    const received = await waitMeta;
    return {
      ok: received !== undefined,
      ...(received ? { meta: received } : {}),
      ...(primaryDisplayId !== undefined
        ? { preservedPrimaryDisplayId: primaryDisplayId }
        : {}),
    };
  }

  async #switchCaptureToDisplay(
    targetDisplayId: number,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted || !this.#transport.isClientConnected) return false;
    const meta = this.#latestMeta;
    if (meta?.display_id === targetDisplayId) {
      if (this.#displayLocked) {
        this.#lockedDisplayId = targetDisplayId;
      }
      return true;
    }
    const frameSeq = meta?.seq ?? frame?.companionSeq ?? 0;
    const frameGen = meta?.frame_gen ?? frame?.frameGen ?? 0;
    const captureMonotonicMs =
      meta?.capture_monotonic_ms ?? frame?.captureMonotonicMs;
    if (frameGen <= 0) return false;
    const prevSwitch = this.#switchingDisplayToId;
    this.#switchingDisplayToId = targetDisplayId;
    try {
      const sent = this.#transport.sendJson("computer.inspect.request", {
        request_id: `switch-display-${this.#randomId()}`,
        tier: "standard",
        peek_display_id: targetDisplayId,
        source_frame_gen: frameGen,
      });
      if (!sent) return false;
      const switched = await this.#waitForFreshFrameMeta(
        frameSeq,
        frameGen,
        captureMonotonicMs,
        Math.max(1_500, this.#postOpenFreshMetaTimeoutMs),
        signal,
        "switch_display",
        targetDisplayId,
      );
      if (switched) {
        this.#recordTaskSurfaceRefresh();
        if (this.#displayLocked) {
          this.#lockedDisplayId = targetDisplayId;
        }
      }
      return switched;
    } finally {
      if (this.#switchingDisplayToId === targetDisplayId) {
        this.#switchingDisplayToId = prevSwitch;
      }
    }
  }

  async #executeSwitchDisplay(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<LiveActionResult> {
    if (signal.aborted) {
      return this.#finishResult(cmd, startedAt, false, "aborted");
    }
    const meta = this.#latestMeta;
    const displays = meta?.displays ?? frame?.displays ?? [];
    const currentId = meta?.display_id ?? frame?.activeDisplayId;
    const rawTarget = cmd.args.display;
    let targetId: number | undefined;
    if (
      typeof rawTarget === "number" &&
      Number.isInteger(rawTarget) &&
      rawTarget > 0
    ) {
      targetId = displays.some((d) => d.display_id === rawTarget)
        ? rawTarget
        : displays.find((d) => d.display_id !== currentId)?.display_id;
    } else {
      targetId = displays.find((d) => d.display_id !== currentId)?.display_id;
    }
    if (targetId === undefined) {
      return this.#finishResult(cmd, startedAt, false, "no_other_display");
    }
    if (targetId === currentId) {
      return this.#finishResult(cmd, startedAt, true);
    }
    this.#onStatusLabel?.(
      "working",
      `Switching to Display #${String(targetId)}...`,
      this.#latestMeta?.seq,
      this.#latestAx?.table_id,
    );
    const switched = await this.#switchCaptureToDisplay(
      targetId,
      frame,
      signal,
    );
    if (switched) {
      const frontmostApp = this.#latestMeta?.frontmost_app?.trim();
      this.#lastExplicitSwitchDisplay = {
        displayId: targetId,
        atMs: this.#clock(),
        ...(frontmostApp ? { frontmostApp } : {}),
      };
    }
    return this.#finishResult(
      cmd,
      startedAt,
      switched,
      switched ? undefined : "display_switch_timeout",
    );
  }

  async #releasePulsedKey(
    pulseKey: string,
    sessionId: string,
    leaseEpoch: number,
    leaseGeneration: number,
    target: MediaFrameMetaData | undefined,
  ): Promise<void> {
    if (
      this.#keyLeaseGeneration !== leaseGeneration ||
      !this.#pulsedKeys.has(pulseKey) ||
      this.#leasedKeys.has(pulseKey)
    ) {
      return;
    }
    this.#pulsedKeys.delete(pulseKey);
    this.#pulsedKeyStartedAtMs.delete(pulseKey);
    if (
      this.#getSessionId() !== sessionId ||
      !this.#transport.isClientConnected
    ) {
      return;
    }
    const stillSameContext = (): boolean =>
      this.#keyLeaseGeneration === leaseGeneration &&
      this.#getMode() === "drive" &&
      this.#isCurrentInputLease(sessionId, leaseEpoch) &&
      !this.#isSecureInputActive() &&
      target?.capture_pid === this.#latestMeta?.capture_pid &&
      target?.frontmost_bundle_id === this.#latestMeta?.frontmost_bundle_id &&
      target?.display_id === this.#latestMeta?.display_id &&
      target?.frame_gen === this.#latestMeta?.frame_gen;
    if (!stillSameContext()) {
      if (this.#keyLeaseGeneration === leaseGeneration) {
        await this.#releaseHeldInput("drive");
      }
      return;
    }
    const sendPromise = (async () => {
      const res = await this.#sendSingleStepWithRetries(
        [{ line: `release ${pulseKey}`, verb: "release", args: [pulseKey] }],
        undefined,
        "drive",
        true,
        new AbortController().signal,
        Math.min(this.#receiptTimeoutMs, HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS),
        undefined,
        undefined,
        stillSameContext,
      );
      // If a newer `set_keys` tick mutated or cleared the lease while this
      // release was in flight, never clobber the newer tick's held keys.
      if (this.#keyLeaseGeneration !== leaseGeneration) {
        return;
      }
      if (res.ok) {
        this.#activeHeldKeys.delete(pulseKey);
        if (this.#leasedKeys.size === 0 && this.#pulsedKeys.size === 0) {
          this.#keyLeaseContext = undefined;
        }
      } else {
        await this.#releaseHeldInput("drive");
      }
    })();
    this.#inFlightPulseReleases.set(pulseKey, sendPromise);
    try {
      await sendPromise;
    } finally {
      if (this.#inFlightPulseReleases.get(pulseKey) === sendPromise) {
        this.#inFlightPulseReleases.delete(pulseKey);
      }
    }
  }

  #armKeyLeaseWatchdog(
    ttlMs: number,
    sessionId: string,
    leaseEpoch: number,
    target: MediaFrameMetaData | undefined,
  ): void {
    if (this.#keyLeaseTimer !== undefined) {
      clearTimeout(this.#keyLeaseTimer);
      this.#keyLeaseTimer = undefined;
    }
    if (this.#leasedKeys.size === 0 && this.#pulsedKeys.size === 0) {
      this.#keyLeaseContext = undefined;
      return;
    }
    this.#keyLeaseContext = {
      sessionId,
      leaseEpoch,
      capturePid: target?.capture_pid,
      frontmostBundleId: target?.frontmost_bundle_id,
      displayId: target?.display_id,
      frameGen: target?.frame_gen,
    };
    if (this.#leasedKeys.size === 0) {
      // Pulse-only command: keep `#keyLeaseContext` armed for focus-change
      // auto-release without starting a redundant sustained-lease TTL timer.
      return;
    }
    const timer = setTimeout(() => {
      if (this.#keyLeaseTimer !== timer) return;
      this.#keyLeaseTimer = undefined;
      if (this.#leasedKeys.size === 0) return;
      const released = [...this.#leasedKeys];
      this.#logger.info("skydive.live.async_key_lease", {
        phase: "ttl_expired",
        released,
        ttlMs,
      });
      void this.#releaseHeldInput("drive");
    }, ttlMs);
    timer.unref?.();
    this.#keyLeaseTimer = timer;
  }

  async #executeSetKeys(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<LiveActionResult> {
    const mode = this.#getMode();
    if (mode !== "drive") {
      return this.#finishResult(cmd, startedAt, false, "set_keys_requires_drive");
    }
    if (!this.#transport.isClientConnected) {
      return this.#finishResult(cmd, startedAt, false, "companion_disconnected");
    }

    const rawKeys = String(cmd.args.keys ?? "").trim();
    const desiredKeys: string[] = [];
    if (rawKeys.length > 0) {
      for (const part of rawKeys.split("+")) {
        const safe = normalizeSafeControlKey(part);
        if (!safe) {
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            "unsupported_control_key",
          );
        }
        if (!desiredKeys.includes(safe)) desiredKeys.push(safe);
      }
      if (desiredKeys.length > 2) {
        return this.#finishResult(cmd, startedAt, false, "too_many_keys");
      }
    }

    const rawPulseKey =
      typeof cmd.args.pulseKey === "string" ? cmd.args.pulseKey.trim() : "";
    const pulseKey = rawPulseKey
      ? normalizeSafeControlKey(rawPulseKey)
      : undefined;
    if (rawPulseKey && !pulseKey) {
      return this.#finishResult(cmd, startedAt, false, "invalid_pulse");
    }
    const rawPulseMs = Number(cmd.args.pulseMs ?? LIVE_SET_KEYS_DEFAULT_PULSE_MS);
    const pulseMs = Number.isFinite(rawPulseMs)
      ? Math.min(
          LIVE_SET_KEYS_MAX_PULSE_MS,
          Math.max(LIVE_SET_KEYS_MIN_PULSE_MS, Math.round(rawPulseMs)),
        )
      : LIVE_SET_KEYS_DEFAULT_PULSE_MS;

    const rawTtlMs = Number(cmd.args.ttlMs ?? LIVE_SET_KEYS_DEFAULT_TTL_MS);
    const ttlMs = Number.isFinite(rawTtlMs)
      ? Math.min(
          LIVE_SET_KEYS_MAX_TTL_MS,
          Math.max(LIVE_SET_KEYS_MIN_TTL_MS, Math.round(rawTtlMs)),
        )
      : LIVE_SET_KEYS_DEFAULT_TTL_MS;

    if (desiredKeys.length === 0 && !pulseKey) {
      const released = [...this.#leasedKeys, ...this.#pulsedKeys];
      const ipcSent = released.length > 0 ? 1 : 0;
      if (released.length > 0 || this.hasActiveHeldInput) {
        await this.#releaseHeldInput("drive");
      } else {
        this.#clearKeyLeaseTimers();
      }
      this.#logger.info("skydive.live.async_key_lease", {
        phase: "clear",
        desired: [],
        held: [],
        added: [],
        released,
        ttlMs,
        ipcSent,
      });
      return this.#finishResult(cmd, startedAt, true);
    }

    const sessionId = this.#getSessionId();
    const lease = this.#ensureTaskLease();
    if (!lease) {
      return this.#finishResult(cmd, startedAt, false, "lease_preempted");
    }
    const target = this.#latestMeta;
    const current = (): boolean =>
      this.#getMode() === "drive" &&
      this.#isCurrentInputLease(sessionId, lease.epoch) &&
      !this.#isSecureInputActive(frame) &&
      target?.capture_pid === this.#latestMeta?.capture_pid &&
      target?.frontmost_bundle_id === this.#latestMeta?.frontmost_bundle_id &&
      target?.display_id === this.#latestMeta?.display_id &&
      target?.frame_gen === this.#latestMeta?.frame_gen;

    if (!current()) {
      await this.#releaseHeldInput("drive");
      return this.#finishResult(cmd, startedAt, false, "stale_context");
    }

    // If a prior lease belonged to a different target/window, release first.
    if (
      this.#keyLeaseContext !== undefined &&
      (this.#keyLeaseContext.sessionId !== sessionId ||
        this.#keyLeaseContext.capturePid !== target?.capture_pid ||
        this.#keyLeaseContext.frontmostBundleId !==
          target?.frontmost_bundle_id ||
        this.#keyLeaseContext.displayId !== target?.display_id ||
        this.#keyLeaseContext.frameGen !== target?.frame_gen)
    ) {
      await this.#releaseHeldInput("drive");
    }

    const desiredSet = new Set(desiredKeys);
    const nowMs = this.#clock();
    const SOFT_REASSERT_INTERVAL_MS = 1600;
    const leaseGeneration = ++this.#keyLeaseGeneration;
    const toReassert: string[] = [];
    const toRelease = [...this.#leasedKeys].filter(
      (k) => !desiredSet.has(k) && !this.#pulsedKeys.has(k),
    );
    // Keep at most one active pulsed key at a time (never accumulate distinct
    // pulsed keys across rapid ticks). Release any stale distinct pulsed key
    // that is neither desired as a sustained key nor the new pulseKey.
    const stalePulsedToRelease = [...this.#pulsedKeys].filter(
      (k) => !desiredSet.has(k) && k !== pulseKey,
    );
    for (const k of stalePulsedToRelease) {
      const oldTimer = this.#pulsedKeyTimers.get(k);
      if (oldTimer !== undefined) {
        clearTimeout(oldTimer);
        this.#pulsedKeyTimers.delete(k);
      }
    }
    const toHold: string[] = [];
    for (const k of desiredKeys) {
      if (this.#pulsedKeys.has(k)) {
        // Promote an already-down pulsed key into sustained lease without redundant IPC.
        const existingPulse = this.#pulsedKeyTimers.get(k);
        if (existingPulse !== undefined) {
          clearTimeout(existingPulse);
          this.#pulsedKeyTimers.delete(k);
        }
        this.#pulsedKeys.delete(k);
        this.#pulsedKeyStartedAtMs.delete(k);
        this.#leasedKeys.add(k);
        this.#leasedKeyAssertedAtMs.set(k, nowMs);
      } else if (!this.#leasedKeys.has(k)) {
        toHold.push(k);
      } else {
        const lastAssert = this.#leasedKeyAssertedAtMs.get(k) ?? 0;
        if (nowMs - lastAssert >= SOFT_REASSERT_INTERVAL_MS) {
          toReassert.push(k);
        }
      }
    }

    const releaseTimeout = Math.min(
      this.#receiptTimeoutMs,
      HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS,
    );
    let ipcSent = 0;

    this.#onStatusLabel?.(
      "working",
      this.#describeActionLabel(cmd),
      target?.seq,
      this.#latestAx?.table_id,
    );

    for (const key of stalePulsedToRelease) {
      ipcSent += 1;
      const up = await this.#sendSingleStepWithRetries(
        [{ line: `release ${key}`, verb: "release", args: [key] }],
        undefined,
        "drive",
        true,
        signal,
        releaseTimeout,
        undefined,
        undefined,
        current,
      );
      if (!up.ok) {
        await this.#releaseHeldInput("drive");
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          up.error ?? "pulse_release_failed",
        );
      }
      this.#pulsedKeys.delete(key);
      this.#pulsedKeyStartedAtMs.delete(key);
      this.#activeHeldKeys.delete(key);
    }

    for (const key of toRelease) {
      ipcSent += 1;
      const up = await this.#sendSingleStepWithRetries(
        [{ line: `release ${key}`, verb: "release", args: [key] }],
        undefined,
        "drive",
        true,
        signal,
        releaseTimeout,
        undefined,
        undefined,
        current,
      );
      if (!up.ok) {
        await this.#releaseHeldInput("drive");
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          up.error ?? "release_failed",
        );
      }
      this.#leasedKeys.delete(key);
      this.#leasedKeyAssertedAtMs.delete(key);
      this.#activeHeldKeys.delete(key);
    }

    // Periodically re-assert long-held keys (release + immediate hold, ~2ms)
    // so apps/canvas engines that clear internal key maps on scene resets or
    // respawns receive a fresh keyDown event without OS hardware repeat.
    for (const key of toReassert) {
      ipcSent += 2;
      const up = await this.#sendSingleStepWithRetries(
        [{ line: `release ${key}`, verb: "release", args: [key] }],
        undefined,
        "drive",
        true,
        signal,
        releaseTimeout,
        undefined,
        undefined,
        current,
      );
      if (!up.ok) {
        await this.#releaseHeldInput("drive");
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          up.error ?? "reassert_release_failed",
        );
      }
      this.#leasedKeys.delete(key);
      this.#activeHeldKeys.delete(key);
      const down = await this.#sendSingleStepWithRetries(
        [{ line: `hold ${key}`, verb: "hold", args: [key] }],
        undefined,
        "drive",
        true,
        signal,
        this.#receiptTimeoutMs,
        undefined,
        key,
        current,
      );
      if (!down.ok) {
        await this.#releaseHeldInput("drive");
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          down.error ?? "reassert_hold_failed",
        );
      }
      this.#leasedKeys.add(key);
      this.#leasedKeyAssertedAtMs.set(key, this.#clock());
      this.#activeHeldKeys.add(key);
    }

    for (const key of toHold) {
      const pendingRelease = this.#inFlightPulseReleases.get(key);
      if (pendingRelease) {
        await pendingRelease;
      }
      ipcSent += 1;
      const down = await this.#sendSingleStepWithRetries(
        [{ line: `hold ${key}`, verb: "hold", args: [key] }],
        undefined,
        "drive",
        true,
        signal,
        this.#receiptTimeoutMs,
        undefined,
        key,
        current,
      );
      if (!down.ok) {
        await this.#releaseHeldInput("drive");
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          down.error ?? "hold_failed",
        );
      }
      this.#leasedKeys.add(key);
      this.#leasedKeyAssertedAtMs.set(key, this.#clock());
      this.#activeHeldKeys.add(key);
    }

    let firedPulseKey: string | undefined;
    if (pulseKey && !desiredSet.has(pulseKey)) {
      const pendingRelease = this.#inFlightPulseReleases.get(pulseKey);
      if (pendingRelease) {
        await pendingRelease;
      }
      const pulseNow = this.#clock();
      const pulseStartedAt = this.#pulsedKeyStartedAtMs.get(pulseKey);
      // Edge-triggered actions (e.g. jump/fire) cannot re-trigger while the key
      // stays continuously held across landings. Once a pulse has already been
      // held long enough for a full-height arc (>= 280 ms), cleanly release and
      // re-press so consecutive pulse ticks produce a fresh keyDown edge.
      if (
        this.#pulsedKeys.has(pulseKey) &&
        pulseStartedAt !== undefined &&
        pulseNow - pulseStartedAt >= 280
      ) {
        const oldTimer = this.#pulsedKeyTimers.get(pulseKey);
        if (oldTimer !== undefined) {
          clearTimeout(oldTimer);
          this.#pulsedKeyTimers.delete(pulseKey);
        }
        ipcSent += 1;
        const up = await this.#sendSingleStepWithRetries(
          [{ line: `release ${pulseKey}`, verb: "release", args: [pulseKey] }],
          undefined,
          "drive",
          true,
          signal,
          releaseTimeout,
          undefined,
          undefined,
          current,
        );
        if (!up.ok) {
          await this.#releaseHeldInput("drive");
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            up.error ?? "pulse_rearm_release_failed",
          );
        }
        this.#pulsedKeys.delete(pulseKey);
        this.#pulsedKeyStartedAtMs.delete(pulseKey);
        this.#activeHeldKeys.delete(pulseKey);
      }
      if (!this.#pulsedKeys.has(pulseKey)) {
        ipcSent += 1;
        const down = await this.#sendSingleStepWithRetries(
          [{ line: `hold ${pulseKey}`, verb: "hold", args: [pulseKey] }],
          undefined,
          "drive",
          true,
          signal,
          this.#receiptTimeoutMs,
          undefined,
          pulseKey,
          current,
        );
        if (!down.ok) {
          await this.#releaseHeldInput("drive");
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            down.error ?? "pulse_hold_failed",
          );
        }
        this.#pulsedKeys.add(pulseKey);
        this.#pulsedKeyStartedAtMs.set(pulseKey, this.#clock());
        this.#activeHeldKeys.add(pulseKey);
      }
      firedPulseKey = pulseKey;
      const prevTimer = this.#pulsedKeyTimers.get(pulseKey);
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
      }
      const pulseTimer = setTimeout(() => {
        if (this.#pulsedKeyTimers.get(pulseKey) === pulseTimer) {
          this.#pulsedKeyTimers.delete(pulseKey);
        }
        void this.#releasePulsedKey(
          pulseKey,
          sessionId,
          lease.epoch,
          leaseGeneration,
          target,
        );
      }, pulseMs);
      pulseTimer.unref?.();
      this.#pulsedKeyTimers.set(pulseKey, pulseTimer);
    }

    // Re-verify context after async `hold`/`pulse` receipts return: if focus,
    // display, frame_gen, or secure_input changed while the initial `hold` was
    // in flight, release immediately so keys never stick down in the new app.
    if (signal.aborted || !current()) {
      await this.#releaseHeldInput("drive");
      return this.#finishResult(
        cmd,
        startedAt,
        false,
        signal.aborted ? "aborted" : "stale_context",
      );
    }

    this.#armKeyLeaseWatchdog(ttlMs, sessionId, lease.epoch, target);

    this.#logger.info("skydive.live.async_key_lease", {
      phase: "update",
      desired: desiredKeys,
      held: [...this.#leasedKeys],
      added: toHold,
      released: toRelease,
      ...(toReassert.length > 0 ? { reasserted: toReassert } : {}),
      ...(firedPulseKey ? { pulseKey: firedPulseKey, pulseMs } : {}),
      ttlMs,
      ipcSent,
    });
    return this.#finishResult(cmd, startedAt, true);
  }

  // Keep all four edges bound to the original target and lease. A missing
  // receipt can mean a physical key is down, even on the very first edge.
  async #executeMovementPair(
    cmd: LiveCommand,
    [first, second]: [string, string],
    frame: LiveFrame | undefined,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<LiveActionResult> {
    const ms = Number(cmd.args.ms);
    if (!Number.isFinite(ms))
      return this.#finishResult(cmd, startedAt, false, "invalid_ms");
    const sessionId = this.#getSessionId();
    const target = this.#latestMeta;
    const lease = this.#ensureTaskLease();
    if (!lease)
      return this.#finishResult(cmd, startedAt, false, "lease_preempted");
    const current = () =>
      this.#getMode() === "drive" &&
      this.#isCurrentInputLease(sessionId, lease.epoch) &&
      !this.#isSecureInputActive(frame) &&
      target?.capture_pid === this.#latestMeta?.capture_pid &&
      target?.frontmost_bundle_id === this.#latestMeta?.frontmost_bundle_id &&
      target?.display_id === this.#latestMeta?.display_id &&
      target?.frame_gen === this.#latestMeta?.frame_gen;
    const edge = (verb: "hold" | "release", key: string) =>
      this.#sendSingleStepWithRetries(
        [{ line: `${verb} ${key}`, verb, args: [key] }],
        frame,
        "drive",
        true,
        signal,
        verb === "release"
          ? Math.min(
              this.#receiptTimeoutMs,
              HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS,
            )
          : this.#receiptTimeoutMs,
        undefined,
        verb === "hold" ? key : undefined,
        current,
      );
    this.#onStatusLabel?.(
      "working",
      this.#describeActionLabel(cmd),
      target?.seq,
      this.#latestAx?.table_id,
    );
    try {
      for (const key of [first, second]) {
        const down = await edge("hold", key);
        if (!down.ok)
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            down.error ?? "hold_failed",
          );
      }
      if (!current())
        return this.#finishResult(cmd, startedAt, false, "stale_context");
      await this.#sleepInterruptible(
        Math.min(HOLD_KEY_MAX_MS, Math.max(HOLD_KEY_MIN_MS, Math.round(ms))),
        signal,
      );
      for (const key of [second, first]) {
        const up = await edge("release", key);
        if (!up.ok)
          return this.#finishResult(
            cmd,
            startedAt,
            false,
            up.error ?? "release_failed",
          );
        this.#activeHeldKeys.delete(key);
      }
      return this.#finishResult(cmd, startedAt, true);
    } finally {
      // Only the original drive session can own this pair. Even if the UI
      // switched to guide, the cleanup payload must identify that hold.
      if (this.hasActiveHeldInput && this.#getSessionId() === sessionId)
        await this.#releaseHeldInput("drive");
    }
  }

  async #executeHoldKey(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
    startedAt: number,
    approvedGrant?: ApprovedGuardianGrant,
  ): Promise<LiveActionResult> {
    const key = String(cmd.args.key ?? "")
      .trim()
      .toLowerCase();
    if (!key) {
      return this.#finishResult(cmd, startedAt, false, "missing_key");
    }
    const rawMs = Number(cmd.args.ms ?? 200);
    const holdMs = Number.isFinite(rawMs)
      ? Math.min(HOLD_KEY_MAX_MS, Math.max(HOLD_KEY_MIN_MS, Math.round(rawMs)))
      : 200;

    const mode = this.#getMode();
    if (mode === "dry-run" && !this.#transport.isClientConnected) {
      return this.#finishResult(cmd, startedAt, true);
    }
    if (!this.#transport.isClientConnected) {
      return this.#finishResult(
        cmd,
        startedAt,
        false,
        "companion_disconnected",
      );
    }

    const needsLease = mode === "drive" || mode === "background";
    if (needsLease && !this.#ensureTaskLease()) {
      return this.#finishResult(cmd, startedAt, false, "lease_preempted");
    }

    this.#onStatusLabel?.(
      "working",
      this.#describeActionLabel(cmd),
      this.#latestMeta?.seq,
      this.#latestAx?.table_id,
    );
    const downItems: readonly ComputerCommandItem[] = approvedGrant
      ? [approvedGrant.command]
      : [{ line: `hold ${key}`, verb: "hold", args: [key] }];
    const downRes = await this.#sendSingleStepWithRetries(
      downItems,
      frame,
      mode,
      needsLease,
      signal,
      this.#receiptTimeoutMs,
      approvedGrant,
      key,
    );
    if (!downRes.sent || (!downRes.ok && !signal.aborted)) {
      if (
        downRes.sent &&
        downRes.error !== "effect_unknown" &&
        downRes.error !== "command_result_timeout"
      ) {
        this.#activeHeldKeys.delete(key);
      }
      return this.#finishResult(
        cmd,
        startedAt,
        false,
        downRes.error ?? "execution_failed",
      );
    }

    let releaseRes: {
      readonly sent: boolean;
      readonly ok: boolean;
      readonly error?: string;
    } = { sent: false, ok: false, error: "not_released" };

    try {
      if (!signal.aborted && downRes.ok) {
        await this.#sleepInterruptible(holdMs, signal);
      }
    } finally {
      if (this.#transport.isClientConnected) {
        const releaseSignal = new AbortController().signal;
        const releaseTimeout = signal.aborted
          ? Math.min(
              this.#receiptTimeoutMs,
              HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS,
            )
          : this.#receiptTimeoutMs;
        const upItems: readonly ComputerCommandItem[] = [
          { line: `release ${key}`, verb: "release", args: [key] },
        ];
        releaseRes = await this.#sendSingleStepWithRetries(
          upItems,
          frame,
          mode,
          needsLease,
          releaseSignal,
          releaseTimeout,
        );
        if (releaseRes.ok) {
          this.#activeHeldKeys.delete(key);
        }
      }
    }

    if (signal.aborted) {
      return this.#finishResult(cmd, startedAt, false, "aborted");
    }
    if (!releaseRes.ok) {
      return this.#finishResult(
        cmd,
        startedAt,
        false,
        releaseRes.error ?? "release_failed",
      );
    }
    return this.#finishResult(cmd, startedAt, true);
  }

  async #sendSingleStepWithRetries(
    cmds: readonly ComputerCommandItem[],
    frame: LiveFrame | undefined,
    mode: SkydiveMode,
    needsLease: boolean,
    signal: AbortSignal,
    receiptTimeoutMs: number,
    approvedGrant?: ApprovedGuardianGrant,
    heldKey?: string,
    pairCurrent?: () => boolean,
  ): Promise<{
    readonly sent: boolean;
    readonly ok: boolean;
    readonly error?: string;
  }> {
    let retriedLease = false;
    let retriedContext = false;
    const summary = cmds.map((c) => c.line).join("; ");

    while (true) {
      if (signal.aborted) {
        return { sent: false, ok: false, error: "aborted" };
      }
      if (!this.#transport.isClientConnected) {
        return { sent: false, ok: false, error: "companion_disconnected" };
      }
      if (pairCurrent && !pairCurrent()) {
        return { sent: false, ok: false, error: "stale_context" };
      }
      if (needsLease && !pairCurrent && !this.#ensureTaskLease()) {
        return { sent: false, ok: false, error: "lease_preempted" };
      }

      const cmdId = approvedGrant?.cmdId ?? this.#randomId();
      const sessionId = this.#getSessionId();
      const leaseEpoch = this.#taskLease?.epoch;

      const pairRelease = pairCurrent && heldKey === undefined;
      if (
        !pairRelease &&
        needsLease &&
        mode === "drive" &&
        this.#onBeforePhysicalInput
      ) {
        const barrier = await this.#onBeforePhysicalInput({
          cmdId,
          summary,
          mode,
          signal,
        });
        if (signal.aborted) {
          return { sent: false, ok: false, error: "aborted" };
        }
        if (this.#getMode() !== "drive") {
          return { sent: false, ok: false, error: "mode_changed" };
        }
        if (barrier && barrier.allowed === false) {
          return {
            sent: false,
            ok: false,
            error: barrier.reason ?? "foreground_lease_denied",
          };
        }
      }
      if (needsLease && !this.#isCurrentInputLease(sessionId, leaseEpoch)) {
        return { sent: false, ok: false, error: "lease_preempted" };
      }

      if (pairCurrent && !pairCurrent()) {
        return { sent: false, ok: false, error: "stale_context" };
      }
      const frameSeq = this.#resolveDispatchFrameSeq(
        frame,
        cmds,
        approvedGrant,
        undefined,
        retriedContext,
      );
      const frameGen =
        approvedGrant?.frameGen ??
        this.#latestMeta?.frame_gen ??
        frame?.frameGen ??
        0;
      const captureMonotonicMs = this.#resolveDispatchCaptureMonotonicMs(
        frame,
        retriedContext,
      );
      const preDispatchLatestMono =
        this.#latestMeta?.capture_monotonic_ms ?? captureMonotonicMs;
      const captureNtpMs = this.#latestMeta?.capture_ntp_ms;
      const payload: ComputerCommandsData = {
        cmd_id: cmdId,
        ...(approvedGrant ? { check_id: approvedGrant.checkId } : {}),
        ...(approvedGrant?.inputCapturePid !== undefined
          ? { input_capture_pid: approvedGrant.inputCapturePid }
          : {}),
        mode,
        frame_seq: frameSeq,
        frame_gen: frameGen,
        batch_seq: ++this.#batchSeq,
        ...(captureMonotonicMs !== undefined &&
        Number.isFinite(captureMonotonicMs)
          ? { input_capture_monotonic_ms: captureMonotonicMs }
          : {}),
        ...(captureNtpMs !== undefined && Number.isFinite(captureNtpMs)
          ? { input_capture_ntp_ms: captureNtpMs }
          : {}),
        ...(needsLease && this.#taskLease
          ? { lease_epoch: this.#taskLease.epoch }
          : {}),
        ...(approvedGrant?.targetBundleId
          ? { target_bundle_id: approvedGrant.targetBundleId }
          : mode === "background" && this.#latestMeta?.frontmost_bundle_id
            ? { target_bundle_id: this.#latestMeta.frontmost_bundle_id }
            : {}),
        cmds,
      };

      const releaseInput =
        needsLease && this.#taskLease
          ? this.#leaseManager.reserveInput(this.#taskLease)
          : undefined;
      if (needsLease && !releaseInput) {
        return { sent: false, ok: false, error: "lease_preempted" };
      }
      this.#pinSessionInput(sessionId, releaseInput, cmdId);
      this.#onBeforeDispatch?.(cmdId, summary);

      const receiptPromise = this.#waitForReceipt(
        cmdId,
        signal,
        receiptTimeoutMs,
      );
      if (heldKey !== undefined) {
        this.#anyHeldDuringTask = true;
        this.#activeHeldKeys.add(heldKey);
      }
      const sent = this.#transport.sendJson("computer.commands", payload);
      if (!sent) {
        this.#cancelReceiptWaiter(cmdId);
        this.#settleSessionInput(sessionId, releaseInput, cmdId);
        this.#onAbortDispatch?.(cmdId);
        return { sent: false, ok: false, error: "companion_send_failed" };
      }

      const { receipt, settledByCompanion } = await receiptPromise;
      if (settledByCompanion) {
        this.#settleSessionInput(sessionId, releaseInput, cmdId);
      }
      const code = receipt.code ?? receipt.error;

      if (
        !pairCurrent &&
        !receipt.ok &&
        needsLease &&
        !retriedLease &&
        !signal.aborted &&
        (code === "stale_lease_epoch" || receipt.error === "stale_lease_epoch")
      ) {
        retriedLease = true;
        const reacquired = this.#acquireTaskLease(true);
        if (!reacquired) {
          return { sent: true, ok: false, error: "stale_lease_epoch" };
        }
        continue;
      }

      if (
        !pairCurrent &&
        !receipt.ok &&
        !retriedContext &&
        !signal.aborted &&
        receipt.error !== "user_input_superseded_frame" &&
        (code === "stale_context" ||
          receipt.error === "stale_context" ||
          code === "stale_display_frame")
      ) {
        if (this.#isScreenCaptureAvailable?.() === false) {
          return { sent: true, ok: false, error: "screen_recording_denied" };
        }
        retriedContext = true;
        await this.#waitForFreshFrameMeta(
          frameSeq,
          frameGen,
          preDispatchLatestMono,
          this.#staleContextFreshMetaTimeoutMs,
          signal,
          code === "stale_display_frame"
            ? "stale_display_frame_retry"
            : "stale_context_retry",
        );
        continue;
      }

      return {
        sent: true,
        ok: receipt.ok,
        ...(receipt.ok
          ? {}
          : { error: receipt.error ?? receipt.code ?? "execution_failed" }),
      };
    }
  }

  #sleepInterruptible(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  #buildGuiCommands(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    options?: { readonly skipAxSnap?: boolean },
  ): BuiltGuiCommands | undefined {
    const defaultDisplayId =
      frame?.activeDisplayId ?? this.#latestMeta?.display_id;
    const makeTarget = (
      gx: number,
      gy: number,
      overrideDisplayId?: number,
    ): ComputerCommandTargetPoint => {
      const resolvedDisplay = overrideDisplayId ?? defaultDisplayId;
      return {
        x: gx,
        y: gy,
        ...(resolvedDisplay !== undefined ? { display: resolvedDisplay } : {}),
        space: "points",
      };
    };

    switch (cmd.verb) {
      case "open_app": {
        const rawApp = String(cmd.args.app ?? "").trim();
        const app =
          this.#targetOs === "windows"
            ? resolveWindowsAppName(rawApp)
            : resolveMacAppName(rawApp);
        return {
          cmds: [
            {
              line: `open ${JSON.stringify(app)}`,
              verb: "open",
              args: [app],
            },
          ],
          holdsInput: false,
          releasesMouse: false,
        };
      }

      case "open_url": {
        const url = String(cmd.args.url ?? "").trim();
        return {
          cmds: [
            {
              line: `open ${JSON.stringify(url)}`,
              verb: "open",
              args: [url],
            },
          ],
          holdsInput: false,
          releasesMouse: false,
        };
      }

      case "window": {
        const op = String(cmd.args.op ?? "")
          .trim()
          .toLowerCase();
        const rawApp =
          typeof cmd.args.app === "string" ? cmd.args.app.trim() : "";
        const app = rawApp
          ? this.#targetOs === "windows"
            ? resolveWindowsAppName(rawApp)
            : resolveMacAppName(rawApp)
          : "";
        const appSuffix = app ? [app] : [];
        if (op === "snap") {
          const position = String(cmd.args.position ?? "center").trim();
          const wireArgs: (string | number)[] = [
            "snap",
            position,
            ...appSuffix,
          ];
          return {
            cmds: [
              {
                line: app
                  ? `window snap ${position} ${JSON.stringify(app)}`
                  : `window snap ${position}`,
                verb: "window",
                args: wireArgs,
              },
            ],
            holdsInput: false,
            releasesMouse: false,
          };
        }
        if (op === "scale") {
          const sx = Number(cmd.args.sx ?? 1);
          const sy = Number(cmd.args.sy ?? sx);
          const wireArgs: (string | number)[] = ["scale", sx, sy, ...appSuffix];
          return {
            cmds: [
              {
                line: app
                  ? `window scale ${String(sx)} ${String(sy)} ${JSON.stringify(app)}`
                  : `window scale ${String(sx)} ${String(sy)}`,
                verb: "window",
                args: wireArgs,
              },
            ],
            holdsInput: false,
            releasesMouse: false,
          };
        }
        if (op === "nudge") {
          const direction = String(cmd.args.direction ?? "right").trim();
          const percent = Number(cmd.args.percent ?? 15);
          const wireArgs: (string | number)[] = [
            "nudge",
            direction,
            percent,
            ...appSuffix,
          ];
          return {
            cmds: [
              {
                line: app
                  ? `window nudge ${direction} ${String(percent)} ${JSON.stringify(app)}`
                  : `window nudge ${direction} ${String(percent)}`,
                verb: "window",
                args: wireArgs,
              },
            ],
            holdsInput: false,
            releasesMouse: false,
          };
        }
        if (op === "rect") {
          const x = Number(cmd.args.x ?? 0);
          const y = Number(cmd.args.y ?? 0);
          const w = Number(cmd.args.width ?? 0);
          const h = Number(cmd.args.height ?? 0);
          const topLeft = this.#projectPoint(x, y, frame);
          const bottomRight = this.#projectPoint(x + w, y + h, frame);
          const gw = Math.max(1, round2(bottomRight.gx - topLeft.gx));
          const gh = Math.max(1, round2(bottomRight.gy - topLeft.gy));
          const wireArgs: (string | number)[] = [
            "rect",
            topLeft.gx,
            topLeft.gy,
            gw,
            gh,
            ...appSuffix,
          ];
          return {
            cmds: [
              {
                line: app
                  ? `window rect ${String(topLeft.gx)} ${String(topLeft.gy)} ${String(gw)} ${String(gh)} ${JSON.stringify(app)}`
                  : `window rect ${String(topLeft.gx)} ${String(topLeft.gy)} ${String(gw)} ${String(gh)}`,
                verb: "window",
                args: wireArgs,
                target: makeTarget(topLeft.gx, topLeft.gy, topLeft.displayId),
              },
            ],
            holdsInput: false,
            releasesMouse: false,
          };
        }
        return undefined;
      }

      case "move": {
        const pt = this.#projectPointerPoint(
          Number(cmd.args.x ?? 0),
          Number(cmd.args.y ?? 0),
          frame,
        );
        return {
          cmds: [
            {
              line: `move ${String(pt.gx)} ${String(pt.gy)}`,
              verb: "move",
              args: [pt.gx, pt.gy],
              target: makeTarget(pt.gx, pt.gy, pt.displayId),
            },
          ],
          landing: [pt.frameX, pt.frameY],
          holdsInput: false,
          releasesMouse: false,
        };
      }

      case "click":
      case "right_click":
      case "double_click": {
        const rawX = Number(cmd.args.x ?? 0);
        const rawY = Number(cmd.args.y ?? 0);
        const pt = this.#projectPointerPoint(rawX, rawY, frame);
        const isDouble = cmd.verb === "double_click";
        const button =
          cmd.verb === "right_click"
            ? "right"
            : typeof cmd.args.button === "string"
              ? cmd.args.button.toLowerCase()
              : "left";

        const axMatch =
          options?.skipAxSnap || cmd.verb === "right_click" || button !== "left"
            ? undefined
            : this.#resolveAxHit(pt.gx, pt.gy, cmd.exactControl);
        if (axMatch) {
          const [bx, by, bw, bh] = axMatch.element.bounds;
          // Windows UIA may expose the arrow and the main action or edit
          // area as a single split button or combo box.
          const compound =
            this.#targetOs === "windows" &&
            (axMatch.element.role === "AXMenuButton" ||
              axMatch.element.role === "AXPopUpButton");
          const preservePoint =
            !cmd.exactControl &&
            this.#getMode() === "drive" &&
            (compound || POSITIONAL_AX_ROLES.has(axMatch.element.role));
          // Windows center() uses integer division for element bounds.
          const center = this.#targetOs === "windows" ? Math.floor : round2;
          const centerX = center(bx + bw / 2);
          const centerY = center(by + bh / 2);
          const cx = preservePoint ? pt.gx : centerX;
          const cy = preservePoint ? pt.gy : centerY;
          const snappedLanding = this.#unprojectGlobalPoint(cx, cy, frame);
          const wireVerb = isDouble ? "double" : "click";
          const wireArgs = isDouble
            ? [`#${String(axMatch.element.n)}`]
            : [`#${String(axMatch.element.n)}`, button];
          const wireLine = isDouble
            ? `double #${String(axMatch.element.n)}`
            : `click #${String(axMatch.element.n)} ${button}`;
          return {
            cmds: [
              {
                line: wireLine,
                verb: wireVerb,
                args: wireArgs,
                element: {
                  table_id: axMatch.tableId,
                  index: axMatch.element.n,
                  ...(preservePoint ? { preserve_point: true } : {}),
                },
                target: makeTarget(cx, cy, pt.displayId),
                click_count: isDouble ? 2 : 1,
              },
            ],
            ...(compound && preservePoint
              ? { compoundCenter: makeTarget(centerX, centerY, pt.displayId) }
              : {}),
            observedButton:
              this.#onVoiceReceipt &&
              axMatch.element.role === "AXButton" &&
              axMatch.element.enabled !== false
                ? axMatch.element.name?.trim().slice(0, 48)
                : undefined,
            landing: snappedLanding,
            holdsInput: false,
            releasesMouse: button === "left",
          };
        }

        if (isDouble) {
          return {
            cmds: [
              {
                line: `double ${String(pt.gx)} ${String(pt.gy)}`,
                verb: "double",
                args: [pt.gx, pt.gy],
                target: makeTarget(pt.gx, pt.gy, pt.displayId),
                click_count: 2,
              },
            ],
            landing: [pt.frameX, pt.frameY],
            holdsInput: false,
            releasesMouse: true,
          };
        }

        return {
          cmds: [
            {
              line:
                button === "left"
                  ? `click ${String(pt.gx)} ${String(pt.gy)}`
                  : `click ${String(pt.gx)} ${String(pt.gy)} ${button}`,
              verb: "click",
              args: [pt.gx, pt.gy, button],
              target: makeTarget(pt.gx, pt.gy, pt.displayId),
              click_count: 1,
            },
          ],
          landing: [pt.frameX, pt.frameY],
          holdsInput: false,
          releasesMouse: button === "left",
        };
      }

      case "drag": {
        const start = this.#projectPointerPoint(
          Number(cmd.args.x1 ?? 0),
          Number(cmd.args.y1 ?? 0),
          frame,
        );
        const end = this.#projectPointerPoint(
          Number(cmd.args.x2 ?? 0),
          Number(cmd.args.y2 ?? 0),
          frame,
        );
        return {
          cmds: [
            {
              line: `drag ${String(start.gx)} ${String(start.gy)} ${String(end.gx)} ${String(end.gy)}`,
              verb: "drag",
              args: [start.gx, start.gy, end.gx, end.gy],
              target: makeTarget(start.gx, start.gy, start.displayId),
              end_target: makeTarget(end.gx, end.gy, end.displayId),
            },
          ],
          landing: [end.frameX, end.frameY],
          holdsInput: true,
          releasesMouse: true,
          preDownTarget: { gx: start.gx, gy: start.gy },
        };
      }

      case "mouse_down": {
        const pt = this.#projectPointerPoint(
          Number(cmd.args.x ?? 0),
          Number(cmd.args.y ?? 0),
          frame,
        );
        const target = makeTarget(pt.gx, pt.gy, pt.displayId);
        return {
          cmds: [
            {
              line: `move ${String(pt.gx)} ${String(pt.gy)}`,
              verb: "move",
              args: [pt.gx, pt.gy],
              target,
            },
            {
              line: "hold mouse left",
              verb: "hold",
              args: ["mouse", "left"],
              target,
            },
          ],
          landing: [pt.frameX, pt.frameY],
          holdsInput: true,
          releasesMouse: false,
          preDownTarget: { gx: pt.gx, gy: pt.gy },
        };
      }

      case "mouse_up": {
        const pt = this.#projectPointerPoint(
          Number(cmd.args.x ?? 0),
          Number(cmd.args.y ?? 0),
          frame,
        );
        const target = makeTarget(pt.gx, pt.gy, pt.displayId);
        return {
          cmds: [
            {
              line: `move ${String(pt.gx)} ${String(pt.gy)}`,
              verb: "move",
              args: [pt.gx, pt.gy],
              target,
            },
            {
              line: "release mouse left",
              verb: "release",
              args: ["mouse", "left"],
              target,
            },
          ],
          landing: [pt.frameX, pt.frameY],
          holdsInput: false,
          releasesMouse: true,
        };
      }

      case "scroll": {
        const pt = this.#projectPointerPoint(
          Number(cmd.args.x ?? 0),
          Number(cmd.args.y ?? 0),
          frame,
        );
        const notchUnit = this.#targetOs === "windows" ? 120 : 60;
        const normalizeScrollDelta = (raw: unknown): number => {
          const v = Math.round(Number(raw ?? 0));
          if (v === 0) return 0;
          // Small values (1..20) represent wheel notches from the VLM; scale to
          // Win32 WHEEL_DELTA (120) on Windows and ~60 px per notch on macOS.
          return Math.abs(v) <= 20 ? v * notchUnit : v;
        };
        const dx = normalizeScrollDelta(cmd.args.dx);
        const dy = normalizeScrollDelta(cmd.args.dy);
        return {
          cmds: [
            {
              line: `scroll ${String(pt.gx)} ${String(pt.gy)} ${String(dx)} ${String(dy)}`,
              verb: "scroll",
              args: [pt.gx, pt.gy, dx, dy],
              target: makeTarget(pt.gx, pt.gy, pt.displayId),
            },
          ],
          landing: [pt.frameX, pt.frameY],
          holdsInput: false,
          releasesMouse: false,
        };
      }

      case "type": {
        const text = String(cmd.args.text ?? "");
        return {
          cmds: [
            {
              line: `type ${JSON.stringify(text)}`,
              verb: "type",
              args: [text],
            },
          ],
          holdsInput: false,
          releasesMouse: false,
        };
      }

      case "press": {
        const key = String(cmd.args.key ?? "")
          .trim()
          .toLowerCase();
        return {
          cmds: [
            {
              line: `press ${key}`,
              verb: "press",
              args: [key],
            },
          ],
          holdsInput: key.includes("+"),
          releasesMouse: false,
        };
      }

      case "hotkey": {
        const keys = String(cmd.args.keys ?? "")
          .trim()
          .toLowerCase();
        return {
          cmds: [
            {
              line: `press ${keys}`,
              verb: "press",
              args: [keys],
            },
          ],
          holdsInput: true,
          releasesMouse: false,
        };
      }

      case "set_keys": {
        const rawKeys = String(cmd.args.keys ?? "").trim();
        const keys = rawKeys
          ? rawKeys
              .split("+")
              .map((k) => k.trim().toLowerCase())
              .filter(Boolean)
          : [];
        const pulseKey =
          typeof cmd.args.pulseKey === "string"
            ? cmd.args.pulseKey.trim().toLowerCase()
            : "";
        const allKeys = [...keys, ...(pulseKey ? [pulseKey] : [])];
        if (allKeys.length === 0) {
          return {
            cmds: [{ line: "release all", verb: "release", args: ["all"] }],
            holdsInput: false,
            releasesMouse: false,
          };
        }
        return {
          cmds: allKeys.map((k) => ({
            line: `hold ${k}`,
            verb: "hold",
            args: [k],
          })),
          holdsInput: true,
          releasesMouse: false,
        };
      }

      case "key_down": {
        const key = String(cmd.args.key ?? "")
          .trim()
          .toLowerCase();
        if (!key) return undefined;
        return {
          cmds: [
            {
              line: `hold ${key}`,
              verb: "hold",
              args: [key],
            },
          ],
          holdsInput: true,
          releasesMouse: false,
        };
      }

      case "key_up": {
        const key = String(cmd.args.key ?? "")
          .trim()
          .toLowerCase();
        if (!key) return undefined;
        return {
          cmds: [
            {
              line: `release ${key}`,
              verb: "release",
              args: [key],
            },
          ],
          holdsInput: false,
          releasesMouse: false,
        };
      }

      case "stroke": {
        const rawPts = Array.isArray(cmd.args.points) ? cmd.args.points : [];
        const pairs: Array<[number, number]> = [];
        for (let i = 0; i + 1 < rawPts.length; i += 2) {
          pairs.push([Number(rawPts[i]!), Number(rawPts[i + 1]!)]);
        }
        return this.#buildPolylineDragCommands(pairs, frame, makeTarget, {
          smoothCatmullRom: true,
        });
      }

      case "circle": {
        const cx = Number(cmd.args.cx ?? 0);
        const cy = Number(cmd.args.cy ?? 0);
        const r = Number(cmd.args.r ?? 16);
        let pairs: Array<[number, number]>;
        if (this.#getCoordinateSpace() === "norm1000") {
          const { frameW, frameH } = this.#resolveFrameMosaicGeometry(frame);
          const ry = r * (frameW / Math.max(1, frameH));
          pairs = sampleEllipseFramePoints(
            cx,
            cy,
            r,
            ry,
            0,
            typeof cmd.args.segments === "number" &&
              Number.isFinite(cmd.args.segments)
              ? Math.min(64, Math.max(8, Math.round(cmd.args.segments)))
              : DEFAULT_SHAPE_SEGMENTS,
          );
        } else {
          pairs = sampleCircleFramePoints(cx, cy, r, cmd.args.segments);
        }
        return this.#buildPolylineDragCommands(pairs, frame, makeTarget, {
          smoothCatmullRom: false,
        });
      }

      case "ellipse": {
        const pairs = sampleEllipseFramePoints(
          Number(cmd.args.cx ?? 0),
          Number(cmd.args.cy ?? 0),
          Number(cmd.args.rx ?? 20),
          Number(cmd.args.ry ?? 12),
          cmd.args.angle,
          DEFAULT_SHAPE_SEGMENTS,
        );
        return this.#buildPolylineDragCommands(pairs, frame, makeTarget, {
          smoothCatmullRom: false,
        });
      }

      default:
        return undefined;
    }
  }

  #buildPolylineDragCommands(
    framePairs: ReadonlyArray<readonly [number, number]>,
    frame: LiveFrame | undefined,
    makeTarget: (
      gx: number,
      gy: number,
      overrideDisplayId?: number,
    ) => ComputerCommandTargetPoint,
    options?: { readonly smoothCatmullRom?: boolean },
  ): BuiltGuiCommands | undefined {
    if (framePairs.length < 2) return undefined;
    const projected = framePairs.map(([fx, fy]) =>
      this.#projectPointerPoint(fx, fy, frame),
    );
    const first = projected[0]!;
    const last = projected[projected.length - 1]!;
    const displayId = first.displayId;

    const globalPairs: Array<[number, number]> = projected.map((p) => [
      p.gx,
      p.gy,
    ]);
    const pathPoints =
      options?.smoothCatmullRom !== false
        ? interpolateCentripetalCatmullRom(globalPairs, {
            stepPx: 10,
            alpha: 0.5,
            maxPoints: MAX_DRAG_WAYPOINTS,
          })
        : globalPairs.slice(0, MAX_DRAG_WAYPOINTS);

    const waypoints: ComputerCommandTargetPoint[] = pathPoints.map(([gx, gy]) =>
      makeTarget(gx, gy, displayId),
    );

    const singleDrag: ComputerCommandItem = {
      line: `drag ${String(first.gx)} ${String(first.gy)} ${String(last.gx)} ${String(last.gy)}`,
      verb: "drag",
      args: [first.gx, first.gy, last.gx, last.gy],
      target: makeTarget(first.gx, first.gy, first.displayId),
      end_target: makeTarget(last.gx, last.gy, last.displayId),
      ...(waypoints.length >= 2 ? { waypoints } : {}),
    };

    return {
      cmds: [singleDrag],
      landing: [last.frameX, last.frameY],
      holdsInput: false,
      releasesMouse: true,
      preDownTarget: { gx: first.gx, gy: first.gy },
    };
  }

  // ---------------------------------------------------------------------------
  // Coordinate mapping & AX / target-swap helpers
  // ---------------------------------------------------------------------------

  #resolveFrameMosaicGeometry(frame: LiveFrame | undefined): {
    readonly frameW: number;
    readonly frameH: number;
    readonly rawW: number;
    readonly rawH: number;
    readonly scale: number;
    readonly activeDisplayId: number | undefined;
    readonly activeRect: readonly [number, number, number, number];
    readonly displays: readonly DisplayInfo[];
    readonly multiDisplay: boolean;
  } {
    const meta = this.#latestMeta;
    const frameW = Math.max(1, frame?.width ?? meta?.width ?? 1280);
    const frameH = Math.max(1, frame?.height ?? meta?.height ?? 800);
    const rawW = Math.max(1, frame?.sourceWidth ?? meta?.width ?? frameW);
    const rawH = Math.max(1, frame?.sourceHeight ?? meta?.height ?? frameH);
    const scale = meta && meta.scale > 0 ? meta.scale : 1;
    const displays =
      (frame?.displays && frame.displays.length > 0
        ? frame.displays
        : undefined) ??
      meta?.displays ??
      [];
    const activeDisplayId = frame?.activeDisplayId ?? meta?.display_id;

    const rawActiveRect = frame?.activeDisplayRect ?? meta?.active_display_rect;
    let activeRect: readonly [number, number, number, number];
    if (rawActiveRect) {
      const [rx, ry, rawRectW, rawRectH] = rawActiveRect;
      const p0w = meta ? activeImageWidth(meta) : rawW;
      const p0h = meta ? activeImageHeight(meta) : rawH;
      const rw = rawRectW > 0 ? rawRectW : Math.max(1, p0w / scale);
      const rh = rawRectH > 0 ? rawRectH : Math.max(1, p0h / scale);
      activeRect = [rx, ry, rw, rh];
    } else {
      activeRect = [0, 0, frameW, frameH];
    }

    return {
      frameW,
      frameH,
      rawW,
      rawH,
      scale,
      activeDisplayId,
      activeRect,
      displays,
      multiDisplay: displays.length > 1,
    };
  }

  /**
   * Aligns active display capture at turn start if the frontmost application's
   * visible window is reported exclusively on another connected display.
   */
  async alignToFrontmostAppDisplayIfNeeded(
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.#transport.isClientConnected || signal.aborted) return false;
    const meta = this.#latestMeta;
    const frontApp = meta?.frontmost_app?.trim();
    if (!meta || !frontApp || (meta.displays?.length ?? 0) <= 1) return false;
    // Preserve a recent explicit `switch_display` (e.g. from a speculative
    // utterance seconds earlier) instead of yanking capture back before the
    // final utterance runs.
    if (
      this.#lastExplicitSwitchDisplay !== undefined &&
      this.#lastExplicitSwitchDisplay.displayId === meta.display_id &&
      (this.#lastExplicitSwitchDisplay.frontmostApp === undefined ||
        this.#lastExplicitSwitchDisplay.frontmostApp === frontApp)
    ) {
      const elapsed = this.#clock() - this.#lastExplicitSwitchDisplay.atMs;
      if (elapsed >= 0 && elapsed < 5_000) {
        return false;
      }
    }
    const targetDisplay = this.#findOtherDisplayForApp(frontApp, frontApp);
    if (targetDisplay === undefined || targetDisplay === meta.display_id) {
      return false;
    }
    return await this.#switchCaptureToDisplay(targetDisplay, frame, signal);
  }

  #projectPointerPoint(
    fx: number,
    fy: number,
    frame: LiveFrame | undefined,
  ): ProjectedPoint {
    return this.#projectPoint(fx, fy, frame, true);
  }

  #projectPoint(
    fx: number,
    fy: number,
    frame: LiveFrame | undefined,
    pointer = false,
  ): ProjectedPoint {
    const {
      frameW,
      frameH,
      rawW,
      rawH,
      activeDisplayId,
      activeRect,
      multiDisplay,
    } = this.#resolveFrameMosaicGeometry(frame);

    const isNorm = this.#getCoordinateSpace() === "norm1000";
    const clampedFrameX = isNorm
      ? (Math.max(0, Math.min(1000, fx)) / 1000) * frameW
      : Math.max(0, Math.min(frameW, fx));
    const clampedFrameY = isNorm
      ? (Math.max(0, Math.min(1000, fy)) / 1000) * frameH
      : Math.max(0, Math.min(frameH, fy));
    const rawX = Math.max(0, Math.min(rawW, (clampedFrameX / frameW) * rawW));
    const rawY = Math.max(0, Math.min(rawH, (clampedFrameY / frameH) * rawH));

    const [rx, ry, rw, rh] = activeRect;
    const nx = rawX / Math.max(1, rawW);
    const ny = rawY / Math.max(1, rawH);
    let gx = rx + nx * rw;
    let gy = ry + ny * rh;
    if (multiDisplay) {
      gx = Math.min(gx, rx + rw - 1);
      gy = Math.min(gy, ry + rh - 1);
    }
    // Hit testing, delivery and feedback must all use the same pixel.
    // Keep rectangle extents separate: they may end at the display edge.
    const quantize =
      pointer && this.#targetOs === "windows" ? windowsPixel : round2;
    gx = quantize(gx);
    gy = quantize(gy);
    if (pointer) {
      if (gx >= rx + rw) gx = rx + rw - 1;
      if (gy >= ry + rh) gy = ry + rh - 1;
    }
    return {
      gx,
      gy,
      frameX: pointer
        ? frameIndex(gx, rx, rw, frameW)
        : Math.round(nx * frameW),
      frameY: pointer
        ? frameIndex(gy, ry, rh, frameH)
        : Math.round(ny * frameH),
      ...(activeDisplayId !== undefined ? { displayId: activeDisplayId } : {}),
    };
  }

  #unprojectGlobalPoint(
    gx: number,
    gy: number,
    frame: LiveFrame | undefined,
  ): [number, number] {
    const { frameW, frameH, activeRect } =
      this.#resolveFrameMosaicGeometry(frame);
    const [rx, ry, rw, rh] = activeRect;
    return [frameIndex(gx, rx, rw, frameW), frameIndex(gy, ry, rh, frameH)];
  }

  #projectPointPairs(
    rawNumbers: readonly number[],
    frame: LiveFrame | undefined,
  ): Array<readonly [number, number]> {
    const out: Array<readonly [number, number]> = [];
    for (
      let i = 0;
      i + 1 < rawNumbers.length && out.length < MAX_INK_POINTS;
      i += 2
    ) {
      const p = this.#projectPoint(rawNumbers[i]!, rawNumbers[i + 1]!, frame);
      out.push([p.gx, p.gy] as const);
    }
    return out;
  }

  #boundingRectOfPoints(
    points: ReadonlyArray<readonly [number, number]>,
  ): readonly [number, number, number, number] {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
      return [0, 0, 1, 1];
    }
    return [
      round2(minX),
      round2(minY),
      Math.max(1, round2(maxX - minX)),
      Math.max(1, round2(maxY - minY)),
    ];
  }

  /**
   * Returns `true` when the latest aligned AX/UIA tree has an actionable, enabled
   * control hit at the coarse point `(x, y)` (used to skip redundant 4K ROI zoom).
   */
  hasHighConfidenceAxHit(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    targetGoal?: string,
  ): boolean {
    if (
      cmd.kind !== "gui" ||
      (cmd.verb !== "click" &&
        cmd.verb !== "double_click" &&
        cmd.verb !== "right_click")
    ) {
      return false;
    }
    const rawX = cmd.args.x;
    const rawY = cmd.args.y;
    if (
      typeof rawX !== "number" ||
      typeof rawY !== "number" ||
      !Number.isFinite(rawX) ||
      !Number.isFinite(rawY)
    ) {
      return false;
    }
    const pt = this.#projectPointerPoint(rawX, rawY, frame);
    const hit = this.#resolveAxHit(pt.gx, pt.gy, undefined, {
      allowVerifiedHintFreshness: true,
    });
    if (
      hit === undefined ||
      hit.element.enabled === false ||
      hit.element.bounds[2] <= 0 ||
      hit.element.bounds[3] <= 0
    ) {
      return false;
    }
    if (targetGoal && hit.element.name.trim().length > 0) {
      const axText =
        `${hit.element.name} ${hit.element.value ?? ""} ${hit.element.ax_identifier ?? ""}`.toLowerCase();
      const asciiTargetTokens = extractGoalAsciiTargetTokens(targetGoal);
      if (
        asciiTargetTokens.length > 0 &&
        !asciiTargetTokens.some((tok) => axText.includes(tok))
      ) {
        return false;
      }
      if (asciiTargetTokens.length === 0 && /[\u4e00-\u9fff]/.test(axText)) {
        const cjkTargetTokens = extractGoalCjkTargetTokens(targetGoal);
        if (
          cjkTargetTokens.length > 0 &&
          !cjkTargetTokens.some((tok) => axText.includes(tok))
        ) {
          return false;
        }
      }
    }
    return true;
  }

  #resolveAxHit(
    gx: number,
    gy: number,
    binding?: LiveCommand["exactControl"],
    options?: { readonly allowVerifiedHintFreshness?: boolean },
  ):
    | { readonly tableId: string; readonly element: AxElementEntry }
    | undefined {
    const ax = this.#latestAx;
    const meta = this.#latestMeta;
    if (!ax || this.#isSecureInputActive()) return undefined;
    if (
      isProtectedBundleId(ax.target_bundle_id) ||
      isProtectedBundleId(meta?.frontmost_bundle_id) ||
      isProtectedBundleId(meta?.capture_bundle_id)
    ) {
      return undefined;
    }
    if (meta?.capture_pid !== undefined && ax.target_pid !== meta.capture_pid) {
      return undefined;
    }
    const expectedBundle = meta?.capture_bundle_id ?? meta?.frontmost_bundle_id;
    if (expectedBundle && ax.target_bundle_id !== expectedBundle) {
      return undefined;
    }
    const seqAligned =
      !meta ||
      ax.frame_seq === meta.seq ||
      (options?.allowVerifiedHintFreshness === true &&
        binding === undefined &&
        this.#verifiedAxFrameSeq === meta.seq);
    if (!seqAligned) {
      return undefined;
    }
    this.#useAx(ax);
    // Keep the native action bound to the control, not its text descendant.
    const owner = binding
      ? ax.elements.find(
          (el) => el.n === binding.index && el.role === binding.role,
        )
      : undefined;
    const element = binding
      ? hitTestAxControlsDirect(ax, gx, gy, owner)
      : hitTestAxSnapshot(ax, gx, gy, meta);
    if (!element || (binding && element !== owner)) return undefined;
    return { tableId: ax.table_id, element };
  }

  #didTargetSwapSinceFrame(
    frame: LiveFrame | undefined,
    gx: number,
    gy: number,
  ): boolean {
    if (!frame) return false;
    const frozen =
      this.#actionBasis?.frame === frame ? this.#actionBasis.ax : undefined;
    if (!this.#latestAx)
      return !!frozen && !!hitTestAxSnapshot(frozen, gx, gy, undefined);
    const capturedAx = frozen ?? this.#axByCompanionSeq.get(frame.companionSeq);
    if (!capturedAx || capturedAx === this.#latestAx) return false;
    if (
      capturedAx.target_bundle_id !== this.#latestAx.target_bundle_id ||
      capturedAx.target_pid !== this.#latestAx.target_pid
    ) {
      return true;
    }
    const originalEl = hitTestAxSnapshot(capturedAx, gx, gy, undefined);
    if (!originalEl) return false;
    const currentEl = hitTestAxSnapshot(
      this.#latestAx,
      gx,
      gy,
      this.#latestMeta,
    );
    if (!currentEl) return true;
    return axElementSignature(originalEl) !== axElementSignature(currentEl);
  }

  #rememberAxForSeq(seq: number, ax: AxElementsData): void {
    if (this.#axByCompanionSeq.has(seq)) {
      this.#axByCompanionSeq.delete(seq);
    }
    this.#axByCompanionSeq.set(seq, ax);
    while (this.#axByCompanionSeq.size > MAX_AX_HISTORY_FRAMES) {
      const oldest = this.#axByCompanionSeq.keys().next().value;
      if (oldest === undefined) break;
      this.#axByCompanionSeq.delete(oldest);
    }
  }

  // Windows publishes a fresh frame and UIA table on every capture tick.
  // Only renew a table reference if the surface, elements and warnings agree.
  #currentCompoundCommand(
    built: BuiltGuiCommands,
    frame: LiveFrame | undefined,
    before: MediaFrameMetaData | undefined,
    original: AxElementsData | undefined,
  ): ComputerCommandItem | undefined {
    const cmd = built.cmds[0];
    const meta = this.#latestMeta;
    const ax = this.#latestAx;
    if (
      !cmd?.element ||
      !before ||
      !original ||
      !meta ||
      !ax ||
      this.#getMode() !== "drive" ||
      this.#isSecureInputActive(frame) ||
      before.secure_input ||
      meta.resume_ready === false ||
      meta.seq < before.seq ||
      meta.seq !== ax.frame_seq ||
      before.seq !== original.frame_seq ||
      before.frame_gen !== meta.frame_gen ||
      before.display_id !== meta.display_id ||
      before.width !== meta.width ||
      before.height !== meta.height ||
      before.scale !== meta.scale ||
      before.capture_pid !== meta.capture_pid ||
      before.capture_bundle_id !== meta.capture_bundle_id ||
      before.frontmost_bundle_id !== meta.frontmost_bundle_id ||
      before.frontmost_app !== meta.frontmost_app ||
      before.exclusion_epoch !== meta.exclusion_epoch ||
      before.interruption_revision !== meta.interruption_revision ||
      original.target_pid !== ax.target_pid ||
      original.target_bundle_id !== ax.target_bundle_id ||
      original.truncated !== ax.truncated ||
      original.selected_text !== ax.selected_text ||
      !isDeepStrictEqual(
        before.active_display_rect,
        meta.active_display_rect,
      ) ||
      !isDeepStrictEqual(before.roi_rect, meta.roi_rect) ||
      !isDeepStrictEqual(before.visual_labels, meta.visual_labels) ||
      !isDeepStrictEqual(original.elements, ax.elements)
    )
      return undefined;
    this.#useAx(ax);
    return { ...cmd, element: { ...cmd.element, table_id: ax.table_id } };
  }

  #isSecureInputActive(frame?: LiveFrame): boolean {
    return Boolean(
      this.#secureInputFlag ||
      this.#latestMeta?.secure_input ||
      frame?.secureInput ||
      this.#isExternalSecureInput?.(),
    );
  }

  // ---------------------------------------------------------------------------
  // Lease & non-blocking receipt helpers
  // ---------------------------------------------------------------------------

  #isCurrentInputLease(sessionId: string, epoch: number | undefined): boolean {
    return (
      epoch !== undefined &&
      this.#getSessionId() === sessionId &&
      this.#taskLease?.epoch === epoch
    );
  }

  #ensureTaskLease(forceHeartbeat = false): DesktopActuatorLease | undefined {
    const existing = this.#taskLease;
    if (existing) {
      const nowMs = this.#clock();
      const elapsedSinceRefreshMs = Math.max(
        0,
        nowMs - this.#lastLeaseRefreshClockMs,
      );
      const approxRemainingMs = existing.ttlMs - elapsedSinceRefreshMs;
      if (
        !forceHeartbeat &&
        approxRemainingMs > Math.floor(existing.ttlMs / 2)
      ) {
        this.#startLeaseHeartbeatTimer();
        return existing;
      }

      const hb = this.#leaseManager.heartbeat(existing.leaseId, existing.epoch);
      if (hb.ok) {
        this.#taskLease = hb.lease;
        this.#lastLeaseRefreshClockMs = nowMs;
        // The timer refreshes at TTL / 3, so the local lease may never
        // approach expiry. The companion only sees deadlines sent over IPC.
        if (
          hb.lease.expiresAtWallMs > existing.expiresAtWallMs &&
          this.#transport.isClientConnected &&
          this.#shouldSendSessionLease()
        ) {
          this.#transport.sendJson("session.lease", {
            session_id: this.#getSessionId(),
            owner: hb.lease.owner,
            lease_id: hb.lease.leaseId,
            epoch: hb.lease.epoch,
            expires_at_ms: hb.lease.expiresAtWallMs,
            ...(this.#displayLocked
              ? {
                  lock_display: true,
                  ...(this.#lockedDisplayId !== undefined
                    ? { locked_display_id: this.#lockedDisplayId }
                    : {}),
                }
              : {}),
          });
        }
        this.#startLeaseHeartbeatTimer();
        return hb.lease;
      }
      this.#taskLease = undefined;
    }
    return this.#acquireTaskLease(false);
  }

  #startLeaseHeartbeatTimer(): void {
    if (this.#leaseHeartbeatTimer !== undefined || !this.#taskLease) return;
    const intervalMs = Math.max(1_000, Math.floor(this.#leaseTtlMs / 3));
    const timer = setInterval(() => {
      if (!this.#taskLease) {
        this.#stopLeaseHeartbeatTimer();
        return;
      }
      this.#ensureTaskLease(true);
    }, intervalMs);
    timer.unref?.();
    this.#leaseHeartbeatTimer = timer;
  }

  #stopLeaseHeartbeatTimer(): void {
    if (this.#leaseHeartbeatTimer === undefined) return;
    clearInterval(this.#leaseHeartbeatTimer);
    this.#leaseHeartbeatTimer = undefined;
  }

  #acquireTaskLease(forceNewEpoch: boolean): DesktopActuatorLease | undefined {
    if (forceNewEpoch && this.#taskLease) {
      this.#leaseManager.release(
        this.#taskLease.leaseId,
        this.#taskLease.epoch,
        "completed",
      );
      this.#taskLease = undefined;
    }
    const leaseId = `live-skydive-${this.#getSessionId()}`;
    const acquired = this.#leaseManager.acquire({
      owner: "skydive",
      leaseId,
      ttlMs: this.#leaseTtlMs,
      preempt: this.#preemptLease,
    });
    if (!acquired.ok) {
      this.#taskLease = undefined;
      this.#stopLeaseHeartbeatTimer();
      return undefined;
    }
    this.#taskLease = acquired.lease;
    this.#lastLeaseRefreshClockMs = this.#clock();
    this.#startLeaseHeartbeatTimer();
    this.#metrics?.recordLeaseAcquired();
    if (this.#transport.isClientConnected && this.#shouldSendSessionLease()) {
      this.#transport.sendJson("session.lease", {
        session_id: this.#getSessionId(),
        owner: acquired.lease.owner,
        lease_id: acquired.lease.leaseId,
        epoch: acquired.lease.epoch,
        expires_at_ms: acquired.lease.expiresAtWallMs,
        ...(this.#displayLocked
          ? {
              lock_display: true,
              ...(this.#lockedDisplayId !== undefined
                ? { locked_display_id: this.#lockedDisplayId }
                : {}),
            }
          : {}),
      });
    }
    return acquired.lease;
  }

  #releaseTaskLease(
    reason: ActuatorLeaseReleaseReason,
    unlockDisplay = false,
  ): void {
    this.#stopLeaseHeartbeatTimer();
    const active = this.#taskLease;
    this.#taskLease = undefined;
    if (!active) return;
    if (
      unlockDisplay &&
      this.#transport.isClientConnected &&
      this.#shouldSendSessionLease()
    ) {
      // Unlock macOS ScreenCaptureManager immediately instead of waiting for 30s TTL expiry.
      this.#transport.sendJson("session.lease", {
        session_id: this.#getSessionId(),
        owner: active.owner,
        lease_id: active.leaseId,
        epoch: active.epoch,
        expires_at_ms: Math.max(Date.now() + 1_000, active.expiresAtWallMs + 1),
        lock_display: false,
      });
    }
    this.#leaseManager.release(active.leaseId, active.epoch, reason);
  }

  #pinSessionInput(
    sessionId: string,
    releaseInput: (() => void) | undefined,
    cmdId?: string,
  ): void {
    if (!releaseInput) return;
    let bucket = this.#unsettledInputsBySession.get(sessionId);
    if (!bucket) {
      bucket = new Set<() => void>();
      this.#unsettledInputsBySession.set(sessionId, bucket);
    }
    bucket.add(releaseInput);
    if (cmdId !== undefined) {
      this.#unsettledByCmdId.set(cmdId, { sessionId, releaseInput });
    }
  }

  #settleSessionInput(
    sessionId: string,
    releaseInput: (() => void) | undefined,
    cmdId?: string,
  ): void {
    if (cmdId !== undefined) {
      this.#unsettledByCmdId.delete(cmdId);
    } else if (releaseInput) {
      for (const [id, entry] of this.#unsettledByCmdId) {
        if (entry.releaseInput === releaseInput) {
          this.#unsettledByCmdId.delete(id);
        }
      }
    }
    if (!releaseInput) return;
    const bucket = this.#unsettledInputsBySession.get(sessionId);
    if (bucket) {
      bucket.delete(releaseInput);
      if (bucket.size === 0) {
        this.#unsettledInputsBySession.delete(sessionId);
      }
    }
    releaseInput();
  }

  #settleAllInputs(): void {
    this.#unsettledByCmdId.clear();
    for (const sessionId of [...this.#unsettledInputsBySession.keys()]) {
      this.createInputRecoveryConfirm(sessionId)?.();
    }
    this.#unsettledInputsBySession.clear();
  }

  #waitForReceipt(
    cmdId: string,
    signal: AbortSignal,
    timeoutOverrideMs?: number,
  ): Promise<PendingReceiptOutcome> {
    const effectiveTimeoutMs = timeoutOverrideMs ?? this.#receiptTimeoutMs;
    return new Promise<PendingReceiptOutcome>((resolve) => {
      const onAbort = (): void => {
        if (!this.#pendingReceipts.delete(cmdId)) return;
        clearTimeout(timer);
        resolve({
          settledByCompanion: false,
          receipt: {
            cmd_id: cmdId,
            ok: false,
            error: "aborted",
            status: "skipped",
            code: "cancelled",
          },
        });
      };
      const timer = setTimeout(() => {
        if (!this.#pendingReceipts.delete(cmdId)) return;
        signal.removeEventListener("abort", onAbort);
        resolve({
          settledByCompanion: false,
          receipt: {
            cmd_id: cmdId,
            ok: false,
            error: "receipt_timeout",
            status: "error",
            code: "effect_unknown",
          },
        });
      }, effectiveTimeoutMs);
      timer.unref?.();

      signal.addEventListener("abort", onAbort, { once: true });
      this.#pendingReceipts.set(cmdId, {
        resolve,
        timer,
        cleanupAbort: () => signal.removeEventListener("abort", onAbort),
      });
    });
  }

  #cancelReceiptWaiter(cmdId: string): void {
    const waiter = this.#pendingReceipts.get(cmdId);
    if (!waiter) return;
    this.#pendingReceipts.delete(cmdId);
    clearTimeout(waiter.timer);
    waiter.cleanupAbort();
  }

  #flushAllReceipts(reason: string): void {
    for (const [cmdId, waiter] of this.#pendingReceipts) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.resolve({
        settledByCompanion: false,
        receipt: {
          cmd_id: cmdId,
          ok: false,
          error: reason,
          status: "error",
          code: "cancelled",
        },
      });
    }
    this.#pendingReceipts.clear();
  }

  #isMetaNewer(
    meta: MediaFrameMetaData,
    prevSeq: number,
    prevGen: number,
    prevMono: number | undefined,
  ): boolean {
    if (meta.frame_gen > prevGen) return true;
    if (meta.seq > prevSeq) return true;
    if (meta.capture_monotonic_ms !== undefined) {
      if (prevMono === undefined) return true;
      if (meta.capture_monotonic_ms > prevMono) return true;
    }
    return false;
  }

  #recordTaskSurfaceRefresh(): void {
    const mono = this.#latestMeta?.capture_monotonic_ms;
    if (mono !== undefined && Number.isFinite(mono)) {
      this.#taskSurfaceRefreshedCaptureMs =
        this.#taskSurfaceRefreshedCaptureMs !== undefined
          ? Math.max(this.#taskSurfaceRefreshedCaptureMs, mono)
          : mono;
      this.#pinnedPlanningFrameSeq = undefined;
    }
  }

  /**
   * Resolves `frame_seq` for outgoing `computer.commands` / `confirm.request`:
   * preserves the observed planning frame (`frame.companionSeq`) so Swift's
   * `ClickObservation.matches(_:seq:)` and `NativeGuardian.stageConfirmation`
   * compare the pinned `F0` patch against live pixels instead of failing
   * `requested == seq` whenever newer background frames arrive during TTFT.
   * Explicit AX control bindings and element-snapped commands keep their table's
   * `frame_seq`.
   */
  #resolveDispatchFrameSeq(
    frame: LiveFrame | undefined,
    cmds: readonly ComputerCommandItem[],
    approvedGrant: ApprovedGuardianGrant | undefined,
    bindingSeq: number | undefined,
    retriedContext: boolean,
  ): number {
    if (approvedGrant?.frameSeq !== undefined) {
      return approvedGrant.frameSeq;
    }
    if (bindingSeq !== undefined && bindingSeq > 0) {
      return bindingSeq;
    }
    for (const item of cmds) {
      const tableId = item.element?.table_id;
      if (!tableId || tableId === "latest") continue;
      if (
        this.#actionBasis?.ax.table_id === tableId &&
        this.#actionBasis.ax.frame_seq > 0
      ) {
        return this.#actionBasis.ax.frame_seq;
      }
      if (
        this.#latestAx?.table_id === tableId &&
        this.#latestAx.frame_seq > 0
      ) {
        return this.#latestAx.frame_seq;
      }
    }
    const observedSeq =
      frame?.companionSeq !== undefined && frame.companionSeq > 0
        ? frame.companionSeq
        : undefined;
    if (
      !retriedContext &&
      observedSeq !== undefined &&
      this.#pinnedPlanningFrameSeq === observedSeq
    ) {
      return observedSeq;
    }
    return this.#latestMeta?.seq ?? observedSeq ?? 0;
  }

  /**
   * Resolves `input_capture_monotonic_ms` for outgoing `computer.commands`:
   * on initial dispatch (`!retriedContext`), preserves the observed planning
   * frame's timestamp (`frame.captureMonotonicMs`) so background SCStream frames
   * emitted after a user's external click/keystroke during TTFT cannot bypass
   * Swift's `hasExternalMutatingInputAfter` guard, while still honoring explicit
   * task-local surface refreshes (`open_app`/`open_url`/`switch_display`) [WHI-2025].
   */
  #resolveDispatchCaptureMonotonicMs(
    frame: LiveFrame | undefined,
    retriedContext: boolean,
  ): number | undefined {
    const latestMono = this.#latestMeta?.capture_monotonic_ms;
    if (retriedContext) {
      return latestMono ?? frame?.captureMonotonicMs;
    }
    const observedMono = frame?.captureMonotonicMs;
    if (observedMono !== undefined && Number.isFinite(observedMono)) {
      if (
        this.#taskSurfaceRefreshedCaptureMs !== undefined &&
        this.#taskSurfaceRefreshedCaptureMs > observedMono
      ) {
        return this.#taskSurfaceRefreshedCaptureMs;
      }
      return observedMono;
    }
    return latestMono;
  }

  #waitForFreshFrameMeta(
    prevSeq: number,
    prevGen: number,
    prevMono: number | undefined,
    timeoutMs: number,
    signal: AbortSignal,
    reason: string,
    requiredDisplayId?: number,
  ): Promise<boolean> {
    if (signal.aborted || !this.#transport.isClientConnected) {
      return Promise.resolve(false);
    }
    const onFresh = (): void => {
      if (
        reason === "post_open_activation" ||
        reason === "stale_context_retry" ||
        reason === "stale_display_frame_retry"
      ) {
        this.#recordTaskSurfaceRefresh();
      }
    };
    const matchesDisplay = (m: MediaFrameMetaData): boolean =>
      requiredDisplayId === undefined || m.display_id === requiredDisplayId;
    if (
      this.#latestMeta &&
      matchesDisplay(this.#latestMeta) &&
      this.#isMetaNewer(this.#latestMeta, prevSeq, prevGen, prevMono)
    ) {
      onFresh();
      return Promise.resolve(true);
    }
    const bounded = Math.max(0, Math.round(timeoutMs));
    if (bounded === 0) {
      return Promise.resolve(false);
    }
    this.#onRequestWakeCapture?.(reason);
    if (
      this.#latestMeta &&
      matchesDisplay(this.#latestMeta) &&
      this.#isMetaNewer(this.#latestMeta, prevSeq, prevGen, prevMono)
    ) {
      onFresh();
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const finish = (ok: boolean): void => {
        if (ok) onFresh();
        resolve(ok);
      };
      const onAbort = (): void => {
        if (!this.#frameMetaWaiters.delete(waiter)) return;
        clearTimeout(timer);
        finish(false);
      };
      const timer = setTimeout(() => {
        if (!this.#frameMetaWaiters.delete(waiter)) return;
        signal.removeEventListener("abort", onAbort);
        finish(false);
      }, bounded);
      timer.unref?.();

      const waiter: FreshMetaWaiter = {
        prevSeq,
        prevGen,
        prevMono,
        ...(requiredDisplayId !== undefined ? { requiredDisplayId } : {}),
        resolve: finish,
        timer,
        cleanupAbort: () => signal.removeEventListener("abort", onAbort),
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#frameMetaWaiters.add(waiter);
    });
  }

  #waitForAxBundleAlign(
    expectedBundleId: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted || !this.#transport.isClientConnected) {
      return Promise.resolve(false);
    }
    if (this.#latestAx?.target_bundle_id === expectedBundleId) {
      return Promise.resolve(true);
    }
    const bounded = Math.max(1, Math.round(timeoutMs));
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        if (!this.#axAlignWaiters.delete(waiter)) return;
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        if (!this.#axAlignWaiters.delete(waiter)) return;
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      }, bounded);
      timer.unref?.();

      const waiter: FreshAxWaiter = {
        expectedBundleId,
        resolve,
        timer,
        cleanupAbort: () => signal.removeEventListener("abort", onAbort),
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#axAlignWaiters.add(waiter);
    });
  }

  #flushAllMetaAndAxWaiters(): void {
    this.#demand.cancel();
    for (const waiter of this.#frameMetaWaiters) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.resolve(false);
    }
    this.#frameMetaWaiters.clear();
    for (const waiter of this.#secondaryPeekWaiters) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.resolve(undefined);
    }
    this.#secondaryPeekWaiters.clear();
    for (const waiter of this.#axAlignWaiters) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.resolve(false);
    }
    this.#axAlignWaiters.clear();
  }

  #describeActionLabel(cmd: LiveCommand): string {
    switch (cmd.verb) {
      case "open_app":
        return `Opening ${String(cmd.args.app ?? "app")}...`;
      case "open_url":
        return "Opening link...";
      case "window":
        return "Adjusting window...";
      case "click":
      case "right_click":
      case "double_click":
        return "Clicking...";
      case "type":
        return "Typing...";
      case "press":
      case "hotkey":
        return `Pressing ${String(cmd.args.keys ?? cmd.args.key ?? "key")}...`;
      case "hold_key":
      case "key_down":
        return `Holding ${String(cmd.args.key ?? "key")}...`;
      case "set_keys": {
        const keys = String(cmd.args.keys ?? "").trim();
        const pulse =
          typeof cmd.args.pulseKey === "string" && cmd.args.pulseKey.trim()
            ? ` + ${cmd.args.pulseKey.trim()}`
            : "";
        return keys
          ? `Controlling ${keys}${pulse}...`
          : pulse
            ? `Pulsing ${String(cmd.args.pulseKey)}...`
            : "Releasing keys...";
      }
      case "key_up":
        return `Releasing ${String(cmd.args.key ?? "key")}...`;
      case "scroll":
        return "Scrolling...";
      case "drag":
      case "stroke":
      case "circle":
      case "ellipse":
        return "Dragging...";
      default:
        return "Working...";
    }
  }

  assessCommandSafetySync(
    cmd: LiveCommand,
    frame?: LiveFrame,
    prebuilt?: BuiltGuiCommands,
    actionId?: string,
  ): SafetyVerdict | undefined {
    const mode = this.#getMode();
    const built = prebuilt ?? this.#buildGuiCommands(cmd, frame);
    const { parsed, ctx } = this.#buildSafetyEvaluationInput(
      cmd,
      mode,
      frame,
      built,
      actionId,
    );
    return this.#safetyGate.assessSync(parsed, ctx);
  }

  async assessCommandSafety(
    cmd: LiveCommand,
    frame?: LiveFrame,
    signal?: AbortSignal,
    prebuilt?: BuiltGuiCommands,
    actionId?: string,
  ): Promise<SafetyVerdict> {
    const syncVerdict = this.assessCommandSafetySync(
      cmd,
      frame,
      prebuilt,
      actionId,
    );
    if (syncVerdict !== undefined) {
      return syncVerdict;
    }
    const mode = this.#getMode();
    const built = prebuilt ?? this.#buildGuiCommands(cmd, frame);
    const { parsed, ctx } = this.#buildSafetyEvaluationInput(
      cmd,
      mode,
      frame,
      built,
      actionId,
    );
    return await this.#safetyGate.assess(parsed, ctx, signal);
  }

  #buildSafetyEvaluationInput(
    cmd: LiveCommand,
    mode: SkydiveMode,
    frame: LiveFrame | undefined,
    built: BuiltGuiCommands | undefined,
    actionId?: string,
  ): { readonly parsed: ParsedCommand; readonly ctx: SafetyContext } {
    const primary = built?.cmds[0];
    const lastCmd = built?.cmds[built.cmds.length - 1];
    const splitCombo = (raw: string): readonly string[] =>
      raw
        .trim()
        .toLowerCase()
        .split(/\s*\+\s*/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

    let parsed: ParsedCommand;
    switch (cmd.verb) {
      case "open_app": {
        const rawApp = String(cmd.args.app ?? "").trim();
        const text =
          this.#targetOs === "windows"
            ? resolveWindowsAppName(rawApp)
            : resolveMacAppName(rawApp);
        parsed = {
          line: cmd.raw,
          verb: "open",
          category: "acting",
          args: [text],
          text,
        };
        break;
      }
      case "open_url": {
        const text = String(cmd.args.url ?? "").trim();
        parsed = {
          line: cmd.raw,
          verb: "open",
          category: "acting",
          args: [text],
          text,
        };
        break;
      }
      case "window": {
        const rawApp =
          typeof cmd.args.app === "string" ? cmd.args.app.trim() : "";
        const resolvedApp = rawApp
          ? this.#targetOs === "windows"
            ? resolveWindowsAppName(rawApp)
            : resolveMacAppName(rawApp)
          : undefined;
        parsed = {
          line: cmd.raw,
          verb: "window",
          category: "acting",
          args: primary?.args ?? [],
          ...(resolvedApp ? { text: resolvedApp } : {}),
        };
        break;
      }
      case "move": {
        const tx = primary?.target?.x ?? Number(cmd.args.x ?? 0);
        const ty = primary?.target?.y ?? Number(cmd.args.y ?? 0);
        parsed = {
          line: cmd.raw,
          verb: "move",
          category: "acting",
          args: [tx, ty],
          targetPoint: [tx, ty],
        };
        break;
      }
      case "click":
      case "right_click":
      case "double_click": {
        const tx = primary?.target?.x ?? Number(cmd.args.x ?? 0);
        const ty = primary?.target?.y ?? Number(cmd.args.y ?? 0);
        const isDouble = cmd.verb === "double_click";
        const button =
          cmd.verb === "right_click"
            ? "right"
            : String(cmd.args.button ?? "left").toLowerCase();
        parsed = {
          line: cmd.raw,
          verb: isDouble ? "double" : "click",
          category: "acting",
          args: isDouble ? [tx, ty] : [tx, ty, button],
          targetPoint: [tx, ty],
          clickCount: isDouble ? 2 : 1,
          ...(primary?.element ? { elementIndex: primary.element.index } : {}),
        };
        break;
      }
      case "drag":
      case "stroke":
      case "circle":
      case "ellipse": {
        const sx = primary?.target?.x ?? Number(cmd.args.x1 ?? 0);
        const sy = primary?.target?.y ?? Number(cmd.args.y1 ?? 0);
        const ex =
          lastCmd?.end_target?.x ??
          primary?.end_target?.x ??
          Number(cmd.args.x2 ?? sx);
        const ey =
          lastCmd?.end_target?.y ??
          primary?.end_target?.y ??
          Number(cmd.args.y2 ?? sy);
        parsed = {
          line: cmd.raw,
          verb: "drag",
          category: cmd.kind === "overlay" ? "guide" : "acting",
          args: [sx, sy, ex, ey],
          targetPoint: [sx, sy],
          endPoint: [ex, ey],
        };
        break;
      }
      case "mouse_down": {
        const tx = primary?.target?.x ?? Number(cmd.args.x ?? 0);
        const ty = primary?.target?.y ?? Number(cmd.args.y ?? 0);
        parsed = {
          line: cmd.raw,
          verb: "hold",
          category: "acting",
          args: ["mouse", "left"],
          keys: ["mouse:left"],
          targetPoint: [tx, ty],
        };
        break;
      }
      case "mouse_up": {
        const tx = primary?.target?.x ?? Number(cmd.args.x ?? 0);
        const ty = primary?.target?.y ?? Number(cmd.args.y ?? 0);
        parsed = {
          line: cmd.raw,
          verb: "release",
          category: "acting",
          args: ["mouse", "left"],
          keys: ["mouse:left"],
          targetPoint: [tx, ty],
        };
        break;
      }
      case "scroll": {
        const tx = primary?.target?.x ?? Number(cmd.args.x ?? 0);
        const ty = primary?.target?.y ?? Number(cmd.args.y ?? 0);
        const dx = Number(primary?.args[2] ?? cmd.args.dx ?? 0);
        const dy = Number(primary?.args[3] ?? cmd.args.dy ?? 0);
        parsed = {
          line: cmd.raw,
          verb: "scroll",
          category: "acting",
          args: [tx, ty, dx, dy],
          targetPoint: [tx, ty],
        };
        break;
      }
      case "type": {
        const text = String(cmd.args.text ?? "");
        parsed = {
          line: cmd.raw,
          verb: "type",
          category: "acting",
          args: [text],
          text,
        };
        break;
      }
      case "press":
      case "hotkey": {
        const combo = String(
          cmd.verb === "hotkey" ? (cmd.args.keys ?? "") : (cmd.args.key ?? ""),
        )
          .trim()
          .toLowerCase();
        parsed = {
          line: cmd.raw,
          verb: "press",
          category: "acting",
          args: [combo],
          keys: splitCombo(combo),
        };
        break;
      }
      case "hold_key":
      case "key_down": {
        const combo = String(cmd.args.key ?? "")
          .trim()
          .toLowerCase();
        parsed = {
          line: cmd.raw,
          verb: "hold",
          category: "acting",
          args: [combo],
          keys: splitCombo(combo),
        };
        break;
      }
      case "set_keys": {
        const rawKeys = String(cmd.args.keys ?? "")
          .trim()
          .toLowerCase();
        const pulseKey =
          typeof cmd.args.pulseKey === "string"
            ? cmd.args.pulseKey.trim().toLowerCase()
            : "";
        const allKeys = [
          ...(rawKeys ? splitCombo(rawKeys) : []),
          ...(pulseKey ? [pulseKey] : []),
        ];
        parsed =
          allKeys.length === 0
            ? {
                line: cmd.raw,
                verb: "release",
                category: "acting",
                args: ["all"],
                keys: [],
              }
            : {
                line: cmd.raw,
                verb: "hold",
                category: "acting",
                args: [allKeys.join("+")],
                keys: allKeys,
              };
        break;
      }
      case "key_up": {
        const combo = String(cmd.args.key ?? "")
          .trim()
          .toLowerCase();
        parsed = {
          line: cmd.raw,
          verb: "release",
          category: "acting",
          args: [combo],
          keys: splitCombo(combo),
        };
        break;
      }
      default: {
        parsed = {
          line: cmd.raw,
          verb:
            cmd.kind === "overlay"
              ? "ink"
              : cmd.kind === "reply"
                ? "say"
                : "note",
          category:
            cmd.kind === "overlay"
              ? "guide"
              : cmd.kind === "gui"
                ? "acting"
                : "meta",
          args: [cmd.raw],
          text: cmd.raw,
        };
        break;
      }
    }

    const pt = parsed.targetPoint;
    const hitClickable =
      pt !== undefined
        ? this.#resolveAxHit(pt[0], pt[1], cmd.exactControl)?.element
        : undefined;
    const hitObserved =
      pt !== undefined ? this.#resolveRawAxElementAt(pt[0], pt[1]) : undefined;
    const focusedEditable =
      pt === undefined &&
      (!this.#onDemandAx() ||
        this.#latestAx?.frame_seq === this.#latestMeta?.seq)
        ? this.#latestAx?.elements.find((e) => e.is_focused_editable === true)
        : undefined;
    if (focusedEditable && this.#latestAx) this.#useAx(this.#latestAx);
    const targetElement = hitClickable ?? focusedEditable;
    const observedTargetElement = hitObserved ?? targetElement;

    const endPt = parsed.endPoint;
    const dragDestination =
      parsed.verb === "drag" && endPt !== undefined
        ? {
            targetElement: this.#resolveAxHit(endPt[0], endPt[1])?.element,
            observedTargetElement: this.#resolveRawAxElementAt(
              endPt[0],
              endPt[1],
            ),
            targetPoint: { x: endPt[0], y: endPt[1] },
          }
        : undefined;

    const ctx: SafetyContext = {
      mode,
      ...(actionId ? { actionId } : {}),
      provenance: "model_turn",
      frontmostBundleId: this.#latestMeta?.frontmost_bundle_id,
      frontmostApp: this.#latestMeta?.frontmost_app ?? frame?.frontmostApp,
      ...(mode === "background" && this.#latestMeta?.frontmost_bundle_id
        ? { targetBundleId: this.#latestMeta.frontmost_bundle_id }
        : {}),
      secureInput: this.#isSecureInputActive(frame),
      ...(targetElement ? { targetElement } : {}),
      ...(observedTargetElement ? { observedTargetElement } : {}),
      ...(pt ? { targetPoint: { x: pt[0], y: pt[1] } } : {}),
      ...(dragDestination ? { dragDestination } : {}),
      ...(this.#latestMeta?.visual_labels
        ? { visualLabels: this.#latestMeta.visual_labels }
        : {}),
      ...(this.#heldModifiers.size > 0
        ? { heldModifiers: [...this.#heldModifiers] }
        : {}),
    };
    return { parsed, ctx };
  }

  #resolveRawAxElementAt(gx: number, gy: number): AxElementEntry | undefined {
    const ax = this.#latestAx;
    const meta = this.#latestMeta;
    if (!ax || this.#isSecureInputActive()) return undefined;
    if (meta && ax.frame_seq !== meta.seq) return undefined;
    this.#useAx(ax);
    let best:
      | { readonly el: AxElementEntry; readonly area: number }
      | undefined;
    for (const el of ax.elements) {
      if (CONTAINER_AX_ROLES.has(el.role)) continue;
      const [bx, by, bw, bh] = el.bounds;
      if (
        bw > 0 &&
        bh > 0 &&
        gx >= bx &&
        gx < bx + bw &&
        gy >= by &&
        gy < by + bh
      ) {
        const area = bw * bh;
        if (!best || area < best.area) {
          best = { el, area };
        }
      }
    }
    return best?.el;
  }

  #updateHeldModifiersAfterSuccess(cmd: LiveCommand): void {
    const MODS = new Set([
      "cmd",
      "command",
      "meta",
      "super",
      "ctrl",
      "control",
      "shift",
      "option",
      "opt",
      "alt",
      "fn",
    ]);
    if (cmd.verb === "key_down") {
      const key = String(cmd.args.key ?? "")
        .trim()
        .toLowerCase();
      if (key) {
        this.#activeHeldKeys.add(key);
        if (MODS.has(key)) this.#heldModifiers.add(key);
      }
    } else if (cmd.verb === "key_up") {
      const key = String(cmd.args.key ?? "")
        .trim()
        .toLowerCase();
      if (key) {
        this.#activeHeldKeys.delete(key);
        this.#heldModifiers.delete(key);
      }
    }
  }

  #formatConfirmationSummary(cmd: LiveCommand, verdict: SafetyVerdict): string {
    const label = verdict.targetIdentity?.label?.trim();
    if (label && (cmd.verb === "click" || cmd.verb === "double_click")) {
      return `Confirm ${cmd.verb === "double_click" ? "double-clicking" : "clicking"} "${label.slice(0, 48)}"`;
    }
    if (cmd.verb === "press" || cmd.verb === "hotkey") {
      return `Confirm shortcut ${String(cmd.args.keys ?? cmd.args.key ?? "")}`;
    }
    if (cmd.verb === "open_app" || cmd.verb === "open_url") {
      return `Confirm opening ${String(cmd.args.app ?? cmd.args.url ?? "")}`;
    }
    if (cmd.verb === "type") {
      return `Confirm typing (${verdict.reason})`;
    }
    return `Confirm ${cmd.verb} (${verdict.reason})`;
  }

  #cancelPendingConfirm(reason: string): void {
    const pending = this.#pendingConfirm;
    if (!pending) return;
    this.#pendingConfirm = undefined;
    clearTimeout(pending.timer);
    pending.cleanupAbort();
    this.#onConfirmResolved?.({
      confirm_id: pending.confirmId,
      cmd_id: pending.cmdId,
      check_id: pending.checkId,
      approved: false,
      source: "cancel",
      ...(reason === "confirm_stale_context" ? { code: "stale_context" } : {}),
      session_id: pending.sessionId,
      turn_id: pending.turnId,
      action_id: pending.actionId,
    });
    pending.resolve({ approved: false, reason });
  }

  async #requestHumanConfirmation(params: {
    readonly cmd: LiveCommand;
    readonly built: BuiltGuiCommands;
    readonly frame: LiveFrame | undefined;
    readonly mode: SkydiveMode;
    readonly verdict: SafetyVerdict;
    readonly actionId: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly approved: boolean;
    readonly grant?: ApprovedGuardianGrant;
    readonly error?: string;
  }> {
    if (params.signal.aborted) {
      return { approved: false, error: "aborted" };
    }
    this.#cancelPendingConfirm("superseded");

    const primaryCmd = params.built.cmds[0];
    if (!primaryCmd || params.built.cmds.length !== 1) {
      return {
        approved: false,
        error: "confirm_multi_command_batch_denied",
      };
    }

    const canAskCompanion =
      this.#transport.isClientConnected && this.#supportsCompanionConfirm();
    const hasExternalHandler = this.#onExternalConfirmRequest !== undefined;
    if (!canAskCompanion && !hasExternalHandler) {
      return {
        approved: false,
        error: `confirmation_unavailable:${params.verdict.reason}`,
      };
    }

    const confirmId = this.#randomId();
    const cmdId = this.#randomId();
    const checkId = this.#randomId();
    const sessionId = this.#getSessionId();
    const turnId = this.#getActiveTurnId() || "live-turn";
    const frameSeq = this.#resolveDispatchFrameSeq(
      params.frame,
      [primaryCmd],
      undefined,
      undefined,
      false,
    );
    const frameGen = this.#latestMeta?.frame_gen ?? params.frame?.frameGen ?? 0;
    const rawPid =
      primaryCmd.target !== undefined
        ? (this.#latestAx?.target_pid ?? this.#latestMeta?.capture_pid)
        : undefined;
    const inputCapturePid =
      typeof rawPid === "number" && Number.isInteger(rawPid) && rawPid > 0
        ? rawPid
        : undefined;
    const targetBundleId =
      params.mode === "background"
        ? (this.#latestMeta?.frontmost_bundle_id ?? undefined)
        : undefined;
    const expectedFrontmostBundleId =
      this.#latestMeta?.frontmost_bundle_id ?? undefined;
    const countdownS = this.#confirmCountdownSeconds;
    const nowMs = this.#clock();
    const expiresAtMs = nowMs + countdownS * 1_000;
    const summary = this.#formatConfirmationSummary(params.cmd, params.verdict);

    const requestPayload: ConfirmRequestData = {
      confirm_id: confirmId,
      cmd_id: cmdId,
      check_id: checkId,
      summary,
      countdown_s: countdownS,
      frame_seq: frameSeq,
      frame_gen: frameGen,
      mode: params.mode,
      command: primaryCmd,
      ...(inputCapturePid !== undefined
        ? { input_capture_pid: inputCapturePid }
        : {}),
      ...(targetBundleId ? { target_bundle_id: targetBundleId } : {}),
      session_id: sessionId,
      turn_id: turnId,
      action_id: params.actionId,
      expires_at_ms: expiresAtMs,
    };

    if (this.#transport.isClientConnected) {
      this.#transport.sendJson("computer.safety.started", {
        cmd_id: cmdId,
        check_id: checkId,
      });
    }

    this.#onStatusLabel?.(
      "waiting",
      `${summary} (Press Tab to confirm, Esc to cancel)`,
      this.#latestMeta?.seq,
      this.#latestAx?.table_id,
    );
    this.#onConfirmRequested?.(requestPayload);

    if (canAskCompanion) {
      const outcomePromise = new Promise<{
        readonly approved: boolean;
        readonly reason?: string;
      }>((resolve) => {
        const timeoutMs = countdownS * 1_000 + 1_500;
        const onAbort = (): void => {
          if (this.#pendingConfirm?.confirmId !== confirmId) return;
          this.#pendingConfirm = undefined;
          clearTimeout(timer);
          resolve({ approved: false, reason: "aborted" });
        };
        const timer = setTimeout(() => {
          if (this.#pendingConfirm?.confirmId !== confirmId) return;
          this.#pendingConfirm = undefined;
          params.signal.removeEventListener("abort", onAbort);
          resolve({ approved: false, reason: "confirmation_timed_out" });
        }, timeoutMs);
        timer.unref?.();

        this.#pendingConfirm = {
          confirmId,
          cmdId,
          checkId,
          sessionId,
          turnId,
          actionId: params.actionId,
          expectedFrameGen: frameGen,
          expectedBundleId: expectedFrontmostBundleId,
          expiresAtMs,
          resolve,
          timer,
          cleanupAbort: () =>
            params.signal.removeEventListener("abort", onAbort),
        };
        params.signal.addEventListener("abort", onAbort, { once: true });
      });

      const sent = this.#transport.sendJson("confirm.request", requestPayload);
      if (!sent) {
        this.#cancelPendingConfirm("companion_send_failed");
        return { approved: false, error: "companion_send_failed" };
      }

      const outcome = await outcomePromise;
      if (this.#transport.isClientConnected) {
        this.#transport.sendJson("computer.safety.finished", {
          cmd_id: cmdId,
          check_id: checkId,
          outcome: outcome.approved ? "allowed" : "cancelled",
          risk: params.verdict.risk,
          reason: params.verdict.reason,
        });
      }
      if (!outcome.approved) {
        return {
          approved: false,
          error: outcome.reason ?? "user_declined_confirmation",
        };
      }
      return {
        approved: true,
        grant: {
          cmdId,
          checkId,
          frameSeq,
          frameGen,
          inputCapturePid,
          targetBundleId,
          command: primaryCmd,
        },
      };
    }

    // External Thin-Host confirmation fallback when no safety_guardian_v1 companion is attached.
    const externalPromise = this.#onExternalConfirmRequest?.(
      requestPayload,
      params.signal,
    );
    if (!externalPromise) {
      return {
        approved: false,
        error: `confirmation_unavailable:${params.verdict.reason}`,
      };
    }
    const approved = await externalPromise;
    this.#onConfirmResolved?.({
      confirm_id: confirmId,
      cmd_id: cmdId,
      check_id: checkId,
      approved,
      source: approved ? "tab" : "cancel",
      session_id: sessionId,
      turn_id: turnId,
      action_id: params.actionId,
    });
    if (!approved) {
      return { approved: false, error: "user_declined_confirmation" };
    }
    return {
      approved: true,
      grant: {
        cmdId,
        checkId,
        frameSeq,
        frameGen,
        inputCapturePid,
        targetBundleId,
        command: primaryCmd,
      },
    };
  }

  #rejectLocalTarget(
    command: LiveCommand,
    startedAt: number,
    error: string,
    verdict?: SafetyVerdict,
  ): LiveActionResult {
    return {
      command,
      ...(verdict ? { verdict } : {}),
      startedAt,
      finishedAt: Math.max(startedAt, this.#clock()),
      ok: false,
      preempted: true,
      notDispatched: true,
      error,
    };
  }

  #finishResult(
    command: LiveCommand,
    startedAt: number,
    ok: boolean,
    error?: string,
    landing?: [number, number],
    verdict?: SafetyVerdict,
    completedMonotonicMs?: number,
    settledFrameSeq?: number,
    nativeTiming?: {
      readonly receivedMonotonicMs?: number;
      readonly startedMonotonicMs?: number;
      readonly observedMonotonicMs?: number;
    },
  ): LiveActionResult {
    const finishedAt = Math.max(startedAt, this.#clock());
    this.#metrics?.recordCommandDispatched(ok);
    return {
      command,
      ok,
      ...(error !== undefined ? { error } : {}),
      startedAt,
      finishedAt,
      ...(nativeTiming?.receivedMonotonicMs !== undefined
        ? { receivedMonotonicMs: nativeTiming.receivedMonotonicMs }
        : {}),
      ...(nativeTiming?.startedMonotonicMs !== undefined
        ? { startedMonotonicMs: nativeTiming.startedMonotonicMs }
        : {}),
      ...(completedMonotonicMs !== undefined ? { completedMonotonicMs } : {}),
      ...(nativeTiming?.observedMonotonicMs !== undefined
        ? { observedMonotonicMs: nativeTiming.observedMonotonicMs }
        : {}),
      ...(settledFrameSeq !== undefined ? { settledFrameSeq } : {}),
      ...(landing !== undefined ? { landing } : {}),
      ...(verdict !== undefined ? { verdict } : {}),
    };
  }
}
