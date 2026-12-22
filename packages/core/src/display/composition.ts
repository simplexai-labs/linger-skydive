import {
  getStrippedSecureIndices,
  sanitizeAxElements,
  type AxElementEntry,
  type AxElementsData,
  type DisplayInfo,
  type MediaFrameMetaData,
  type SkydiveCoordinateSpace,
} from "../protocol/index.js";
import { AXTreeDiffer } from "./ax-differ.js";

type FrameGeometry = Pick<MediaFrameMetaData, "width" | "height" | "tiles">;

/** The first tile is the working view. The remaining JPEG area is never desktop input. */
export function activeImageWidth(meta: FrameGeometry): number {
  return meta.tiles?.[0]?.pixel_rect[2] ?? meta.width;
}

export function activeImageHeight(meta: FrameGeometry): number {
  return meta.tiles?.[0]?.pixel_rect[3] ?? meta.height;
}

export function activeImageExtent(
  meta: FrameGeometry,
  space: ResolvedCoordinateSpace,
): readonly [number, number] {
  const w = activeImageWidth(meta),
    h = activeImageHeight(meta);
  return space === "pixels"
    ? [w, h]
    : [
        (1000 * w) / Math.max(1, meta.width),
        (1000 * h) / Math.max(1, meta.height),
      ];
}

/** Convert fractions of the active display to the model's full JPEG grid. */
export function projectActivePoint(
  meta: FrameGeometry,
  nx: number,
  ny: number,
  space: ResolvedCoordinateSpace,
): readonly [number, number] {
  const [w, h] = activeImageExtent(meta, space);
  // A rounded edge on the smaller view could otherwise navigate to a thumbnail.
  const project = (n: number, extent: number) =>
    Math.max(0, Math.min(Math.ceil(extent) - 1, Math.round(n * extent)));
  return [project(nx, w), project(ny, h)];
}

export function thumbnailAt(
  meta: MediaFrameMetaData,
  x: number,
  y: number,
  space: ResolvedCoordinateSpace,
): number | undefined {
  if (!meta.tiles) return undefined;
  const px = space === "norm1000" ? (x * meta.width) / 1000 : x;
  const py = space === "norm1000" ? (y * meta.height) / 1000 : y;
  if (
    px >= 0 &&
    px < activeImageWidth(meta) &&
    py >= 0 &&
    py < activeImageHeight(meta)
  )
    return undefined;
  for (const tile of meta.tiles.slice(1)) {
    const [left, top, width, height] = tile.pixel_rect;
    if (px >= left && px < left + width && py >= top && py < top + height)
      return tile.display_id === meta.display_id ? 0 : tile.display_id;
  }
  // A gap between thumbnails isn't a point on the desktop either.
  return 0;
}

// Hidden rows can share a zero-height rectangle at a scroll boundary.
export function isInActiveImage(
  el: Pick<AxElementEntry, "bounds">,
  meta: MediaFrameMetaData,
): boolean {
  const [left, top, width, height] = meta.active_display_rect;
  const [x, y, w, h] = el.bounds;
  const cx = x + w / 2;
  const cy = y + h / 2;
  return (
    w > 0 &&
    h > 0 &&
    cx >= left &&
    cy >= top &&
    cx < left + width &&
    cy < top + height
  );
}

// Browsers can publish the role one scan before its action list.
const PRESS_ROLES = new Set([
  "AXButton",
  "AXCheckBox",
  "AXRadioButton",
  "AXMenuItem",
  "AXMenuButton",
  "AXPopUpButton",
  "AXLink",
  "AXDisclosureTriangle",
  "AXTab",
]);

export function isPressTarget(el: AxElementEntry | undefined): boolean {
  return !!el && (PRESS_ROLES.has(el.role) || el.actions.includes("AXPress"));
}

// Table numbers and text counters may change while all buttons stay in place.
function pressTargets(
  table: AxElementsData,
  meta: MediaFrameMetaData,
): Set<string> {
  const keys = new Set<string>();
  for (const el of table.elements) {
    if (el.enabled !== false && isPressTarget(el) && isInActiveImage(el, meta))
      keys.add(JSON.stringify([el.role, el.name, el.bounds.map(Math.round)]));
  }
  return keys;
}

export interface GlobalPoint {
  readonly x: number;
  readonly y: number;
  readonly displayId: number;
}

export interface GlobalRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly displayId: number;
}

export interface DisplayFenceCheck {
  readonly ok: boolean;
  readonly currentFrameGen: number;
  readonly reason?: "stale_display_frame";
}

