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

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  activeImageHeight,
  activeImageWidth,
  thumbnailAt,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import { buildAxCandidateTable } from "../engine/ax-candidate-selector.js";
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
  type ComputerCommandItem,
  type ComputerCommandResultsData,
  type ComputerCommandTargetPoint,
  type ComputerCommandsData,
  type ComputerInputNackData,
  type DisplayInfo,
  type DisplayTile,
  type InkDrawData,
  type MediaFrameMetaData,
  type SkydiveBuddyState,
  type SkydiveLogger,
  type SkydiveMode,
} from "../protocol/types.js";
import type { SkydiveCompanionTransport } from "../transport/companion-transport.js";
import type { LiveMetrics } from "./metrics.js";
import { LIVE_PARAMS } from "./params.js";
import type {
  LiveActionResult,
  LiveClock,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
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
  "safari浏览器": "Safari",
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
  "keychain access",
  "钥匙串访问",
  "passwords",
  "密码",
  "1password",
  "1password 7",
  "bitwarden",
  "keepassxc",
  "lastpass",
  "dashlane",
]);

export function resolveMacAppName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return trimmed;
  const direct = MAC_APP_ALIASES[trimmed] ?? MAC_APP_ALIASES[trimmed.toLowerCase()];
  if (direct) return direct;
  const noSuffix = trimmed.replace(/\.app$/i, "").trim();
  const mapped = MAC_APP_ALIASES[noSuffix] ?? MAC_APP_ALIASES[noSuffix.toLowerCase()];
  return mapped ?? trimmed;
}

