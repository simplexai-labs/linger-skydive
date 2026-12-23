import { createHash } from "node:crypto";
import type {
  ModelAdapter,
  ModelTurnUsage,
  PlannerTurnInput,
} from "../models/adapters.js";
import { LineParser, type ParsedCommand } from "../parser/line-parser.js";
import type {
  AxElementEntry,
  MediaFrameMetaData,
  SkydiveMode,
} from "../protocol/types.js";

export const STANDARD_TILE_BUDGET = 768;
export const HIGH_RES_TILE_BUDGET = 2_048;
export const TILE_EDGE_PX = 32;
export const DEFAULT_ROI_CACHE_MAX_ENTRIES_PER_TASK = 8;
export const DEFAULT_ROI_CACHE_MAX_BYTES_PER_TASK = 4 * 1024 * 1024;

export type RoiGroundingCacheMode = "off" | "shadow" | "active";

export type RoiGroundingInvalidationReason =
  | "clear_sensitive"
  | "task_switch"
  | "focus_change"
  | "scroll"
  | "ax_or_layout_change"
  | "display_change"
  | "permission_change"
  | "window_change"
  | "user_takeover"
  | "manual";

export interface RoiGroundingIsolationKey {
  readonly taskId: number | string;
  readonly capturePid: number | undefined;
  readonly frontmostBundleId: string | undefined;
  readonly windowId: string | number;
  readonly displayId: number;
  readonly displayGeneration: number;
  readonly scale: number;
  readonly roiBoundsKey: string;
  readonly modelId: string;
  readonly normalizedQuery: string;
}

export interface RoiGroundingCacheOptions {
  readonly maxEntriesPerTask?: number;
  readonly maxBytesPerTask?: number;
  /** Candidate lookup digest (defaults to SHA-256 hex). Mandatory 1:1 byte comparison still runs on every candidate hit. */
  readonly digestFn?: (roiBytes: Uint8Array) => string;
}

export interface RoiGroundingCacheMetrics {
  readonly lookups: number;
  readonly activeHits: number;
  readonly shadowHits: number;
  readonly shadowCoordMatches: number;
  readonly shadowCoordDrifts: number;
  readonly misses: number;
  readonly hashCollisionRejectedCount: number;
  readonly lruEntryEvictions: number;
  readonly lruByteEvictions: number;
  readonly oversizedRejectedCount: number;
  readonly invalidations: number;
  readonly invalidationReasons: Readonly<
    Record<RoiGroundingInvalidationReason, number>
  >;
  readonly peakTaskBytes: number;
  readonly currentTotalBytes: number;
  readonly activeTaskCount: number;
}

interface StoredRoiCacheEntry {
  readonly slotKey: string;
  readonly isolationKeySerialized: string;
  readonly digest: string;
  readonly roiBytes: Uint8Array;
  readonly normalizedRoiOffset: readonly [number, number];
  readonly byteFootprint: number;
}

interface TaskRoiCacheBucket {
  readonly entries: Map<string, StoredRoiCacheEntry>;
  totalBytes: number;
}

export function normalizeRoiQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

export function formatRoiBoundsKey(
  roiRect: readonly [number, number, number, number],
): string {
  return `${Math.round(roiRect[0])},${Math.round(roiRect[1])},${Math.round(roiRect[2])},${Math.round(roiRect[3])}`;
}

export function serializeRoiIsolationKey(
  key: RoiGroundingIsolationKey,
): string {
  return JSON.stringify([
    String(key.taskId),
    key.capturePid ?? null,
    key.frontmostBundleId ?? null,
    String(key.windowId),
    key.displayId,
    key.displayGeneration,
    Number(key.scale.toFixed(4)),
    key.roiBoundsKey,
    key.modelId,
    key.normalizedQuery,
  ]);
}

function defaultSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function roiBytesEqual1To1(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
    Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );
}

/**
 * Exp 09 bounded per-task ROI localization cache:
 * - Strictly in-memory (zero disk persistence, zero approval/Guardian caching).
 * - Capped at max `8` entries OR `4 MiB` total bytes per task (first limit reached evicts LRU).
 * - Scoped by the 10-tuple `RoiGroundingIsolationKey`.
 * - Digest is used for candidate lookup ONLY; every candidate hit undergoes mandatory
 *   1:1 byte-for-byte ROI buffer verification before reuse.
 * - Stores only local normalized `[0..1, 0..1]` ROI offsets, re-projected via `projectRoiPointToFullFrame`
 *   using the current frame's geometry.
 */