export type ResolvedCoordinateSpace = "pixels" | "norm1000";

export function resolveEffectiveCoordinateSpace(
  space: SkydiveCoordinateSpace,
  provider?: string,
  model?: string,
): ResolvedCoordinateSpace {
  if (space === "pixels" || space === "norm1000") {
    return space;
  }
  if (provider === "gemini" || provider === "fake") {
    return "norm1000";
  }
  // These vision models use normalized locations even on non-square images.
  if (
    provider === "openai-compatible" &&
    /(?:^|\/)(?:ornith-1\.5-9b|qwen4-35b-a3b)(?:$|[-.:])/i.test(model ?? "")
  ) {
    return "norm1000";
  }
  return "pixels";
}

export class MultiDisplayComposition {
  #frameGen = 0;
  #frameSeq = 0;
  #activeDisplayId = 0;
  #activeRect: readonly [number, number, number, number] = [0, 0, 1440, 900];
  #image: FrameGeometry = { width: 1440, height: 900 };
  #scale = 1;
  #displays: readonly DisplayInfo[] = [];
  #capturePid: number | undefined;
  #frontmostBundleId: string | undefined;
  #frontmostApp: string | undefined;
  #secureInput = false;

  get frameGen(): number {
    return this.#frameGen;
  }

  get frameSeq(): number {
    return this.#frameSeq;
  }

  get activeDisplayId(): number {
    return this.#activeDisplayId;
  }

  get activeRect(): readonly [number, number, number, number] {
    return this.#activeRect;
  }

  get pixelWidth(): number {
    return this.#image.width;
  }

  get pixelHeight(): number {
    return this.#image.height;
  }

  get scale(): number {
    return this.#scale;
  }

  get displays(): readonly DisplayInfo[] {
    return this.#displays;
  }

  get capturePid(): number | undefined {
    return this.#capturePid;
  }

  reset(): void {
    this.#frameGen = 0;
    this.#frameSeq = 0;
    this.#capturePid = undefined;
    this.#frontmostBundleId = undefined;
    this.#frontmostApp = undefined;
    this.#secureInput = false;
    this.#displays = [];
    this.#activeDisplayId = 0;
    this.#activeRect = [0, 0, 1440, 900];
    this.#image = { width: this.#activeRect[2], height: this.#activeRect[3] };
    this.#scale = 1;
  }

  get frontmostBundleId(): string | undefined {
    return this.#frontmostBundleId;
  }

  get frontmostApp(): string | undefined {
    return this.#frontmostApp;
  }

  get secureInput(): boolean {
    return this.#secureInput;
  }

  updateFromMeta(meta: MediaFrameMetaData): {
    readonly displayChanged: boolean;
    readonly ignoredStaleGeneration?: boolean;
  } {
    if (
      this.#frameGen > 0 &&
      meta.frame_gen > 0 &&
      meta.frame_gen < this.#frameGen
    ) {
      return { displayChanged: false, ignoredStaleGeneration: true };
    }
    const prevDisplay = this.#activeDisplayId;
    const prevRect = this.#activeRect;
    const rectChanged =
      prevRect[0] !== meta.active_display_rect[0] ||
      prevRect[1] !== meta.active_display_rect[1] ||
      prevRect[2] !== meta.active_display_rect[2] ||
      prevRect[3] !== meta.active_display_rect[3];
    const displayChanged =
      this.#frameSeq > 0 && (meta.display_id !== prevDisplay || rectChanged);

    const isRoiCropOnly =
      meta.roi_native_1x === true || meta.roi_rect !== undefined;
    this.#frameSeq = Math.max(this.#frameSeq, meta.seq);
    this.#activeDisplayId = meta.display_id;
    this.#activeRect = meta.active_display_rect;
    if (!isRoiCropOnly) {
      this.#image = {
        width: Math.max(1, meta.width),
        height: Math.max(1, meta.height),
        tiles: meta.tiles,
      };
    }
    this.#scale = meta.scale > 0 ? meta.scale : 1;
    this.#displays = meta.displays;
    this.#capturePid = meta.capture_pid;
    this.#frontmostBundleId = meta.frontmost_bundle_id;
    this.#frontmostApp = meta.frontmost_app;
    this.#secureInput = Boolean(meta.secure_input);

    if (meta.frame_gen > this.#frameGen) {
      this.#frameGen = meta.frame_gen;
    } else if (displayChanged) {
      this.#frameGen += 1;
    }