function isProtectedMacOpenTarget(rawName: string): boolean {
  const lower = rawName.trim().toLowerCase().replace(/\.app$/i, "");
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
const DEFAULT_OVERLAY_TTL_MS = 4_000;
const DEFAULT_STALE_CONTEXT_META_WAIT_MS = 650;
const DEFAULT_POST_OPEN_META_WAIT_MS = 350;
const DEFAULT_POST_OPEN_AX_ALIGN_WAIT_MS = 40;
const HOLD_KEY_MIN_MS = 50;
const HOLD_KEY_MAX_MS = 10_000;
const HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS = 400;
const MAX_AX_HISTORY_FRAMES = 32;
const MAX_INK_POINTS = 256;
const DEFAULT_SHAPE_SEGMENTS = 24;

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
  readonly supportsTimedHold?: () => boolean;
  readonly transport:
    | SkydiveCompanionTransport
    | CompanionExecutorTransport;
  readonly getMode?: () => SkydiveMode;
  readonly getSessionId?: () => string;
  /** Coordinate space emitted by the planner (`"pixels"` or `"norm1000"`). Defaults to `"pixels"`. */
  readonly getCoordinateSpace?: () => ResolvedCoordinateSpace;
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

interface FreshAxWaiter {
  readonly frameSeq?: number;
  readonly previousTable?: string;
  readonly expectedBundleId: string;
  readonly resolve: (aligned: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface ProjectedPoint {
  readonly gx: number;
  readonly gy: number;
  readonly frameX: number;
  readonly frameY: number;
  readonly displayId?: number;
  readonly isSecondaryTile?: boolean;
}

interface BuiltGuiCommands {
  readonly cmds: readonly ComputerCommandItem[];
  readonly landing?: [number, number];
  readonly holdsInput: boolean;
  readonly releasesMouse: boolean;
  readonly preDownTarget?: { readonly gx: number; readonly gy: number };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function resolveDisplayGlobalRect(
  display: DisplayInfo,
): readonly [number, number, number, number] | undefined {
  if (display.rect && display.rect[2] > 0 && display.rect[3] > 0) {
    return display.rect;
  }
  if (
    typeof display.x === "number" &&
    typeof display.y === "number" &&
    typeof display.width === "number" &&
    typeof display.height === "number" &&
    display.width > 0 &&
    display.height > 0
  ) {
    return [display.x, display.y, display.width, display.height];
  }
  return undefined;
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
    if (gx >= bx && gx <= bx + bw && gy >= by && gy <= by + bh) {
      const area = bw * bh;
      if (!best || area < best.area) {
        best = { el, area };
      }
    }
  }
  return best?.el;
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
  readonly #getMode: () => SkydiveMode;
  readonly #getSessionId: () => string;
  readonly #getCoordinateSpace: () => ResolvedCoordinateSpace;
  readonly #leaseManager: DesktopActuatorLeaseManager;
  readonly #ownsLeaseManager: boolean;
  readonly #leaseTtlMs: number;
  readonly #preemptLease: boolean;
  readonly #shouldSendSessionLease: () => boolean;
  readonly #receiptTimeoutMs: number;
  readonly #supportsTimedHold: () => boolean;
  readonly #staleContextFreshMetaTimeoutMs: number;
  readonly #postOpenFreshMetaTimeoutMs: number;
  readonly #isExternalSecureInput: (() => boolean) | undefined;
  readonly #isScreenCaptureAvailable: (() => boolean) | undefined;
  readonly #enableHostDirectOpen: boolean;
  readonly #onRequestWakeCapture: ((reason: string) => void) | undefined;
  readonly #onBeforeDispatch:
    | ((cmdId: string, summary: string) => void)
    | undefined;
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
  #everReceivedAx = false;
  readonly #axByCompanionSeq = new Map<number, AxElementsData>();
  #secureInputFlag = false;

  #taskActive = false;
  #taskLease: DesktopActuatorLease | undefined;
  #lastLeaseRefreshClockMs = 0;
  #leaseHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #batchSeq = 0;
  #mouseHeld = false;
  #anyHeldDuringTask = false;
  readonly #pendingReceipts = new Map<string, PendingReceiptWaiter>();
  readonly #frameMetaWaiters = new Set<FreshMetaWaiter>();
  readonly #axAlignWaiters = new Set<FreshAxWaiter>();
  #expandedMeta?: MediaFrameMetaData;
  readonly #unsettledInputsBySession = new Map<string, Set<() => void>>();
  readonly #unsettledByCmdId = new Map<
    string,
    { readonly sessionId: string; readonly releaseInput: () => void }
  >();

  constructor(options: CompanionExecutorOptions) {
    this.#transport = options.transport;
    this.#supportsTimedHold = options.supportsTimedHold ?? (() => false);
    this.#getMode = options.getMode ?? (() => "drive");
    this.#getSessionId = options.getSessionId ?? (() => "live-session");
    this.#getCoordinateSpace = options.getCoordinateSpace ?? (() => "pixels");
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
    this.#shouldSendSessionLease = options.shouldSendSessionLease ?? (() => true);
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
    this.#onBeforeDispatch = options.onBeforeDispatch;
    this.#onAbortDispatch = options.onAbortDispatch;
    this.#onSay = options.onSay;
    this.#onCaption = options.onCaption;
    this.#onStatusLabel = options.onStatusLabel;
    this.#metrics = options.metrics;
    this.#logger = options.logger ?? createNoopLogger();
    this.#clock = options.clock ?? Date.now;
    this.#randomId = options.randomId ?? randomUUID;
  }

  get activeLease(): DesktopActuatorLease | undefined {
    return this.#taskLease;
  }

  get latestFrameMeta(): MediaFrameMetaData | undefined {
    return this.#latestMeta;
  }

  get latestAxElements(): AxElementsData | undefined {
    return this.#latestAx;
  }

  get hasHeldInput(): boolean {
    return this.#mouseHeld || this.#anyHeldDuringTask;
  }

  get inFlightReceiptCount(): number {
    return this.#pendingReceipts.size;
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
    this.#flushAllReceipts("shutdown");
    this.#flushAllMetaAndAxWaiters();
    this.#settleAllInputs();
    this.#releaseTaskLease("shutdown");
    if (this.#ownsLeaseManager) {
      this.#leaseManager.dispose();
    }
  }

  setSecureInput(active: boolean): void {
    this.#secureInputFlag = active;
  }

  onFrameMeta(meta: MediaFrameMetaData): void {
    this.#latestMeta = meta;
    this.#secureInputFlag = Boolean(meta.secure_input);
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
    if (isProtectedBundleId(ax.target_bundle_id)) return;
    const sanitized = sanitizeAxElements(ax);
    this.#everReceivedAx = true;
    this.#latestAx = sanitized;
    this.#rememberAxForSeq(sanitized.frame_seq, sanitized);
    if (this.#latestMeta && this.#latestMeta.seq !== sanitized.frame_seq) {
      this.#rememberAxForSeq(this.#latestMeta.seq, sanitized);
    }
    if (this.#axAlignWaiters.size > 0) {
      for (const waiter of [...this.#axAlignWaiters]) {
        if (
          sanitized.target_bundle_id === waiter.expectedBundleId &&
          sanitized.table_id !== waiter.previousTable &&
          (waiter.frameSeq === undefined ||
            sanitized.frame_seq === waiter.frameSeq)
        ) {
          this.#axAlignWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.cleanupAbort();
          waiter.resolve(true);
        }
      }
    }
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

  onInputNack(nack: ComputerInputNackData): void {
    if (nack.reason === "secure_input") {
      this.#secureInputFlag = true;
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

  onDisconnected(): void {
    this.#stopLeaseHeartbeatTimer();
    this.#flushAllReceipts("companion_disconnected");
    this.#flushAllMetaAndAxWaiters();
    this.#unsettledByCmdId.clear();
    this.#releaseTaskLease("ipc_disconnected");
    this.#batchSeq = 0;
    this.#mouseHeld = false;
    this.#anyHeldDuringTask = false;
    this.#latestMeta = undefined;
    this.#latestAx = undefined;
    this.#everReceivedAx = false;
    this.#axByCompanionSeq.clear();
  }

  beginTask(): void {
    if (this.#taskActive && this.#taskLease) {
      this.#releaseTaskLease("completed");
    }
    this.#taskActive = true;
    this.#mouseHeld = false;
    this.#anyHeldDuringTask = false;
  }

  async endTask(): Promise<void> {
    try {
      const sessionId = this.#getSessionId();
      if (
        this.#mouseHeld ||
        this.#anyHeldDuringTask ||
        this.hasUnsettledInput(sessionId)
      ) {
        await this.releaseAll();
      }
    } finally {
      this.#taskActive = false;
      this.#mouseHeld = false;
      this.#anyHeldDuringTask = false;
      this.#releaseTaskLease("completed");
    }
  }

  async releaseAll(): Promise<void> {
    const sessionId = this.#getSessionId();
    const hadUnsettled = this.hasUnsettledInput(sessionId);
    const shouldSend =
      this.#mouseHeld || this.#anyHeldDuringTask || hadUnsettled;
    this.#mouseHeld = false;
    this.#anyHeldDuringTask = false;
    if (!shouldSend) {
      return;
    }
    if (!this.#transport.isClientConnected) {
      return;
    }
    const mode = this.#getMode();
    if (mode !== "drive" && mode !== "background") {
      this.createInputRecoveryConfirm(sessionId)?.();
      return;
    }
    const cmdId = this.#randomId();
    // Match macOS isHeldInputCleanup exactly. Capture metadata would
    // turn a release into a new action tied to a stale frame/lease.
    const payload: ComputerCommandsData = {
      cmd_id: cmdId,
      mode,
      frame_seq: this.#latestMeta?.seq ?? 0,
      frame_gen: this.#latestMeta?.frame_gen ?? 0,
      batch_seq: ++this.#batchSeq,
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
    const { receipt } = await receiptPromise;
    if (receipt.ok) {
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
      return this.#finishResult(cmd, startedAt, false, "aborted");
    }

    if (cmd.kind === "control") {
      return this.#finishResult(cmd, startedAt, true);
    }

    if (cmd.kind === "reply" || cmd.verb === "say") {
      return await this.#executeReply(cmd, startedAt);
    }

    if (cmd.kind === "overlay") {
      const bound = cmd.observation;
      if (
        bound &&
        (this.#getMode() !== "drive" ||
          !this.#transport.isClientConnected ||
          this.#isSecureInputActive(frame) ||
          bound.seq !== this.#latestMeta?.seq ||
          bound.pid !== this.#latestMeta.capture_pid ||
          bound.frameGen !== this.#latestMeta.frame_gen ||
          bound.tableId !== this.#latestAx?.table_id ||
          bound.seq !== this.#latestAx.frame_seq ||
          bound.pid !== this.#latestAx.target_pid)
      )
        return this.#finishResult(cmd, startedAt, false, "stale_context");
      return this.#executeOverlay(cmd, frame, startedAt);
    }

    return await this.#executeGui(cmd, frame, signal, startedAt);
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

    switch (cmd.verb) {
      case "clear": {
        if (this.#transport.isClientConnected) {
          this.#transport.sendJson("ink.clear", {});
        }
        return this.#finishResult(cmd, startedAt, true);
      }

      case "caption": {
        const text =
          typeof cmd.args.text === "string" ? cmd.args.text.trim() : "";
        if (this.#onCaption) {
          this.#onCaption(text, ttlMs);
        } else if (this.#transport.isClientConnected) {
          this.#transport.sendJson("computer.label.updated", {
            state: "working",
            label: text,
          });
        }
        return this.#finishResult(cmd, startedAt, true);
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
        if (this.#transport.isClientConnected) {
          this.#transport.sendJson("ink.draw", draw);
        }
        return this.#finishResult(cmd, startedAt, true);
      }

      case "circle": {
        const cx = Number(cmd.args.cx ?? 0);
        const cy = Number(cmd.args.cy ?? 0);
        const r = Math.max(1, Number(cmd.args.r ?? 16));
        const center = this.#projectPoint(cx, cy, frame);
        let gr: number;
        if (this.#getCoordinateSpace() === "norm1000" && !center.isSecondaryTile) {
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
        if (this.#transport.isClientConnected) {
          this.#transport.sendJson("ink.draw", draw);
        }
        return this.#finishResult(cmd, startedAt, true);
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
        if (this.#transport.isClientConnected) {
          this.#transport.sendJson("ink.draw", draw);
        }
        return this.#finishResult(cmd, startedAt, true);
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
          color,
          ttl_ms: ttlMs,
        };
        if (this.#transport.isClientConnected) {
          this.#transport.sendJson("ink.draw", draw);
        }
        return this.#finishResult(cmd, startedAt, true);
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
    const moved = () => {
      const meta = this.#latestMeta;
      if (
        !frame ||
        !meta ||
        (typeof cmd.args.x !== "number" && typeof cmd.args.x1 !== "number")
      )
        return false;
      if (frame.capturePid !== undefined && frame.capturePid !== meta.capture_pid)
        return true;
      // A change of capture display alone need not invalidate the model's
      // frame. Never project onto the new display or adopt its tile layout.
      const switched = frame.activeDisplayId !== undefined &&
        frame.activeDisplayId !== meta.display_id;
      const rect = switched
        ? meta.displays.find((d) => d.display_id === frame.activeDisplayId)?.rect
        : meta.active_display_rect;
      if (switched && (cmd.observation || !frame.activeDisplayRect || !rect))
        return true;
      return !!frame.activeDisplayRect?.some((v, i) => v !== rect?.[i]);
    };
    if (moved())
      return this.#finishResult(cmd, startedAt, false, "stale_display_frame");
    // Bound browser activations and search URLs go through host-open before the wire lease check.
    // Revalidate here too, including after a speech hold or display handoff.
    const bound = cmd.observation;
    if (
      bound &&
      (this.#getMode() !== "drive" ||
        !this.#transport.isClientConnected ||
        this.#isSecureInputActive(frame) ||
        bound.seq !== this.#latestMeta?.seq ||
        bound.frameGen !== this.#latestMeta.frame_gen ||
        bound.pid !== this.#latestMeta.capture_pid ||
        bound.tableId !== this.#latestAx?.table_id ||
        bound.seq !== this.#latestAx.frame_seq ||
        bound.pid !== this.#latestAx.target_pid ||
        frame?.activeDisplayId !== this.#latestMeta.display_id)
    )
      return this.#finishResult(cmd, startedAt, false, "stale_context");
    if (cmd.verb === "type" && this.#isSecureInputActive(frame)) {
      return this.#finishResult(cmd, startedAt, false, "secure_input_blocked");
    }

    if (cmd.verb === "switch_display") {
      return await this.#executeSwitchDisplay(cmd, frame, signal, startedAt);
    }

    // Official Skydive MultiDisplayComposition semantics: clicking or pointing at
    // a secondary thumbnail in the edge strip peeks that display into the large
    // main view WITHOUT moving the physical mouse or clicking the secondary desktop.
    const thumbPeek = this.#detectThumbnailPeekTarget(cmd, frame);
    if (thumbPeek) {
      if ("gap" in thumbPeek) {
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          "clicked_thumbnail_strip_gap",
        );
      }
      if (!this.#transport.isClientConnected) {
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          "companion_disconnected",
        );
      }
      this.#logger.info("skydive.live.thumbnail_peek", {
        verb: cmd.verb,
        targetDisplayId: thumbPeek.displayId,
      });
      this.#onStatusLabel?.(
        "working",
        `Switching to Display #${String(thumbPeek.displayId)}...`,
        this.#latestMeta?.seq,
        this.#latestAx?.table_id,
      );
      const switched = await this.#switchCaptureToDisplay(
        thumbPeek.displayId,
        frame,
        signal,
      );
      return this.#finishResult(
        cmd,
        startedAt,
        switched,
        switched ? undefined : "display_switch_timeout",
      );
    }

    const mode = this.#getMode();
    if (mode === "guide") {
      return this.#finishResult(cmd, startedAt, false, "guide_mode_readonly");
    }

    if (cmd.verb === "hold_key") {
      return await this.#executeHoldKey(cmd, frame, signal, startedAt);
    }

    if (
      this.#enableHostDirectOpen &&
      process.platform === "darwin" &&
      mode !== "dry-run" &&
      (cmd.verb === "open_app" || cmd.verb === "open_url")
    ) {
      return await this.#executeMacHostOpen(cmd, frame, signal, startedAt);
    }

    const initialBuilt = this.#buildGuiCommands(cmd, frame);
    if (!initialBuilt) {
      return this.#finishResult(
        cmd,
        startedAt,
        false,
        `unsupported_gui_verb:${cmd.verb}`,
      );
    }
    let built = initialBuilt;

    if (
      built.preDownTarget &&
      this.#didTargetSwapSinceFrame(
        frame,
        built.preDownTarget.gx,
        built.preDownTarget.gy,
      )
    ) {
      this.#logger.warn("skydive.live.target_swap_blocked", {
        verb: cmd.verb,
        frame_seq: frame?.companionSeq,
      });
      return this.#finishResult(cmd, startedAt, false, "target_swap_detected");
    }

    if (mode === "dry-run" && !this.#transport.isClientConnected) {
      return this.#finishResult(cmd, startedAt, true, undefined, built.landing);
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

    if (built.holdsInput) {
      this.#anyHeldDuringTask = true;
      if (cmd.verb === "mouse_down") {
        this.#mouseHeld = true;
      }
    }

    let retriedLease = false;
    let retriedContext = false;
    let retriedAxFallback = false;

    while (true) {
      if (signal.aborted) {
        this.#anyHeldDuringTask = true;
        return this.#finishResult(cmd, startedAt, false, "aborted");
      }

      if (retriedContext) {
        built =
          this.#buildGuiCommands(cmd, frame, {
            skipAxSnap: retriedAxFallback,
          }) ?? built;
      }

      if (needsLease && !this.#ensureTaskLease()) {
        return this.#finishResult(cmd, startedAt, false, "lease_preempted");
      }

      const cmdId = this.#randomId();
      const sessionId = this.#getSessionId();
      if (moved())
        return this.#finishResult(cmd, startedAt, false, "stale_display_frame");
      // A candidate never authorizes a raw coordinate retry or a different
      // element under the same point. Re-check after any lease negotiation.
      const bound = cmd.observation;
      if (bound) {
        const hit = built.cmds[0]?.element;
        if (
          this.#isSecureInputActive(frame) ||
          mode !== "drive" ||
          bound.seq !== this.#latestMeta?.seq ||
          bound.frameGen !== this.#latestMeta.frame_gen ||
          bound.pid !== this.#latestMeta.capture_pid ||
          bound.seq !== this.#latestAx?.frame_seq ||
          bound.pid !== this.#latestAx.target_pid ||
          bound.tableId !== this.#latestAx.table_id ||
          (bound.index !== undefined &&
            (hit?.table_id !== bound.tableId || hit.index !== bound.index))
        ) {
          return this.#finishResult(cmd, startedAt, false, "stale_context");
        }
      }
      const expectedOwner = bound?.pid ?? cmd.ownerPid;
      if (
        expectedOwner &&
        (mode !== "drive" || this.#latestMeta?.capture_pid !== expectedOwner)
      )
        return this.#finishResult(cmd, startedAt, false, "stale_context");
      const summary = built.cmds.map((c) => c.line).join("; ") || cmd.raw;
      const frameSeq = this.#latestMeta?.seq ?? frame?.companionSeq ?? 0;
      const frameGen = this.#latestMeta?.frame_gen ?? frame?.frameGen ?? 0;
      const captureMonotonicMs =
        this.#latestMeta?.capture_monotonic_ms ?? frame?.captureMonotonicMs;
      const captureNtpMs = this.#latestMeta?.capture_ntp_ms;
      const preOpenBundleId = this.#latestMeta?.frontmost_bundle_id;
      const payload: ComputerCommandsData = {
        cmd_id: cmdId,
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
        ...(mode === "background" && this.#latestMeta?.frontmost_bundle_id
          ? { target_bundle_id: this.#latestMeta.frontmost_bundle_id }
          : {}),
        ...(expectedOwner ? { input_capture_pid: expectedOwner } : {}),
        cmds: built.cmds,
      };

      const releaseInput =
        needsLease && this.#taskLease
          ? this.#leaseManager.reserveInput(this.#taskLease)
          : undefined;
      this.#pinSessionInput(sessionId, releaseInput, cmdId);
      this.#onBeforeDispatch?.(cmdId, summary);

      const receiptPromise = this.#waitForReceipt(cmdId, signal);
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
        !receipt.ok &&
        !retriedAxFallback &&
        !cmd.observation &&
        !cmd.ownerPid &&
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
        !receipt.ok &&
        !retriedContext &&
        !cmd.observation &&
        !cmd.ownerPid &&
        !signal.aborted &&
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
          captureMonotonicMs,
          this.#staleContextFreshMetaTimeoutMs,
          signal,
          code === "stale_display_frame"
            ? "stale_display_frame_retry"
            : "stale_context_retry",
        );
        continue;
      }

      if (receipt.ok && built.releasesMouse) {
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
          captureMonotonicMs,
          this.#postOpenFreshMetaTimeoutMs,
          signal,
          "post_open_activation",
        );
        const newBundleId = this.#latestMeta?.frontmost_bundle_id;
        if (
          gotFresh &&
          !signal.aborted &&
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

      const errorText = receipt.ok
        ? undefined
        : (receipt.error ?? receipt.code ?? "execution_failed");
      return this.#finishResult(
        cmd,
        startedAt,
        receipt.ok,
        errorText,
        built.landing,
      );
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
      const rawUrl = String(cmd.args.url ?? "").trim();
      if (!rawUrl) {
        return this.#finishResult(cmd, startedAt, false, "missing_url");
      }
      const normalizedUrl = /^[a-z][a-z0-9+.-]*:/i.test(rawUrl)
        ? rawUrl
        : `https://${rawUrl}`;
      let parsedScheme: string;
      try {
        parsedScheme = new URL(normalizedUrl).protocol.toLowerCase();
      } catch {
        return this.#finishResult(cmd, startedAt, false, "invalid_url");
      }
      if (
        parsedScheme !== "http:" &&
        parsedScheme !== "https:" &&
        parsedScheme !== "mailto:"
      ) {
        return this.#finishResult(cmd, startedAt, false, "unsupported_url_scheme");
      }
      this.#onStatusLabel?.(
        "working",
        "Opening link...",
        this.#latestMeta?.seq,
        this.#latestAx?.table_id,
      );
      // A grounded search already has a browser on the working display.
      const urlTargetDisplay = cmd.observation
        ? undefined
        : this.#findOtherDisplayForBrowser();
      const res = await execFileAsync("open", [normalizedUrl], 5_000, signal);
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
      return this.#finishResult(cmd, startedAt, true);
    }

    const rawApp = String(cmd.args.app ?? "").trim();
    if (!rawApp) {
      return this.#finishResult(cmd, startedAt, false, "missing_app");
    }
    const resolved = resolveMacAppName(rawApp);
    if (isProtectedMacOpenTarget(rawApp) || isProtectedMacOpenTarget(resolved)) {
      return this.#finishResult(cmd, startedAt, false, "protected_app");
    }

    this.#onStatusLabel?.(
      "working",
      `Opening ${resolved}...`,
      this.#latestMeta?.seq,
      this.#latestAx?.table_id,
    );

    const openRes = await execFileAsync("open", ["-a", resolved], 5_000, signal);
    let launched = openRes.ok;
    if (!launched && !signal.aborted) {
      // Fallback: if `rawApp` was a bundle ID or path, try `open -b` / `open`
      const altArgs = resolved.includes(".") && !resolved.includes(" ")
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
      const appTargetDisplay = cmd.observation?.destinationDisplay ??
        this.#findOtherDisplayForApp(resolved, rawApp);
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

    return this.#finishResult(cmd, startedAt, true);
  }

  #findOtherDisplayForApp(resolved: string, rawApp: string): number | undefined {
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

  async #switchCaptureToDisplay(
    targetDisplayId: number,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted || !this.#transport.isClientConnected) return false;
    const meta = this.#latestMeta;
    if (meta?.display_id === targetDisplayId) return true;
    const frameSeq = meta?.seq ?? frame?.companionSeq ?? 0;
    const frameGen = meta?.frame_gen ?? frame?.frameGen ?? 0;
    const captureMonotonicMs =
      meta?.capture_monotonic_ms ?? frame?.captureMonotonicMs;
    if (frameGen <= 0) return false;
    const sent = this.#transport.sendJson("computer.inspect.request", {
      request_id: `switch-display-${this.#randomId()}`,
      tier: "standard",
      peek_display_id: targetDisplayId,
      source_frame_gen: frameGen,
    });
    if (!sent) return false;
    return await this.#waitForFreshFrameMeta(
      frameSeq,
      frameGen,
      captureMonotonicMs,
      Math.max(1_500, this.#postOpenFreshMetaTimeoutMs),
      signal,
      "switch_display",
      targetDisplayId,
    );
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
    if (typeof rawTarget === "number" && Number.isInteger(rawTarget) && rawTarget > 0) {
      targetId = displays.some((d) => d.display_id === rawTarget)
        ? rawTarget
        : undefined;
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
    const switched = await this.#switchCaptureToDisplay(targetId, frame, signal);
    return this.#finishResult(
      cmd,
      startedAt,
      switched,
      switched ? undefined : "display_switch_timeout",
    );
  }

  async #executeHoldKey(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
    startedAt: number,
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
    this.#anyHeldDuringTask = true;

    // The companion pairs down/up and checks focus, local speech and takeover
    // throughout the hold, even if the host or the network disappears.
    if (cmd.ownerPid !== undefined) {
      if (
        !this.#supportsTimedHold() ||
        mode !== "drive" ||
        !frame ||
        frame.capturePid !== cmd.ownerPid ||
        this.#latestMeta?.capture_pid !== cmd.ownerPid ||
        this.#latestMeta.display_id !== frame.activeDisplayId ||
        this.#isSecureInputActive(frame)
      )
        return this.#finishResult(cmd, startedAt, false, "unsafe_hold_context");
      const stroke = key.replace(/^arrow(?=up$|down$|left$|right$)/u, "");
      if (!/^(?:[a-z0-9]|left|right|up|down|space)$/u.test(stroke))
        return this.#finishResult(
          cmd,
          startedAt,
          false,
          "unsupported_hold_key",
        );
      const timed = await this.#sendSingleStepWithRetries(
        [
          {
            line: "hold " + stroke + " " + holdMs,
            verb: "hold",
            args: [stroke, holdMs],
          },
        ],
        frame,
        mode,
        needsLease,
        signal,
        this.#receiptTimeoutMs + holdMs,
        cmd.ownerPid,
      );
      return this.#finishResult(cmd, startedAt, timed.ok, timed.error);
    }
    const downItems: readonly ComputerCommandItem[] = [
      { line: `hold ${key}`, verb: "hold", args: [key] },
    ];
    const downRes = await this.#sendSingleStepWithRetries(
      downItems,
      frame,
      mode,
      needsLease,
      signal,
      this.#receiptTimeoutMs,
    );
    if (!downRes.sent || (!downRes.ok && !signal.aborted)) {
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
          ? Math.min(this.#receiptTimeoutMs, HOLD_KEY_RELEASE_RECEIPT_TIMEOUT_MS)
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
    ownerPid?: number,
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
      if (needsLease && !this.#ensureTaskLease()) {
        return { sent: false, ok: false, error: "lease_preempted" };
      }

      const cmdId = this.#randomId();
      const sessionId = this.#getSessionId();
      const frameSeq = this.#latestMeta?.seq ?? frame?.companionSeq ?? 0;
      const frameGen = this.#latestMeta?.frame_gen ?? frame?.frameGen ?? 0;
      const captureMonotonicMs =
        this.#latestMeta?.capture_monotonic_ms ?? frame?.captureMonotonicMs;
      const captureNtpMs = this.#latestMeta?.capture_ntp_ms;
      const payload: ComputerCommandsData = {
        cmd_id: cmdId,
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
        ...(mode === "background" && this.#latestMeta?.frontmost_bundle_id
          ? { target_bundle_id: this.#latestMeta.frontmost_bundle_id }
          : {}),
        ...(ownerPid ? { input_capture_pid: ownerPid } : {}),
        cmds,
      };

      const releaseInput =
        needsLease && this.#taskLease
          ? this.#leaseManager.reserveInput(this.#taskLease)
          : undefined;
      this.#pinSessionInput(sessionId, releaseInput, cmdId);
      this.#onBeforeDispatch?.(cmdId, summary);

      const receiptPromise = this.#waitForReceipt(
        cmdId,
        signal,
        receiptTimeoutMs,
      );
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
      if (ownerPid)
        return {
          sent: true,
          ok: receipt.ok,
          error: receipt.ok ? undefined : (code ?? "execution_failed"),
        };

      if (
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
        !receipt.ok &&
        !retriedContext &&
        !signal.aborted &&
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
          captureMonotonicMs,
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
          process.platform === "darwin" ? resolveMacAppName(rawApp) : rawApp;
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

      case "move": {
        const pt = this.#projectPoint(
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
        const pt = this.#projectPoint(rawX, rawY, frame);
        const isDouble = cmd.verb === "double_click";
        const button =
          cmd.verb === "right_click"
            ? "right"
            : typeof cmd.args.button === "string"
              ? cmd.args.button.toLowerCase()
              : "left";

        const axMatch =
          pt.isSecondaryTile ||
          options?.skipAxSnap ||
          cmd.verb === "right_click" ||
          button !== "left"
            ? undefined
            : this.#resolveAxHit(pt.gx, pt.gy);
        if (axMatch) {
          const [bx, by, bw, bh] = axMatch.element.bounds;
          const cx = round2(bx + bw / 2);
          const cy = round2(by + bh / 2);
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
                },
                target: makeTarget(cx, cy, pt.displayId),
                click_count: isDouble ? 2 : 1,
              },
            ],
            landing: snappedLanding,
            holdsInput: false,
            releasesMouse: false,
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
            releasesMouse: false,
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
          releasesMouse: false,
        };
      }

      case "drag": {
        const start = this.#projectPoint(
          Number(cmd.args.x1 ?? 0),
          Number(cmd.args.y1 ?? 0),
          frame,
        );
        const end = this.#projectPoint(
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
          releasesMouse: false,
          preDownTarget: { gx: start.gx, gy: start.gy },
        };
      }

      case "mouse_down": {
        const pt = this.#projectPoint(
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
        const pt = this.#projectPoint(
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
        const pt = this.#projectPoint(
          Number(cmd.args.x ?? 0),
          Number(cmd.args.y ?? 0),
          frame,
        );
        const normalizeScrollDelta = (raw: unknown): number => {
          const v = Math.round(Number(raw ?? 0));
          if (v === 0) return 0;
          // Small values (1..20) represent wheel notches from the VLM; macOS
          // Quartz scroll uses pixel units, so scale notches to ~60 px each.
          return Math.abs(v) <= 20 ? v * 60 : v;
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
        return this.#buildPolylineDragCommands(pairs, frame, makeTarget);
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
        return this.#buildPolylineDragCommands(pairs, frame, makeTarget);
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
        return this.#buildPolylineDragCommands(pairs, frame, makeTarget);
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
  ): BuiltGuiCommands | undefined {
    if (framePairs.length < 2) return undefined;
    const projected = framePairs.map(([fx, fy]) =>
      this.#projectPoint(fx, fy, frame),
    );
    const cmds: ComputerCommandItem[] = [];
    for (let i = 0; i + 1 < projected.length; i += 1) {
      const a = projected[i]!;
      const b = projected[i + 1]!;
      cmds.push({
        line: `drag ${String(a.gx)} ${String(a.gy)} ${String(b.gx)} ${String(b.gy)}`,
        verb: "drag",
        args: [a.gx, a.gy, b.gx, b.gy],
        target: makeTarget(a.gx, a.gy, a.displayId),
        end_target: makeTarget(b.gx, b.gy, b.displayId),
      });
    }
    const first = projected[0]!;
    const last = projected[projected.length - 1]!;
    return {
      cmds,
      landing: [last.frameX, last.frameY],
      holdsInput: true,
      releasesMouse: false,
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
    readonly rawTiles: readonly DisplayTile[] | undefined;
    readonly displays: readonly DisplayInfo[];
    readonly multiDisplay: boolean;
  } {
    const meta = this.#latestMeta;
    const frameW = Math.max(1, frame?.width ?? meta?.width ?? 1280);
    const frameH = Math.max(1, frame?.height ?? meta?.height ?? 800);
    const rawW = Math.max(1, frame?.sourceWidth ?? meta?.width ?? frameW);
    const rawH = Math.max(1, frame?.sourceHeight ?? meta?.height ?? frameH);
    const scale = meta && meta.scale > 0 ? meta.scale : 1;
    const rawTiles =
      frame?.rawTiles ??
      (frame?.activeDisplayId === undefined || frame.activeDisplayId === meta?.display_id
        ? meta?.tiles
        : undefined) ??
      (frame?.tiles && frame.sourceWidth === undefined
        ? frame.tiles
        : undefined);
    const displays =
      (frame?.displays && frame.displays.length > 0
        ? frame.displays
        : undefined) ??
      meta?.displays ??
      [];
    const activeDisplayId =
      frame?.activeDisplayId ?? meta?.display_id ?? rawTiles?.[0]?.display_id;

    const rawActiveRect = frame?.activeDisplayRect ?? meta?.active_display_rect;
    let activeRect: readonly [number, number, number, number];
    if (rawActiveRect) {
      const [rx, ry, rawRectW, rawRectH] = rawActiveRect;
      const p0w = rawTiles?.[0]?.pixel_rect[2] ?? (meta ? activeImageWidth(meta) : rawW);
      const p0h = rawTiles?.[0]?.pixel_rect[3] ?? (meta ? activeImageHeight(meta) : rawH);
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
      rawTiles,
      displays,
      multiDisplay:
        displays.length > 1 || (rawTiles !== undefined && rawTiles.length > 1),
    };
  }

  #detectThumbnailPeekTarget(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
  ): { readonly displayId: number } | { readonly gap: true } | undefined {
    let fx: number;
    let fy: number;
    if (
      cmd.verb === "click" ||
      cmd.verb === "double_click" ||
      cmd.verb === "right_click" ||
      cmd.verb === "move" ||
      cmd.verb === "scroll" ||
      cmd.verb === "mouse_down"
    ) {
      fx = Number(cmd.args.x ?? Number.NaN);
      fy = Number(cmd.args.y ?? Number.NaN);
    } else if (cmd.verb === "drag") {
      fx = Number(cmd.args.x1 ?? Number.NaN);
      fy = Number(cmd.args.y1 ?? Number.NaN);
    } else {
      return undefined;
    }
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) return undefined;

    const {
      frameW,
      frameH,
      rawW,
      rawH,
      scale,
      activeDisplayId,
      activeRect,
      rawTiles,
      displays,
    } = this.#resolveFrameMosaicGeometry(frame);

    if (!rawTiles || rawTiles.length <= 1) return undefined;

    const isNorm = this.#getCoordinateSpace() === "norm1000";
    const clampedFrameX = isNorm
      ? (Math.max(0, Math.min(1000, fx)) / 1000) * frameW
      : Math.max(0, Math.min(frameW, fx));
    const clampedFrameY = isNorm
      ? (Math.max(0, Math.min(1000, fy)) / 1000) * frameH
      : Math.max(0, Math.min(frameH, fy));
    const rawX = (clampedFrameX / frameW) * rawW;
    const rawY = (clampedFrameY / frameH) * rawH;
    const probeX = Math.max(0, Math.min(rawW - 0.001, rawX));
    const probeY = Math.max(0, Math.min(rawH - 0.001, rawY));

    const metaForHit: MediaFrameMetaData = {
      seq: this.#latestMeta?.seq ?? frame?.companionSeq ?? 0,
      frame_gen: this.#latestMeta?.frame_gen ?? frame?.frameGen ?? 0,
      display_id: activeDisplayId ?? rawTiles[0]!.display_id,
      width: rawW,
      height: rawH,
      scale,
      active_display_rect: activeRect,
      displays,
      cursor: this.#latestMeta?.cursor ?? { x: 0, y: 0 },
      tiles: rawTiles,
    };
    const hitDisplayId = thumbnailAt(metaForHit, probeX, probeY, "pixels");
    if (hitDisplayId === undefined) return undefined;
    if (hitDisplayId > 0) {
      return { displayId: hitDisplayId };
    }

    // Clicked in the edge thumbnail strip outside the main view (e.g. near the
    // black border around a ~100px secondary thumbnail). Snap to a nearby
    // secondary tile within tolerance rather than clamping onto Display #1.
    const tolerancePx = Math.max(28, rawW * 0.025);
    let nearestId: number | undefined;
    let nearestDist = Number.POSITIVE_INFINITY;
    for (const tile of rawTiles.slice(1)) {
      if (tile.display_id === metaForHit.display_id) continue;
      const [tx, ty, tw, th] = tile.pixel_rect;
      const dx = Math.max(tx - probeX, 0, probeX - (tx + tw));
      const dy = Math.max(ty - probeY, 0, probeY - (ty + th));
      const dist = Math.hypot(dx, dy);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestId = tile.display_id;
      }
    }
    if (nearestId !== undefined && nearestDist <= tolerancePx) {
      return { displayId: nearestId };
    }
    return { gap: true };
  }

  #projectPoint(
    fx: number,
    fy: number,
    frame: LiveFrame | undefined,
  ): ProjectedPoint {
    const {
      frameW,
      frameH,
      rawW,
      rawH,
      scale,
      activeDisplayId,
      activeRect,
      rawTiles,
      displays,
      multiDisplay,
    } = this.#resolveFrameMosaicGeometry(frame);

    const isNorm = this.#getCoordinateSpace() === "norm1000";
    const clampedFrameX = isNorm
      ? (Math.max(0, Math.min(1000, fx)) / 1000) * frameW
      : Math.max(0, Math.min(frameW, fx));
    const clampedFrameY = isNorm
      ? (Math.max(0, Math.min(1000, fy)) / 1000) * frameH
      : Math.max(0, Math.min(frameH, fy));
    const rawX = (clampedFrameX / frameW) * rawW;
    const rawY = (clampedFrameY / frameH) * rawH;

    // Multi-display composite mosaic (§20.1): inspect secondary thumbnails first.
    if (rawTiles && rawTiles.length > 1) {
      const probeX = Math.max(0, Math.min(rawW - 0.001, rawX));
      const probeY = Math.max(0, Math.min(rawH - 0.001, rawY));
      const metaForHit: MediaFrameMetaData = {
        seq: this.#latestMeta?.seq ?? frame?.companionSeq ?? 0,
        frame_gen: this.#latestMeta?.frame_gen ?? frame?.frameGen ?? 0,
        display_id: activeDisplayId ?? rawTiles[0]!.display_id,
        width: rawW,
        height: rawH,
        scale,
        active_display_rect: activeRect,
        displays,
        cursor: this.#latestMeta?.cursor ?? { x: 0, y: 0 },
        tiles: rawTiles,
      };
      const hitDisplayId = thumbnailAt(metaForHit, probeX, probeY, "pixels");
      if (hitDisplayId !== undefined && hitDisplayId > 0) {
        const hitTile =
          rawTiles
            .slice(1)
            .find(
              (t) =>
                t.display_id === hitDisplayId &&
                probeX >= t.pixel_rect[0] &&
                probeX < t.pixel_rect[0] + t.pixel_rect[2] &&
                probeY >= t.pixel_rect[1] &&
                probeY < t.pixel_rect[1] + t.pixel_rect[3],
            ) ?? rawTiles.slice(1).find((t) => t.display_id === hitDisplayId);

        if (hitTile) {
          const [tx, ty, tw, th] = hitTile.pixel_rect;
          const displayInfo = displays.find(
            (d) => d.display_id === hitTile.display_id,
          );
          const resolvedSecondaryRect = displayInfo
            ? resolveDisplayGlobalRect(displayInfo)
            : undefined;
          const [dx, dy, dw, dh] = resolvedSecondaryRect ?? [
            tx / scale,
            ty / scale,
            Math.max(1, tw / scale),
            Math.max(1, th / scale),
          ];
          const nx = Math.max(0, Math.min(1, (probeX - tx) / Math.max(1, tw)));
          const ny = Math.max(0, Math.min(1, (probeY - ty) / Math.max(1, th)));
          const gx = Math.min(dx + dw - 1, dx + nx * dw);
          const gy = Math.min(dy + dh - 1, dy + ny * dh);
          return {
            gx: round2(gx),
            gy: round2(gy),
            frameX: Math.round(clampedFrameX),
            frameY: Math.round(clampedFrameY),
            displayId: hitTile.display_id,
            isSecondaryTile: true,
          };
        }
      }
    }

    const [p0x, p0y, p0w, p0h] = rawTiles?.[0]?.pixel_rect ?? [
      0,
      0,
      rawW,
      rawH,
    ];
    const [rx, ry, rw, rh] = activeRect;
    const clampedPrimaryX = Math.max(p0x, Math.min(p0x + p0w, rawX));
    const clampedPrimaryY = Math.max(p0y, Math.min(p0y + p0h, rawY));
    const nx = (clampedPrimaryX - p0x) / Math.max(1, p0w);
    const ny = (clampedPrimaryY - p0y) / Math.max(1, p0h);
    let gx = rx + nx * rw;
    let gy = ry + ny * rh;
    if (multiDisplay) {
      gx = Math.min(gx, rx + rw - 1);
      gy = Math.min(gy, ry + rh - 1);
    }
    const primaryFrameX = Math.round((clampedPrimaryX / rawW) * frameW);
    const primaryFrameY = Math.round((clampedPrimaryY / rawH) * frameH);
    return {
      gx: round2(gx),
      gy: round2(gy),
      frameX: primaryFrameX,
      frameY: primaryFrameY,
      ...(activeDisplayId !== undefined ? { displayId: activeDisplayId } : {}),
      isSecondaryTile: false,
    };
  }

  #unprojectGlobalPoint(
    gx: number,
    gy: number,
    frame: LiveFrame | undefined,
  ): [number, number] {
    const { frameW, frameH, rawW, rawH, activeRect, rawTiles } =
      this.#resolveFrameMosaicGeometry(frame);
    const [rx, ry, rw, rh] = activeRect;
    const nx = Math.max(0, Math.min(1, (gx - rx) / Math.max(1, rw)));
    const ny = Math.max(0, Math.min(1, (gy - ry) / Math.max(1, rh)));
    const [p0x, p0y, p0w, p0h] = rawTiles?.[0]?.pixel_rect ?? [
      0,
      0,
      rawW,
      rawH,
    ];
    const rawPx = p0x + nx * p0w;
    const rawPy = p0y + ny * p0h;
    return [
      Math.round((rawPx / rawW) * frameW),
      Math.round((rawPy / rawH) * frameH),
    ];
  }

  #projectPointPairs(
    rawNumbers: readonly number[],
    frame: LiveFrame | undefined,
  ): Array<readonly [number, number]> {
    const out: Array<readonly [number, number]> = [];
    for (let i = 0; i + 1 < rawNumbers.length && out.length < MAX_INK_POINTS; i += 2) {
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

  #resolveAxHit(
    gx: number,
    gy: number,
  ): { readonly tableId: string; readonly element: AxElementEntry } | undefined {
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
    if (
      meta?.capture_pid !== undefined &&
      ax.target_pid !== meta.capture_pid
    ) {
      return undefined;
    }
    const expectedBundle =
      meta?.capture_bundle_id ?? meta?.frontmost_bundle_id;
    if (expectedBundle && ax.target_bundle_id !== expectedBundle) {
      return undefined;
    }
    if (meta && ax.frame_seq !== meta.seq) {
      return undefined;
    }
    const element = hitTestAxSnapshot(ax, gx, gy, meta);
    if (!element) return undefined;
    return { tableId: ax.table_id, element };
  }

  #didTargetSwapSinceFrame(
    frame: LiveFrame | undefined,
    gx: number,
    gy: number,
  ): boolean {
    if (!frame || !this.#latestAx) return false;
    const capturedAx = this.#axByCompanionSeq.get(frame.companionSeq);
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

  #ensureTaskLease(forceHeartbeat = false): DesktopActuatorLease | undefined {
    const existing = this.#taskLease;
    if (existing) {
      const nowMs = this.#clock();
      const elapsedSinceRefreshMs = Math.max(
        0,
        nowMs - this.#lastLeaseRefreshClockMs,
      );
      const approxRemainingMs = existing.ttlMs - elapsedSinceRefreshMs;
      if (!forceHeartbeat && approxRemainingMs > Math.floor(existing.ttlMs / 2)) {
        this.#startLeaseHeartbeatTimer();
        return existing;
      }

      const prevRemainingWallMs = existing.expiresAtWallMs - nowMs;
      const hb = this.#leaseManager.heartbeat(existing.leaseId, existing.epoch);
      if (hb.ok) {
        this.#taskLease = hb.lease;
        this.#lastLeaseRefreshClockMs = nowMs;
        const renewThresholdMs = Math.min(
          20_000,
          Math.floor(this.#leaseTtlMs * 0.4),
        );
        const shouldResend =
          approxRemainingMs < renewThresholdMs ||
          (prevRemainingWallMs >= 0 && prevRemainingWallMs < renewThresholdMs);
        if (
          shouldResend &&
          this.#transport.isClientConnected &&
          this.#shouldSendSessionLease()
        ) {
          this.#transport.sendJson("session.lease", {
            session_id: this.#getSessionId(),
            owner: hb.lease.owner,
            lease_id: hb.lease.leaseId,
            epoch: hb.lease.epoch,
            expires_at_ms: hb.lease.expiresAtWallMs,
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
      });
    }
    return acquired.lease;
  }

  #releaseTaskLease(reason: ActuatorLeaseReleaseReason): void {
    this.#stopLeaseHeartbeatTimer();
    const active = this.#taskLease;
    this.#taskLease = undefined;
    if (!active) return;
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
    const matchesDisplay = (m: MediaFrameMetaData): boolean =>
      requiredDisplayId === undefined || m.display_id === requiredDisplayId;
    if (
      this.#latestMeta &&
      matchesDisplay(this.#latestMeta) &&
      this.#isMetaNewer(this.#latestMeta, prevSeq, prevGen, prevMono)
    ) {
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
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        if (!this.#frameMetaWaiters.delete(waiter)) return;
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        if (!this.#frameMetaWaiters.delete(waiter)) return;
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      }, bounded);
      timer.unref?.();

      const waiter: FreshMetaWaiter = {
        prevSeq,
        prevGen,
        prevMono,
        ...(requiredDisplayId !== undefined ? { requiredDisplayId } : {}),
        resolve,
        timer,
        cleanupAbort: () => signal.removeEventListener("abort", onAbort),
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#frameMetaWaiters.add(waiter);
    });
  }

  // AX traversal runs asynchronously after a capture. Do not substitute a
  // previous table just because the same application is still foreground.
  async alignNavigationFrame(
    frame: LiveFrame,
    signal: AbortSignal,
    budgetMs = 80,
  ): Promise<void> {
    const meta = this.#latestMeta;
    if (
      signal.aborted ||
      !this.#transport.isClientConnected ||
      !meta?.frontmost_bundle_id ||
      isProtectedBundleId(meta.frontmost_bundle_id) ||
      isProtectedBundleId(meta.capture_bundle_id) ||
      meta.frame_gen !== frame.frameGen ||
      meta.capture_pid === undefined ||
      (meta.capture_bundle_id && meta.capture_bundle_id !== meta.frontmost_bundle_id) ||
      meta.seq !== frame.companionSeq ||
      this.#isSecureInputActive(frame) ||
      this.#getMode() !== "drive"
    )
      return;
    // Native AX publishing suppresses identical trees across frames. Ask
    // for a scan of this exact observation instead of reusing old handles.
    const deadline = this.#clock() + Math.min(240, budgetMs);
    const inspect = () =>
      this.#transport.sendJson("computer.inspect.request", {
        request_id: `grounding-${this.#randomId()}`,
        tier: "standard",
        ax_frame_seq: meta.seq,
      });
    if (this.#latestAx?.frame_seq !== meta.seq) {
      inspect();
      await this.#waitForAxBundleAlign(
        meta.frontmost_bundle_id,
        deadline - this.#clock(),
        signal,
        meta.seq,
      );
    }
    // Only a grounded request can ask for one wider pass on this capture.
    // The truncated table must not resolve the wait for its own replacement.
    const ax = this.#latestAx;
    if (
      budgetMs < 100 ||
      signal.aborted ||
      this.#latestMeta !== meta ||
      this.#expandedMeta === meta ||
      this.#clock() >= deadline ||
      !ax?.truncated ||
      ax.frame_seq !== meta.seq ||
      ax.target_pid !== meta.capture_pid ||
      ax.target_bundle_id !== meta.frontmost_bundle_id ||
      this.#isSecureInputActive(frame) ||
      this.#getMode() !== "drive"
    )
      return;
    this.#expandedMeta = meta;
    inspect();
    await this.#waitForAxBundleAlign(
      meta.frontmost_bundle_id,
      deadline - this.#clock(),
      signal,
      meta.seq,
      ax.table_id,
    );
  }

  #waitForAxBundleAlign(
    expectedBundleId: string,
    timeoutMs: number,
    signal: AbortSignal,
    frameSeq?: number,
    previousTable?: string,
  ): Promise<boolean> {
    if (signal.aborted || !this.#transport.isClientConnected) {
      return Promise.resolve(false);
    }
    if (
      this.#latestAx?.target_bundle_id === expectedBundleId &&
      this.#latestAx.table_id !== previousTable &&
      (frameSeq === undefined || frameSeq === this.#latestAx.frame_seq)
    ) {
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
        frameSeq,
        previousTable,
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
    for (const waiter of this.#frameMetaWaiters) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.resolve(false);
    }
    this.#frameMetaWaiters.clear();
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

  #finishResult(
    command: LiveCommand,
    startedAt: number,
    ok: boolean,
    error?: string,
    landing?: [number, number],
  ): LiveActionResult {
    const finishedAt = Math.max(startedAt, this.#clock());
    this.#metrics?.recordCommandDispatched(ok);
    return {
      command,
      ok,
      ...(error !== undefined ? { error } : {}),
      startedAt,
      finishedAt,
      ...(landing !== undefined ? { landing } : {}),
    };
  }
}