export class RoiGroundingCache {
  readonly #maxEntriesPerTask: number;
  readonly #maxBytesPerTask: number;
  readonly #digestFn: (roiBytes: Uint8Array) => string;
  readonly #tasks = new Map<string, TaskRoiCacheBucket>();

  #lookups = 0;
  #activeHits = 0;
  #shadowHits = 0;
  #shadowCoordMatches = 0;
  #shadowCoordDrifts = 0;
  #misses = 0;
  #hashCollisionRejectedCount = 0;
  #lruEntryEvictions = 0;
  #lruByteEvictions = 0;
  #oversizedRejectedCount = 0;
  #invalidations = 0;
  #peakTaskBytes = 0;
  readonly #invalidationReasons: Record<RoiGroundingInvalidationReason, number> =
    {
      clear_sensitive: 0,
      task_switch: 0,
      focus_change: 0,
      scroll: 0,
      ax_or_layout_change: 0,
      display_change: 0,
      permission_change: 0,
      window_change: 0,
      user_takeover: 0,
      manual: 0,
    };

  constructor(options: RoiGroundingCacheOptions = {}) {
    this.#maxEntriesPerTask = Math.max(
      1,
      Math.floor(
        options.maxEntriesPerTask ?? DEFAULT_ROI_CACHE_MAX_ENTRIES_PER_TASK,
      ),
    );
    this.#maxBytesPerTask = Math.max(
      1024,
      Math.floor(
        options.maxBytesPerTask ?? DEFAULT_ROI_CACHE_MAX_BYTES_PER_TASK,
      ),
    );
    this.#digestFn = options.digestFn ?? defaultSha256Hex;
  }

  get maxEntriesPerTask(): number {
    return this.#maxEntriesPerTask;
  }

  get maxBytesPerTask(): number {
    return this.#maxBytesPerTask;
  }

  lookup(
    key: RoiGroundingIsolationKey,
    roiBytes: Uint8Array,
    mode: "shadow" | "active",
  ): {
    readonly hit: boolean;
    readonly normalizedRoiOffset?: readonly [number, number];
    readonly hashCollisionRejected: boolean;
  } {
    this.#lookups += 1;
    const taskKey = String(key.taskId);
    const bucket = this.#tasks.get(taskKey);
    if (!bucket) {
      this.#misses += 1;
      return { hit: false, hashCollisionRejected: false };
    }
    const isoSerialized = serializeRoiIsolationKey(key);
    const digest = this.#digestFn(roiBytes);
    const slotKey = `${isoSerialized}|${digest}`;
    const candidate = bucket.entries.get(slotKey);
    if (!candidate) {
      this.#misses += 1;
      return { hit: false, hashCollisionRejected: false };
    }

    // Mandatory 1:1 byte-for-byte comparison on every digest candidate match!
    if (
      candidate.isolationKeySerialized !== isoSerialized ||
      !roiBytesEqual1To1(candidate.roiBytes, roiBytes)
    ) {
      this.#hashCollisionRejectedCount += 1;
      this.#misses += 1;
      return { hit: false, hashCollisionRejected: true };
    }

    // Refresh LRU order
    bucket.entries.delete(slotKey);
    bucket.entries.set(slotKey, candidate);
    if (mode === "active") {
      this.#activeHits += 1;
    } else {
      this.#shadowHits += 1;
    }
    return {
      hit: true,
      normalizedRoiOffset: candidate.normalizedRoiOffset,
      hashCollisionRejected: false,
    };
  }

  recordShadowOutcome(
    shadowProjected: readonly [number, number],
    liveProjected: readonly [number, number],
  ): void {
    const dx = Math.abs(shadowProjected[0] - liveProjected[0]);
    const dy = Math.abs(shadowProjected[1] - liveProjected[1]);
    if (dx <= 2 && dy <= 2) {
      this.#shadowCoordMatches += 1;
    } else {
      this.#shadowCoordDrifts += 1;
    }
  }

  store(
    key: RoiGroundingIsolationKey,
    roiBytes: Uint8Array,
    normalizedRoiOffset: readonly [number, number],
  ): boolean {
    const clampedOffset: readonly [number, number] = [
      Math.max(0, Math.min(1, normalizedRoiOffset[0])),
      Math.max(0, Math.min(1, normalizedRoiOffset[1])),
    ];
    const isoSerialized = serializeRoiIsolationKey(key);
    const digest = this.#digestFn(roiBytes);
    const slotKey = `${isoSerialized}|${digest}`;
    const footprint =
      roiBytes.byteLength + Buffer.byteLength(slotKey, "utf8") + 128;

    if (footprint > this.#maxBytesPerTask) {
      this.#oversizedRejectedCount += 1;
      return false;
    }

    const taskKey = String(key.taskId);
    let bucket = this.#tasks.get(taskKey);
    if (!bucket) {
      bucket = { entries: new Map(), totalBytes: 0 };
      this.#tasks.set(taskKey, bucket);
    }

    const existing = bucket.entries.get(slotKey);
    if (existing) {
      bucket.totalBytes = Math.max(
        0,
        bucket.totalBytes - existing.byteFootprint,
      );
      bucket.entries.delete(slotKey);
    }

    // Evict LRU entries whenever EITHER maxEntriesPerTask OR maxBytesPerTask would be exceeded.
    while (
      bucket.entries.size > 0 &&
      (bucket.entries.size >= this.#maxEntriesPerTask ||
        bucket.totalBytes + footprint > this.#maxBytesPerTask)
    ) {
      const oldestKey = bucket.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = bucket.entries.get(oldestKey);
      const evictedForEntryCap = bucket.entries.size >= this.#maxEntriesPerTask;
      bucket.entries.delete(oldestKey);
      if (evicted) {
        bucket.totalBytes = Math.max(
          0,
          bucket.totalBytes - evicted.byteFootprint,
        );
      }
      if (evictedForEntryCap) {
        this.#lruEntryEvictions += 1;
      } else {
        this.#lruByteEvictions += 1;
      }
    }

    const entry: StoredRoiCacheEntry = {
      slotKey,
      isolationKeySerialized: isoSerialized,
      digest,
      // Store an isolated defensive copy in memory so caller mutations cannot corrupt verification.
      roiBytes: Uint8Array.from(roiBytes),
      normalizedRoiOffset: clampedOffset,
      byteFootprint: footprint,
    };
    bucket.entries.set(slotKey, entry);
    bucket.totalBytes += footprint;
    if (bucket.totalBytes > this.#peakTaskBytes) {
      this.#peakTaskBytes = bucket.totalBytes;
    }
    return true;
  }

  invalidateTask(
    taskId: number | string,
    reason: RoiGroundingInvalidationReason,
  ): void {
    const bucket = this.#tasks.get(String(taskId));
    if (!bucket || bucket.entries.size === 0) return;
    bucket.entries.clear();
    bucket.totalBytes = 0;
    this.#tasks.delete(String(taskId));
    this.#invalidations += 1;
    this.#invalidationReasons[reason] += 1;
  }

  invalidateAll(reason: RoiGroundingInvalidationReason): void {
    let hadEntries = false;
    for (const bucket of this.#tasks.values()) {
      if (bucket.entries.size > 0) hadEntries = true;
      bucket.entries.clear();
      bucket.totalBytes = 0;
    }
    this.#tasks.clear();
    if (hadEntries) {
      this.#invalidations += 1;
      this.#invalidationReasons[reason] += 1;
    }
  }

  getTaskEntryCount(taskId: number | string): number {
    return this.#tasks.get(String(taskId))?.entries.size ?? 0;
  }

  getTaskBytes(taskId: number | string): number {
    return this.#tasks.get(String(taskId))?.totalBytes ?? 0;
  }

  getMetrics(): RoiGroundingCacheMetrics {
    let currentTotalBytes = 0;
    for (const bucket of this.#tasks.values()) {
      currentTotalBytes += bucket.totalBytes;
    }
    return {
      lookups: this.#lookups,
      activeHits: this.#activeHits,
      shadowHits: this.#shadowHits,
      shadowCoordMatches: this.#shadowCoordMatches,
      shadowCoordDrifts: this.#shadowCoordDrifts,
      misses: this.#misses,
      hashCollisionRejectedCount: this.#hashCollisionRejectedCount,
      lruEntryEvictions: this.#lruEntryEvictions,
      lruByteEvictions: this.#lruByteEvictions,
      oversizedRejectedCount: this.#oversizedRejectedCount,
      invalidations: this.#invalidations,
      invalidationReasons: { ...this.#invalidationReasons },
      peakTaskBytes: this.#peakTaskBytes,
      currentTotalBytes,
      activeTaskCount: this.#tasks.size,
    };
  }
}

const BROAD_CONTAINER_AX_ROLES = new Set([
  "axwebarea",
  "axgroup",
  "axscrollarea",
  "axwindow",
  "axsplitgroup",
  "axlayoutarea",
  "aximage",
  "axcanvas",
  "axunknown",
]);

const ROI_REFINABLE_VERBS = new Set(["click", "double", "point", "circle"]);

/**
 * Computes aspect-preserving target image dimensions whose 32x32 tile count
 * fits within `maxTiles` (default 2,048 for high-res 4K / pure-pixel grounding)
 * without ever upscaling beyond native resolution.
 */
export function computeHighResTileDimensions(
  nativeWidth: number,
  nativeHeight: number,
  maxTiles: number = HIGH_RES_TILE_BUDGET,
): readonly [number, number] {
  const safeW = Math.max(1, Math.round(nativeWidth));
  const safeH = Math.max(1, Math.round(nativeHeight));
  const budget = Math.max(1, Math.floor(maxTiles));
  const currentTiles =
    Math.ceil(safeW / TILE_EDGE_PX) * Math.ceil(safeH / TILE_EDGE_PX);
  if (currentTiles <= budget) {
    return [safeW, safeH];
  }

  const aspect = safeW / safeH;
  const maxArea = budget * TILE_EDGE_PX * TILE_EDGE_PX;
  let w = Math.min(
    safeW,
    Math.max(
      TILE_EDGE_PX,
      Math.ceil(Math.sqrt(maxArea * aspect) / TILE_EDGE_PX) * TILE_EDGE_PX,
    ),
  );
  let h = Math.min(safeH, Math.max(TILE_EDGE_PX, Math.round(w / aspect)));

  // Step down gently preserving exact aspect ratio until tile count fits within `budget`.
  while (
    Math.ceil(w / TILE_EDGE_PX) * Math.ceil(h / TILE_EDGE_PX) > budget &&
    (w > TILE_EDGE_PX || h > TILE_EDGE_PX)
  ) {
    w = Math.max(TILE_EDGE_PX, w - TILE_EDGE_PX);
    h = Math.max(TILE_EDGE_PX, Math.round(w / aspect));
  }

  return [Math.min(safeW, w), Math.min(safeH, h)];
}

export interface CoarseRoiCropOptions {
  readonly space?: "norm1000" | "pixels";
  /** Target square crop edge length in native pixels (defaults to ~35% of shorter edge, clamped to [512, 768]). */
  readonly cropSize?: number;
  readonly minCropSize?: number;
  readonly maxCropSize?: number;
}

/**
 * Computes a clamped 1:1 native-resolution ROI crop `[x, y, width, height]`
 * centered on a Stage-1 coarse point prediction so Stage-2 grounding inspects
 * crisp uncrushed UI icons and small text.
 */
export function computeCoarseRoiCrop(
  coarsePoint: readonly [number, number],
  imageSize: readonly [number, number],
  options: CoarseRoiCropOptions = {},
): readonly [number, number, number, number] {
  const fullW = Math.max(1, Math.round(imageSize[0]));
  const fullH = Math.max(1, Math.round(imageSize[1]));
  const space = options.space ?? "norm1000";

  const cx =
    space === "norm1000"
      ? (Math.max(0, Math.min(1000, coarsePoint[0])) / 1000) * fullW
      : Math.max(0, Math.min(fullW, coarsePoint[0]));
  const cy =
    space === "norm1000"
      ? (Math.max(0, Math.min(1000, coarsePoint[1])) / 1000) * fullH
      : Math.max(0, Math.min(fullH, coarsePoint[1]));

  const minEdge = Math.max(64, Math.round(options.minCropSize ?? 256));
  const maxEdge = Math.max(minEdge, Math.round(options.maxCropSize ?? 960));
  const defaultEdge = Math.max(
    512,
    Math.min(768, Math.round(Math.min(fullW, fullH) * 0.35)),
  );
  const desired = Math.max(
    minEdge,
    Math.min(maxEdge, Math.round(options.cropSize ?? defaultEdge)),
  );

  const rw = Math.min(fullW, desired);
  const rh = Math.min(fullH, desired);
  const rx = Math.max(0, Math.min(fullW - rw, Math.round(cx - rw / 2)));
  const ry = Math.max(0, Math.min(fullH - rh, Math.round(cy - rh / 2)));

  return [rx, ry, rw, rh];
}

/**
 * Projects a Stage-2 coordinate predicted inside a cropped ROI back into
 * full-frame coordinates (`norm1000` or native `pixels`).
 */
export function projectRoiPointToFullFrame(
  roiPoint: readonly [number, number],
  roiRect: readonly [number, number, number, number],
  fullSize: readonly [number, number],
  space: "norm1000" | "pixels",
): readonly [number, number] {
  const [rx, ry, rw, rh] = roiRect;
  const fullW = Math.max(1, fullSize[0]);
  const fullH = Math.max(1, fullSize[1]);

  const localPxX =
    space === "norm1000"
      ? (Math.max(0, Math.min(1000, roiPoint[0])) / 1000) * rw
      : Math.max(0, Math.min(rw, roiPoint[0]));
  const localPxY =
    space === "norm1000"
      ? (Math.max(0, Math.min(1000, roiPoint[1])) / 1000) * rh
      : Math.max(0, Math.min(rh, roiPoint[1]));

  const globalPxX = Math.max(0, Math.min(fullW, rx + localPxX));
  const globalPxY = Math.max(0, Math.min(fullH, ry + localPxY));

  if (space === "norm1000") {
    return [
      Math.max(0, Math.min(1000, Math.round((globalPxX / fullW) * 1000))),
      Math.max(0, Math.min(1000, Math.round((globalPxY / fullH) * 1000))),
    ];
  }
  return [Math.round(globalPxX), Math.round(globalPxY)];
}

/**
 * Determines whether a coarse coordinate-based command inside `PlannerLoop`
 * warrants a Stage-2 1:1 native Retina ROI crop refinement pass (e.g. 4K dense
 * toolbar icons, unlabelled canvas targets, or broad web/group surfaces).
 */
export function shouldRefineCoordinateWithRoi(options: {
  readonly command: ParsedCommand;
  readonly frameMeta: MediaFrameMetaData | undefined;
  readonly hitElement?: AxElementEntry;
  readonly alreadyHasSecondaryCrop?: boolean;
}): boolean {
  const { command, frameMeta, hitElement, alreadyHasSecondaryCrop } = options;
  if (alreadyHasSecondaryCrop) return false;
  if (!frameMeta || frameMeta.tile_budget_tier === "inspect") return false;
  if (command.elementIndex !== undefined || !command.targetPoint) return false;
  if (!ROI_REFINABLE_VERBS.has(command.verb)) return false;

  const [, , displayPtW, displayPtH] = frameMeta.active_display_rect;
  const nativeW = Math.round(displayPtW * Math.max(1, frameMeta.scale));
  const nativeH = Math.round(displayPtH * Math.max(1, frameMeta.scale));
  const isDownscaledFromNative =
    nativeW > frameMeta.width * 1.15 || nativeH > frameMeta.height * 1.15;
  const tileCount =
    frameMeta.tile_count ??
    Math.ceil(frameMeta.width / TILE_EDGE_PX) *
      Math.ceil(frameMeta.height / TILE_EDGE_PX);
  if (!isDownscaledFromNative && tileCount < STANDARD_TILE_BUDGET) {
    return false;
  }

  if (!hitElement) {
    return true;
  }
  const role = hitElement.role.trim().toLowerCase();
  const [, , w, h] = hitElement.bounds;
  if (w <= 28 || h <= 28) {
    return true;
  }
  if (BROAD_CONTAINER_AX_ROLES.has(role) && w * h > 64 * 64) {
    return true;
  }
  return false;
}

export interface RefinePointWithRoiOptions {
  readonly adapter: ModelAdapter;
  readonly userText: string;
  readonly coarsePoint: readonly [number, number];
  readonly frameMeta: MediaFrameMetaData;
  readonly nativeSize?: readonly [number, number];
  readonly coordinateSpace?: "norm1000" | "pixels";
  readonly mode?: SkydiveMode;
  readonly systemPrompt?: string;
  readonly cropSize?: number;
  readonly enableThinking?: boolean;
  readonly cropRoi: (
    roiRect: readonly [number, number, number, number],
  ) => Promise<Uint8Array | undefined> | Uint8Array | undefined;
  readonly signal?: AbortSignal;
  /** Exp 09 optional per-task ROI localization cache (defaults to "off"). */
  readonly cache?: RoiGroundingCache;
  readonly cacheMode?: RoiGroundingCacheMode;
  readonly taskId?: number | string;
  readonly windowId?: string | number;
}

export interface RefinePointWithRoiResult {
  readonly point: readonly [number, number];
  readonly coarsePoint: readonly [number, number];
  readonly roiRect?: readonly [number, number, number, number];
  readonly refined: boolean;
  readonly fromRoiCache?: boolean;
  readonly shadowRoiCacheHit?: boolean;
  readonly shadowProjectedPoint?: readonly [number, number];
  readonly hashCollisionRejected?: boolean;
  readonly stage2Command?: ParsedCommand;
  readonly stage2Raw?: string;
  readonly stage2Usage?: ModelTurnUsage;
}

export interface TwoStageGroundingOptions {
  readonly adapter: ModelAdapter;
  readonly userText: string;
  readonly frameJpeg: Uint8Array;
  readonly frameMeta: MediaFrameMetaData;
  readonly nativeSize?: readonly [number, number];
  readonly coordinateSpace?: "norm1000" | "pixels";
  readonly mode?: SkydiveMode;
  readonly systemPrompt?: string;
  readonly cropSize?: number;
  readonly enableThinking?: boolean;
  readonly stage2EnableThinking?: boolean;
  /**
   * Optional cropper receiving native pixel ROI `[x, y, w, h]` and returning a
   * 1:1 native-resolution JPEG buffer for Stage-2 refinement.
   */
  readonly cropRoi?: (
    roiRect: readonly [number, number, number, number],
  ) => Promise<Uint8Array | undefined> | Uint8Array | undefined;
  readonly signal?: AbortSignal;
}

export interface TwoStageGroundingResult {
  readonly point?: readonly [number, number];
  readonly coarsePoint?: readonly [number, number];
  readonly roiRect?: readonly [number, number, number, number];
  readonly refined: boolean;
  readonly stage1Command?: ParsedCommand;
  readonly stage2Command?: ParsedCommand;
  readonly stage1Raw: string;
  readonly stage2Raw?: string;
  readonly stage1Usage?: ModelTurnUsage;
  readonly stage2Usage?: ModelTurnUsage;
}

function parseFirstCommand(
  raw: string,
  space: "norm1000" | "pixels",
  maxWidth: number,
  maxHeight: number,
): ParsedCommand | undefined {
  const parser = new LineParser({
    coordinateSpace: space,
    maxWidth,
    maxHeight,
  });
  const outcomes = [...parser.push(raw), ...parser.flush()];
  for (const o of outcomes) {
    if (o.ok) return o.command;
  }
  return undefined;
}

async function collectAdapterStream(
  adapter: ModelAdapter,
  input: PlannerTurnInput,
  signal?: AbortSignal,
): Promise<string> {
  let out = "";
  for await (const chunk of adapter.planStream(input, signal)) {
    out += chunk;
  }
  return out;
}

/**
 * Runs Stage-2 1:1 native-resolution ROI crop refinement around an already
 * predicted Stage-1 `coarsePoint` (shared by both `PlannerLoop` live turns and
 * `runTwoStageGrounding` standalone evaluations).
 */
export async function refinePointWithRoiCrop(
  options: RefinePointWithRoiOptions,
): Promise<RefinePointWithRoiResult> {
  const space = options.coordinateSpace ?? "norm1000";
  const mode = options.mode ?? "drive";
  const nativeSize: readonly [number, number] = options.nativeSize ?? [
    options.frameMeta.width,
    options.frameMeta.height,
  ];

  const roiRect = computeCoarseRoiCrop(options.coarsePoint, nativeSize, {
    space,
    cropSize: options.cropSize,
  });
  const [rx, ry, rw, rh] = roiRect;
  if (rw >= nativeSize[0] && rh >= nativeSize[1]) {
    return {
      point: options.coarsePoint,
      coarsePoint: options.coarsePoint,
      roiRect,
      refined: false,
    };
  }

  const roiJpeg = await options.cropRoi(roiRect);
  if (!roiJpeg || roiJpeg.byteLength === 0) {
    return {
      point: options.coarsePoint,
      coarsePoint: options.coarsePoint,
      roiRect,
      refined: false,
    };
  }

  const cacheMode = options.cacheMode ?? "off";
  const cacheEnabled =
    cacheMode !== "off" &&
    options.cache !== undefined &&
    options.taskId !== undefined;
  const isolationKey: RoiGroundingIsolationKey | undefined =
    cacheMode !== "off" &&
    options.cache !== undefined &&
    options.taskId !== undefined
      ? {
          taskId: options.taskId,
          capturePid: options.frameMeta.capture_pid,
        frontmostBundleId:
          options.frameMeta.frontmost_bundle_id ??
          options.frameMeta.capture_bundle_id,
        windowId: options.windowId ?? "win:default",
        displayId: options.frameMeta.display_id,
        displayGeneration: options.frameMeta.frame_gen,
        scale: options.frameMeta.scale,
        roiBoundsKey: formatRoiBoundsKey(roiRect),
        modelId: `${options.adapter.provider}:${options.adapter.model}`,
        normalizedQuery: normalizeRoiQuery(options.userText),
      }
    : undefined;

  let shadowProjectedPoint: readonly [number, number] | undefined;
  let shadowRoiCacheHit = false;
  let hashCollisionRejected = false;

  if (cacheEnabled && isolationKey && options.cache) {
    const lookupRes = options.cache.lookup(
      isolationKey,
      roiJpeg,
      cacheMode === "active" ? "active" : "shadow",
    );
    hashCollisionRejected = lookupRes.hashCollisionRejected;
    if (lookupRes.hit && lookupRes.normalizedRoiOffset) {
      const [normX, normY] = lookupRes.normalizedRoiOffset;
      const localRoiPoint: readonly [number, number] =
        space === "norm1000"
          ? [Math.round(normX * 1000), Math.round(normY * 1000)]
          : [Math.round(normX * rw), Math.round(normY * rh)];
      const reprojected = projectRoiPointToFullFrame(
        localRoiPoint,
        roiRect,
        nativeSize,
        space,
      );
      if (cacheMode === "active") {
        return {
          point: reprojected,
          coarsePoint: options.coarsePoint,
          roiRect,
          refined: true,
          fromRoiCache: true,
          hashCollisionRejected: false,
        };
      }
      shadowRoiCacheHit = true;
      shadowProjectedPoint = reprojected;
    }
  }

  const [origDispX, origDispY, origDispW, origDispH] =
    options.frameMeta.active_display_rect;
  const safeNativeW = Math.max(1, nativeSize[0]);
  const safeNativeH = Math.max(1, nativeSize[1]);
  const roiDisplayRect: readonly [number, number, number, number] = [
    Math.round((origDispX + (rx / safeNativeW) * origDispW) * 100) / 100,
    Math.round((origDispY + (ry / safeNativeH) * origDispH) * 100) / 100,
    Math.max(0.01, Math.round((rw / safeNativeW) * origDispW * 100) / 100),
    Math.max(0.01, Math.round((rh / safeNativeH) * origDispH * 100) / 100),
  ];

  const roiTileCount =
    Math.ceil(rw / TILE_EDGE_PX) * Math.ceil(rh / TILE_EDGE_PX);
  const roiFrameMeta: MediaFrameMetaData = {
    ...options.frameMeta,
    seq: options.frameMeta.seq + 1,
    width: rw,
    height: rh,
    active_display_rect: roiDisplayRect,
    tile_budget_tier: "inspect",
    tile_count: roiTileCount,
    roi_native_1x: true,
    roi_rect: undefined,
    last_pointer_marker: undefined,
  };

  let stage2Usage: ModelTurnUsage | undefined;
  let stage2Raw: string | undefined;
  try {
    stage2Raw = await collectAdapterStream(
      options.adapter,
      {
        turnId: "grounding-stage2-roi",
        userText: `${options.userText} (This attached image is a zoomed 1:1 native-resolution crop around the target region; emit exact coordinates within this zoomed crop.)`,
        mode,
        coordinateSpace: space,
        requiresVision: true,
        maxTurns: 1,
        frameJpeg: roiJpeg,
        frameMeta: roiFrameMeta,
        systemPrompt: options.systemPrompt,
        enableThinking: options.enableThinking,
        onUsage: (u) => {
          stage2Usage = u;
        },
      },
      options.signal,
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    return {
      point: options.coarsePoint,
      coarsePoint: options.coarsePoint,
      roiRect,
      refined: false,
      stage2Usage,
    };
  }

  const stage2MaxW = space === "norm1000" ? 1000 : rw;
  const stage2MaxH = space === "norm1000" ? 1000 : rh;
  const stage2Command = parseFirstCommand(
    stage2Raw,
    space,
    stage2MaxW,
    stage2MaxH,
  );
  if (!stage2Command?.targetPoint) {
    return {
      point: options.coarsePoint,
      coarsePoint: options.coarsePoint,
      roiRect,
      refined: false,
      stage2Command,
      stage2Raw,
      stage2Usage,
    };
  }

  const projected = projectRoiPointToFullFrame(
    stage2Command.targetPoint,
    roiRect,
    nativeSize,
    space,
  );
  if (cacheEnabled && isolationKey && options.cache) {
    if (shadowRoiCacheHit && shadowProjectedPoint) {
      options.cache.recordShadowOutcome(shadowProjectedPoint, projected);
    }
    const normalizedOffset: readonly [number, number] =
      space === "norm1000"
        ? [
            Math.max(0, Math.min(1, stage2Command.targetPoint[0] / 1000)),
            Math.max(0, Math.min(1, stage2Command.targetPoint[1] / 1000)),
          ]
        : [
            Math.max(
              0,
              Math.min(1, stage2Command.targetPoint[0] / Math.max(1, rw)),
            ),
            Math.max(
              0,
              Math.min(1, stage2Command.targetPoint[1] / Math.max(1, rh)),
            ),
          ];
    options.cache.store(isolationKey, roiJpeg, normalizedOffset);
  }
  return {
    point: projected,
    coarsePoint: options.coarsePoint,
    roiRect,
    refined: true,
    fromRoiCache: false,
    ...(shadowRoiCacheHit
      ? { shadowRoiCacheHit: true, shadowProjectedPoint }
      : {}),
    ...(hashCollisionRejected ? { hashCollisionRejected: true } : {}),
    stage2Command,
    stage2Raw,
    stage2Usage,
  };
}

/**
 * Reusable 2-stage coarse -> 1:1 native-resolution ROI crop refinement helper
 * for 4K and pure-pixel grounding (usable in both live Skydive and headless
 * ScreenSpot-Pro / OSWorld-G evaluations).
 */
export async function runTwoStageGrounding(
  options: TwoStageGroundingOptions,
): Promise<TwoStageGroundingResult> {
  const space = options.coordinateSpace ?? "norm1000";
  const mode = options.mode ?? "drive";
  const nativeSize: readonly [number, number] = options.nativeSize ?? [
    options.frameMeta.width,
    options.frameMeta.height,
  ];
  const stage1MaxW = space === "norm1000" ? 1000 : options.frameMeta.width;
  const stage1MaxH = space === "norm1000" ? 1000 : options.frameMeta.height;

  let stage1Usage: ModelTurnUsage | undefined;
  const stage1Raw = await collectAdapterStream(
    options.adapter,
    {
      turnId: "grounding-stage1",
      userText: options.userText,
      mode,
      coordinateSpace: space,
      requiresVision: true,
      maxTurns: 1,
      frameJpeg: options.frameJpeg,
      frameMeta: options.frameMeta,
      systemPrompt: options.systemPrompt,
      enableThinking: options.enableThinking,
      onUsage: (u) => {
        stage1Usage = u;
      },
    },
    options.signal,
  );

  const stage1Command = parseFirstCommand(
    stage1Raw,
    space,
    stage1MaxW,
    stage1MaxH,
  );
  const coarsePoint = stage1Command?.targetPoint;
  if (!coarsePoint) {
    return {
      point: undefined,
      coarsePoint: undefined,
      refined: false,
      stage1Command,
      stage1Raw,
      stage1Usage,
    };
  }
  const nativeCoarsePoint: readonly [number, number] =
    space === "pixels"
      ? [
          Math.round(
            (coarsePoint[0] / Math.max(1, options.frameMeta.width)) *
              nativeSize[0],
          ),
          Math.round(
            (coarsePoint[1] / Math.max(1, options.frameMeta.height)) *
              nativeSize[1],
          ),
        ]
      : coarsePoint;
  if (!options.cropRoi) {
    return {
      point: nativeCoarsePoint,
      coarsePoint,
      refined: false,
      stage1Command,
      stage1Raw,
      stage1Usage,
    };
  }

  const stage2 = await refinePointWithRoiCrop({
    adapter: options.adapter,
    userText: options.userText,
    coarsePoint: nativeCoarsePoint,
    frameMeta: options.frameMeta,
    nativeSize,
    coordinateSpace: space,
    mode,
    systemPrompt: options.systemPrompt,
    cropSize: options.cropSize,
    enableThinking: options.stage2EnableThinking ?? options.enableThinking,
    cropRoi: options.cropRoi,
    signal: options.signal,
  });

  return {
    point: stage2.point,
    coarsePoint,
    roiRect: stage2.roiRect,
    refined: stage2.refined,
    stage1Command,
    stage2Command: stage2.stage2Command,
    stage1Raw,
    stage2Raw: stage2.stage2Raw,
    stage1Usage,
    stage2Usage: stage2.stage2Usage,
  };
}