    return { displayChanged };
  }

  toGlobalPoint(
    x: number,
    y: number,
    space: SkydiveCoordinateSpace,
  ): GlobalPoint {
    const effective: ResolvedCoordinateSpace =
      space === "pixels" ? "pixels" : "norm1000";
    const [rx, ry, rw, rh] = this.#activeRect;
    const [w, h] = activeImageExtent(this.#image, effective);
    const gx = rx + (x / w) * rw;
    const gy = ry + (y / h) * rh;
    // The model's grid includes the edge. The desktop uses half-open rectangles.
    // Do not round the last point onto a neighboring display.
    const multiple = this.#displays.length > 1;
    return {
      x: Math.round((multiple ? Math.min(gx, rx + rw - 1) : gx) * 100) / 100,
      y: Math.round((multiple ? Math.min(gy, ry + rh - 1) : gy) * 100) / 100,
      displayId: this.#activeDisplayId,
    };
  }

  fromGlobalPoint(
    gx: number,
    gy: number,
    space: ResolvedCoordinateSpace,
  ): readonly [number, number] {
    const [rx, ry, rw, rh] = this.#activeRect;
    const safeW = Math.max(1, rw);
    const safeH = Math.max(1, rh);
    const nx = Math.max(0, Math.min(1, (gx - rx) / safeW));
    const ny = Math.max(0, Math.min(1, (gy - ry) / safeH));
    if (!this.#image.tiles) {
      const [w, h] = activeImageExtent(this.#image, space);
      return [Math.round(nx * w), Math.round(ny * h)];
    }
    return projectActivePoint(this.#image, nx, ny, space);
  }

  toGlobalRect(
    x: number,
    y: number,
    w: number,
    h: number,
    space: SkydiveCoordinateSpace,
  ): GlobalRect {
    const effective: ResolvedCoordinateSpace =
      space === "pixels" ? "pixels" : "norm1000";
    const origin = this.toGlobalPoint(x, y, effective);
    const [, , rw, rh] = this.#activeRect;
    const [viewWidth, viewHeight] = activeImageExtent(this.#image, effective);
    return {
      x: origin.x,
      y: origin.y,
      width: Math.round((w / viewWidth) * rw * 100) / 100,
      height: Math.round((h / viewHeight) * rh * 100) / 100,
      displayId: this.#activeDisplayId,
    };
  }
}

export class DisplayFrameFence {
  readonly #composition: MultiDisplayComposition;

  constructor(composition: MultiDisplayComposition) {
    this.#composition = composition;
  }

  get currentFrameGen(): number {
    return this.#composition.frameGen;
  }

  check(commandFrameGen: number): DisplayFenceCheck {
    const current = this.#composition.frameGen;
    if (commandFrameGen < current) {
      return {
        ok: false,
        currentFrameGen: current,
        reason: "stale_display_frame",
      };
    }
    return {
      ok: true,
      currentFrameGen: current,
    };
  }
}

export interface BufferedFrame {
  readonly seq: number;
  readonly frameGen: number;
  readonly ts: number;
  readonly meta?: MediaFrameMetaData;
  readonly jpeg?: Uint8Array;
  readonly roiJpeg?: Uint8Array;
  readonly arrivedMonoMs?: number;
  readonly arrivedClockRef?: () => number;
}

export interface CompleteFrame extends BufferedFrame {
  readonly meta: MediaFrameMetaData;
  readonly jpeg: Uint8Array;
  readonly roiJpeg?: Uint8Array;
}

export interface CompleteRoiFrame extends BufferedFrame {
  readonly meta: MediaFrameMetaData;
  readonly roiJpeg: Uint8Array;
}

export type FrameRingDropReason =
  | "seq_stale"
  | "gen_mismatch"
  | "idle_motion_filtered"
  | "evicted";

export interface FrameRingStats {
  readonly completeFrames: number;
  readonly completeRoiFrames: number;
  readonly drops: Readonly<Record<FrameRingDropReason, number>>;
}

export interface IdlePersistentMotionFilterOptions {
  readonly enabled?: boolean;
  readonly gridWidth?: number;
  readonly gridHeight?: number;
  readonly cellDeltaCutoff?: number;
  readonly persistenceStreakThreshold?: number;
  readonly maxMaskedAreaFraction?: number;
}

export interface IdleFrameCandidateInput {
  readonly seq: number;
  readonly frameGen: number;
  readonly displayId: number;
  readonly capturePid?: number;
  readonly lumaGrid: Uint8Array;
  readonly isExplicitRequest?: boolean;
  readonly isPostActionVerification?: boolean;
  readonly previousAx?: AxElementsData;
  readonly currentAx?: AxElementsData;
}

export interface IdleFrameFilterVerdict {
  readonly suppress: boolean;
  readonly reason:
    | "disabled"
    | "explicit_request"
    | "post_action_verification"
    | "scope_changed"
    | "static_unchanged"
    | "ax_changed_or_unconfirmed"
    | "new_region_motion"
    | "area_exceeds_mask_cap"
    | "idle_motion_filtered";
  readonly changedCellCount: number;
  readonly outsidePersistentCellCount: number;
}

/**
 * Exp 03 gated idle persistent-motion region filter (no global time throttler).
 * Suppresses redundant idle frames ONLY when enabled, strictly on the idle
 * branch (explicit inspect requests, display switches, and command-bound
 * post-action verification frames pass straight through), every changed cell
 * lies inside an already-established continuously-moving region (cursor,
 * subtitles, spinner), and AXTreeDiffer positively confirms zero control or
 * focus changes.
 */
export class IdlePersistentMotionFilter {
  #enabled: boolean;
  readonly #gridWidth: number;
  readonly #gridHeight: number;
  readonly #cellDeltaCutoff: number;
  readonly #persistenceStreakThreshold: number;
  readonly #maxMaskedAreaFraction: number;
  #streaks: Uint16Array;
  #previousGrid: Uint8Array | undefined;
  #lastScopeKey: string | undefined;
  #suppressedCount = 0;

  constructor(options: IdlePersistentMotionFilterOptions = {}) {
    this.#enabled = options.enabled ?? false;
    this.#gridWidth = Math.max(4, options.gridWidth ?? 32);
    this.#gridHeight = Math.max(4, options.gridHeight ?? 20);
    this.#cellDeltaCutoff = Math.max(1, options.cellDeltaCutoff ?? 8);
    this.#persistenceStreakThreshold = Math.max(
      2,
      options.persistenceStreakThreshold ?? 3,
    );
    this.#maxMaskedAreaFraction = Math.min(
      0.8,
      Math.max(0.05, options.maxMaskedAreaFraction ?? 0.35),
    );
    this.#streaks = new Uint16Array(this.#gridWidth * this.#gridHeight);
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  setEnabled(enabled: boolean): void {
    this.#enabled = enabled;
    if (!enabled) {
      this.reset();
    }
  }

  get suppressedCount(): number {
    return this.#suppressedCount;
  }

  reset(): void {
    this.#streaks.fill(0);
    this.#previousGrid = undefined;
    this.#lastScopeKey = undefined;
  }

  evaluate(candidate: IdleFrameCandidateInput): IdleFrameFilterVerdict {
    const totalCells = this.#gridWidth * this.#gridHeight;
    const scopeKey = `${candidate.displayId}:${candidate.frameGen}:${candidate.capturePid ?? "none"}`;

    if (candidate.isExplicitRequest) {
      if (candidate.lumaGrid.length === totalCells) {
        this.#previousGrid = Uint8Array.from(candidate.lumaGrid);
      }
      this.#lastScopeKey = scopeKey;
      return {
        suppress: false,
        reason: "explicit_request",
        changedCellCount: 0,
        outsidePersistentCellCount: 0,
      };
    }

    if (candidate.isPostActionVerification) {
      this.#streaks.fill(0);
      if (candidate.lumaGrid.length === totalCells) {
        this.#previousGrid = Uint8Array.from(candidate.lumaGrid);
      }
      this.#lastScopeKey = scopeKey;
      return {
        suppress: false,
        reason: "post_action_verification",
        changedCellCount: 0,
        outsidePersistentCellCount: 0,
      };
    }

    if (
      this.#lastScopeKey !== undefined &&
      this.#lastScopeKey !== scopeKey
    ) {
      this.reset();
      if (candidate.lumaGrid.length === totalCells) {
        this.#previousGrid = Uint8Array.from(candidate.lumaGrid);
      }
      this.#lastScopeKey = scopeKey;
      return {
        suppress: false,
        reason: "scope_changed",
        changedCellCount: totalCells,
        outsidePersistentCellCount: totalCells,
      };
    }

    this.#lastScopeKey = scopeKey;
    if (
      !this.#previousGrid ||
      candidate.lumaGrid.length !== totalCells ||
      this.#previousGrid.length !== totalCells
    ) {
      if (candidate.lumaGrid.length === totalCells) {
        this.#previousGrid = Uint8Array.from(candidate.lumaGrid);
      }
      return {
        suppress: false,
        reason: this.#enabled ? "new_region_motion" : "disabled",
        changedCellCount: totalCells,
        outsidePersistentCellCount: totalCells,
      };
    }

    let changedCells = 0;
    let outsidePersistentCells = 0;
    let persistentCellsTotal = 0;
    for (let i = 0; i < totalCells; i += 1) {
      const delta = Math.abs(
        (candidate.lumaGrid[i] ?? 0) - (this.#previousGrid[i] ?? 0),
      );
      if (delta >= this.#cellDeltaCutoff) {
        changedCells += 1;
        const nextStreak = Math.min(0xffff, (this.#streaks[i] ?? 0) + 1);
        this.#streaks[i] = nextStreak;
        if (nextStreak < this.#persistenceStreakThreshold) {
          outsidePersistentCells += 1;
        }
      } else {
        this.#streaks[i] = 0;
      }
      if ((this.#streaks[i] ?? 0) >= this.#persistenceStreakThreshold) {
        persistentCellsTotal += 1;
      }
    }

    this.#previousGrid = Uint8Array.from(candidate.lumaGrid);

    if (!this.#enabled) {
      return {
        suppress: false,
        reason: "disabled",
        changedCellCount: changedCells,
        outsidePersistentCellCount: outsidePersistentCells,
      };
    }

    if (changedCells === 0) {
      return {
        suppress: false,
        reason: "static_unchanged",
        changedCellCount: 0,
        outsidePersistentCellCount: 0,
      };
    }

    const axConfirmed = AXTreeDiffer.canConfirmIdleUnchanged(
      candidate.previousAx,
      candidate.currentAx,
      candidate.seq,
    );
    if (!axConfirmed) {
      return {
        suppress: false,
        reason: "ax_changed_or_unconfirmed",
        changedCellCount: changedCells,
        outsidePersistentCellCount: outsidePersistentCells,
      };
    }

    if (persistentCellsTotal > totalCells * this.#maxMaskedAreaFraction) {
      return {
        suppress: false,
        reason: "area_exceeds_mask_cap",
        changedCellCount: changedCells,
        outsidePersistentCellCount: outsidePersistentCells,
      };
    }

    if (outsidePersistentCells > 0) {
      return {
        suppress: false,
        reason: "new_region_motion",
        changedCellCount: changedCells,
        outsidePersistentCellCount: outsidePersistentCells,
      };
    }

    this.#suppressedCount += 1;
    return {
      suppress: true,
      reason: "idle_motion_filtered",
      changedCellCount: changedCells,
      outsidePersistentCellCount: 0,
    };
  }
}

export class FrameRing {
  readonly #arrivals = new Set<(frame: CompleteFrame) => void>();
  readonly #roiArrivals = new Set<(frame: CompleteRoiFrame) => void>();
  readonly #axArrivals = new Set<(ax: AxElementsData) => void>();
  readonly #drainWaiters = new Set<() => void>();
  readonly #clearSensitiveListeners = new Set<() => void>();
  readonly #capacity: number;
  readonly #frames: BufferedFrame[] = [];
  #latestAx: AxElementsData | undefined;
  #strippedSecureIndices = new Set<number>();
  #frameVersion = 0;
  #axVersion = 0;
  #minAcceptedFrameGen = 0;
  #maxSeenSeq = 0;
  #maxEvictedSeq = 0;
  #completeFramesCount = 0;
  #completeRoiFramesCount = 0;
  readonly #drops: Record<FrameRingDropReason, number> = {
    seq_stale: 0,
    gen_mismatch: 0,
    idle_motion_filtered: 0,
    evicted: 0,
  };
  #nowMs: (() => number) | undefined;

  constructor(capacity = 8) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("FrameRing capacity must be >= 1");
    }
    this.#capacity = capacity;
  }

  setClock(nowMs: () => number): void {
    this.#nowMs = nowMs;
  }

  onClearSensitive(listener: () => void): () => void {
    this.#clearSensitiveListeners.add(listener);
    return () => {
      this.#clearSensitiveListeners.delete(listener);
    };
  }

  recordDrop(reason: FrameRingDropReason, count = 1): void {
    if (count > 0) {
      this.#drops[reason] += count;
    }
  }

  getStats(): FrameRingStats {
    return {
      completeFrames: this.#completeFramesCount,
      completeRoiFrames: this.#completeRoiFramesCount,
      drops: { ...this.#drops },
    };
  }

  resetStats(): void {
    this.#completeFramesCount = 0;
    this.#completeRoiFramesCount = 0;
    this.#drops.seq_stale = 0;
    this.#drops.gen_mismatch = 0;
    this.#drops.idle_motion_filtered = 0;
    this.#drops.evicted = 0;
  }

  get size(): number {
    return this.#frames.length;
  }

  get frameVersion(): number {
    return this.#frameVersion;
  }

  get axVersion(): number {
    return this.#axVersion;
  }

  get pendingWaiterCount(): number {
    return this.#arrivals.size + this.#roiArrivals.size + this.#axArrivals.size;
  }

  async waitForWaitersDrained(timeoutMs = 1_500): Promise<boolean> {
    if (this.pendingWaiterCount === 0) return true;
    const budget = Math.max(1, timeoutMs);
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#drainWaiters.delete(onDrained);
        resolve(this.pendingWaiterCount === 0);
      };
      const onDrained = (): void => {
        if (this.pendingWaiterCount === 0) {
          finish();
        }
      };
      const timer = setTimeout(finish, budget);
      timer.unref?.();
      this.#drainWaiters.add(onDrained);
    });
  }

  get latestFrame(): BufferedFrame | undefined {
    return this.latestComplete() ?? this.#frames.at(-1);
  }

  latestComplete(
    match?: (frame: CompleteFrame) => boolean,
  ): CompleteFrame | undefined {
    for (let i = this.#frames.length - 1; i >= 0; i--) {
      const frame = this.#frames[i]!;
      if (!frame.jpeg?.byteLength || !frame.meta) continue;
      const complete = frame as CompleteFrame;
      if (!match || match(complete)) return complete;
    }
    return undefined;
  }

  earliestComplete(
    match: (frame: CompleteFrame) => boolean,
  ): CompleteFrame | undefined {
    let earliest: CompleteFrame | undefined;
    for (const frame of this.#frames) {
      if (
        !frame.jpeg?.byteLength ||
        !frame.meta ||
        (earliest && earliest.seq <= frame.seq)
      )
        continue;
      const complete = frame as CompleteFrame;
      if (match(complete)) earliest = complete;
    }
    return earliest;
  }

  /** Metadata and pixels can arrive in separate socket reads, in either order. */
  async waitForFrame(
    match: (frame: CompleteFrame) => boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CompleteFrame | undefined> {
    return this.#waitFor(
      this.#arrivals,
      this.latestComplete(match),
      match,
      timeoutMs,
      signal,
    );
  }

  latestCompleteRoi(
    match?: (frame: CompleteRoiFrame) => boolean,
  ): CompleteRoiFrame | undefined {
    for (let i = this.#frames.length - 1; i >= 0; i--) {
      const frame = this.#frames[i]!;
      if (!frame.meta || !frame.roiJpeg?.byteLength) continue;
      const complete = frame as CompleteRoiFrame;
      if (!match || match(complete)) return complete;
    }
    return undefined;
  }

  async waitForRoiFrame(
    match: (frame: CompleteRoiFrame) => boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CompleteRoiFrame | undefined> {
    return this.#waitFor(
      this.#roiArrivals,
      this.latestCompleteRoi(match),
      match,
      timeoutMs,
      signal,
    );
  }

  async waitForAx(
    match: (ax: AxElementsData) => boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<AxElementsData | undefined> {
    const current = this.#latestAx;
    return this.#waitFor(
      this.#axArrivals,
      current && match(current) ? current : undefined,
      match,
      timeoutMs,
      signal,
    );
  }

  async waitForTargetChange(
    previous: AxElementsData,
    meta: MediaFrameMetaData,
    timeoutMs: number,
    signal: AbortSignal,
    requireChange?: "new_link",
  ): Promise<AxElementsData | undefined> {
    const targets = pressTargets(previous, meta);
    const links =
      requireChange === "new_link"
        ? new Set(
            previous.elements
              .filter((e) => e.role === "AXLink")
              .map((e) => e.name),
          )
        : undefined;
    if (!targets.size && !links) return undefined;
    return this.waitForAx(
      (next) => {
        if (
          next.target_pid !== previous.target_pid ||
          next.target_bundle_id !== previous.target_bundle_id ||
          next.frame_seq <= meta.seq
        )
          return false;
        const changedFrame = this.latestComplete(
          (f) =>
            f.seq === next.frame_seq &&
            f.frameGen === meta.frame_gen &&
            f.meta.tile_budget_tier !== "inspect" &&
            f.meta.capture_pid === next.target_pid &&
            (f.meta.capture_monotonic_ms ?? 0) >=
              (meta.capture_monotonic_ms ?? 0),
        );
        if (!changedFrame) return false;
        if (links)
          return next.elements.some(
            (e) => e.role === "AXLink" && e.name.trim() && !links.has(e.name),
          );
        const current = pressTargets(next, changedFrame.meta);
        for (const key of targets) if (!current.has(key)) return true;
        return false;
      },
      timeoutMs,
      signal,
    );
  }

  async #waitFor<T>(
    listeners: Set<(item: T) => void>,
    available: T | undefined,
    match: (item: T) => boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<T | undefined> {
    if (signal.aborted) return undefined;
    if (available !== undefined || timeoutMs <= 0) return available;
    return new Promise((resolve) => {
      const finish = (item?: T): void => {
        clearTimeout(timer);
        listeners.delete(onItem);
        signal.removeEventListener("abort", onAbort);
        if (this.pendingWaiterCount === 0 && this.#drainWaiters.size > 0) {
          for (const waiter of [...this.#drainWaiters]) {
            waiter();
          }
        }
        resolve(item);
      };
      const onAbort = (): void => finish();
      const onItem = (item: T): void => {
        if (match(item)) finish(item);
      };
      const timer = setTimeout(onAbort, timeoutMs);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
      listeners.add(onItem);
    });
  }

  #notify(frame: BufferedFrame): void {
    if (!frame.meta) return;
    if (frame.roiJpeg?.byteLength) {
      for (const onRoi of this.#roiArrivals) onRoi(frame as CompleteRoiFrame);
    }
    if (!frame.jpeg?.byteLength) return;
    for (const onFrame of this.#arrivals) onFrame(frame as CompleteFrame);
  }

  get latestAx(): AxElementsData | undefined {
    return this.#latestAx;
  }

  pushMeta(meta: MediaFrameMetaData, ts = Date.now()): void {
    if (
      this.#minAcceptedFrameGen > 0 &&
      meta.frame_gen > 0 &&
      meta.frame_gen < this.#minAcceptedFrameGen
    ) {
      this.#drops.gen_mismatch += 1;
      return;
    }
    const existing = this.#frames.find((entry) => entry.seq === meta.seq);
    if (
      !existing &&
      (meta.seq <= 0 ||
        meta.seq <= this.#maxEvictedSeq ||
        meta.seq < this.#maxSeenSeq)
    ) {
      this.#drops.seq_stale += 1;
      return;
    }
    if (meta.frame_gen > this.#minAcceptedFrameGen) {
      this.#minAcceptedFrameGen = meta.frame_gen;
    }
    this.#maxSeenSeq = Math.max(this.#maxSeenSeq, meta.seq);
    if (existing) {
      const wasComplete = Boolean(existing.meta && existing.jpeg?.byteLength);
      const wasCompleteRoi = Boolean(
        existing.meta && existing.roiJpeg?.byteLength,
      );
      const idx = this.#frames.indexOf(existing);
      const clock = this.#nowMs;
      const stamped =
        existing.jpeg?.byteLength &&
        clock &&
        existing.arrivedMonoMs === undefined
          ? { arrivedMonoMs: clock(), arrivedClockRef: clock }
          : {};
      this.#frames[idx] = {
        ...existing,
        meta,
        frameGen: meta.frame_gen,
        ts,
        ...stamped,
      };
      if (!wasComplete && Boolean(this.#frames[idx].jpeg?.byteLength)) {
        this.#completeFramesCount += 1;
      }
      if (!wasCompleteRoi && Boolean(this.#frames[idx].roiJpeg?.byteLength)) {
        this.#completeRoiFramesCount += 1;
      }
      this.#notify(this.#frames[idx]);
      return;
    }
    this.#push({
      seq: meta.seq,
      frameGen: meta.frame_gen,
      ts,
      meta,
    });
  }

  pushJpeg(seq: number, ts: number, jpeg: Uint8Array, frameGen = 0): void {
    if (
      this.#minAcceptedFrameGen > 0 &&
      frameGen > 0 &&
      frameGen < this.#minAcceptedFrameGen
    ) {
      this.#drops.gen_mismatch += 1;
      return;
    }
    const existing = this.#frames.find((entry) => entry.seq === seq);
    if (
      !existing &&
      (seq <= 0 || seq <= this.#maxEvictedSeq || seq < this.#maxSeenSeq)
    ) {
      this.#drops.seq_stale += 1;
      return;
    }
    if (frameGen > this.#minAcceptedFrameGen) {
      this.#minAcceptedFrameGen = frameGen;
    }
    this.#maxSeenSeq = Math.max(this.#maxSeenSeq, seq);
    this.#frameVersion += 1;
    if (existing) {
      const wasComplete = Boolean(existing.meta && existing.jpeg?.byteLength);
      const idx = this.#frames.indexOf(existing);
      const clock = this.#nowMs;
      const stamped =
        existing.meta &&
        jpeg.byteLength &&
        clock &&
        existing.arrivedMonoMs === undefined
          ? { arrivedMonoMs: clock(), arrivedClockRef: clock }
          : {};
      this.#frames[idx] = { ...existing, jpeg, ts, ...stamped };
      if (!wasComplete && Boolean(existing.meta && jpeg.byteLength)) {
        this.#completeFramesCount += 1;
      }
      this.#notify(this.#frames[idx]);
      return;
    }
    this.#push({
      seq,
      frameGen,
      ts,
      jpeg,
    });
  }

  pushRoiJpeg(
    seq: number,
    ts: number,
    roiJpeg: Uint8Array,
    frameGen = 0,
  ): void {
    if (
      this.#minAcceptedFrameGen > 0 &&
      frameGen > 0 &&
      frameGen < this.#minAcceptedFrameGen
    ) {
      this.#drops.gen_mismatch += 1;
      return;
    }
    const existing = this.#frames.find((entry) => entry.seq === seq);
    if (
      !existing &&
      (seq <= 0 || seq <= this.#maxEvictedSeq || seq < this.#maxSeenSeq)
    ) {
      this.#drops.seq_stale += 1;
      return;
    }
    if (frameGen > this.#minAcceptedFrameGen) {
      this.#minAcceptedFrameGen = frameGen;
    }
    this.#maxSeenSeq = Math.max(this.#maxSeenSeq, seq);
    if (existing) {
      const wasCompleteRoi = Boolean(
        existing.meta && existing.roiJpeg?.byteLength,
      );
      const idx = this.#frames.indexOf(existing);
      this.#frames[idx] = { ...existing, roiJpeg, ts };
      if (!wasCompleteRoi && Boolean(existing.meta && roiJpeg.byteLength)) {
        this.#completeRoiFramesCount += 1;
      }
      this.#notify(this.#frames[idx]);
      return;
    }
    this.#push({
      seq,
      frameGen,
      ts,
      roiJpeg,
    });
  }

  setAxElements(data: AxElementsData): AxElementsData {
    if (this.#latestAx && data.frame_seq < this.#latestAx.frame_seq) {
      this.#drops.seq_stale += 1;
      return this.#latestAx;
    }
    const preStripped = getStrippedSecureIndices(data);
    const sanitized = sanitizeAxElements(data);
    const postStripped = getStrippedSecureIndices(sanitized);
    const combined = new Set<number>(preStripped);
    for (const idx of postStripped) combined.add(idx);
    this.#strippedSecureIndices = combined;
    this.#latestAx = sanitized;
    this.#axVersion += 1;
    for (const onAx of this.#axArrivals) onAx(sanitized);
    return sanitized;
  }

  findAxElement(index: number): AxElementEntry | undefined {
    return this.#latestAx?.elements.find((el) => el.n === index);
  }

  findAxElementAtPoint(
    gx: number,
    gy: number,
    table = this.#latestAx,
  ): AxElementEntry | undefined {
    const elements = table?.elements;
    if (!elements || elements.length === 0) return undefined;
    let best: AxElementEntry | undefined;
    let bestPress = false;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const el of elements) {
      const [x, y, w, h] = el.bounds;
      if (w <= 0 || h <= 0) continue;
      if (gx >= x && gx <= x + w && gy >= y && gy <= y + h) {
        // Native hit-testing climbs from a static label to the control it activates.
        const press = isPressTarget(el);
        const area = w * h;
        if (
          (press && !bestPress) ||
          (press === bestPress && area <= bestArea)
        ) {
          best = el;
          bestPress = press;
          bestArea = area;
        }
      }
    }
    return best;
  }

  isStrippedSecureElement(index: number): boolean {
    return this.#strippedSecureIndices.has(index);
  }

  clearSensitive(): void {
    this.#frames.length = 0;
    this.#latestAx = undefined;
    this.#strippedSecureIndices.clear();
    this.#maxSeenSeq = 0;
    this.#maxEvictedSeq = 0;
    for (const listener of this.#clearSensitiveListeners) {
      listener();
    }
  }

  snapshot(): readonly BufferedFrame[] {
    return [...this.#frames];
  }

  #push(frame: BufferedFrame): void {
    if (this.#frames.length >= this.#capacity) {
      const evicted = this.#frames.shift();
      if (evicted) {
        this.#maxEvictedSeq = Math.max(this.#maxEvictedSeq, evicted.seq);
      }
      this.#drops.evicted += 1;
    }
    this.#frames.push(frame);
  }
}
