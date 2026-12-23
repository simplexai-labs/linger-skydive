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

import { randomUUID } from "node:crypto";
import { activeImageHeight, activeImageWidth } from "../display/composition.js";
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

const DEFAULT_TASK_LEASE_TTL_MS = 60_000;
const DEFAULT_OVERLAY_TTL_MS = 4_000;
const DEFAULT_STALE_CONTEXT_META_WAIT_MS = 350;
const DEFAULT_POST_OPEN_META_WAIT_MS = 300;
const DEFAULT_POST_OPEN_AX_ALIGN_WAIT_MS = 40;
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
  readonly transport:
    | SkydiveCompanionTransport
    | CompanionExecutorTransport;
  readonly getMode?: () => SkydiveMode;
  readonly getSessionId?: () => string;
  readonly leaseManager?: DesktopActuatorLeaseManager;
  readonly leaseTtlMs?: number;
  readonly preemptLease?: boolean;
  readonly shouldSendSessionLease?: () => boolean;
  readonly receiptTimeoutMs?: number;
  readonly staleContextFreshMetaTimeoutMs?: number;
  readonly postOpenFreshMetaTimeoutMs?: number;
  readonly isSecureInputActive?: () => boolean;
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
  readonly prevMono: number | undefined;
  readonly resolve: (fresh: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface FreshAxWaiter {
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
  readonly #leaseManager: DesktopActuatorLeaseManager;
  readonly #ownsLeaseManager: boolean;
  readonly #leaseTtlMs: number;
  readonly #preemptLease: boolean;
  readonly #shouldSendSessionLease: () => boolean;
  readonly #receiptTimeoutMs: number;
  readonly #staleContextFreshMetaTimeoutMs: number;
  readonly #postOpenFreshMetaTimeoutMs: number;
  readonly #isExternalSecureInput: (() => boolean) | undefined;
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
  #leaseSeq = 0;
  #batchSeq = 0;
  #mouseHeld = false;
  #anyHeldDuringTask = false;
  readonly #pendingReceipts = new Map<string, PendingReceiptWaiter>();
  readonly #frameMetaWaiters = new Set<FreshMetaWaiter>();
  readonly #axAlignWaiters = new Set<FreshAxWaiter>();
  readonly #unsettledInputsBySession = new Map<string, Set<() => void>>();

  constructor(options: CompanionExecutorOptions) {
    this.#transport = options.transport;
    this.#getMode = options.getMode ?? (() => "drive");
    this.#getSessionId = options.getSessionId ?? (() => "live-session");
    this.#leaseTtlMs = options.leaseTtlMs ?? DEFAULT_TASK_LEASE_TTL_MS;
    this.#preemptLease = options.preemptLease ?? false;
    this.#ownsLeaseManager = options.leaseManager === undefined;
    this.#leaseManager =
      options.leaseManager ??
      new DesktopActuatorLeaseManager({
        defaultTtlMs: this.#leaseTtlMs,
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
    this.#flushAllReceipts("shutdown");
    this.#flushAllMetaAndAxWaiters();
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
        if (this.#isMetaNewer(meta, waiter.prevSeq, waiter.prevMono)) {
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
        if (sanitized.target_bundle_id === waiter.expectedBundleId) {
          this.#axAlignWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.cleanupAbort();
          waiter.resolve(true);
        }
      }
    }
  }

  onCommandResult(result: ComputerCommandResultsData): boolean {
    const waiter = this.#pendingReceipts.get(result.cmd_id);
    if (!waiter) return false;
    this.#pendingReceipts.delete(result.cmd_id);
    clearTimeout(waiter.timer);
    waiter.cleanupAbort();
    const code = result.code ?? result.error;
    const settledByCompanion =
      code !== "effect_unknown" && code !== "command_result_timeout";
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
      }
    }
  }

  onDisconnected(): void {
    this.#flushAllReceipts("companion_disconnected");
    this.#flushAllMetaAndAxWaiters();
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
      if (this.#mouseHeld || this.#anyHeldDuringTask) {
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
    const shouldSend = this.#mouseHeld || this.#anyHeldDuringTask;
    this.#mouseHeld = false;
    this.#anyHeldDuringTask = false;
    if (!shouldSend || !this.#transport.isClientConnected) {
      return;
    }
    const mode = this.#getMode();
    if (mode !== "drive" && mode !== "background") {
      return;
    }
    const captureMonotonicMs = this.#latestMeta?.capture_monotonic_ms;
    const captureNtpMs = this.#latestMeta?.capture_ntp_ms;
    const payload: ComputerCommandsData = {
      cmd_id: this.#randomId(),
      mode,
      frame_seq: this.#latestMeta?.seq ?? 0,
      frame_gen: this.#latestMeta?.frame_gen ?? 0,
      batch_seq: ++this.#batchSeq,
      ...(captureMonotonicMs !== undefined &&
      Number.isFinite(captureMonotonicMs)
        ? { input_capture_monotonic_ms: captureMonotonicMs }
        : {}),
      ...(captureNtpMs !== undefined && Number.isFinite(captureNtpMs)
        ? { input_capture_ntp_ms: captureNtpMs }
        : {}),
      ...(this.#taskLease ? { lease_epoch: this.#taskLease.epoch } : {}),
      cmds: [{ line: "release all", verb: "release", args: ["all"] }],
    };
    this.#transport.sendJson("computer.commands", payload);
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
        const edge = this.#projectPoint(cx + r, cy, frame);
        const gr = Math.max(2, round2(Math.abs(edge.gx - center.gx)));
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
    if (cmd.verb === "type" && this.#isSecureInputActive(frame)) {
      return this.#finishResult(cmd, startedAt, false, "secure_input_blocked");
    }

    const mode = this.#getMode();
    if (mode === "guide") {
      return this.#finishResult(cmd, startedAt, false, "guide_mode_readonly");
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
    if (needsLease && !this.#taskLease) {
      const acquired = this.#acquireTaskLease(false);
      if (!acquired) {
        return this.#finishResult(cmd, startedAt, false, "lease_preempted");
      }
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

    while (true) {
      if (signal.aborted) {
        this.#anyHeldDuringTask = true;
        return this.#finishResult(cmd, startedAt, false, "aborted");
      }

      if (retriedContext) {
        built = this.#buildGuiCommands(cmd, frame) ?? built;
      }

      const cmdId = this.#randomId();
      const sessionId = this.#getSessionId();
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
        cmds: built.cmds,
      };

      const releaseInput =
        needsLease && this.#taskLease
          ? this.#leaseManager.reserveInput(this.#taskLease)
          : undefined;
      this.#pinSessionInput(sessionId, releaseInput);
      this.#onBeforeDispatch?.(cmdId, summary);

      const receiptPromise = this.#waitForReceipt(cmdId, signal);
      const sent = this.#transport.sendJson("computer.commands", payload);
      if (!sent) {
        this.#cancelReceiptWaiter(cmdId);
        this.#settleSessionInput(sessionId, releaseInput);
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
        this.#settleSessionInput(sessionId, releaseInput);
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
        !retriedContext &&
        !signal.aborted &&
        (code === "stale_context" ||
          receipt.error === "stale_context" ||
          code === "stale_display_frame")
      ) {
        retriedContext = true;
        await this.#waitForFreshFrameMeta(
          frameSeq,
          captureMonotonicMs,
          this.#staleContextFreshMetaTimeoutMs,
          signal,
          "stale_context_retry",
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

  #buildGuiCommands(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
  ): BuiltGuiCommands | undefined {
    const displayId = this.#latestMeta?.display_id;
    const makeTarget = (
      gx: number,
      gy: number,
    ): ComputerCommandTargetPoint => ({
      x: gx,
      y: gy,
      ...(displayId !== undefined ? { display: displayId } : {}),
      space: "points",
    });

    switch (cmd.verb) {
      case "open_app": {
        const app = String(cmd.args.app ?? "").trim();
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
              target: makeTarget(pt.gx, pt.gy),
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

        const axMatch = this.#resolveAxHit(pt.gx, pt.gy);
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
                target: makeTarget(cx, cy),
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
                target: makeTarget(pt.gx, pt.gy),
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
              target: makeTarget(pt.gx, pt.gy),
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
              target: makeTarget(start.gx, start.gy),
              end_target: makeTarget(end.gx, end.gy),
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
        const target = makeTarget(pt.gx, pt.gy);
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
        const target = makeTarget(pt.gx, pt.gy);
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
        const dx = Math.round(Number(cmd.args.dx ?? 0));
        const dy = Math.round(Number(cmd.args.dy ?? 0));
        return {
          cmds: [
            {
              line: `scroll ${String(pt.gx)} ${String(pt.gy)} ${String(dx)} ${String(dy)}`,
              verb: "scroll",
              args: [pt.gx, pt.gy, dx, dy],
              target: makeTarget(pt.gx, pt.gy),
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

      case "stroke": {
        const rawPts = Array.isArray(cmd.args.points) ? cmd.args.points : [];
        const pairs: Array<[number, number]> = [];
        for (let i = 0; i + 1 < rawPts.length; i += 2) {
          pairs.push([Number(rawPts[i]!), Number(rawPts[i + 1]!)]);
        }
        return this.#buildPolylineDragCommands(pairs, frame, makeTarget);
      }

      case "circle": {
        const pairs = sampleCircleFramePoints(
          Number(cmd.args.cx ?? 0),
          Number(cmd.args.cy ?? 0),
          Number(cmd.args.r ?? 16),
          cmd.args.segments,
        );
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
    makeTarget: (gx: number, gy: number) => ComputerCommandTargetPoint,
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
        target: makeTarget(a.gx, a.gy),
        end_target: makeTarget(b.gx, b.gy),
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

  #activeViewDimensions(frame: LiveFrame | undefined): {
    readonly activeFrameW: number;
    readonly activeFrameH: number;
    readonly rx: number;
    readonly ry: number;
    readonly rw: number;
    readonly rh: number;
    readonly multiDisplay: boolean;
  } {
    const meta = this.#latestMeta;
    const srcW = Math.max(1, frame?.width ?? meta?.width ?? 1280);
    const srcH = Math.max(1, frame?.height ?? meta?.height ?? 800);
    const activeRatioX = meta
      ? activeImageWidth(meta) / Math.max(1, meta.width)
      : 1;
    const activeRatioY = meta
      ? activeImageHeight(meta) / Math.max(1, meta.height)
      : 1;
    const activeFrameW = Math.max(1, srcW * activeRatioX);
    const activeFrameH = Math.max(1, srcH * activeRatioY);

    if (meta) {
      const [rx, ry, rawW, rawH] = meta.active_display_rect;
      const scale = meta.scale > 0 ? meta.scale : 1;
      const rw =
        rawW > 0 ? rawW : Math.max(1, activeImageWidth(meta) / scale);
      const rh =
        rawH > 0 ? rawH : Math.max(1, activeImageHeight(meta) / scale);
      return {
        activeFrameW,
        activeFrameH,
        rx,
        ry,
        rw,
        rh,
        multiDisplay: meta.displays.length > 1,
      };
    }

    return {
      activeFrameW,
      activeFrameH,
      rx: 0,
      ry: 0,
      rw: activeFrameW,
      rh: activeFrameH,
      multiDisplay: false,
    };
  }

  #projectPoint(
    fx: number,
    fy: number,
    frame: LiveFrame | undefined,
  ): ProjectedPoint {
    const { activeFrameW, activeFrameH, rx, ry, rw, rh, multiDisplay } =
      this.#activeViewDimensions(frame);
    const clampedX = Math.max(0, Math.min(activeFrameW, fx));
    const clampedY = Math.max(0, Math.min(activeFrameH, fy));
    let gx = rx + (clampedX / activeFrameW) * rw;
    let gy = ry + (clampedY / activeFrameH) * rh;
    if (multiDisplay) {
      gx = Math.min(gx, rx + rw - 1);
      gy = Math.min(gy, ry + rh - 1);
    }
    return {
      gx: round2(gx),
      gy: round2(gy),
      frameX: Math.round(clampedX),
      frameY: Math.round(clampedY),
    };
  }

  #unprojectGlobalPoint(
    gx: number,
    gy: number,
    frame: LiveFrame | undefined,
  ): [number, number] {
    const { activeFrameW, activeFrameH, rx, ry, rw, rh } =
      this.#activeViewDimensions(frame);
    const nx = Math.max(0, Math.min(1, (gx - rx) / Math.max(1, rw)));
    const ny = Math.max(0, Math.min(1, (gy - ry) / Math.max(1, rh)));
    return [Math.round(nx * activeFrameW), Math.round(ny * activeFrameH)];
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

  #acquireTaskLease(forceNewEpoch: boolean): DesktopActuatorLease | undefined {
    if (forceNewEpoch && this.#taskLease) {
      this.#leaseManager.release(
        this.#taskLease.leaseId,
        this.#taskLease.epoch,
        "completed",
      );
      this.#taskLease = undefined;
    }
    this.#leaseSeq += 1;
    const leaseId = `live-skydive-${this.#getSessionId()}-${String(this.#leaseSeq)}`;
    const acquired = this.#leaseManager.acquire({
      owner: "skydive",
      leaseId,
      ttlMs: this.#leaseTtlMs,
      preempt: this.#preemptLease,
    });
    if (!acquired.ok) {
      this.#taskLease = undefined;
      return undefined;
    }
    this.#taskLease = acquired.lease;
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
    const active = this.#taskLease;
    this.#taskLease = undefined;
    if (!active) return;
    this.#leaseManager.release(active.leaseId, active.epoch, reason);
  }

  #pinSessionInput(
    sessionId: string,
    releaseInput: (() => void) | undefined,
  ): void {
    if (!releaseInput) return;
    let bucket = this.#unsettledInputsBySession.get(sessionId);
    if (!bucket) {
      bucket = new Set<() => void>();
      this.#unsettledInputsBySession.set(sessionId, bucket);
    }
    bucket.add(releaseInput);
  }

  #settleSessionInput(
    sessionId: string,
    releaseInput: (() => void) | undefined,
  ): void {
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

  #waitForReceipt(
    cmdId: string,
    signal: AbortSignal,
  ): Promise<PendingReceiptOutcome> {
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
      }, this.#receiptTimeoutMs);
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
    prevMono: number | undefined,
  ): boolean {
    if (meta.seq > prevSeq) return true;
    if (meta.capture_monotonic_ms !== undefined) {
      if (prevMono === undefined) return true;
      if (meta.capture_monotonic_ms > prevMono) return true;
    }
    return false;
  }

  #waitForFreshFrameMeta(
    prevSeq: number,
    prevMono: number | undefined,
    timeoutMs: number,
    signal: AbortSignal,
    reason: string,
  ): Promise<boolean> {
    if (signal.aborted || !this.#transport.isClientConnected) {
      return Promise.resolve(false);
    }
    if (
      this.#latestMeta &&
      this.#isMetaNewer(this.#latestMeta, prevSeq, prevMono)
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
      this.#isMetaNewer(this.#latestMeta, prevSeq, prevMono)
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
        prevMono,
        resolve,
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
