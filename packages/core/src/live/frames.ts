/**
 * Live frame store, JPEG anti-aliased Lanczos-3 downscaling, masked 64x36
 * grayscale diff, idle persistent-motion filter, motion sampling, and pointer
 * crosshair overlay helper (spec §8 & §15).
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import * as jpegJs from "jpeg-js";
import type {
  DownscaleWorkerItem,
  DownscaleWorkerResult,
  FramesWorkerRequest,
  FramesWorkerResponse,
} from "./frames-worker.js";
import {
  HARD_CAP_SETTLED_MOTION_KEYFRAMES,
  selectSettledMotionKeyframes,
} from "../perception/temporal-frame-pipeline.js";
import {
  isValidVisionShmDescriptor,
  type MediaFrameMetaData,
  type VisionShmDescriptor,
} from "../protocol/types.js";
import { LIVE_PARAMS, resolveLiveParams, type LiveParams } from "./params.js";
import type { ResolvedCoordinateSpace } from "../display/composition.js";
import type {
  LiveClock,
  LiveCommand,
  LiveFrame,
  LiveFrameSource,
  LiveFreshFrameResult,
  LiveMetricsSink,
} from "./types.js";

const DIFF_GRID_COLS = 64;
const DIFF_GRID_ROWS = 36;
const DIFF_GRID_CELLS = DIFF_GRID_COLS * DIFF_GRID_ROWS;
export const LUMA_GRID_64X36_BYTES = DIFF_GRID_CELLS;
const MAX_LUMA_GRID_B64_CHARS = 4096;
const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;
const lumaGridCache = new WeakMap<Uint8Array, Float32Array>();
const DIFF_CELL_DELTA_THRESHOLD = 15;
const DIFF_DENOMINATOR = 35 * 64;
const BOTTOM_HUD_START_ROW = Math.floor(DIFF_GRID_ROWS * 0.76);
const BOTTOM_HUD_START_COL = Math.floor(DIFF_GRID_COLS * 0.22);
const BOTTOM_HUD_END_COL = Math.floor(DIFF_GRID_COLS * 0.78);

/** Threshold separating wall-clock epoch ms (>= year 2001) from boot monotonic ms. */
const WALL_CLOCK_EPOCH_THRESHOLD_MS = 100_000_000_000;

const DEFAULT_PERSISTENT_MOTION_MIN_MS = 3000;
const MAX_PERSISTENT_MOTION_FRACTION = 0.25;
const DEFAULT_CAPTURE_REQUEST_TIMEOUT_MS = 600;
const MIN_WORKER_JPEG_BYTES = 512;
const MAX_FRAMES_WORKER_POOL_SIZE = 2;

function isWorkerCandidateJpeg(jpeg: Uint8Array): boolean {
  return (
    jpeg.byteLength >= MIN_WORKER_JPEG_BYTES &&
    jpeg[0] === 0xff &&
    jpeg[1] === 0xd8
  );
}

interface WorkerPendingJob {
  readonly resolve: (res: FramesWorkerResponse) => void;
  readonly reject: (err: Error) => void;
}

interface PooledWorkerSlot {
  readonly worker: Worker;
  readonly pending: Map<number, WorkerPendingJob>;
}

const workerPool: PooledWorkerSlot[] = [];
let nextWorkerJobId = 1;
let workerRoundRobin = 0;
let workerEntryDisabled = false;
let completedWorkerJobsCount = 0;
let syncFallbackJobsCount = 0;

function resolveFramesWorkerUrls(): readonly URL[] {
  const candidates = [
    new URL("./frames-worker.js", import.meta.url),
    new URL("./frames-worker.ts", import.meta.url),
    new URL("../../dist/live/frames-worker.js", import.meta.url),
  ];
  const existing: URL[] = [];
  for (const url of candidates) {
    try {
      if (existsSync(url)) {
        existing.push(url);
      }
    } catch {
      // Ignore invalid URL checks in bundled runtimes.
    }
  }
  return existing;
}

function createPooledWorkerSlot(url: URL): PooledWorkerSlot {
  const worker = new Worker(url);
  worker.unref();
  const pending = new Map<number, WorkerPendingJob>();
  const slot: PooledWorkerSlot = { worker, pending };

  const failAllPending = (reason: string): void => {
    const idx = workerPool.indexOf(slot);
    if (idx !== -1) {
      workerPool.splice(idx, 1);
    }
    for (const [id, job] of pending) {
      pending.delete(id);
      job.reject(new Error(reason));
    }
  };

  worker.on("message", (msg: FramesWorkerResponse) => {
    const job = pending.get(msg.id);
    if (!job) return;
    pending.delete(msg.id);
    if (pending.size === 0) {
      worker.unref();
    }
    if ("error" in msg) {
      job.reject(new Error(msg.error));
    } else {
      job.resolve(msg);
    }
  });

  worker.on("error", (err) => {
    failAllPending(err instanceof Error ? err.message : "frames_worker_error");
  });

  worker.on("exit", (code) => {
    if (pending.size > 0) {
      failAllPending(`frames_worker_exited:${String(code)}`);
    } else {
      const idx = workerPool.indexOf(slot);
      if (idx !== -1) {
        workerPool.splice(idx, 1);
      }
    }
  });

  return slot;
}

function acquireWorkerSlot(): PooledWorkerSlot | undefined {
  if (workerEntryDisabled) return undefined;
  for (const slot of workerPool) {
    if (slot.pending.size === 0) {
      return slot;
    }
  }
  if (workerPool.length < MAX_FRAMES_WORKER_POOL_SIZE) {
    const urls = resolveFramesWorkerUrls();
    for (const url of urls) {
      try {
        const slot = createPooledWorkerSlot(url);
        workerPool.push(slot);
        return slot;
      } catch {
        // Try next candidate URL (e.g. compiled dist worker).
      }
    }
    workerEntryDisabled = true;
    return undefined;
  }
  const slot = workerPool[workerRoundRobin % workerPool.length];
  workerRoundRobin += 1;
  return slot;
}

async function runFramesWorkerOp(
  buildRequest: (id: number) => FramesWorkerRequest,
): Promise<FramesWorkerResponse | undefined> {
  const slot = acquireWorkerSlot();
  if (!slot) return undefined;
  const id = nextWorkerJobId;
  nextWorkerJobId += 1;
  const req = buildRequest(id);
  return new Promise<FramesWorkerResponse | undefined>((resolve) => {
    slot.pending.set(id, {
      resolve: (res) => {
        completedWorkerJobsCount += 1;
        resolve(res);
      },
      reject: () => {
        resolve(undefined);
      },
    });
    slot.worker.ref();
    try {
      slot.worker.postMessage(req);
    } catch {
      slot.pending.delete(id);
      if (slot.pending.size === 0) {
        slot.worker.unref();
      }
      resolve(undefined);
    }
  });
}

export function getFramesWorkerPoolStats(): {
  readonly activeWorkers: number;
  readonly completedWorkerJobs: number;
  readonly syncFallbackJobs: number;
} {
  return {
    activeWorkers: workerPool.length,
    completedWorkerJobs: completedWorkerJobsCount,
    syncFallbackJobs: syncFallbackJobsCount,
  };
}

export async function shutdownFramesWorkerPool(): Promise<void> {
  const slots = workerPool.splice(0, workerPool.length);
  await Promise.all(
    slots.map(async (slot) => {
      for (const [id, job] of slot.pending) {
        slot.pending.delete(id);
        job.reject(new Error("frames_worker_shutdown"));
      }
      await slot.worker.terminate().catch(() => undefined);
    }),
  );
  workerEntryDisabled = false;
}

interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface DownscaledJpegResult {
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface VisualDiffOptions {
  /** Per-cell grayscale delta threshold; defaults to 15 (spec §8). */
  readonly cellDeltaThreshold?: number;
  /** Optional cell mask (`length === 64 * 36`, non-zero = masked) for idle persistent motion. */
  readonly persistentMask?: Uint8Array;
  /**
   * When true, the capture source already excludes Skydive's own HUD windows
   * natively (`SCContentFilter` / `WDA_EXCLUDEFROMCAPTURE`), skipping the
   * bottom-center 13.4% HUD mask so Dock / taskbar / bottom-bar deltas fire.
   */
  readonly nativeSelfExcluded?: boolean;
}

export interface LiveIngestFrameResult {
  readonly frame: LiveFrame;
  readonly deduplicated: boolean;
  readonly diffRatio: number;
  readonly prevFrame?: LiveFrame;
}

export interface LiveFrameStoreOptions {
  readonly params?: Partial<LiveParams>;
  readonly metrics?: LiveMetricsSink;
  readonly clock?: LiveClock;
  /** Optional hook to request an on-demand screenshot when `capture()` is called. */
  readonly captureFrame?: () => Promise<LiveFrame | undefined>;
  /**
   * Optional local fallback screenshot hook invoked when `requestCompanionCapture`
   * yields no frame (e.g. companion paused or first frame not yet delivered).
   */
  readonly fallbackCaptureFrame?: () => Promise<LiveFrame | undefined>;
  /**
   * Optional hook to nudge the companion stream (or request `computer.inspect.request`)
   * on `capture()`. Returning `false` skips waiting and returns `latest()` immediately.
   */
  readonly requestCompanionCapture?: () =>
    | boolean
    | void
    | Promise<boolean | void>;
  /**
   * Optional immediate on-demand frame request hook used by `captureForPreflight`.
   * Unlike `requestCompanionCapture`, callers should emit `computer.inspect.request`
   * immediately without a 1.5s staleness threshold.
   */
  readonly requestPreflightCapture?: () =>
    | boolean
    | void
    | Promise<boolean | void>;
  /** Maximum wait duration in ms after `requestCompanionCapture` (defaults to 600 ms, §20.3). */
  readonly captureTimeoutMs?: number;
  /** Minimum continuous flip duration before an idle cell is treated as persistent noise (§15). */
  readonly persistentMotionMinMs?: number;
  /** Whether idle persistent-motion masking is enabled; defaults to `true`. */
  readonly enablePersistentMotionFilter?: boolean;
  /**
   * When true, companion frames already exclude Skydive's own HUD overlay
   * windows natively, disabling the hardcoded bottom-center HUD diff mask.
   */
  readonly nativeSelfExcluded?: boolean;
}

interface FreshFrameWaiter {
  readonly afterTs: number;
  readonly wakeOnAnyArrival?: boolean;
  readonly accept?: (frame: LiveFrame) => boolean;
  readonly changedFromSeq?: number;
  readonly resolve: (result: LiveFreshFrameResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function byteEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.byteLength !== b.byteLength) return false;
  return Buffer.compare(a, b) === 0;
}

const DECODED_JPEG_CACHE_MAX_ENTRIES = 2;
const DECODED_JPEG_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const decodedJpegCache = new Map<
  string,
  { readonly image: DecodedRgbaImage; readonly bytes: number }
>();
let decodedJpegCacheBytes = 0;

/**
 * Decodes JPEG bytes to RGBA with a bounded read-only LRU cache (eliminates
 * redundant 4K `jpeg-js` decodes across multi-crop ROI zoom, 2x2 quadrant
 * rescue, and patch diffing). Callers MUST NOT mutate `result.data`.
 */
function decodeJpegSafe(
  jpeg: Uint8Array,
  allowCache = true,
): DecodedRgbaImage | undefined {
  if (jpeg.byteLength < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return undefined;
  }
  const cacheKey = allowCache
    ? `${String(jpeg.byteLength)}:${createHash("sha256").update(jpeg).digest("hex")}`
    : undefined;
  const cached = cacheKey ? decodedJpegCache.get(cacheKey) : undefined;
  if (cached && cacheKey) {
    decodedJpegCache.delete(cacheKey);
    decodedJpegCache.set(cacheKey, cached);
    return cached.image;
  }
  try {
    const decoded = jpegJs.decode(jpeg, {
      useTArray: true,
      formatAsRGBA: true,
      tolerantDecoding: true,
      maxResolutionInMP: 64,
      maxMemoryUsageInMB: 512,
    });
    if (
      decoded.width <= 0 ||
      decoded.height <= 0 ||
      decoded.data.byteLength < decoded.width * decoded.height * 4
    ) {
      return undefined;
    }
    const image: DecodedRgbaImage = {
      width: decoded.width,
      height: decoded.height,
      data: decoded.data,
    };
    const byteSize = decoded.data.byteLength;
    if (cacheKey && byteSize <= DECODED_JPEG_CACHE_MAX_BYTES) {
      while (
        decodedJpegCache.size >= DECODED_JPEG_CACHE_MAX_ENTRIES ||
        decodedJpegCacheBytes + byteSize > DECODED_JPEG_CACHE_MAX_BYTES
      ) {
        const oldestKey = decodedJpegCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = decodedJpegCache.get(oldestKey);
        decodedJpegCache.delete(oldestKey);
        if (oldest) decodedJpegCacheBytes -= oldest.bytes;
      }
      decodedJpegCache.set(cacheKey, { image, bytes: byteSize });
      decodedJpegCacheBytes += byteSize;
    }
    return image;
  } catch {
    return undefined;
  }
}

function encodeRgbaToJpeg(
  image: DecodedRgbaImage,
  quality: number,
): Uint8Array {
  const clampedQuality = Math.min(100, Math.max(1, Math.round(quality)));
  const encoded = jpegJs.encode(
    {
      width: image.width,
      height: image.height,
      data: image.data,
    },
    clampedQuality,
  );
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

export type RoiRect = readonly [number, number, number, number];

/** Map the measured crop, including its origin, into the command's coordinate
 * space. A display viewport is in global points, a local JPEG is in pixels. */
export function projectRoiRect(
  [x, y, w, h]: RoiRect,
  [vx, vy, vw, vh]: RoiRect,
  space: ResolvedCoordinateSpace,
  frame: Pick<LiveFrame, "width" | "height">,
): RoiRect {
  const sx = (space === "norm1000" ? 1000 : frame.width) / vw;
  const sy = (space === "norm1000" ? 1000 : frame.height) / vh;
  return [(x - vx) * sx, (y - vy) * sy, w * sx, h * sy];
}

export function localRoiRect(
  crop: CroppedJpegRegionResult,
  space: ResolvedCoordinateSpace,
  frame: LiveFrame,
): RoiRect {
  return projectRoiRect(
    crop.pixelRect,
    [0, 0, crop.sourceWidth, crop.sourceHeight],
    space,
    frame,
  );
}

export interface CroppedJpegRegionResult {
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly pixelRect: readonly [number, number, number, number];
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

/**
 * Crops a 1:1 native-resolution sub-rectangle from a JPEG image without
 * pre-downscaling, accepting either `"norm1000"` (`0..1000`) or `"pixels"`
 * coordinates (evaluated against `referenceDimensions` when `space === "pixels"`).
 */
export function cropJpegRegion(
  jpeg: Uint8Array,
  rect: readonly [number, number, number, number],
  space: "pixels" | "norm1000",
  options?: {
    readonly quality?: number;
    readonly maxEdge?: number;
    readonly referenceDimensions?: {
      readonly width: number;
      readonly height: number;
    };
  },
): CroppedJpegRegionResult | undefined {
  const decoded = decodeJpegSafe(jpeg);
  if (!decoded) return undefined;
  const srcW = decoded.width;
  const srcH = decoded.height;
  const [rx, ry, rw, rh] = rect;
  if (
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !Number.isFinite(rw) ||
    !Number.isFinite(rh) ||
    rw <= 0 ||
    rh <= 0
  ) {
    return undefined;
  }

  let px: number;
  let py: number;
  let pw: number;
  let ph: number;
  if (space === "norm1000") {
    px = Math.round((rx / 1000) * srcW);
    py = Math.round((ry / 1000) * srcH);
    pw = Math.round((rw / 1000) * srcW);
    ph = Math.round((rh / 1000) * srcH);
  } else {
    const refW =
      options?.referenceDimensions && options.referenceDimensions.width > 0
        ? options.referenceDimensions.width
        : srcW;
    const refH =
      options?.referenceDimensions && options.referenceDimensions.height > 0
        ? options.referenceDimensions.height
        : srcH;
    const sx = srcW / refW;
    const sy = srcH / refH;
    px = Math.round(rx * sx);
    py = Math.round(ry * sy);
    pw = Math.round(rw * sx);
    ph = Math.round(rh * sy);
  }

  const x0 = Math.max(0, Math.min(srcW - 1, px));
  const y0 = Math.max(0, Math.min(srcH - 1, py));
  const x1 = Math.max(x0 + 1, Math.min(srcW, Math.max(px + pw, x0 + 1)));
  const y1 = Math.max(y0 + 1, Math.min(srcH, Math.max(py + ph, y0 + 1)));
  const cropW = x1 - x0;
  const cropH = y1 - y0;

  const croppedData = new Uint8Array(cropW * cropH * 4);
  for (let row = 0; row < cropH; row += 1) {
    const srcStart = ((y0 + row) * srcW + x0) * 4;
    const dstStart = row * cropW * 4;
    croppedData.set(
      decoded.data.subarray(srcStart, srcStart + cropW * 4),
      dstStart,
    );
  }

  const encoded = encodeRgbaToJpeg(
    { width: cropW, height: cropH, data: croppedData },
    options?.quality ?? 90,
  );
  const maxEdge = options?.maxEdge ?? 2048;
  if (Math.max(cropW, cropH) > maxEdge) {
    const scaled = downscaleJpegWithDimensions(
      encoded,
      maxEdge,
      options?.quality ?? 90,
      {
        width: cropW,
        height: cropH,
      },
    );
    return {
      jpeg: scaled.jpeg,
      width: scaled.width,
      height: scaled.height,
      pixelRect: [x0, y0, cropW, cropH],
      sourceWidth: srcW,
      sourceHeight: srcH,
    };
  }
  return {
    jpeg: encoded,
    width: cropW,
    height: cropH,
    pixelRect: [x0, y0, cropW, cropH],
    sourceWidth: srcW,
    sourceHeight: srcH,
  };
}

export const DEFAULT_4K_ROI_MIN_SOURCE_EDGE = 2560;
export const DEFAULT_ROI_MIN_DOWNSCALED_SOURCE_EDGE = 1600;
export const DEFAULT_ROI_MIN_FRAME_EDGE = 640;
export const DEFAULT_ROI_MIN_DOWNSCALE_RATIO = 1.15;
export const DEFAULT_4K_ROI_HIGH_DOWNSCALE_RATIO = 2.0;
export const DEFAULT_4K_ROI_CROP_SIZE = 512;
export const DEFAULT_4K_ROI_INITIAL_CROP_SIZE = 768;
export const DEFAULT_ROI_ZOOM_OUT_MAX_SIZE = 1024;
export const DEFAULT_ROI_CONSISTENCY_AGREE = 0.18;
export const DEFAULT_ROI_CONSISTENCY_RECENTER = 0.25;
export const DEFAULT_ROI_MAX_HOPS = 3;
export const DEFAULT_4K_ROI_MAX_CENTER_DIVERGENCE = 0.45;
export const DEFAULT_4K_ROI_RECENTER_MAX_DRIFT = 0.75;

export interface RoiZoomProfile {
  readonly initialCropSize: number;
  readonly refineCropSize: number;
  readonly zoomOutMaxSize: number;
  readonly tauAgree: number;
  readonly tauRecenter: number;
  readonly maxHops: number;
  readonly downscaleRatio: number;
}

/**
 * Selects the coarse-to-fine Zoom Consistency Router crop profile based on the
 * frame's downscale ratio relative to its native source resolution:
 * - High-res / >=2x downscale (e.g. 2560..6016px -> 1280px): `768 -> 512`
 * - Moderate downscale (e.g. 1920x1080 -> 1280x720): `512 -> 512`
 * Both crop sizes stay within a 1024-visual-token 1:1 native budget.
 */
export function selectRoiZoomProfile(frame: LiveFrame): RoiZoomProfile {
  const srcW = Math.max(1, frame.sourceWidth ?? frame.width);
  const srcH = Math.max(1, frame.sourceHeight ?? frame.height);
  const frameW = Math.max(1, frame.width > 0 ? frame.width : srcW);
  const frameH = Math.max(1, frame.height > 0 ? frame.height : srcH);
  const downscaleRatio = Math.max(srcW / frameW, srcH / frameH);
  const useWideInitial =
    Math.max(srcW, srcH) > DEFAULT_4K_ROI_MIN_SOURCE_EDGE ||
    downscaleRatio >= DEFAULT_4K_ROI_HIGH_DOWNSCALE_RATIO;
  return {
    initialCropSize: useWideInitial
      ? DEFAULT_4K_ROI_INITIAL_CROP_SIZE
      : DEFAULT_4K_ROI_CROP_SIZE,
    refineCropSize: DEFAULT_4K_ROI_CROP_SIZE,
    zoomOutMaxSize: DEFAULT_ROI_ZOOM_OUT_MAX_SIZE,
    tauAgree: DEFAULT_ROI_CONSISTENCY_AGREE,
    tauRecenter: DEFAULT_ROI_CONSISTENCY_RECENTER,
    maxHops: DEFAULT_ROI_MAX_HOPS,
    downscaleRatio,
  };
}

const ADVERBIAL_COMMA_CLICK_RE =
  /(^(?:in|on|at|under|above|below|beside|next\s+to|to\s+the\s+(?:left|right)\s+of|near|inside|within|from)\s+(?:(?!\b(?:open|click|select|type|press|scroll|drag|close|switch|navigate|find|look|go|wait)\b)[^,;:.!?])+),\s*(?=(?:click|double[\s-]?click|right[\s-]?click|tap)\b)/giu;

const SPATIAL_BEFORE_AFTER_RE =
  /\b(?:before|after)\s+(?=(?:"[^"]*"|'[^']*'|(?:the\s+)?(?:capital|lowercase|uppercase)\s+(?:"[^"]*"|'[^']*')|(?:the\s+)?(?:(?:first|second|third|last|next|previous|capital|lowercase|uppercase|left|right|top|bottom|white|black|red|blue|green|orange|yellow|gray|grey|small|big|large|text)\s+)?(?:text\s*box|input\s+field|text\s+field|full\s+stop|plus\s+sign|minus\s+sign|text|word|letter|character|char|number|digit|symbol|period|dot|comma|colon|semicolon|space|input|field|button|icon|arrow|checkbox|toggle|switch|tab|link|heading|title|label|cursor)\b)(?!\s+(?:(?:box|field|input|bar|button|icon|text|label|menu|dialog|window)\s+)?(?:(?:"[^"]*"|'[^']*')\s+)?(?:is|are|was|were|has|have|had|will|would|can|could|appears?|opens?|closes?|loads?|finishes?|ends?|starts?|stops?|changes?|turns?|disappears?|shows?|hides?|pops?|completes?|updates?|saves?|submits?|exits?|runs?|plays?|reloads?|refreshes?|expires?|times\s+out|becomes?|gets?)\b))/giu;

const MULTI_STEP_WORKFLOW_RE =
  /\b(?:then|after\s+that|finally)\b|\bnext\s*[,:]|\bnext\s+(?:click|double[\s-]?click|right[\s-]?click|tap|press|type|enter|write|fill|search|send|select|open|close|save|submit|delete|go|place|position)\b|\band\s+(?:then\s+)?(?:click|double[\s-]?click|right[\s-]?click|tap|type|enter|write|fill|search|send|press|select|open|close|save|submit|delete|run|calculate|compute|check|verify|disable|enable|place|position)\b|,\s*(?:then\s+)?(?:click|tap|type|enter|write|fill|search|send|press|select|open|close|save|submit|place|position)\b|;\s*\S+|\b1[.)]\s+.+\b2[.)]|(?:然后|接着|之后再?|并且|先.+再|第一步|1[.)、]\s*.+2[.)、]|后(?:点击|输入|搜索|发送|关闭|开启|打开|再|按|选)|并(?:输入|点击|发送|保存|删除|关闭|打开|按)|(?:点击|双击|右键|选中).+(?:输入|填写|发送|搜索|提交)|(?:打开|进入|切换到?|前往).+(?:关闭|开启|点击|输入|搜索|发送|删除|修改|设置|计算|算|选择|勾选))/iu;

const SINGLE_CLICK_INTENT_RE =
  /\b(?:click|double[\s-]?click|right[\s-]?click|tap|press|hit|select|choose|toggle|uncheck|tick|untick|focus|close|dismiss|minimize|maximize|locate(?=\s+[\p{L}\p{N}])|point\s+to|(?:place|position)\s+(?:the\s+)?(?:text\s+)?cursor|turn\s+(?:on|off)|enable|disable|check\s+(?:the\s+|this\s+|that\s+)?(?:[A-Za-z0-9_-]+\s+){0,3}(?:checkbox|check\s*box|box|option|toggle))\b|(?:点击|双击|右键|点一下|点开|点选|按下|按一下|勾选|取消勾选|切换|开启|启用|停用|关闭|最小化|最大化|选中|聚焦|定位)/iu;

const SINGLE_DRAG_INTENT_RE = /\bdrag\b|(?:拖动|拖拽)/iu;

const READ_ONLY_QUERY_INTENT_RE =
  /(?:只|只需|仅|仅仅)(?:告诉我|说明|查看|检查|确认|回答|报告|回复|标出|指出|看一眼|看看)|^\s*(?:请)?(?:帮我)?(?:告诉我|查看|查一下|看看|确认一下|检查一下|问一下)|^\s*(?:tell\s+me\s+(?:only|where|what|if|whether)|just\s+(?:tell|show|check|report|answer|look)|only\s+(?:tell|check|report|answer|inspect|show)|check\s+(?:if|whether|what|where|how|why|the\s+status|for\s+(?!updates?\b))|is\s+|are\s+|does\s+|do\s+you\s+see|can\s+you\s+(?:see|tell)|what\s+|where\s+|which\s+|how\s+many|who\s+)/iu;

const MULTI_STEP_ARITHMETIC_OR_MSG_RE =
  /(?:^|[:：]\s*)(?:请)?(?:帮我)?(?:计算|算一下?)\s*\d|(?:在.+里)?给.+发(?:消息|信息|微信|飞书|邮件)/iu;

const SLOW_PLAN_STEP_MARKER_RE =
  /(?:^|(?<=[\s.;!?—–。！？]))(?:step\s+\d+\s*:|[1-9][)）、]\s+|[1-9]\.\s+(?=[A-Za-z"'`\u4e00-\u9fff]))/giu;

const SLOW_PLAN_LEADING_BULLET_RE = /^(?:[-*•]\s+)/;

const SLOW_PLAN_PROBE_ONLY_RE =
  /^(?:(?:first\s+|then\s+)?(?:(?:probe|zoom|re-zoom|inspect|check|run)\b[^.!?;]{0,50}?)?roi_zoom\b|re-zoom\b)/iu;

const SLOW_PLAN_TERMINAL_OR_VERIFY_LEAD_RE =
  /^(?:(?:and\s+)?(?:then\s+)?|(?:after|once)\s+[^,;:.!?。！？]{1,90}[,;，；]\s*(?:then\s+)?)?(?:(?:emit|call|output|return)\s+)?(?:done\b|stop\b|finish\b|complete\b|inspect\b|verify\b|confirm\b|check\b|observe\b|ensure\b|re-?check\b|re-?zoom\b|结束|完成|停止|检查|确认|验证|观察)/iu;

const SLOW_PLAN_CONDITIONAL_LEAD_RE =
  /^(?:if|otherwise|else)\b|(?:如果|否则|若)/iu;

const SLOW_PLAN_CLICK_FAILURE_CONDITION_RE =
  /\b(?:intercept\w*|miss\w*|fail\w*|unchanged|absent|not\s+where\s+expected|not\s+visible|not\s+found|not\s+present|no\s+(?:\w+\s+){0,2}(?:control|button|icon|target|dialog|menu|share)\s+(?:exists|appears|is\s+visible)|didn't|did\s+not\s+(?:open|change|work|respond|trigger)|unsuccessful|wrong)\b|(?:被拦截|未生效|没生效|没有变化|不存在|找不到|失败)/iu;

const SLOW_PLAN_INTERACTIVE_CHECK_CONFIRM_RE =
  /^(?:(?:and\s+)?(?:then\s+)?|(?:after|once)\s+[^,;:.!?。！？]{1,90}[,;，；]\s*(?:then\s+)?)?(?:check|confirm)\b/iu;

const SLOW_PLAN_OBSERVATIONAL_FRAMING_RE =
  /\b(?:that|whether|if|appears?|opened|is\s+gone|is\s+visible|is\s+highlighted|reads?|shows?|increased|decreased|changed|collapsed|expanded|applied|selected|activated|present(?:ed)?)\b/iu;

const SLOW_PLAN_INTERACTIVE_TARGET_RE =
  /\bat\s+(?:normalized\s+)?(?:x\s*)?\d+\s+(?:y\s*)?\d+\b|\(\s*\d+\s*,\s*\d+\s*\)|\b(?:checkbox|check\s*box|toggle|option|box|button|dialog|popup|deletion|modal|prompt)\b/iu;

const SLOW_PLAN_PREAMBLE_LEAD_RE =
  /^(?:(?:the\s+)?target\s+(?:exists|is\b)|(?:the\s+)?[^.!?;]{1,80}\b(?:(?:is|are)\s+(?:open|visible|shown|present|frontmost|active|already|located\s+at|at\b)|(?:appears|sits)\s+(?:at|near)\b)|no\s+[^.!?;]{1,60}\bis\s+visible\b)/iu;

const SLOW_PLAN_LEADING_PREREQ_DSL_RE =
  /^(?:open_app|open_url|switch_display|window|scroll|type|hotkey|hold_key|key_down|wait|escalate|滚动|切换窗口|输入|等待|press\s+(?:enter|return|tab|escape|esc|space|backspace|delete|up|down|left|right|key|[a-z0-9]+\+[a-z0-9+]+))\b/iu;

const SLOW_PLAN_PREREQ_CHAIN_RE =
  /`(?:open_app|open_url|switch_display|scroll|type|hotkey|press|hold_key|wait)\b|\b(?:open_app|open_url|switch_display|escalate)\b|\buse\s+hotkey\b|\bhotkey\s+[a-z0-9]+\+[a-z0-9+]+\b|(?:->|→)\s*(?:click|open|select|press|type|scroll|drag|tap|toggle|check|close|save|submit|点击|打开|输入)|\bbefore\s+(?:clicking|opening|selecting|typing|pressing|dragging|scrolling|toggling|submitting|saving|sending|closing)\b|\b(?:to\s+(?:reveal|expose|uncover|access|reach|bring\s+up)|in\s+order\s+to\s+(?:click|select|reach|access|find|reveal|open|toggle|use)|so\s+(?:that\s+)?(?:we|you)\s+can\s+(?:click|select|reach|access|find|open|toggle|see))\b|^\s*first\b\s*,?\s*(?:open|click|expand|reveal|scroll|switch|navigate|select|close|dismiss|press|type|drag)\b|(?:先[^，。；\n先]{1,40}(?:再|后)|打开[^，。；\n打]{1,40}(?:后|再)|以(?:展开|显示|露出|进入|访问|打开)|来(?:展开|显示|露出|点击|打开)|从而(?:点击|选择|打开))/iu;

const SLOW_PLAN_CONDITIONAL_BODY_GUI_ACTION_RE =
  /\b(?:click|double[\s-]?click|right[\s-]?click|tap|press|type|enter|write|fill|scroll|drag|open_app|open_url|switch_display|hotkey|hold_key|key_down|select|choose|toggle|submit|send|dismiss|uncheck|untick|search|minimize|maximize|focus)\b(?!\s+(?:button|icon|dialog|menu|sheet|modal|popup|tab|option|label|field|window|panel|target|control|action|event)\b)|(?<!\b(?:the|a|an|this|that)\s+)\b(?:open|close|save|delete)\b(?!\s+(?:button|icon|dialog|menu|sheet|modal|popup|tab|option|label|field|window|panel|target|control|state|status)\b)|(?:点击|双击|右键|输入|填写|滚动|拖动|拖拽|打开|关闭|按下|选择|勾选|取消勾选|提交|发送|保存|删除)/iu;

const SLOW_PLAN_LEADING_FIND_AND_ACTION_RE =
  /^(?:locate|find)\s+and\s+(?=(?:click|double[\s-]?click|right[\s-]?click|tap|press|drag)\b)/iu;

const SLOW_PLAN_VERIFY_TAIL_SPLIT_RE =
  /(?:[,;，；]\s*(?:(?:and\s+)?then\s+|然后\s*|再\s*|并\s*)?|\s+(?:and\s+then|and|then)\s+|(?:然后|并)\s*)(?=(?:(?:emit|call|output|return)\s+)?(?:inspect|verify|confirm|check|re-?zoom|re-?check|observe|done\b|stop\b|finish\b|complete\b|结束|完成|停止|检查|确认|验证|观察))/iu;

const SLOW_PLAN_IMPERATIVE_GUI_CLAUSE_RE =
  /(?:^|[,;，；:：—–]\s*(?:(?:(?:and\s+)?then|next|after\s+that)\b\s*,?\s*|然后\s*|接着\s*|再\s*)?|\b(?:and\s+then|and|then|next|after\s+that)\s+|(?:然后|接着|之后再?|并|后|再)\s*)(?:(?:immediately|directly|now)\s+)?(?:(?:emit|execute|run|perform)\s+(?:exactly\s+one\s+|a\s+|one\s+|the\s+)?)?(?:`?(?:click|double[\s-]?click|right[\s-]?click|tap|press|type|enter|write|fill|scroll|drag|open_app|open_url|open|switch_display|hotkey|hold_key|key_down|select|choose|toggle|submit|send|save|delete|close|dismiss|uncheck|untick|search|minimize|maximize|focus|go|wait\s+\d+)\b|(?:点击|双击|右键|输入|填写|滚动|拖动|拖拽|打开|关闭|按下|选择|勾选|取消勾选|提交|发送|保存|删除))/iu;

const SLOW_PLAN_SECOND_ACTION_IN_STEP_RE =
  /(?:[,;，；]\s*(?:(?:(?:and\s+)?then|next|after\s+that)\b\s*,?\s*)?|\b(?:and\s+then|and|then|next|after\s+that)\s+)(?:(?:immediately|directly|now)\s+)?(?:(?:emit|execute|run|perform)\s+(?:exactly\s+one\s+|a\s+|one\s+|the\s+)?)?(?:`?(?:click|double[\s-]?click|right[\s-]?click|tap|press|type|enter|write|fill|scroll|drag|open_app|open_url|open|switch_display|hotkey|hold_key|key_down|select|choose|toggle|submit|send|save|delete|close|dismiss|uncheck|untick|search|minimize|maximize|focus|go|run|calculate|compute|disable|enable|wait\s+\d+)\b|(?:点击|双击|右键|输入|填写|滚动|拖动|拖拽|打开|关闭|按下|选择|勾选|取消勾选|提交|发送|保存|删除))|(?:然后|接着|之后再?|后(?:点击|输入|搜索|发送|关闭|开启|打开|再|按|选)|并(?:输入|点击|发送|保存|删除|关闭|打开|按)|(?:点击|双击|右键|选中)[^。；\n]{1,30}(?:输入|填写|发送|搜索|提交)|(?:打开|进入|切换到?|前往)[^。；\n]{1,30}(?:关闭|开启|点击|输入|搜索|发送|删除|修改|设置|计算|算|选择|勾选))/iu;

const SLOW_PLAN_SENTENCE_ABBREV_RE =
  /(?:\b(?:no|e\.g|i\.e|vs|etc|approx|dr|mr|ms|fig|col|row)|\.\.)$/i;

/**
 * Splits a single SlowGear line into sentence-level units in linear time,
 * avoiding splits inside abbreviations (`No. 9`, `approx.`), ellipses
 * (`Commit...`), quotes (`'New...'`), or decimal numbers (`2.5`).
 */
function splitSlowPlanSentences(line: string): string[] {
  const units: string[] = [];
  let start = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let parenDepth = 0;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "'" && !inDoubleQuote) {
      const prev = i > 0 ? line[i - 1]! : " ";
      const next = i + 1 < line.length ? line[i + 1]! : " ";
      if (!(/[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next))) {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    }
    if (inSingleQuote || inDoubleQuote || parenDepth > 0) continue;

    const isCjkEnd = ch === "。" || ch === "！" || ch === "？";
    const isAsciiEnd = ch === "." || ch === "!" || ch === "?";
    if (!isCjkEnd && !isAsciiEnd) continue;

    if (isAsciiEnd) {
      if (i + 1 >= line.length || !/\s/.test(line[i + 1]!)) continue;
      const prefix = line.slice(start, i);
      if (ch === "." && SLOW_PLAN_SENTENCE_ABBREV_RE.test(prefix)) continue;
    }

    const piece = line.slice(start, i + 1).trim();
    if (piece) units.push(piece);
    start = i + 1;
  }

  const tail = line.slice(start).trim();
  if (tail) units.push(tail);
  return units;
}

/**
 * Splits a SlowGear `nextActionPlan` into ordered step/sentence units while
 * preserving whether each segment began with an explicit step marker.
 */
function splitSlowPlanUnits(
  plan: string,
): Array<{ readonly text: string; readonly hasStepMarker: boolean }> {
  const result: Array<{
    readonly text: string;
    readonly hasStepMarker: boolean;
  }> = [];
  for (const rawLine of plan.split(/\r?\n/)) {
    const line = rawLine.trim().replace(SLOW_PLAN_LEADING_BULLET_RE, "").trim();
    if (!line) continue;

    const markerMatches: Array<{
      readonly index: number;
      readonly len: number;
    }> = [];
    SLOW_PLAN_STEP_MARKER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    let scanPos = 0;
    let parenDepth = 0;
    let inSingleQuote = false;
    let inDoubleQuote = false;
    while ((m = SLOW_PLAN_STEP_MARKER_RE.exec(line)) !== null) {
      while (scanPos < m.index) {
        const ch = line[scanPos]!;
        if (ch === "'" && !inDoubleQuote) {
          const prev = scanPos > 0 ? line[scanPos - 1]! : " ";
          const next = scanPos + 1 < line.length ? line[scanPos + 1]! : " ";
          if (!(/[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next))) {
            inSingleQuote = !inSingleQuote;
          }
        } else if (ch === '"' && !inSingleQuote) {
          inDoubleQuote = !inDoubleQuote;
        } else if (!inSingleQuote && !inDoubleQuote) {
          if (ch === "(") parenDepth += 1;
          else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
        }
        scanPos += 1;
      }
      if (parenDepth === 0 && !inSingleQuote && !inDoubleQuote) {
        markerMatches.push({ index: m.index, len: m[0].length });
      }
      if (m[0].length === 0) SLOW_PLAN_STEP_MARKER_RE.lastIndex += 1;
    }

    if (markerMatches.length === 0) {
      for (const sent of splitSlowPlanSentences(line)) {
        result.push({ text: sent, hasStepMarker: false });
      }
      continue;
    }

    if (markerMatches[0]!.index > 0) {
      const preamble = line.slice(0, markerMatches[0]!.index).trim();
      if (preamble) {
        for (const sent of splitSlowPlanSentences(preamble)) {
          result.push({ text: sent, hasStepMarker: false });
        }
      }
    }

    for (let idx = 0; idx < markerMatches.length; idx += 1) {
      const cur = markerMatches[idx]!;
      const nextIdx =
        idx + 1 < markerMatches.length
          ? markerMatches[idx + 1]!.index
          : line.length;
      const stepBody = line.slice(cur.index + cur.len, nextIdx).trim();
      if (!stepBody) continue;
      const sentences = splitSlowPlanSentences(stepBody);
      for (let s = 0; s < sentences.length; s += 1) {
        result.push({
          text: sentences[s]!,
          hasStepMarker: s === 0,
        });
      }
    }
  }
  return result;
}

/**
 * Returns `true` when `check`/`confirm` introduces an imperative Step-2 UI
 * action (e.g. `"Check the Dark Mode checkbox at 500 300"`, `"Confirm the
 * deletion dialog at 500 450"`) rather than passive post-click verification
 * (e.g. `"confirm a share sheet/dialog appeared"`, `"check that it opened"`).
 */
function isInteractiveCheckOrConfirmClause(clause: string): boolean {
  if (!SLOW_PLAN_INTERACTIVE_CHECK_CONFIRM_RE.test(clause)) return false;
  const rest = clause
    .replace(SLOW_PLAN_INTERACTIVE_CHECK_CONFIRM_RE, "")
    .trim();
  if (!rest) return false;
  if (
    /\bat\s+(?:normalized\s+)?(?:x\s*)?\d+\s+(?:y\s*)?\d+\b|\(\s*\d+\s*,\s*\d+\s*\)/i.test(
      rest,
    )
  ) {
    return true;
  }
  return (
    SLOW_PLAN_INTERACTIVE_TARGET_RE.test(rest) &&
    !SLOW_PLAN_OBSERVATIONAL_FRAMING_RE.test(rest)
  );
}

/**
 * Validates one conditional sub-clause (`if ...`, `otherwise ...`, `else ...`,
 * `如果...`, `否则...`) inside a post-action step: rejects any imperative GUI
 * action unless the condition itself explicitly describes a click failure,
 * interception, or absent-target fallback.
 */
function isPurelyPostActionConditionalBranch(branch: string): boolean {
  const trimmed = branch.trim();
  if (!trimmed) return true;
  if (SLOW_PLAN_PROBE_ONLY_RE.test(trimmed)) return true;

  // Bare `otherwise ...` / `else ...` / `否则...` (without nested `if`):
  // the entire remainder is the consequent action.
  const bareElse = /^(?:(?:otherwise|else)\b\s*,?\s*|否则[，,\s]*)/iu.exec(
    trimmed,
  );
  if (bareElse) {
    const rest = trimmed.slice(bareElse[0].length).trim();
    if (!rest) return true;
    if (SLOW_PLAN_PROBE_ONLY_RE.test(rest)) return true;
    if (isInteractiveCheckOrConfirmClause(rest)) return false;
    return !SLOW_PLAN_IMPERATIVE_GUI_CLAUSE_RE.test(rest);
  }

  // `if <condition> [,|:|—|then] <consequent>` or `如果/若 <condition> [，|：|则|就] <consequent>`
  const sepMatch =
    /^(?:if\b|如果|若)([^,，:：—–]+?)(?:[,，:：—–]\s*|\s+\bthen\b\s+|(?:则|就)\s*)([\s\S]+)$/iu.exec(
      trimmed,
    );
  if (!sepMatch) {
    // No explicit separator (e.g. "if menu opens click Export" without a comma):
    // reject whenever an imperative GUI action appears anywhere in the clause
    // unless the clause describes a failure/interception/absence fallback.
    const body = trimmed.replace(/^(?:if\b|如果|若)\s*/iu, "").trim();
    if (SLOW_PLAN_CLICK_FAILURE_CONDITION_RE.test(body)) return true;
    const unquotedBody = body.replace(/"[^"]*"|'[^']*'/g, " ");
    return (
      !SLOW_PLAN_SECOND_ACTION_IN_STEP_RE.test(unquotedBody) &&
      !SLOW_PLAN_CONDITIONAL_BODY_GUI_ACTION_RE.test(unquotedBody)
    );
  }

  const condition = sepMatch[1]!.trim();
  const consequent = sepMatch[2]!.trim();
  if (!consequent) return true;
  if (SLOW_PLAN_PROBE_ONLY_RE.test(consequent)) return true;
  // Exempt failure/interception/absence recovery branches based ONLY on the
  // condition text (never the consequent or sibling branches).
  if (SLOW_PLAN_CLICK_FAILURE_CONDITION_RE.test(condition)) {
    return true;
  }
  if (isInteractiveCheckOrConfirmClause(consequent)) return false;
  return !SLOW_PLAN_IMPERATIVE_GUI_CLAUSE_RE.test(consequent);
}

/**
 * Returns `true` when a post-action verification/terminal/conditional clause
 * stays purely observational (or recovery-only on click failure) without
 * introducing an unconditional or positive-branch second GUI action.
 */
function isPurelyPostActionClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return true;

  // Split out any embedded `if` / `otherwise` / `else` / `如果` / `否则` / `若` suffix.
  const condMatch =
    /(?:^|[\s;；—–,])((?:if|otherwise|else)\b[\s\S]*|(?:如果|否则|若)[\s\S]*)$/iu.exec(
      trimmed,
    );
  const unconditionalPart = condMatch
    ? trimmed.slice(0, condMatch.index).trim()
    : trimmed;
  const conditionalPart = condMatch ? condMatch[1]!.trim() : "";

  if (unconditionalPart) {
    if (isInteractiveCheckOrConfirmClause(unconditionalPart)) return false;
    // Strip the leading `inspect/verify/confirm/after ...` introducer so we
    // only check whether an unconditional follow-up GUI action was chained.
    const afterIntro = unconditionalPart
      .replace(SLOW_PLAN_TERMINAL_OR_VERIFY_LEAD_RE, "")
      .trim();
    if (afterIntro && SLOW_PLAN_IMPERATIVE_GUI_CLAUSE_RE.test(afterIntro)) {
      return false;
    }
    if (
      afterIntro &&
      SLOW_PLAN_PREREQ_CHAIN_RE.test(afterIntro) &&
      !SLOW_PLAN_PROBE_ONLY_RE.test(afterIntro)
    ) {
      return false;
    }
  }

  if (conditionalPart) {
    const branches = conditionalPart
      .split(/[;；]\s*|\s+(?=(?:if|otherwise|else)\b)|(?=(?:如果|否则|若))/iu)
      .map((b) => b.trim())
      .filter((b) => b.length > 0);
    for (const branch of branches) {
      if (!isPurelyPostActionConditionalBranch(branch)) return false;
    }
  }

  return true;
}

/**
 * Returns `true` when SlowGear produced a direct single-target grounding plan
 * (for example, locating a coarse coordinate on a downscaled frame without
 * running `roi_zoom`, optionally followed by post-click inspection / `done`
 * milestones) rather than a multi-step prerequisite plan. Preserves WHI-2014's
 * multi-step protection while allowing Stage-2 1:1 ROI refinement on Turn 2
 * for single-target grounding goals.
 */
export function isSingleTargetSlowGroundingPlan(
  activePlan: string | undefined,
  targetGoal: string | undefined,
): boolean {
  if (!isRoiEligibleGoal(targetGoal)) return false;
  const trimmed = activePlan?.trim() ?? "";
  if (!trimmed) return true;
  if (trimmed.length > 2_000) return false;

  const units = splitSlowPlanUnits(trimmed);
  if (units.length === 0) return true;

  let primaryActionCount = 0;

  for (const unit of units) {
    const text = unit.text;
    if (!text) continue;

    // 1. Read-only `roi_zoom` probe hints mistakenly written inside `next_plan`
    //    do not execute a prerequisite GUI mutation.
    if (
      SLOW_PLAN_PROBE_ONLY_RE.test(text) &&
      !SLOW_PLAN_IMPERATIVE_GUI_CLAUSE_RE.test(
        text.replace(SLOW_PLAN_PROBE_ONLY_RE, ""),
      )
    ) {
      continue;
    }

    // 2. Declarative preambles before Step 1 (e.g. "The target exists: ...").
    if (
      primaryActionCount === 0 &&
      !unit.hasStepMarker &&
      SLOW_PLAN_PREAMBLE_LEAD_RE.test(text) &&
      !SLOW_PLAN_PREREQ_CHAIN_RE.test(text) &&
      !SLOW_PLAN_IMPERATIVE_GUI_CLAUSE_RE.test(text)
    ) {
      continue;
    }

    // 3. Post-action terminal / verification / conditional fallback clauses
    //    (only valid after the primary click or as a pure terminal notice).
    if (
      primaryActionCount >= 1 &&
      (SLOW_PLAN_TERMINAL_OR_VERIFY_LEAD_RE.test(text) ||
        SLOW_PLAN_CONDITIONAL_LEAD_RE.test(text))
    ) {
      if (!isPurelyPostActionClause(text)) return false;
      continue;
    }

    // 4. Otherwise this unit is a primary action step: at most ONE direct
    //    click/drag step is permitted in a single-target grounding plan.
    primaryActionCount += 1;
    if (primaryActionCount > 1) return false;

    let actionHead = text;
    const verifySplit = SLOW_PLAN_VERIFY_TAIL_SPLIT_RE.exec(text);
    if (verifySplit) {
      actionHead = text.slice(0, verifySplit.index).trim();
      const verifyTail = text
        .slice(verifySplit.index + verifySplit[0].length)
        .trim();
      if (!isPurelyPostActionClause(verifyTail)) return false;
    }
    if (!actionHead) continue;
    if (SLOW_PLAN_LEADING_PREREQ_DSL_RE.test(actionHead)) return false;
    if (SLOW_PLAN_PREREQ_CHAIN_RE.test(actionHead)) return false;

    const normalizedHead = actionHead.replace(
      SLOW_PLAN_LEADING_FIND_AND_ACTION_RE,
      "",
    );
    if (SLOW_PLAN_SECOND_ACTION_IN_STEP_RE.test(normalizedHead)) return false;
  }

  return true;
}

// Only a point already proposed by Fast may use an affirmative request with
// a trailing exclusion. The full restriction remains in the crop prompt.
function guardedClickProposal(goal: string): boolean {
  if (goal.includes(" | Live user updates:") || /[\r\n?？]/u.test(goal))
    return false;
  const match =
    /(?:^|[:：]\s*)(?:please\s+)?(?:click|tap)\s+([^.,;—]+?)\s*[.,;—]\s*(?:if\s+[^,]+,\s*)?(?:do\s+not|don't|never)\s+(?:click|tap)\s+([^.,;—]+)[.]?$/iu.exec(
      goal,
    );
  if (!match || !match[1] || !match[2]) return false;
  if (NEGATIVE_CLICK_INTENT_RE.test(goal.slice(0, match.index))) return false;
  const requested = match[1].trim().toLowerCase();
  const excluded = match[2].trim().toLowerCase();
  return (
    requested !== excluded &&
    (!/^(?:it|anything|anywhere|any button)$/iu.test(excluded) ||
      /\bif\b/iu.test(match[0]))
  );
}

/**
 * Negative-only ROI eligibility guard for an already-proposed Fast pointer
 * command. Rejects read-only queries, explicit click prohibitions, and
 * multi-step workflows without requiring a positive click-verb whitelist or
 * falsely rejecting words like `before`/`after`/`if` in UI descriptions.
 */
export function isRoiEligibleGoal(rawGoal: string | undefined): boolean {
  if (!rawGoal?.trim()) return false;
  const goal = rawGoal.trim().replaceAll("’", "'");
  if (
    /[?？]/u.test(goal.replace(/"[^"]*"|'[^']*'/g, " ")) ||
    goal
      .split(/[\r\n:：]/u)
      .some((part) => READ_ONLY_QUERY_INTENT_RE.test(part)) ||
    MULTI_STEP_WORKFLOW_RE.test(
      goal.replace(/\s+/gu, " ").replace(ADVERBIAL_COMMA_CLICK_RE, "$1 "),
    ) ||
    MULTI_STEP_ARITHMETIC_OR_MSG_RE.test(goal)
  ) {
    return false;
  }
  if (NEGATIVE_CLICK_INTENT_RE.test(goal)) {
    return guardedClickProposal(goal);
  }
  return true;
}

/**
 * Global-goal refinement needs a single click request. A heading cannot
 * establish intent or discard instructions elsewhere in the user's text.
 */
export function isSingleTargetClickGoal(
  rawGoal: string | undefined,
  options?: {
    readonly allowDrag?: boolean;
    readonly hasPointProposal?: boolean;
  },
): boolean {
  if (!rawGoal?.trim()) return false;
  const goal = rawGoal.trim().replaceAll("’", "'");
  if (
    goal
      .split(/[\r\n:：]/u)
      .some((part) => READ_ONLY_QUERY_INTENT_RE.test(part)) ||
    MULTI_STEP_WORKFLOW_RE.test(
      goal.replace(/\s+/gu, " ").replace(ADVERBIAL_COMMA_CLICK_RE, "$1 "),
    )
  )
    return false;
  if (NEGATIVE_CLICK_INTENT_RE.test(goal)) {
    return options?.hasPointProposal === true && guardedClickProposal(goal);
  }
  if (
    /[?？]|\b(?:when|until|wait|whenever|after|before|while|if|unless|watch|twice|hover)\b|(?:等待|等到|如果|出现时|以后|悬停)/iu.test(
      goal.replace(SPATIAL_BEFORE_AFTER_RE, " "),
    )
  )
    return false;
  const [initial] = goal.split(" | Live user updates:", 1);
  if (!initial?.trim()) return false;
  if (SINGLE_DRAG_INTENT_RE.test(initial)) return options?.allowDrag === true;
  if (SINGLE_CLICK_INTENT_RE.test(initial)) return true;

  // A noun phrase or a goal that may require navigation can describe an
  // existing point proposal. It cannot by itself justify a recovery click.
  return (
    options?.hasPointProposal === true &&
    !/[\r\n]|\b(?:type|scroll|write|enter|input|send|delete|run|search|explain|describe|tell|inspect|show|check|read|report)\b|(?:输入|滚动|发送|删除|搜索|解释|告诉|检查|查看)/iu.test(
      initial,
    ) &&
    /(?:\b(?:button|icon|tab|menu item|checkbox|slider|switch|toolbar|link|control|option|field|dropdown|save file|zoom (?:in|out))\b|(?:按钮|图标|选项卡|复选框|开关|输入框|菜单项)|(?:^|[:：]\s*)(?:(?:please\s+)?(?:open|change)\s+\S|(?:请)?(?:帮我)?打开\S))/iu.test(
      initial,
    )
  );
}

const ROI_NOOP_RE = /^(?:noop|none|absent|not\s+visible)$/i;
const ROI_NOT_IN_CROP_RE =
  /^(?:not_in_crop|not\s+in\s+crop|out_of_crop|out\s+of\s+crop)$/i;
const ROI_MISMATCH_RE = /^mismatch(?:$|\s*[:=]\s*|\s+)(.*)$/i;
const ROI_MISMATCH_CROP_SCOPE_RE =
  /(?:(?:not\s+(?:visible|shown|present|found|included)|outside|missing|cut\s+off|beyond)\b.{0,45}\b(?:crop(?:ped)?(?:\s+(?:area|region|image|view|frame))?|zoomed\s+(?:crop|region|area))|\b(?:crop(?:ped)?(?:\s+(?:area|region|image|view|frame))?)\b.{0,30}\b(?:does\s+not\s+(?:show|contain|include)|only\s+shows|missing)\b)/i;
const ROI_POINT_FALLBACK_RE =
  /^(?:x\s*[:=]?\s*)?(\d{1,4}(?:\.\d+)?)\s*[,;\s]+\s*(?:y\s*[:=]?\s*)?(\d{1,4}(?:\.\d+)?)$/i;

/**
 * Validate the complete crop reply before the general GUI grammar can round
 * decimals or reinterpret a 0..1 pair. Supports the 3-state Stage-2 contract:
 * `click X Y` (point), `mismatch "<hard-fact reason>"`, `not_in_crop` (and
 * legacy `noop` for backward compatibility).
 */
export function parseRoiRefinementFallback(
  raw: string,
  maxX: number,
  maxY: number,
  expected?: LiveCommand,
  coordinateSpace: ResolvedCoordinateSpace = "norm1000",
):
  | { readonly kind: "point"; readonly x: number; readonly y: number }
  | { readonly kind: "mismatch"; readonly reason: string }
  | { readonly kind: "not_in_crop" }
  | { readonly kind: "noop" }
  | undefined {
  const line = raw
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim();
  if (!line || /[\r\n]/.test(line)) return undefined;
  if (ROI_NOOP_RE.test(line)) return { kind: "noop" };
  if (ROI_NOT_IN_CROP_RE.test(line)) return { kind: "not_in_crop" };
  const mismatchMatch = ROI_MISMATCH_RE.exec(line);
  if (mismatchMatch) {
    const rawReason = (mismatchMatch[1] ?? "")
      .trim()
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
      .trim();
    if (rawReason && ROI_MISMATCH_CROP_SCOPE_RE.test(rawReason)) {
      return { kind: "not_in_crop" };
    }
    return {
      kind: "mismatch",
      reason: rawReason || "target conflicts with visible control",
    };
  }

  const head = /^(click|double_click|right_click)\s+/i.exec(line);
  if (head && expected && head[1]!.toLowerCase() !== expected.verb)
    return undefined;
  const button = /\s+(left|right|middle)$/i.exec(line);
  if (button) {
    const wanted =
      expected?.verb === "right_click"
        ? "right"
        : String(expected?.args.button ?? "left");
    if (!head || button[1]!.toLowerCase() !== wanted.toLowerCase())
      return undefined;
  }
  let pair = line.slice(head?.[0].length ?? 0, button?.index).trim();
  if (
    (pair.startsWith("[") && pair.endsWith("]")) ||
    (pair.startsWith("(") && pair.endsWith(")"))
  ) {
    pair = pair.slice(1, -1).trim();
  }
  const match = ROI_POINT_FALLBACK_RE.exec(pair);
  if (!match) return undefined;
  const x = Number(match[1]);
  const y = Number(match[2]);
  // 0..1 fractions are ambiguous even in a pixel crop. Pixel dimensions
  // alone cannot distinguish a 1000px square from normalized coordinates.
  if (
    pair.includes(".") &&
    (coordinateSpace === "norm1000" || (x <= 1 && y <= 1))
  )
    return undefined;
  if (x > maxX || y > maxY) return undefined;
  return { kind: "point", x, y };
}

const ABSENT_CLAIM_RE =
  /\b(?:absent|not\s+found|not\s+visible|not\s+present|missing|does\s+not\s+exist|doesn't\s+exist|cannot\s+(?:find|see)|can't\s+(?:find|see)|couldn't\s+(?:find|see)|no\s+such|unavailable|unable\s+to\s+locate|not\s+on\s+(?:this|the)\s+screen)\b|(?:找不到|没找到|看不见|看不到|不存在|未找到|无法找到)/iu;

/**
 * Returns `true` when a Fast `done` summary or `say` reply claims the requested
 * UI target is absent / not visible on screen.
 */
export function isAbsentClaimText(text: string | undefined): boolean {
  if (!text) return false;
  return ABSENT_CLAIM_RE.test(text);
}
const NEGATIVE_CLICK_INTENT_RE =
  /\b(?:do\s+not|don't|never|avoid|without)\s+(?:(?:double|right|left)[ -])?(?:click|clicking|tap|tapping|press|pressing|interact|operate|turn|toggle|enable|disable|select|choose|open|close|check|uncheck|tick|untick|hit|drag|dismiss|focus|minimize|maximize|place|placing|position|positioning)\b|(?:不要|别|请勿|切勿|禁止|不用|无需|不准|不可|不能)(?:去|再)?(?:点击|单击|双击|右键|点一下|点按|点选|按下|按|点|操作|执行|开启|打开|启用|停用|关闭|切换|选中|勾选|拖动|拖拽)|(?:不点击|别点|勿点)/iu;
// A focused review is narrower than ROI eligibility. A named target must
// not override a workflow, a timing condition or a read-only instruction.
export function isSingleTargetReviewGoal(goal: string): boolean {
  const body = goal.trim();
  if (
    !isSingleTargetClickGoal(body) ||
    body.includes(" | Live user updates:") ||
    /[\r\n]/u.test(body)
  )
    return false;
  return /(?:^|[:：]\s*)(?:please\s+)?(?:(?:left|right|double)[ -]?)?(?:click|tap|select|choose|toggle|tick|untick|turn\s+(?:on|off)|enable|disable)\b|(?:^|[:：]\s*)(?:请)?(?:帮我)?(?:点击|单击|双击|右键|点一下|点选|勾选|选中|开启|启用|停用)/iu.test(
    body,
  );
}

/** Recheck a missing target on a heavily downscaled display in drive mode. */
export function shouldTriggerHighResQuadrantRescue(
  frame: LiveFrame | undefined,
  doneSummary?: string,
  userReply?: string,
  options?: {
    readonly mode?: string;
    readonly taskGoal?: string;
  },
): boolean {
  if (!frame || frame.secureInput === true) return false;
  if (options?.mode !== undefined && options.mode !== "drive") return false;
  if (!isSingleTargetClickGoal(options?.taskGoal)) return false;
  const srcW = Math.max(1, frame.sourceWidth ?? frame.width);
  const srcH = Math.max(1, frame.sourceHeight ?? frame.height);
  if (Math.max(srcW, srcH) < DEFAULT_4K_ROI_MIN_SOURCE_EDGE) return false;
  if (Math.max(frame.width, frame.height) < DEFAULT_ROI_MIN_FRAME_EDGE) {
    return false;
  }
  if (frame.width <= 0 || frame.height <= 0) return false;
  const profile = selectRoiZoomProfile(frame);
  if (profile.downscaleRatio < DEFAULT_4K_ROI_HIGH_DOWNSCALE_RATIO)
    return false;
  const combined = `${doneSummary ?? ""} ${userReply ?? ""}`.trim();
  if (!combined) return false;
  return ABSENT_CLAIM_RE.test(combined);
}

export interface Conditional4KRoiGateInput {
  readonly command: LiveCommand;
  readonly frame: LiveFrame | undefined;
  readonly hasHighConfidenceAxHit: boolean;
  readonly isMotionTurn: boolean;
  readonly isTaskKind: boolean;
  readonly isSpeculative: boolean;
  readonly hasQueuedGuiFollowup?: boolean;
  readonly hasPriorTaskActions?: boolean;
  readonly hasActivePlan?: boolean;
  readonly targetGoal?: string;
  readonly minSourceEdge?: number;
  readonly minDownscaleRatio?: number;
}

const ROI_POINT_CLICK_VERBS = new Set(["click", "double_click", "right_click"]);
const ROI_REFINABLE_VERBS = new Set([
  "click",
  "double_click",
  "right_click",
  "drag",
]);

export function isRoiPointClick(command: LiveCommand): boolean {
  return command.kind === "gui" && ROI_POINT_CLICK_VERBS.has(command.verb);
}

/**
 * Strictly gated ROI zoom trigger: returns `true` ONLY when ALL conditions hold:
 * (1) frame lost native resolution via downscaling (`downscaleRatio > 1.15`, e.g.
 *     1920x1080/2560x1440/4K/5K/6K -> 1280px) OR `max(sourceWidth, sourceHeight) > 2560`
 *     (so small, unscaled frames incur no additional latency),
 * (2) no high-confidence AX/UIA control hit at the coarse coordinate,
 * (3) non-motion / non-continuous drag/game turn on a single-action task step, AND
 * (4) not a multi-step sub-action (`!hasPriorTaskActions`, `!hasActivePlan`, and
 *     single-target click goal when `targetGoal` is supplied) so stateless global-goal
 *     ROI refinement never hijacks multi-step sub-clicks.
 */
export function shouldTriggerConditional4KRoiZoom(
  input: Conditional4KRoiGateInput,
): boolean {
  return conditionalRoiSkipReason(input) === undefined;
}

/** One source of truth for the execution-fact ROI gate and its diagnostic reason. */
export function conditionalRoiSkipReason(
  input: Conditional4KRoiGateInput,
): string | undefined {
  if (!input.isTaskKind || input.isSpeculative)
    return "not_task_or_speculative";
  if (input.hasQueuedGuiFollowup) return "queued_gui";
  if (input.hasPriorTaskActions) return "prior_task_actions";
  if (input.hasActivePlan) return "active_plan";
  const isDrag = input.command.verb === "drag";
  if (input.targetGoal !== undefined && !isRoiEligibleGoal(input.targetGoal)) {
    return "non_single_target_goal";
  }
  if (input.hasHighConfidenceAxHit) return "ax_hit";
  if (input.isMotionTurn) return "motion";

  const frame = input.frame;
  if (!frame || frame.secureInput === true) return "missing_or_secure_frame";
  if (
    input.command.kind !== "gui" ||
    !ROI_REFINABLE_VERBS.has(input.command.verb)
  ) {
    return "unsupported_command";
  }
  const rawX = isDrag ? input.command.args.x1 : input.command.args.x;
  const rawY = isDrag ? input.command.args.y1 : input.command.args.y;
  if (
    typeof rawX !== "number" ||
    typeof rawY !== "number" ||
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY)
  ) {
    return "invalid_point";
  }
  if (isDrag) {
    const rawX2 = input.command.args.x2;
    const rawY2 = input.command.args.y2;
    if (
      typeof rawX2 !== "number" ||
      typeof rawY2 !== "number" ||
      !Number.isFinite(rawX2) ||
      !Number.isFinite(rawY2) ||
      Math.hypot(rawX2 - rawX, rawY2 - rawY) < 4
    ) {
      return "invalid_drag";
    }
  }

  const minEdge = input.minSourceEdge ?? DEFAULT_4K_ROI_MIN_SOURCE_EDGE;
  const srcW = frame.sourceWidth ?? frame.width;
  const srcH = frame.sourceHeight ?? frame.height;
  if (Math.max(srcW, srcH) > minEdge) return undefined;
  if (
    input.minSourceEdge !== undefined &&
    input.minDownscaleRatio === undefined
  ) {
    return "source_edge";
  }
  const minRatio = input.minDownscaleRatio ?? DEFAULT_ROI_MIN_DOWNSCALE_RATIO;
  const srcMax = Math.max(srcW, srcH);
  const frameMax = Math.max(frame.width, frame.height);
  if (
    frameMax >= DEFAULT_ROI_MIN_FRAME_EDGE &&
    srcMax > DEFAULT_ROI_MIN_DOWNSCALED_SOURCE_EDGE &&
    frame.width > 0 &&
    frame.height > 0
  ) {
    const downscaleRatio = Math.max(srcW / frame.width, srcH / frame.height);
    if (downscaleRatio > minRatio) return undefined;
  }
  return "insufficient_downscale";
}

export interface Roi512Plan {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly sourcePixelRect: readonly [number, number, number, number];
  readonly coordRect: readonly [number, number, number, number];
  readonly coarseSourcePx: readonly [number, number];
}

/**
 * Computes a clamped `512x512` 1:1 native-resolution ROI crop rectangle centered
 * on the coarse coordinate `(coarseX, coarseY)` in `coordinateSpace`.
 */
export function computeRoi512Plan(input: {
  readonly frame: LiveFrame;
  readonly coarseX: number;
  readonly coarseY: number;
  readonly coordinateSpace: ResolvedCoordinateSpace;
  readonly cropSize?: number;
}): Roi512Plan {
  const srcW = Math.max(1, input.frame.sourceWidth ?? input.frame.width);
  const srcH = Math.max(1, input.frame.sourceHeight ?? input.frame.height);
  const frameW = Math.max(1, input.frame.width > 0 ? input.frame.width : srcW);
  const frameH = Math.max(
    1,
    input.frame.height > 0 ? input.frame.height : srcH,
  );
  const targetSize = Math.max(
    32,
    Math.round(input.cropSize ?? DEFAULT_4K_ROI_CROP_SIZE),
  );

  let coarseSrcX: number;
  let coarseSrcY: number;
  if (input.coordinateSpace === "norm1000") {
    coarseSrcX = (Math.max(0, Math.min(1000, input.coarseX)) / 1000) * srcW;
    coarseSrcY = (Math.max(0, Math.min(1000, input.coarseY)) / 1000) * srcH;
  } else {
    coarseSrcX = (Math.max(0, Math.min(frameW, input.coarseX)) / frameW) * srcW;
    coarseSrcY = (Math.max(0, Math.min(frameH, input.coarseY)) / frameH) * srcH;
  }

  const roiSrcW = Math.min(targetSize, srcW);
  const roiSrcH = Math.min(targetSize, srcH);
  const x0 = Math.max(
    0,
    Math.min(srcW - roiSrcW, Math.round(coarseSrcX - roiSrcW / 2)),
  );
  const y0 = Math.max(
    0,
    Math.min(srcH - roiSrcH, Math.round(coarseSrcY - roiSrcH / 2)),
  );

  const coordRect: readonly [number, number, number, number] =
    input.coordinateSpace === "norm1000"
      ? [
          +((x0 / srcW) * 1000).toFixed(3),
          +((y0 / srcH) * 1000).toFixed(3),
          +((roiSrcW / srcW) * 1000).toFixed(3),
          +((roiSrcH / srcH) * 1000).toFixed(3),
        ]
      : [
          +((x0 / srcW) * frameW).toFixed(3),
          +((y0 / srcH) * frameH).toFixed(3),
          +((roiSrcW / srcW) * frameW).toFixed(3),
          +((roiSrcH / srcH) * frameH).toFixed(3),
        ];

  return {
    sourceWidth: srcW,
    sourceHeight: srcH,
    sourcePixelRect: [x0, y0, roiSrcW, roiSrcH],
    coordRect,
    coarseSourcePx: [coarseSrcX, coarseSrcY],
  };
}

type RoiPoint = readonly [number, number];

export interface MeasuredRoiCrop {
  readonly jpeg: Uint8Array;
  readonly actualRect: RoiRect;
  readonly width: number;
  readonly height: number;
}

/** Look for a second copy of the refined glyph around the coarse proposal.
 * Both patches must be in the same measured native crop. The comparison runs
 * locally, never sends marks to the model and never proposes an action. */
export function hasRoiLookalike(
  crop: MeasuredRoiCrop,
  coarse: RoiPoint,
  refined: RoiPoint,
) {
  const {
    width,
    height,
    actualRect: [x, y, w, h],
  } = crop;
  if (!(w > 0 && h > 0)) return false;
  const project = ([u, v]: RoiPoint) =>
    [
      Math.round(((u - x) * width) / w),
      Math.round(((v - y) * height) / h),
    ] as const;
  const [ax, ay] = project(coarse);
  const [bx, by] = project(refined);
  // Use disjoint windows, including the translation search. Bound work to
  // 33x33 pixels per patch and avoid comparing patches smaller than 7x7.
  const r = Math.min(
    16,
    Math.floor(Math.max(Math.abs(ax - bx), Math.abs(ay - by)) / 4),
  );
  const inside = (cx: number, cy: number) =>
    cx >= r && cx < width - r && cy >= r && cy < height - r;
  if (!(r >= 3) || !inside(ax, ay) || !inside(bx, by)) return false;
  const img = decodeJpegSafe(crop.jpeg, false);
  if (!img || width !== img.width || height !== img.height) return false;
  const luma = (px: number, py: number) => {
    const i = 4 * (py * width + px);
    return (img.data[i]! + 2 * img.data[i + 1]! + img.data[i + 2]!) / 4;
  };
  const n = (2 * r + 1) ** 2;
  const template = new Float32Array(n);
  let sum = 0,
    index = 0;
  for (let j = -r; j <= r; j++)
    for (let i = -r; i <= r; i++) {
      const v = luma(bx + i, by + j);
      template[index++] = v;
      sum += v;
    }
  let energy = 0;
  for (let i = 0; i < n; i++) {
    const v = template[i]! - sum / n;
    template[i] = v;
    energy += v * v;
  }
  // Flat regions and JPEG noise do not establish a repeated feature.
  const noiseFloor = n * 8 ** 2;
  if (energy < noiseFloor) return false;
  for (let cy = ay - r; cy <= ay + r; cy++)
    for (let cx = ax - r; cx <= ax + r; cx++) {
      if (!inside(cx, cy)) continue;
      let total = 0,
        squares = 0,
        dot = 0,
        k = 0;
      for (let j = -r; j <= r; j++)
        for (let i = -r; i <= r; i++) {
          const value = luma(cx + i, cy + j);
          total += value;
          squares += value * value;
          dot += template[k++]! * value;
        }
      const variance = squares - (total * total) / n;
      // Positive normalized correlation explaining a majority of the variance.
      if (
        variance >= noiseFloor &&
        dot > 0 &&
        2 * dot * dot > energy * variance
      )
        return true;
    }
  return false;
}

/** Use the original frame for layout only. No new screen capture or coordinate hints. */
export function roiContextCrop(
  frame: LiveFrame,
  space: ResolvedCoordinateSpace,
  coarse: RoiPoint,
  refined: RoiPoint,
  contextSize: number,
) {
  if (frame.secureInput) return;
  const dimensions = readJpegDimensions(frame.jpeg);
  if (dimensions?.width !== frame.width || dimensions.height !== frame.height)
    return;
  const { coordRect } = computeRoi512Plan({
    frame,
    coordinateSpace: space,
    cropSize: contextSize,
    coarseX: (coarse[0] + refined[0]) / 2,
    coarseY: (coarse[1] + refined[1]) / 2,
  });
  const crop = cropJpegRegion(frame.jpeg, coordRect, space);
  if (crop) return { ...crop, actualRect: localRoiRect(crop, space, frame) };
}

/** Use the spread of each proposed pair as its uncertainty radius in source
 * pixels. Both members must be separated from the alternative by more than
 * two radii. A weak nearest-neighbor vote cannot undo a native correction. */
export function resolveRoiContext(
  coarse: RoiPoint,
  refined: RoiPoint,
  context: RoiPoint,
) {
  const distance = (a: RoiPoint, b: RoiPoint) =>
    Math.hypot(a[0] - b[0], a[1] - b[1]);
  const gap = distance(coarse, refined);
  const dc = distance(coarse, context);
  const dr = distance(refined, context);
  if (2 * dr < Math.min(dc, gap)) return "refined";
  if (2 * dc < Math.min(dr, gap)) return "coarse";
  return "inconclusive";
}

export interface RoiConsistencyResult {
  readonly accepted: boolean;
  readonly reason:
    | "accepted"
    | "stage2_refused"
    | "unexpected_action"
    | "out_of_bounds"
    | "diverged";
  readonly x: number;
  readonly y: number;
  /** Normalized Euclidean distance `||p2 - m||_2` in `[0, 1]` crop units. */
  readonly centerConsistencyNorm: number;
  /** Euclidean distance `||p2 - m||_2` in 512px native crop pixel units. */
  readonly centerConsistencyPx: number;
}

/**
 * Evaluates Stage-2 ROI refinement consistency metric `c = ||p2 - m||_2` and
 * maps valid refined coordinates back to full-screen `coordinateSpace`, safely
 * falling back to `(coarseX, coarseY)` if Stage-2 refuses or diverges wildly.
 */
export function resolveRoiConsistencyRefinement(input: {
  readonly coarseX: number;
  readonly coarseY: number;
  readonly roiRectCoord: RoiRect;
  /** Available only for crops with verified geometry. */
  readonly actualRect?: RoiRect;
  readonly roiImageWidth: number;
  readonly roiImageHeight: number;
  readonly stage2X: number | undefined;
  readonly stage2Y: number | undefined;
  readonly coordinateSpace: ResolvedCoordinateSpace;
  readonly frameWidth?: number;
  readonly frameHeight?: number;
  readonly maxDivergenceNorm?: number;
}): RoiConsistencyResult {
  const {
    coarseX,
    coarseY,
    roiRectCoord,
    roiImageWidth,
    roiImageHeight,
    stage2X,
    stage2Y,
    coordinateSpace,
  } = input;

  if (
    stage2X === undefined ||
    stage2Y === undefined ||
    !Number.isFinite(stage2X) ||
    !Number.isFinite(stage2Y)
  ) {
    return {
      accepted: false,
      reason: "stage2_refused",
      x: coarseX,
      y: coarseY,
      centerConsistencyNorm: Number.POSITIVE_INFINITY,
      centerConsistencyPx: Number.POSITIVE_INFINITY,
    };
  }

  const u2 =
    coordinateSpace === "norm1000"
      ? stage2X / 1000
      : stage2X / Math.max(1, roiImageWidth);
  const v2 =
    coordinateSpace === "norm1000"
      ? stage2Y / 1000
      : stage2Y / Math.max(1, roiImageHeight);

  if (u2 < 0 || u2 > 1 || v2 < 0 || v2 > 1) {
    return {
      accepted: false,
      reason: "out_of_bounds",
      x: coarseX,
      y: coarseY,
      centerConsistencyNorm: Number.POSITIVE_INFINITY,
      centerConsistencyPx: Number.POSITIVE_INFINITY,
    };
  }

  const [rx, ry, rw, rh] = input.actualRect ?? roiRectCoord;
  const uCoarse = Math.max(0, Math.min(1, (coarseX - rx) / Math.max(1e-6, rw)));
  const vCoarse = Math.max(0, Math.min(1, (coarseY - ry) / Math.max(1e-6, rh)));

  const cNorm = Math.hypot(u2 - uCoarse, v2 - vCoarse);
  const cPx = Math.hypot(
    (u2 - uCoarse) * Math.max(1, roiImageWidth),
    (v2 - vCoarse) * Math.max(1, roiImageHeight),
  );
  const maxDiv =
    input.maxDivergenceNorm ?? DEFAULT_4K_ROI_MAX_CENTER_DIVERGENCE;

  if (cNorm > maxDiv) {
    return {
      accepted: false,
      reason: "diverged",
      x: coarseX,
      y: coarseY,
      centerConsistencyNorm: cNorm,
      centerConsistencyPx: cPx,
    };
  }

  const maxX =
    coordinateSpace === "norm1000"
      ? 1000
      : Math.max(1, input.frameWidth ?? roiImageWidth);
  const maxY =
    coordinateSpace === "norm1000"
      ? 1000
      : Math.max(1, input.frameHeight ?? roiImageHeight);

  // Keep sub-grid precision up to the actuator. Legacy inspectors may only
  // report the requested box, so preserve their existing quantization.
  const project = (p: number, limit: number) =>
    Math.max(0, Math.min(limit, input.actualRect ? p : Math.round(p)));
  const refinedX = project(rx + u2 * rw, maxX);
  const refinedY = project(ry + v2 * rh, maxY);

  return {
    accepted: true,
    reason: "accepted",
    x: refinedX,
    y: refinedY,
    centerConsistencyNorm: cNorm,
    centerConsistencyPx: cPx,
  };
}

/**
 * Computes exact clamped ROI `[cx, cy, cw, ch]` from a `cropJpegRegion` pixel
 * result or raw bounds in `coordinateSpace`.
 */
export function clampRoiRectToBounds(input: {
  readonly rect: readonly [number, number, number, number];
  readonly coordinateSpace: ResolvedCoordinateSpace;
  readonly cropped?: Pick<
    CroppedJpegRegionResult,
    "pixelRect" | "sourceWidth" | "sourceHeight"
  >;
  readonly referenceDimensions?: {
    readonly width: number;
    readonly height: number;
  };
}): readonly [number, number, number, number] {
  const { coordinateSpace, cropped, referenceDimensions } = input;
  if (cropped && cropped.sourceWidth > 0 && cropped.sourceHeight > 0) {
    const [x0, y0, cropW, cropH] = cropped.pixelRect;
    const x1 = x0 + cropW;
    const y1 = y0 + cropH;
    if (coordinateSpace === "norm1000") {
      const cx = Math.max(
        0,
        Math.min(999, Math.round((x0 / cropped.sourceWidth) * 1000)),
      );
      const cy = Math.max(
        0,
        Math.min(999, Math.round((y0 / cropped.sourceHeight) * 1000)),
      );
      const cxEnd = Math.max(
        cx + 1,
        Math.min(1000, Math.round((x1 / cropped.sourceWidth) * 1000)),
      );
      const cyEnd = Math.max(
        cy + 1,
        Math.min(1000, Math.round((y1 / cropped.sourceHeight) * 1000)),
      );
      return [cx, cy, cxEnd - cx, cyEnd - cy];
    }
    const refW =
      referenceDimensions && referenceDimensions.width > 0
        ? referenceDimensions.width
        : cropped.sourceWidth;
    const refH =
      referenceDimensions && referenceDimensions.height > 0
        ? referenceDimensions.height
        : cropped.sourceHeight;
    const cx = Math.max(
      0,
      Math.min(refW - 1, Math.round((x0 / cropped.sourceWidth) * refW)),
    );
    const cy = Math.max(
      0,
      Math.min(refH - 1, Math.round((y0 / cropped.sourceHeight) * refH)),
    );
    const cxEnd = Math.max(
      cx + 1,
      Math.min(refW, Math.round((x1 / cropped.sourceWidth) * refW)),
    );
    const cyEnd = Math.max(
      cy + 1,
      Math.min(refH, Math.round((y1 / cropped.sourceHeight) * refH)),
    );
    return [cx, cy, cxEnd - cx, cyEnd - cy];
  }

  const [rx, ry, rw, rh] = input.rect;
  if (coordinateSpace === "norm1000") {
    const cx = Math.max(0, Math.min(999, Math.round(rx)));
    const cy = Math.max(0, Math.min(999, Math.round(ry)));
    const cxEnd = Math.max(cx + 1, Math.min(1000, Math.round(rx + rw)));
    const cyEnd = Math.max(cy + 1, Math.min(1000, Math.round(ry + rh)));
    return [cx, cy, cxEnd - cx, cyEnd - cy];
  }
  if (
    referenceDimensions &&
    referenceDimensions.width > 0 &&
    referenceDimensions.height > 0
  ) {
    const refW = referenceDimensions.width;
    const refH = referenceDimensions.height;
    const cx = Math.max(0, Math.min(refW - 1, Math.round(rx)));
    const cy = Math.max(0, Math.min(refH - 1, Math.round(ry)));
    const cxEnd = Math.max(cx + 1, Math.min(refW, Math.round(rx + rw)));
    const cyEnd = Math.max(cy + 1, Math.min(refH, Math.round(ry + rh)));
    return [cx, cy, cxEnd - cx, cyEnd - cy];
  }
  const cx = Math.max(0, Math.round(rx));
  const cy = Math.max(0, Math.round(ry));
  const cw = Math.max(1, Math.round(rw));
  const ch = Math.max(1, Math.round(rh));
  return [cx, cy, cw, ch];
}

const LANCZOS_A = 3;

interface LanczosTapTable {
  readonly maxTaps: number;
  readonly starts: Int32Array;
  readonly counts: Int32Array;
  readonly weights: Float32Array;
}

function lanczosKernel3(x: number): number {
  const ax = Math.abs(x);
  if (ax < 1e-7) return 1;
  if (ax >= LANCZOS_A) return 0;
  const pix = Math.PI * x;
  const pixOverA = pix / LANCZOS_A;
  return (Math.sin(pix) / pix) * (Math.sin(pixOverA) / pixOverA);
}

function buildLanczosTapTable(
  srcSize: number,
  dstSize: number,
): LanczosTapTable {
  const scale = srcSize / dstSize;
  const filterScale = Math.max(1, scale);
  const support = LANCZOS_A * filterScale;
  const invFilterScale = 1 / filterScale;
  const maxTaps = Math.max(2, Math.ceil(support * 2) + 2);
  const starts = new Int32Array(dstSize);
  const counts = new Int32Array(dstSize);
  const weights = new Float32Array(dstSize * maxTaps);

  for (let d = 0; d < dstSize; d += 1) {
    const center = (d + 0.5) * scale;
    const rawMin = Math.max(0, Math.floor(center - support + 0.5));
    const rawMax = Math.min(
      srcSize - 1,
      Math.min(rawMin + maxTaps - 1, Math.floor(center + support - 0.5)),
    );
    const baseOffset = d * maxTaps;

    if (rawMax < rawMin) {
      const nearest = Math.max(0, Math.min(srcSize - 1, Math.floor(center)));
      starts[d] = nearest;
      counts[d] = 1;
      weights[baseOffset] = 1;
      continue;
    }

    const count = rawMax - rawMin + 1;
    starts[d] = rawMin;
    counts[d] = count;

    let sum = 0;
    for (let k = 0; k < count; k += 1) {
      const sCenter = rawMin + k + 0.5;
      const w = lanczosKernel3((sCenter - center) * invFilterScale);
      weights[baseOffset + k] = w;
      sum += w;
    }

    if (Math.abs(sum) > 1e-8) {
      const invSum = 1 / sum;
      for (let k = 0; k < count; k += 1) {
        weights[baseOffset + k] = (weights[baseOffset + k] ?? 0) * invSum;
      }
    } else {
      counts[d] = 1;
      weights[baseOffset] = 1;
    }
  }

  return { maxTaps, starts, counts, weights };
}

function clampByte(value: number): number {
  const rounded = Math.round(value);
  return rounded < 0 ? 0 : rounded > 255 ? 255 : rounded;
}

/**
 * Separable 2-pass anti-aliased Lanczos-3 RGBA resampler (filter support dilated
 * by `max(1, src / dst)` on downscale so 1px UI icon strokes, spinbuttons, and
 * thin text glyphs never alias or drop between sample taps).
 */
function resizeRgbaLanczos3(
  src: DecodedRgbaImage,
  dstW: number,
  dstH: number,
): DecodedRgbaImage {
  if (src.width === dstW && src.height === dstH) {
    return src;
  }
  const srcW = src.width;
  const srcH = src.height;
  const srcData = src.data;

  const xTable = buildLanczosTapTable(srcW, dstW);
  const yTable = buildLanczosTapTable(srcH, dstH);

  // Pass 1: Horizontal (`srcW × srcH` Uint8 RGBA -> `dstW × srcH` Float32 RGB).
  const horiz = new Float32Array(dstW * srcH * 3);
  const xStarts = xTable.starts;
  const xCounts = xTable.counts;
  const xWeights = xTable.weights;
  const xMaxTaps = xTable.maxTaps;

  for (let y = 0; y < srcH; y += 1) {
    const srcRowOffset = y * srcW * 4;
    const horizRowOffset = y * dstW * 3;
    for (let dx = 0; dx < dstW; dx += 1) {
      const startX = xStarts[dx] ?? 0;
      const tapCount = xCounts[dx] ?? 0;
      const wBase = dx * xMaxTaps;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < tapCount; k += 1) {
        const w = xWeights[wBase + k] ?? 0;
        const sIdx = srcRowOffset + (startX + k) * 4;
        r += (srcData[sIdx] ?? 0) * w;
        g += (srcData[sIdx + 1] ?? 0) * w;
        b += (srcData[sIdx + 2] ?? 0) * w;
      }
      const hIdx = horizRowOffset + dx * 3;
      horiz[hIdx] = r;
      horiz[hIdx + 1] = g;
      horiz[hIdx + 2] = b;
    }
  }

  // Pass 2: Vertical (`dstW × srcH` Float32 RGB -> `dstW × dstH` Uint8 RGBA).
  const dstData = new Uint8Array(dstW * dstH * 4);
  const yStarts = yTable.starts;
  const yCounts = yTable.counts;
  const yWeights = yTable.weights;
  const yMaxTaps = yTable.maxTaps;
  const horizStride = dstW * 3;

  for (let dy = 0; dy < dstH; dy += 1) {
    const startY = yStarts[dy] ?? 0;
    const tapCount = yCounts[dy] ?? 0;
    const wBase = dy * yMaxTaps;
    const dstRowOffset = dy * dstW * 4;

    for (let dx = 0; dx < dstW; dx += 1) {
      const colOffset = dx * 3;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < tapCount; k += 1) {
        const w = yWeights[wBase + k] ?? 0;
        const hIdx = (startY + k) * horizStride + colOffset;
        r += (horiz[hIdx] ?? 0) * w;
        g += (horiz[hIdx + 1] ?? 0) * w;
        b += (horiz[hIdx + 2] ?? 0) * w;
      }
      const outIdx = dstRowOffset + dx * 4;
      dstData[outIdx] = clampByte(r);
      dstData[outIdx + 1] = clampByte(g);
      dstData[outIdx + 2] = clampByte(b);
      dstData[outIdx + 3] = 255;
    }
  }

  return { width: dstW, height: dstH, data: dstData };
}

/**
 * Downscales and re-encodes a JPEG so its longest edge is `<= maxEdge` at the
 * requested JPEG `quality`, returning both bytes and resulting dimensions.
 * Gracefully preserves synthetic/non-JPEG test buffers without throwing.
 */
export function downscaleJpegWithDimensions(
  jpeg: Uint8Array,
  maxEdge: number = LIVE_PARAMS.frameMaxEdge,
  quality: number = LIVE_PARAMS.frameJpegQuality,
  fallbackDims?: { readonly width: number; readonly height: number },
): DownscaledJpegResult {
  const safeMaxEdge = Math.max(1, Math.round(maxEdge));
  const decoded = decodeJpegSafe(jpeg);
  if (!decoded) {
    const rawW = Math.max(0, Math.round(fallbackDims?.width ?? 0));
    const rawH = Math.max(0, Math.round(fallbackDims?.height ?? 0));
    return { jpeg, width: rawW, height: rawH };
  }

  const longest = Math.max(decoded.width, decoded.height);
  const scale = longest > safeMaxEdge ? safeMaxEdge / longest : 1;
  const targetW = Math.max(1, Math.round(decoded.width * scale));
  const targetH = Math.max(1, Math.round(decoded.height * scale));
  const resized = resizeRgbaLanczos3(decoded, targetW, targetH);
  return {
    jpeg: encodeRgbaToJpeg(resized, quality),
    width: targetW,
    height: targetH,
  };
}

/**
 * Downscales and re-encodes a JPEG so its longest edge is `<= maxEdge` at the
 * requested JPEG `quality`.
 */
export function downscaleJpeg(
  jpeg: Uint8Array,
  maxEdge: number = LIVE_PARAMS.frameMaxEdge,
  quality: number = LIVE_PARAMS.frameJpegQuality,
): Uint8Array {
  return downscaleJpegWithDimensions(jpeg, maxEdge, quality).jpeg;
}

/**
 * Offloads JPEG decode + Lanczos-3 downscale + re-encode to the pooled
 * `worker_threads` helper when the input is a non-trivial JPEG (`>= 512` bytes),
 * falling back synchronously for tiny buffers, non-JPEG fixtures, or
 * worker-unavailable environments.
 */
export async function downscaleJpegWithDimensionsAsync(
  jpeg: Uint8Array,
  maxEdge: number = LIVE_PARAMS.frameMaxEdge,
  quality: number = LIVE_PARAMS.frameJpegQuality,
  fallbackDims?: { readonly width: number; readonly height: number },
): Promise<DownscaledJpegResult> {
  if (!isWorkerCandidateJpeg(jpeg)) {
    syncFallbackJobsCount += 1;
    return downscaleJpegWithDimensions(jpeg, maxEdge, quality, fallbackDims);
  }
  const copy = new Uint8Array(jpeg.byteLength);
  copy.set(jpeg);
  const item: DownscaleWorkerItem = {
    jpeg: copy,
    maxEdge,
    quality,
    width: Math.max(0, Math.round(fallbackDims?.width ?? 0)),
    height: Math.max(0, Math.round(fallbackDims?.height ?? 0)),
  };
  const response = await runFramesWorkerOp((id) => ({
    id,
    op: "downscaleBatch",
    items: [item],
  }));
  if (
    response &&
    "op" in response &&
    response.op === "downscaleBatch" &&
    response.results[0]
  ) {
    return response.results[0];
  }
  syncFallbackJobsCount += 1;
  return downscaleJpegWithDimensions(jpeg, maxEdge, quality, fallbackDims);
}

function setPixelRgba(
  image: DecodedRgbaImage,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const idx = (y * image.width + x) * 4;
  image.data[idx] = r;
  image.data[idx + 1] = g;
  image.data[idx + 2] = b;
  image.data[idx + 3] = 255;
}

/**
 * Draws a high-contrast bold red landing crosshair at `(x, y)` in pixel space:
 * 2px white outer halo, 3px bold `(255, 32, 32)` ring (`r=14`), 2px cross arms
 * (`r+7 = 21`), and a filled radius-3 red center dot so the marker survives
 * 4:2:0 JPEG subsampling and VLM ViT patch downsampling.
 * Returns the input buffer unchanged if the input is not a decodable JPEG.
 */
export function drawPointerCrosshair(
  jpeg: Uint8Array,
  x: number,
  y: number,
  quality: number = LIVE_PARAMS.frameJpegQuality,
): Uint8Array {
  const pixels = paintCrosshair(jpeg, x, y);
  return pixels ? encodeRgbaToJpeg(pixels, quality) : jpeg;
}

/** Local fallback when the companion did not stamp the landing point. */
export function stampPointerCapture(
  meta: MediaFrameMetaData,
  jpeg: Uint8Array,
  x: number,
  y: number,
): { meta: MediaFrameMetaData; jpeg: Uint8Array } {
  const marked: MediaFrameMetaData = { ...meta, last_pointer_marker: [x, y] };
  const pixels = paintCrosshair(jpeg, x, y);
  if (!pixels) return { meta: marked, jpeg };
  // Supply the same diff input as a companion-side render rather than decoding
  // the just-encoded image again. Never let a grid bypass dimension checks.
  const grid =
    meta.luma_grid_64x36_b64 ??
    (pixels.width === meta.width && pixels.height === meta.height
      ? Buffer.from(Uint8ClampedArray.from(buildLumaGrid(pixels))).toString(
          "base64",
        )
      : undefined);
  // A native SHM descriptor still names the original, unmarked bytes.
  const { vision_shm: _original, ...local } = marked;
  return {
    jpeg: encodeRgbaToJpeg(pixels, LIVE_PARAMS.frameJpegQuality),
    meta: grid ? { ...local, luma_grid_64x36_b64: grid } : local,
  };
}

function paintCrosshair(
  jpeg: Uint8Array,
  x: number,
  y: number,
): DecodedRgbaImage | undefined {
  const decoded = decodeJpegSafe(jpeg);
  if (!decoded) return undefined;

  const working: DecodedRgbaImage = {
    width: decoded.width,
    height: decoded.height,
    data: new Uint8Array(decoded.data),
  };

  const cx = Math.round(x);
  const cy = Math.round(y);
  const minDim = Math.min(working.width, working.height);
  const ringRadius =
    minDim >= 64 ? 14 : Math.max(4, Math.min(14, Math.floor(minDim * 0.24)));
  const armRadius =
    minDim >= 64 ? ringRadius + 7 : Math.max(6, Math.round(ringRadius * 1.45));
  const dotRadius =
    minDim >= 64 ? 3 : Math.max(2, Math.round(ringRadius * 0.2));

  const bound = armRadius + 2;
  const ringHaloInner = ringRadius - 2.0;
  const ringHaloOuter = ringRadius + 2.5;
  const ringInner = ringRadius - 1.5;
  const ringOuter = ringRadius + 1.5;

  // Pass 1: Crisp white outer halo around ring and cross arms for dark/red surfaces.
  for (let dy = -bound; dy <= bound; dy += 1) {
    for (let dx = -bound; dx <= bound; dx += 1) {
      const dist = Math.hypot(dx, dy);
      const onRingHalo = dist >= ringHaloInner && dist <= ringHaloOuter;
      const onArmHalo =
        (Math.abs(dx) <= armRadius + 1 && Math.abs(dy) <= 2) ||
        (Math.abs(dy) <= armRadius + 1 && Math.abs(dx) <= 2);
      if (onRingHalo || onArmHalo) {
        setPixelRgba(working, cx + dx, cy + dy, 255, 255, 255);
      }
    }
  }

  // Pass 2: Bold 3px red circle + 2px red cross arms + filled radius-3 center dot.
  for (let dy = -bound; dy <= bound; dy += 1) {
    for (let dx = -bound; dx <= bound; dx += 1) {
      const dist = Math.hypot(dx, dy);
      const onRedRing = dist >= ringInner && dist <= ringOuter;
      const onRedArms =
        (Math.abs(dx) <= armRadius && Math.abs(dy) <= 1) ||
        (Math.abs(dy) <= armRadius && Math.abs(dx) <= 1);
      const onCenterDot = dist <= dotRadius;
      if (onRedRing || onRedArms || onCenterDot) {
        setPixelRgba(working, cx + dx, cy + dy, 255, 32, 32);
      }
    }
  }

  return working;
}

function sampleBilinearLuma(
  image: DecodedRgbaImage,
  sx: number,
  sy: number,
): number {
  const clampedX = sx < 0 ? 0 : sx > image.width - 1 ? image.width - 1 : sx;
  const clampedY = sy < 0 ? 0 : sy > image.height - 1 ? image.height - 1 : sy;
  const x0 = Math.floor(clampedX);
  const x1 = Math.min(image.width - 1, x0 + 1);
  const y0 = Math.floor(clampedY);
  const y1 = Math.min(image.height - 1, y0 + 1);
  const wx = clampedX - x0;
  const wy = clampedY - y0;
  const invWx = 1 - wx;
  const invWy = 1 - wy;

  const w00 = invWx * invWy;
  const w10 = wx * invWy;
  const w01 = invWx * wy;
  const w11 = wx * wy;

  const data = image.data;
  const i00 = (y0 * image.width + x0) * 4;
  const i10 = (y0 * image.width + x1) * 4;
  const i01 = (y1 * image.width + x0) * 4;
  const i11 = (y1 * image.width + x1) * 4;

  const r =
    (data[i00] ?? 0) * w00 +
    (data[i10] ?? 0) * w10 +
    (data[i01] ?? 0) * w01 +
    (data[i11] ?? 0) * w11;
  const g =
    (data[i00 + 1] ?? 0) * w00 +
    (data[i10 + 1] ?? 0) * w10 +
    (data[i01 + 1] ?? 0) * w01 +
    (data[i11 + 1] ?? 0) * w11;
  const b =
    (data[i00 + 2] ?? 0) * w00 +
    (data[i10 + 2] ?? 0) * w10 +
    (data[i01 + 2] ?? 0) * w01 +
    (data[i11 + 2] ?? 0) * w11;

  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Computes a 64x36 grayscale luma grid via cell-bounded bilinear sampling so
 * row/column masks never bleed across cell boundaries.
 */
function buildLumaGrid(image: DecodedRgbaImage): Float32Array {
  const grid = new Float32Array(DIFF_GRID_CELLS);
  const srcW = image.width;
  const srcH = image.height;
  const multiTap = srcW >= DIFF_GRID_COLS * 2 && srcH >= DIFF_GRID_ROWS * 2;

  for (let row = 0; row < DIFF_GRID_ROWS; row += 1) {
    const yStart = (row * srcH) / DIFF_GRID_ROWS;
    const yEnd = Math.max(yStart, ((row + 1) * srcH) / DIFF_GRID_ROWS - 1);
    const yMid = (yStart + yEnd) * 0.5;
    const yA = yStart + (yEnd - yStart) * 0.25;
    const yB = yStart + (yEnd - yStart) * 0.75;

    for (let col = 0; col < DIFF_GRID_COLS; col += 1) {
      const xStart = (col * srcW) / DIFF_GRID_COLS;
      const xEnd = Math.max(xStart, ((col + 1) * srcW) / DIFF_GRID_COLS - 1);
      const idx = row * DIFF_GRID_COLS + col;

      if (!multiTap) {
        const xMid = (xStart + xEnd) * 0.5;
        grid[idx] = sampleBilinearLuma(image, xMid, yMid);
      } else {
        const xA = xStart + (xEnd - xStart) * 0.25;
        const xB = xStart + (xEnd - xStart) * 0.75;
        grid[idx] =
          (sampleBilinearLuma(image, xA, yA) +
            sampleBilinearLuma(image, xB, yA) +
            sampleBilinearLuma(image, xA, yB) +
            sampleBilinearLuma(image, xB, yB)) *
          0.25;
      }
    }
  }

  return grid;
}

function isStaticMaskedCell(
  row: number,
  col: number,
  nativeSelfExcluded = false,
): boolean {
  if (row === 0) return true;
  if (
    !nativeSelfExcluded &&
    row >= BOTTOM_HUD_START_ROW &&
    col >= BOTTOM_HUD_START_COL &&
    col < BOTTOM_HUD_END_COL
  ) {
    return true;
  }
  return false;
}

export function computeGridDiffRatio(
  prevGrid: Float32Array | Uint8Array,
  currGrid: Float32Array | Uint8Array,
  options?: VisualDiffOptions,
): number {
  const threshold = options?.cellDeltaThreshold ?? DIFF_CELL_DELTA_THRESHOLD;
  const persistentMask = options?.persistentMask;
  const nativeSelfExcluded = options?.nativeSelfExcluded === true;
  let changed = 0;

  for (let row = 0; row < DIFF_GRID_ROWS; row += 1) {
    for (let col = 0; col < DIFF_GRID_COLS; col += 1) {
      if (isStaticMaskedCell(row, col, nativeSelfExcluded)) continue;
      const idx = row * DIFF_GRID_COLS + col;
      if (persistentMask && persistentMask[idx] !== 0) continue;
      const delta = Math.abs((currGrid[idx] ?? 0) - (prevGrid[idx] ?? 0));
      if (delta >= threshold) {
        changed += 1;
      }
    }
  }

  return Math.min(1, changed / DIFF_DENOMINATOR);
}

function fallbackSyntheticDiffRatio(a: Uint8Array, b: Uint8Array): number {
  if (byteEquals(a, b)) return 0;
  const len = Math.max(1, Math.max(a.byteLength, b.byteLength));
  const minLen = Math.min(a.byteLength, b.byteLength);
  let diff = Math.abs(a.byteLength - b.byteLength);
  for (let i = 0; i < minLen; i += 1) {
    if (a[i] !== b[i]) diff += 1;
  }
  return Math.min(1, diff / len);
}

export function getCachedLumaGrid(
  jpeg: Uint8Array | undefined,
): Float32Array | undefined {
  if (!jpeg) return undefined;
  return lumaGridCache.get(jpeg);
}

/**
 * Computes the normalized changed-cell fraction (`0..1`) between two frames on
 * the 64x36 luma grid, optionally masking a small radius around a stamped
 * pointer crosshair so crosshair ink never triggers false visual deltas.
 */
export function computeFrameLumaDiffRatio(
  prevFrame: Pick<LiveFrame, "jpeg" | "width" | "height"> | undefined,
  currFrame: Pick<LiveFrame, "jpeg" | "width" | "height"> | undefined,
  options?: {
    readonly cellDeltaThreshold?: number;
    readonly excludePoint?: readonly [number, number];
    readonly excludePoints?: readonly (readonly [number, number] | undefined)[];
    readonly excludeRadiusCells?: number;
  },
): number | undefined {
  if (!prevFrame?.jpeg || !currFrame?.jpeg) return undefined;
  const resolveGrid = (jpeg: Uint8Array): Float32Array | undefined => {
    const cached = lumaGridCache.get(jpeg);
    if (cached) return cached;
    const decoded = decodeJpegSafe(jpeg);
    if (!decoded) return undefined;
    const built = buildLumaGrid(decoded);
    lumaGridCache.set(jpeg, built);
    return built;
  };
  const prevGrid = resolveGrid(prevFrame.jpeg);
  const currGrid = resolveGrid(currFrame.jpeg);
  if (!prevGrid || !currGrid) return undefined;

  const points: Array<readonly [number, number]> = [];
  if (options?.excludePoint) points.push(options.excludePoint);
  if (options?.excludePoints) {
    for (const p of options.excludePoints) {
      if (p) points.push(p);
    }
  }
  let persistentMask: Uint8Array | undefined;
  if (points.length > 0 && currFrame.width > 0 && currFrame.height > 0) {
    const rCells = Math.max(0, Math.round(options?.excludeRadiusCells ?? 2));
    persistentMask = new Uint8Array(DIFF_GRID_CELLS);
    for (const pt of points) {
      if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
      const centerCol = Math.floor(
        (Math.max(0, Math.min(currFrame.width - 1, pt[0])) / currFrame.width) *
          DIFF_GRID_COLS,
      );
      const centerRow = Math.floor(
        (Math.max(0, Math.min(currFrame.height - 1, pt[1])) /
          currFrame.height) *
          DIFF_GRID_ROWS,
      );
      for (
        let r = Math.max(0, centerRow - rCells);
        r <= Math.min(DIFF_GRID_ROWS - 1, centerRow + rCells);
        r += 1
      ) {
        for (
          let c = Math.max(0, centerCol - rCells);
          c <= Math.min(DIFF_GRID_COLS - 1, centerCol + rCells);
          c += 1
        ) {
          persistentMask[r * DIFF_GRID_COLS + c] = 1;
        }
      }
    }
  }

  return computeGridDiffRatio(prevGrid, currGrid, {
    ...(options?.cellDeltaThreshold !== undefined
      ? { cellDeltaThreshold: options.cellDeltaThreshold }
      : {}),
    ...(persistentMask ? { persistentMask } : {}),
    nativeSelfExcluded: true,
  });
}

export interface MotionBlobSummary {
  readonly cx: number;
  readonly cy: number;
  readonly bbox: readonly [number, number, number, number];
  readonly cells: number;
  readonly energy: number;
}

export interface MotionTransitionSummary {
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly dtMs: number;
  readonly blobs: readonly MotionBlobSummary[];
}

export interface MotionTrackedObject {
  readonly cx: number;
  readonly cy: number;
  readonly vx: number;
  readonly vy: number;
  readonly leadX: number;
  readonly leadY: number;
  readonly bbox: readonly [number, number, number, number];
}

export interface MotionKinematicsSummary {
  readonly coordinateSpace: "norm1000" | "pixels";
  readonly leadTimeMs: number;
  readonly isActiveAtLatest: boolean;
  readonly transitions: readonly MotionTransitionSummary[];
  readonly tracked: readonly MotionTrackedObject[];
}

export interface MotionKinematicsOptions {
  readonly coordinateSpace?: "norm1000" | "pixels";
  readonly leadTimeMs?: number;
  readonly cellDeltaThreshold?: number;
  readonly nativeSelfExcluded?: boolean;
  readonly maxBlobsPerTransition?: number;
  readonly maxTransitions?: number;
}

function clampCoord(val: number, maxVal: number): number {
  return Math.max(0, Math.min(maxVal, Math.round(val)));
}

function extractChangedBlobs(
  prevGrid: Float32Array,
  currGrid: Float32Array,
  scaleX: number,
  scaleY: number,
  threshold: number,
  nativeSelfExcluded: boolean,
  maxBlobs: number,
): MotionBlobSummary[] {
  const active = new Uint8Array(DIFF_GRID_CELLS);
  const deltas = new Float32Array(DIFF_GRID_CELLS);
  const signedDeltas = new Float32Array(DIFF_GRID_CELLS);
  for (let row = 0; row < DIFF_GRID_ROWS; row += 1) {
    for (let col = 0; col < DIFF_GRID_COLS; col += 1) {
      if (isStaticMaskedCell(row, col, nativeSelfExcluded)) continue;
      const idx = row * DIFF_GRID_COLS + col;
      const sd = (currGrid[idx] ?? 0) - (prevGrid[idx] ?? 0);
      const d = Math.abs(sd);
      if (d >= threshold) {
        active[idx] = 1;
        deltas[idx] = d;
        signedDeltas[idx] = sd;
      }
    }
  }

  const visited = new Uint8Array(DIFF_GRID_CELLS);
  const queue = new Int32Array(DIFF_GRID_CELLS);
  interface RawBlob {
    cx: number;
    cy: number;
    minCol: number;
    maxCol: number;
    minRow: number;
    maxRow: number;
    cells: number;
    energy: number;
    signedEnergy: number;
  }
  const rawBlobs: RawBlob[] = [];

  for (let start = 0; start < DIFF_GRID_CELLS; start += 1) {
    if (active[start] === 0 || visited[start] === 1) continue;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = start;
    visited[start] = 1;

    let cells = 0;
    let energy = 0;
    let signedEnergy = 0;
    let sumX = 0;
    let sumY = 0;
    let minCol = DIFF_GRID_COLS;
    let maxCol = 0;
    let minRow = DIFF_GRID_ROWS;
    let maxRow = 0;

    while (qHead < qTail) {
      const idx = queue[qHead++]!;
      const row = Math.floor(idx / DIFF_GRID_COLS);
      const col = idx - row * DIFF_GRID_COLS;
      const w = deltas[idx] ?? 0;
      const sw = signedDeltas[idx] ?? 0;
      cells += 1;
      energy += w;
      signedEnergy += sw;
      sumX += (col + 0.5) * w;
      sumY += (row + 0.5) * w;
      if (col < minCol) minCol = col;
      if (col > maxCol) maxCol = col;
      if (row < minRow) minRow = row;
      if (row > maxRow) maxRow = row;

      if (row > 0) {
        const up = idx - DIFF_GRID_COLS;
        if (active[up] === 1 && visited[up] === 0) {
          visited[up] = 1;
          queue[qTail++] = up;
        }
      }
      if (row + 1 < DIFF_GRID_ROWS) {
        const dn = idx + DIFF_GRID_COLS;
        if (active[dn] === 1 && visited[dn] === 0) {
          visited[dn] = 1;
          queue[qTail++] = dn;
        }
      }
      if (col > 0) {
        const lf = idx - 1;
        if (active[lf] === 1 && visited[lf] === 0) {
          visited[lf] = 1;
          queue[qTail++] = lf;
        }
      }
      if (col + 1 < DIFF_GRID_COLS) {
        const rt = idx + 1;
        if (active[rt] === 1 && visited[rt] === 0) {
          visited[rt] = 1;
          queue[qTail++] = rt;
        }
      }
    }

    // Ignore tiny cursor blinks / spinners / JPEG jitter; keep real moving objects >= 4 cells.
    if (cells < 4 || energy <= 0) continue;
    rawBlobs.push({
      cx: sumX / energy,
      cy: sumY / energy,
      minCol,
      maxCol,
      minRow,
      maxRow,
      cells,
      energy,
      signedEnergy,
    });
  }

  // Pair opposite-sign leading/trailing edge blobs belonging to the same
  // horizontally translating solid object (e.g., card/slider/sprite) so one
  // object is reported as a single midpoint centroid instead of two split edges.
  rawBlobs.sort((a, b) => b.energy - a.energy);
  const used = new Uint8Array(rawBlobs.length);
  const blobs: MotionBlobSummary[] = [];
  for (let i = 0; i < rawBlobs.length; i += 1) {
    if (used[i] === 1) continue;
    const a = rawBlobs[i]!;
    used[i] = 1;
    let bestPartner = -1;
    let bestGap = 13; // <= 12 grid cells (~240px on 1280px stage)
    const hA = a.maxRow - a.minRow + 1;
    const signA = a.signedEnergy >= 0 ? 1 : -1;
    if (Math.abs(a.signedEnergy) >= a.energy * 0.5) {
      for (let j = i + 1; j < rawBlobs.length; j += 1) {
        if (used[j] === 1) continue;
        const b = rawBlobs[j]!;
        const signB = b.signedEnergy >= 0 ? 1 : -1;
        if (signB === signA || Math.abs(b.signedEnergy) < b.energy * 0.5) {
          continue;
        }
        const hB = b.maxRow - b.minRow + 1;
        const yOverlap =
          Math.min(a.maxRow, b.maxRow) - Math.max(a.minRow, b.minRow) + 1;
        if (yOverlap < 0.6 * Math.min(hA, hB)) continue;
        const hRatio = Math.min(hA, hB) / Math.max(hA, hB);
        if (hRatio < 0.6) continue;
        const gap = Math.max(
          0,
          Math.max(a.minCol, b.minCol) - Math.min(a.maxCol, b.maxCol) - 1,
        );
        if (gap < bestGap) {
          bestGap = gap;
          bestPartner = j;
        }
      }
    }
    let merged = a;
    if (bestPartner >= 0) {
      const b = rawBlobs[bestPartner]!;
      used[bestPartner] = 1;
      const totalEnergy = a.energy + b.energy;
      merged = {
        cx: (a.cx * a.energy + b.cx * b.energy) / totalEnergy,
        cy: (a.cy * a.energy + b.cy * b.energy) / totalEnergy,
        minCol: Math.min(a.minCol, b.minCol),
        maxCol: Math.max(a.maxCol, b.maxCol),
        minRow: Math.min(a.minRow, b.minRow),
        maxRow: Math.max(a.maxRow, b.maxRow),
        cells: a.cells + b.cells,
        energy: totalEnergy,
        signedEnergy: a.signedEnergy + b.signedEnergy,
      };
    }
    blobs.push({
      cx: Math.round((merged.cx / DIFF_GRID_COLS) * scaleX),
      cy: Math.round((merged.cy / DIFF_GRID_ROWS) * scaleY),
      bbox: [
        Math.round((merged.minCol / DIFF_GRID_COLS) * scaleX),
        Math.round((merged.minRow / DIFF_GRID_ROWS) * scaleY),
        Math.round(((merged.maxCol + 1) / DIFF_GRID_COLS) * scaleX),
        Math.round(((merged.maxRow + 1) / DIFF_GRID_ROWS) * scaleY),
      ],
      cells: merged.cells,
      energy: merged.energy,
    });
  }

  blobs.sort((a, b) => b.energy - a.energy);
  return blobs.slice(0, maxBlobs);
}

/**
 * Computes zero-decode motion centroids, multi-region transition pairs, and
 * latency-compensated velocity/lead coordinates purely from cached 64x36
 * grayscale luma grids. Safely returns `undefined` if any frame lacks a
 * cached grid or is marked `secureInput`.
 */
export function computeMotionKinematics(
  frames: readonly LiveFrame[],
  options: MotionKinematicsOptions = {},
): MotionKinematicsSummary | undefined {
  if (frames.length < 2 || frames.some((f) => f.secureInput === true)) {
    return undefined;
  }

  const coordSpace = options.coordinateSpace ?? "norm1000";
  const lastFrame = frames[frames.length - 1]!;
  const safeW =
    Number.isFinite(lastFrame.width) && lastFrame.width > 0
      ? lastFrame.width
      : 1;
  const safeH =
    Number.isFinite(lastFrame.height) && lastFrame.height > 0
      ? lastFrame.height
      : 1;
  const scaleX = coordSpace === "norm1000" ? 1000 : safeW;
  const scaleY = coordSpace === "norm1000" ? 1000 : safeH;
  const maxDim = Math.max(scaleX, scaleY);
  const rawLead =
    typeof options.leadTimeMs === "number" &&
    Number.isFinite(options.leadTimeMs)
      ? options.leadTimeMs
      : 500;
  const leadTimeMs = Math.max(150, Math.min(750, Math.round(rawLead)));
  const rawThresh =
    typeof options.cellDeltaThreshold === "number" &&
    Number.isFinite(options.cellDeltaThreshold)
      ? options.cellDeltaThreshold
      : 18;
  const threshold = Math.max(10, rawThresh);
  const nativeSelfExcluded = options.nativeSelfExcluded === true;
  const rawMaxBlobs =
    typeof options.maxBlobsPerTransition === "number" &&
    Number.isFinite(options.maxBlobsPerTransition)
      ? options.maxBlobsPerTransition
      : 3;
  const maxBlobs = Math.max(1, Math.min(3, Math.floor(rawMaxBlobs)));
  const rawMaxTrans =
    typeof options.maxTransitions === "number" &&
    Number.isFinite(options.maxTransitions)
      ? options.maxTransitions
      : 3;
  const maxTransitions = Math.max(1, Math.min(4, Math.floor(rawMaxTrans)));

  const allTransitions: Array<MotionTransitionSummary & { midTs: number }> = [];
  for (let i = 1; i < frames.length; i += 1) {
    const prev = frames[i - 1]!;
    const curr = frames[i]!;
    const dtMs = curr.ts - prev.ts;
    if (!Number.isFinite(dtMs) || dtMs < 16) continue;
    const prevGrid = lumaGridCache.get(prev.jpeg);
    const currGrid = lumaGridCache.get(curr.jpeg);
    if (!prevGrid || !currGrid) continue;
    const blobs = extractChangedBlobs(
      prevGrid,
      currGrid,
      scaleX,
      scaleY,
      threshold,
      nativeSelfExcluded,
      maxBlobs,
    );
    if (blobs.length === 0) continue;
    allTransitions.push({
      fromSeq: prev.seq,
      toSeq: curr.seq,
      dtMs,
      midTs: (prev.ts + curr.ts) * 0.5,
      blobs,
    });
  }

  if (allTransitions.length === 0) return undefined;
  const transitions = allTransitions.slice(-maxTransitions);

  // Only extrapolate live velocity & lead when motion is still active on the
  // latest frame pair so settled targets never receive stale overshoot hints.
  const tracked: MotionTrackedObject[] = [];
  const latestTransition = transitions[transitions.length - 1];
  const isActiveAtLatest = latestTransition?.toSeq === lastFrame.seq;
  if (isActiveAtLatest && transitions.length >= 2) {
    const tPrev = transitions[transitions.length - 2]!;
    const tCurr = transitions[transitions.length - 1]!;
    const dtSec = (tCurr.midTs - tPrev.midTs) / 1000;
    if (tPrev.toSeq === tCurr.fromSeq && dtSec >= 0.05 && dtSec <= 3.0) {
      const matchDistLimit = 0.28 * maxDim;
      const usedPrev = new Set<number>();
      for (const cb of tCurr.blobs) {
        let bestIdx = -1;
        let bestDist = matchDistLimit;
        for (let pi = 0; pi < tPrev.blobs.length; pi += 1) {
          if (usedPrev.has(pi)) continue;
          const pb = tPrev.blobs[pi]!;
          const dist = Math.hypot(cb.cx - pb.cx, cb.cy - pb.cy);
          if (dist <= bestDist) {
            bestDist = dist;
            bestIdx = pi;
          }
        }
        if (bestIdx >= 0) {
          usedPrev.add(bestIdx);
          const pb = tPrev.blobs[bestIdx]!;
          const vx = (cb.cx - pb.cx) / dtSec;
          const vy = (cb.cy - pb.cy) / dtSec;
          const speed = Math.hypot(vx, vy);
          // Reject implausible cross-object mismatches (e.g., >35% stage width/s).
          if (speed > 0.35 * maxDim) {
            continue;
          }
          const halfDtLastSec = tCurr.dtMs / 2000;
          const currX = cb.cx + vx * halfDtLastSec;
          const currY = cb.cy + vy * halfDtLastSec;
          const leadSec = leadTimeMs / 1000;
          // Clamp lead jump to <= 16% of stage width to avoid runaway extrapolation.
          const maxLeadJump = 0.16 * maxDim;
          const leadScale =
            speed * leadSec > maxLeadJump && speed > 0
              ? maxLeadJump / (speed * leadSec)
              : 1;
          const leadX = currX + vx * leadSec * leadScale;
          const leadY = currY + vy * leadSec * leadScale;
          tracked.push({
            cx: clampCoord(currX, scaleX),
            cy: clampCoord(currY, scaleY),
            vx: Math.round(vx),
            vy: Math.round(vy),
            leadX: clampCoord(leadX, scaleX),
            leadY: clampCoord(leadY, scaleY),
            bbox: cb.bbox,
          });
        }
      }
    }
  }

  return {
    coordinateSpace: coordSpace,
    leadTimeMs,
    isActiveAtLatest,
    transitions: transitions.map(({ fromSeq, toSeq, dtMs, blobs }) => ({
      fromSeq,
      toSeq,
      dtMs,
      blobs,
    })),
    tracked,
  };
}

export function formatMotionKinematicsNote(
  summary: MotionKinematicsSummary | undefined,
): string | undefined {
  if (!summary || summary.transitions.length === 0) return undefined;
  const maxChars = 175;
  const parts: string[] = [];
  let len = 0;
  const appendPart = (text: string): boolean => {
    const sep = parts.length > 0 ? 3 : 0; // " · "
    if (len + sep + text.length > maxChars) return false;
    parts.push(text);
    len += sep + text.length;
    return true;
  };
  if (summary.tracked.length > 0) {
    const trackEntries: string[] = [];
    for (const obj of summary.tracked.slice(0, 2)) {
      const vxStr = obj.vx >= 0 ? `+${String(obj.vx)}` : String(obj.vx);
      const vyStr = obj.vy >= 0 ? `+${String(obj.vy)}` : String(obj.vy);
      const vel = obj.vy !== 0 ? `v=(${vxStr},${vyStr})/s` : `vx=${vxStr}/s`;
      trackEntries.push(
        `(${String(obj.cx)},${String(obj.cy)}) ${vel} lead@${String(summary.leadTimeMs)}ms=(${String(obj.leadX)},${String(obj.leadY)})`,
      );
    }
    if (!appendPart(`Track: ${trackEntries.join("; ")}`)) {
      appendPart(`Track: ${trackEntries[0]!}`);
    }
  }
  const transEntries = summary.transitions.slice(-3).map((tr) => {
    const blobs = tr.blobs
      .slice(0, 2)
      .map((b) => `[${String(b.cx)},${String(b.cy)}]`)
      .join("&");
    return `${String(tr.fromSeq)}->${String(tr.toSeq)}:${blobs}`;
  });
  const keptTrans: string[] = [];
  for (let i = transEntries.length - 1; i >= 0; i -= 1) {
    const candidate = [transEntries[i]!, ...keptTrans];
    const deltaPart = `Δ: ${candidate.join(" | ")}`;
    const sep = parts.length > 0 ? 3 : 0;
    if (len + sep + deltaPart.length <= maxChars) {
      keptTrans.unshift(transEntries[i]!);
    } else {
      break;
    }
  }
  if (keptTrans.length > 0) {
    appendPart(`Δ: ${keptTrans.join(" | ")}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Decodes a base64-encoded 64x36 8-bit top-down grayscale grid (`2,304` raw bytes)
 * emitted by the native companion so Node can run visual diffing with zero JPEG decode.
 */
export function parseLumaGrid64x36Base64(
  b64: string | undefined,
): Float32Array | undefined {
  if (
    typeof b64 !== "string" ||
    b64.length === 0 ||
    b64.length > MAX_LUMA_GRID_B64_CHARS ||
    !BASE64_RE.test(b64)
  ) {
    return undefined;
  }
  const raw = Buffer.from(b64, "base64");
  if (raw.byteLength !== DIFF_GRID_CELLS) {
    return undefined;
  }
  const grid = new Float32Array(DIFF_GRID_CELLS);
  for (let i = 0; i < DIFF_GRID_CELLS; i += 1) {
    grid[i] = raw[i]!;
  }
  return grid;
}

/**
 * Reads JPEG pixel dimensions directly from SOF header markers without
 * decompressing image pixels (< 5 microseconds).
 */
export function readJpegDimensions(
  jpeg: Uint8Array,
): { readonly width: number; readonly height: number } | undefined {
  if (jpeg.byteLength < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return undefined;
  }
  let offset = 2;
  while (offset + 3 < jpeg.byteLength) {
    while (offset < jpeg.byteLength && jpeg[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= jpeg.byteLength) return undefined;
    const marker = jpeg[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) {
      return undefined;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 1 >= jpeg.byteLength) return undefined;
    const segLen = (jpeg[offset]! << 8) | jpeg[offset + 1]!;
    if (segLen < 2 || offset + segLen > jpeg.byteLength) {
      return undefined;
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = (jpeg[offset + 3]! << 8) | jpeg[offset + 4]!;
      const width = (jpeg[offset + 5]! << 8) | jpeg[offset + 6]!;
      if (width > 0 && height > 0) {
        return { width, height };
      }
      return undefined;
    }
    offset += segLen;
  }
  return undefined;
}

/**
 * Computes the visual change ratio between two JPEGs on a 64x36 bilinear
 * grayscale grid, masking row 0 (top menu bar) and the bottom-center HUD
 * region (spec §8). Reuses cached companion/decoded 64x36 grids when available
 * to avoid redundant pure-JS JPEG decodes.
 */
export function computeVisualDiffRatio(
  prevJpeg: Uint8Array | undefined,
  currJpeg: Uint8Array,
  options?: VisualDiffOptions,
): number {
  if (!prevJpeg) return 1;
  if (byteEquals(prevJpeg, currJpeg)) return 0;

  let prevGrid = lumaGridCache.get(prevJpeg);
  let currGrid = lumaGridCache.get(currJpeg);

  if (!prevGrid) {
    const prevDecoded = decodeJpegSafe(prevJpeg);
    if (!prevDecoded) {
      return fallbackSyntheticDiffRatio(prevJpeg, currJpeg);
    }
    prevGrid = buildLumaGrid(prevDecoded);
    lumaGridCache.set(prevJpeg, prevGrid);
  }
  if (!currGrid) {
    const currDecoded = decodeJpegSafe(currJpeg);
    if (!currDecoded) {
      return fallbackSyntheticDiffRatio(prevJpeg, currJpeg);
    }
    currGrid = buildLumaGrid(currDecoded);
    lumaGridCache.set(currJpeg, currGrid);
  }

  return computeGridDiffRatio(prevGrid, currGrid, options);
}

export interface TargetPatchSwapResult {
  readonly swapped: boolean;
  readonly reason?: "chromatic_control_swap";
  readonly rgbDist: number;
  readonly chromaL1Delta: number;
  readonly chromaBefore: number;
  readonly chromaAfter: number;
  readonly changedRatio: number;
}

interface DominantPatchColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly chroma: number;
}

function isInsidePointerCrosshairMask(
  px: number,
  py: number,
  marker: readonly [number, number] | undefined,
  minDim: number,
): boolean {
  if (!marker) return false;
  const ringR =
    minDim >= 64 ? 14 : Math.max(4, Math.min(14, Math.floor(minDim * 0.24)));
  const armR = minDim >= 64 ? ringR + 7 : Math.max(6, Math.round(ringR * 1.45));
  const dotR = minDim >= 64 ? 3 : Math.max(2, Math.round(ringR * 0.2));
  const dx = px - marker[0];
  const dy = py - marker[1];
  const dist = Math.hypot(dx, dy);
  return (
    dist <= dotR + 2 ||
    (dist >= ringR - 3.5 && dist <= ringR + 4) ||
    (Math.abs(dx) <= armR + 2.5 && Math.abs(dy) <= 3.5) ||
    (Math.abs(dy) <= armR + 2.5 && Math.abs(dx) <= 3.5)
  );
}

function computeDominantPatchColor(
  samples: readonly (readonly [number, number, number])[],
): DominantPatchColor {
  const withChroma = samples.map(([r, g, b]) => ({
    r,
    g,
    b,
    chroma: Math.max(r, g, b) - Math.min(r, g, b),
  }));
  const sorted = [...withChroma].sort((a, b) => b.chroma - a.chroma);
  const topCount = Math.max(1, Math.ceil(sorted.length / 2));
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let sc = 0;
  for (let i = 0; i < topCount; i += 1) {
    const s = sorted[i]!;
    sr += s.r;
    sg += s.g;
    sb += s.b;
    sc += s.chroma;
  }
  return {
    r: sr / topCount,
    g: sg / topCount,
    b: sb / topCount,
    chroma: sc / topCount,
  };
}

/**
 * NOCA pre-click visual preflight: compares a local patch centered at the
 * planned click coordinate between the observed frame and the newest live frame.
 * Flags in-place chromatic control replacements (e.g. a green claim button
 * flipping into a red cancel button while the model was thinking) without
 * falsely aborting moving buttons over neutral backgrounds, subtle hovers,
 * or red pointer-landing crosshairs.
 */
export function detectTargetPatchSwap(
  observed: LiveFrame | undefined,
  latest: LiveFrame | undefined,
  targetPoint: { readonly x: number; readonly y: number },
  coordinateSpace: ResolvedCoordinateSpace = "pixels",
): TargetPatchSwapResult {
  const noSwap: TargetPatchSwapResult = {
    swapped: false,
    rgbDist: 0,
    chromaL1Delta: 0,
    chromaBefore: 0,
    chromaAfter: 0,
    changedRatio: 0,
  };
  if (
    !observed ||
    !latest ||
    latest.seq <= observed.seq ||
    observed.secureInput === true ||
    latest.secureInput === true ||
    (observed.activeDisplayId !== undefined &&
      latest.activeDisplayId !== undefined &&
      observed.activeDisplayId !== latest.activeDisplayId) ||
    !Number.isFinite(targetPoint.x) ||
    !Number.isFinite(targetPoint.y) ||
    byteEquals(observed.jpeg, latest.jpeg)
  ) {
    return noSwap;
  }

  const prevDecoded = decodeJpegSafe(observed.jpeg);
  const currDecoded = decodeJpegSafe(latest.jpeg);
  if (!prevDecoded || !currDecoded) {
    return noSwap;
  }

  const project = (
    decoded: DecodedRgbaImage,
    refW: number,
    refH: number,
  ): { x: number; y: number } => {
    if (coordinateSpace === "norm1000") {
      return {
        x: (targetPoint.x / 1000) * decoded.width,
        y: (targetPoint.y / 1000) * decoded.height,
      };
    }
    const sx = refW > 0 ? decoded.width / refW : 1;
    const sy = refH > 0 ? decoded.height / refH : 1;
    return {
      x: targetPoint.x * sx,
      y: targetPoint.y * sy,
    };
  };

  const scaleMarker = (
    marker: readonly [number, number] | undefined,
    decoded: DecodedRgbaImage,
    refW: number,
    refH: number,
  ): readonly [number, number] | undefined => {
    if (!marker) return undefined;
    const sx = refW > 0 ? decoded.width / refW : 1;
    const sy = refH > 0 ? decoded.height / refH : 1;
    return [marker[0] * sx, marker[1] * sy];
  };

  const pPrev = project(prevDecoded, observed.width, observed.height);
  const pCurr = project(currDecoded, observed.width, observed.height);
  const prevMarker = scaleMarker(
    observed.pointerMarker,
    prevDecoded,
    observed.width,
    observed.height,
  );
  const currMarker = scaleMarker(
    latest.pointerMarker,
    currDecoded,
    latest.width,
    latest.height,
  );
  const prevMinDim = Math.min(prevDecoded.width, prevDecoded.height);
  const currMinDim = Math.min(currDecoded.width, currDecoded.height);
  const halfPrev = Math.max(12, Math.round(prevMinDim * 0.025));
  const halfCurr = Math.max(12, Math.round(currMinDim * 0.025));

  const grid = 9;
  const maxPrevX = prevDecoded.width - 1;
  const maxPrevY = prevDecoded.height - 1;
  const maxCurrX = currDecoded.width - 1;
  const maxCurrY = currDecoded.height - 1;
  const beforeSamples: Array<[number, number, number]> = [];
  const afterSamples: Array<[number, number, number]> = [];
  for (let iy = 0; iy < grid; iy += 1) {
    const ny = (iy / (grid - 1)) * 2 - 1;
    const py1 = Math.min(
      maxPrevY,
      Math.max(0, Math.round(pPrev.y + ny * halfPrev)),
    );
    const py2 = Math.min(
      maxCurrY,
      Math.max(0, Math.round(pCurr.y + ny * halfCurr)),
    );
    for (let ix = 0; ix < grid; ix += 1) {
      const nx = (ix / (grid - 1)) * 2 - 1;
      const px1 = Math.min(
        maxPrevX,
        Math.max(0, Math.round(pPrev.x + nx * halfPrev)),
      );
      const px2 = Math.min(
        maxCurrX,
        Math.max(0, Math.round(pCurr.x + nx * halfCurr)),
      );
      if (
        isInsidePointerCrosshairMask(px1, py1, prevMarker, prevMinDim) ||
        isInsidePointerCrosshairMask(px2, py2, currMarker, currMinDim)
      ) {
        continue;
      }
      const idx1 = (py1 * prevDecoded.width + px1) * 4;
      const idx2 = (py2 * currDecoded.width + px2) * 4;
      beforeSamples.push([
        prevDecoded.data[idx1]!,
        prevDecoded.data[idx1 + 1]!,
        prevDecoded.data[idx1 + 2]!,
      ]);
      afterSamples.push([
        currDecoded.data[idx2]!,
        currDecoded.data[idx2 + 1]!,
        currDecoded.data[idx2 + 2]!,
      ]);
    }
  }

  if (beforeSamples.length < 16) {
    return noSwap;
  }

  let changed = 0;
  const total = beforeSamples.length;
  for (let i = 0; i < total; i += 1) {
    const a = beforeSamples[i]!;
    const b = afterSamples[i]!;
    const maxChDiff = Math.max(
      Math.abs(a[0] - b[0]),
      Math.abs(a[1] - b[1]),
      Math.abs(a[2] - b[2]),
    );
    if (maxChDiff >= 32) changed += 1;
  }
  const changedRatio = changed / total;
  const db = computeDominantPatchColor(beforeSamples);
  const da = computeDominantPatchColor(afterSamples);
  const rgbDist =
    (Math.abs(da.r - db.r) + Math.abs(da.g - db.g) + Math.abs(da.b - db.b)) / 3;
  const chromaL1Delta =
    Math.abs(da.r - da.g - (db.r - db.g)) +
    Math.abs(da.r - da.b - (db.r - db.b)) +
    Math.abs(da.g - da.b - (db.g - db.b));

  const swapped =
    db.chroma >= 35 &&
    da.chroma >= 35 &&
    rgbDist >= 40 &&
    chromaL1Delta >= 120 &&
    changedRatio >= 0.35;

  return {
    swapped,
    ...(swapped ? { reason: "chromatic_control_swap" as const } : {}),
    rgbDist,
    chromaL1Delta,
    chromaBefore: db.chroma,
    chromaAfter: da.chroma,
    changedRatio,
  };
}

function isFrameFreshAfter(frame: LiveFrame, afterTs: number): boolean {
  if (frame.captureMonotonicMs !== undefined) {
    const afterIsWallClock =
      afterTs >= WALL_CLOCK_EPOCH_THRESHOLD_MS &&
      frame.captureMonotonicMs < WALL_CLOCK_EPOCH_THRESHOLD_MS;
    if (!afterIsWallClock) {
      return frame.captureMonotonicMs > afterTs;
    }
  }
  // An epoch receive time is never evidence for a boot-relative cutoff.
  if (
    afterTs > 0 &&
    afterTs < WALL_CLOCK_EPOCH_THRESHOLD_MS &&
    frame.ts >= WALL_CLOCK_EPOCH_THRESHOLD_MS
  )
    return false;
  return frame.ts > afterTs;
}

/**
 * Captures the primary macOS display via `/usr/sbin/screencapture -x -t jpg`
 * and downscales it to `maxEdge`, returning a `LiveFrame` for fallback use
 * when the Swift companion hasn't delivered a live frame yet.
 */
export async function captureMacLocalScreenFrame(
  options: {
    readonly maxEdge?: number;
    readonly quality?: number;
    readonly seq?: number;
    readonly clock?: LiveClock;
  } = {},
): Promise<LiveFrame | undefined> {
  if (process.platform !== "darwin") return undefined;
  const tmpPath = path.join(
    os.tmpdir(),
    `skydive-fallback-${randomUUID()}.jpg`,
  );
  try {
    const ok = await new Promise<boolean>((resolve) => {
      execFile(
        "/usr/sbin/screencapture",
        ["-x", "-t", "jpg", tmpPath],
        { timeout: 3_000 },
        (err) => resolve(err === null),
      );
    });
    if (!ok) return undefined;
    const maxEdge = Math.max(
      1,
      Math.round(options.maxEdge ?? LIVE_PARAMS.frameMaxEdge),
    );
    const quality = Math.min(
      100,
      Math.max(1, Math.round(options.quality ?? LIVE_PARAMS.frameJpegQuality)),
    );
    // Prefer macOS native CoreGraphics/ImageIO downscaling (`sips`) in a child
    // process so 6MP Retina fallback captures never block Node's event loop.
    const sipsOk = await new Promise<boolean>((resolve) => {
      execFile(
        "/usr/bin/sips",
        [
          "-Z",
          String(maxEdge),
          "-s",
          "formatOptions",
          String(quality),
          tmpPath,
        ],
        { timeout: 3_000 },
        (err) => resolve(err === null),
      );
    });
    const raw = await readFile(tmpPath);
    if (raw.byteLength < 100) return undefined;
    const sipsDims = sipsOk ? readJpegDimensions(raw) : undefined;
    const scaled: DownscaledJpegResult =
      sipsDims && Math.max(sipsDims.width, sipsDims.height) <= maxEdge
        ? { jpeg: raw, width: sipsDims.width, height: sipsDims.height }
        : downscaleJpegWithDimensions(raw, maxEdge, quality);
    const ts = (options.clock ?? Date.now)();
    return {
      seq: options.seq ?? 1,
      ts,
      jpeg: scaled.jpeg,
      width: scaled.width,
      height: scaled.height,
      companionSeq: 0,
      frameGen: 0,
      sourceWidth: scaled.width,
      sourceHeight: scaled.height,
      sourceSizeEstimated: true,
      secureInput: false,
    };
  } catch {
    return undefined;
  } finally {
    await unlink(tmpPath).catch(() => undefined);
  }
}

function sourceDimensions(meta: MediaFrameMetaData) {
  const { source_width: width = 0, source_height: height = 0 } = meta;
  const known =
    Number.isSafeInteger(width) &&
    width > 0 &&
    Number.isSafeInteger(height) &&
    height > 0;
  return {
    sourceWidth: known ? width : meta.width,
    sourceHeight: known ? height : meta.height,
    sourceSizeEstimated: !known,
  };
}

export class LiveFrameStore implements LiveFrameSource {
  readonly #params: LiveParams;
  readonly #metrics?: LiveMetricsSink;
  readonly #clock: LiveClock;
  readonly #captureFrame?: () => Promise<LiveFrame | undefined>;
  readonly #fallbackCaptureFrame?: () => Promise<LiveFrame | undefined>;
  readonly #requestCompanionCapture?: () =>
    | boolean
    | void
    | Promise<boolean | void>;
  readonly #requestPreflightCapture?: () =>
    | boolean
    | void
    | Promise<boolean | void>;
  readonly #captureTimeoutMs: number;
  #preflightDisabled = false;
  readonly #persistentMotionMinMs: number;
  readonly #enablePersistentMotionFilter: boolean;
  #nativeSelfExcludedExplicit: boolean | undefined;
  #nativeSelfExcluded: boolean;

  #nextSeq = 1;
  #latestFrame: LiveFrame | undefined;
  #lastRawCompanionJpeg: Uint8Array | undefined;
  #lastLumaGrid: Float32Array | undefined;
  #lastGridTs: number | undefined;
  #zeroDecodeIngests = 0;
  #jpegDecodeIngests = 0;
  #idleMode = true;
  readonly #flipCount = new Uint16Array(DIFF_GRID_CELLS);
  readonly #flipStartTs = new Float64Array(DIFF_GRID_CELLS);
  readonly #persistentMask = new Uint8Array(DIFF_GRID_CELLS);
  readonly #waiters = new Set<FreshFrameWaiter>();
  readonly #frameVisionShm = new WeakMap<LiveFrame, VisionShmDescriptor>();

  constructor(options: LiveFrameStoreOptions = {}) {
    this.#params = resolveLiveParams(options.params);
    this.#metrics = options.metrics;
    this.#clock = options.clock ?? Date.now;
    this.#captureFrame = options.captureFrame;
    this.#fallbackCaptureFrame = options.fallbackCaptureFrame;
    this.#requestCompanionCapture = options.requestCompanionCapture;
    this.#requestPreflightCapture = options.requestPreflightCapture;
    this.#captureTimeoutMs = Math.max(
      1,
      Math.round(
        options.captureTimeoutMs ??
          Math.max(
            DEFAULT_CAPTURE_REQUEST_TIMEOUT_MS,
            this.#params.postActionFreshTimeoutMs,
          ),
      ),
    );
    this.#persistentMotionMinMs = Math.max(
      500,
      options.persistentMotionMinMs ?? DEFAULT_PERSISTENT_MOTION_MIN_MS,
    );
    this.#enablePersistentMotionFilter =
      options.enablePersistentMotionFilter ?? true;
    this.#nativeSelfExcludedExplicit = options.nativeSelfExcluded;
    this.#nativeSelfExcluded = options.nativeSelfExcluded === true;
  }

  get nativeSelfExcluded(): boolean {
    return this.#nativeSelfExcluded;
  }

  setNativeSelfExcluded(excluded: boolean): void {
    this.#nativeSelfExcludedExplicit = excluded;
    this.#nativeSelfExcluded = Boolean(excluded);
  }

  latest(): LiveFrame | undefined {
    return this.#latestFrame;
  }

  /** Returns the latest frame only when `secureInput` is not active (spec §8). */
  latestAttachable(): LiveFrame | undefined {
    return this.#latestFrame?.secureInput ? undefined : this.#latestFrame;
  }

  /** Returns the valid `vision_shm` descriptor associated with `frame` if un-downscaled and non-secure. */
  getVisionShm(frame: LiveFrame | undefined): VisionShmDescriptor | undefined {
    if (!frame || frame.secureInput === true) return undefined;
    return this.#frameVisionShm.get(frame);
  }

  /** Returns the `vision_shm` descriptor for the latest attachable frame, if available. */
  latestVisionShm(): VisionShmDescriptor | undefined {
    return this.getVisionShm(this.latestAttachable());
  }

  /** Toggle idle mode so persistent-motion masking applies only while idle (§15). */
  setIdleMode(idle: boolean): void {
    const next = Boolean(idle);
    if (this.#idleMode === next) return;
    this.#idleMode = next;
    if (!next) {
      this.resetPersistentMotionFilter();
    }
  }

  resetPersistentMotionFilter(): void {
    this.#flipCount.fill(0);
    this.#flipStartTs.fill(0);
    this.#persistentMask.fill(0);
  }

  get persistentMaskedCellCount(): number {
    let count = 0;
    for (let i = 0; i < DIFF_GRID_CELLS; i += 1) {
      if (this.#persistentMask[i] !== 0) count += 1;
    }
    return count;
  }

  /** Number of companion frames ingested via the native 64x36 luma-grid zero-decode fast path. */
  get zeroDecodeIngests(): number {
    return this.#zeroDecodeIngests;
  }

  /** Number of companion frames that fell back to pure-JS JPEG decoding. */
  get jpegDecodeIngests(): number {
    return this.#jpegDecodeIngests;
  }

  reset(): void {
    this.#latestFrame = undefined;
    this.#lastRawCompanionJpeg = undefined;
    this.#lastLumaGrid = undefined;
    this.#lastGridTs = undefined;
    this.resetPersistentMotionFilter();
    for (const waiter of [...this.#waiters]) {
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.resolve({ frame: undefined, fresh: false });
    }
  }

  waitFresh(
    afterTs: number,
    timeoutMs: number = this.#params.postActionFreshTimeoutMs,
    signal?: AbortSignal,
    accept?: (frame: LiveFrame) => boolean,
  ): Promise<LiveFreshFrameResult> {
    return this.#waitObservation(afterTs, timeoutMs, signal, undefined, accept);
  }

  /** A newer capture can contain identical bytes. Only wait for different
   * content when specifically requested, never to prove an action succeeded. */
  waitChangedAfter(
    frame: LiveFrame,
    afterTs: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<LiveFreshFrameResult> {
    return this.#waitObservation(afterTs, timeoutMs, signal, frame.seq);
  }

  #waitObservation(
    afterTs: number,
    timeoutMs: number,
    signal?: AbortSignal,
    changedFromSeq?: number,
    accept?: (frame: LiveFrame) => boolean,
  ): Promise<LiveFreshFrameResult> {
    if (signal?.aborted) return Promise.resolve({ fresh: false });
    const current = this.#latestFrame;
    if (
      current &&
      current.seq !== changedFromSeq &&
      (accept?.(current) ?? isFrameFreshAfter(current, afterTs))
    ) {
      return Promise.resolve({ frame: current, fresh: true });
    }
    return new Promise<LiveFreshFrameResult>((resolve) => {
      const cancel = () => {
        this.#waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve({ fresh: false });
      };
      const waiter: FreshFrameWaiter = {
        afterTs,
        changedFromSeq,
        accept,
        resolve: (result) => {
          signal?.removeEventListener("abort", cancel);
          resolve(result);
        },
        timer: setTimeout(
          () => {
            this.#waiters.delete(waiter);
            waiter.resolve({ frame: this.#latestFrame, fresh: false });
          },
          Math.max(1, Math.round(timeoutMs)),
        ),
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.#waiters.add(waiter);
    });
  }

  /** Alias matching the spec §8 prose spelling (`waitFreshFrame`). */
  waitFreshFrame(
    afterTs: number,
    timeoutMs: number = this.#params.postActionFreshTimeoutMs,
  ): Promise<LiveFreshFrameResult> {
    return this.waitFresh(afterTs, timeoutMs);
  }

  async capture(): Promise<LiveFrame | undefined> {
    if (this.#captureFrame) {
      return this.#captureFrame();
    }
    if (this.#requestCompanionCapture) {
      const { promise, cancel } = this.#waitNextArrival(this.#captureTimeoutMs);
      const requested = await this.#requestCompanionCapture();
      if (requested === false) {
        cancel();
        if (this.#latestFrame) return this.#latestFrame;
      } else {
        const fresh = await promise;
        const resolved = fresh.frame ?? this.#latestFrame;
        if (resolved) return resolved;
      }
    }
    if (this.#latestFrame) {
      return this.#latestFrame;
    }
    if (this.#fallbackCaptureFrame) {
      const local = await this.#fallbackCaptureFrame().catch(() => undefined);
      if (local) {
        this.#latestFrame = local;
        this.#notifyFreshWaiters(local);
        return local;
      }
    }
    return this.#latestFrame;
  }

  resetPreflightProbe(): void {
    this.#preflightDisabled = false;
  }

  async captureForPreflight(options: {
    readonly signal: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<LiveFrame | undefined> {
    if (options.signal.aborted || this.#preflightDisabled) {
      return this.#latestFrame;
    }
    const requester =
      this.#requestPreflightCapture ?? this.#requestCompanionCapture;
    if (!requester) {
      return this.#latestFrame;
    }
    const timeoutMs = Math.max(
      1,
      Math.min(200, Math.round(options.timeoutMs ?? 120)),
    );
    const { promise, cancel } = this.#waitNextArrival(timeoutMs);
    let resolveAbort!: (res: LiveFreshFrameResult) => void;
    const abortPromise = new Promise<LiveFreshFrameResult>((resolve) => {
      resolveAbort = resolve;
    });
    const onAbort = (): void => {
      cancel();
      resolveAbort({ frame: this.#latestFrame, fresh: false });
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const requested = await requester();
      if (requested === false || options.signal.aborted) {
        cancel();
        return this.#latestFrame;
      }
      const result = await Promise.race([promise, abortPromise]);
      if (!result.fresh && !options.signal.aborted) {
        this.#preflightDisabled = true;
      }
      return result.frame ?? this.#latestFrame;
    } finally {
      cancel();
      options.signal.removeEventListener("abort", onAbort);
    }
  }

  #waitNextArrival(timeoutMs: number): {
    readonly promise: Promise<LiveFreshFrameResult>;
    readonly cancel: () => void;
  } {
    const boundedTimeout = Math.max(1, Math.round(timeoutMs));
    let activeWaiter: FreshFrameWaiter | undefined;
    const promise = new Promise<LiveFreshFrameResult>((resolve) => {
      const waiter: FreshFrameWaiter = {
        afterTs: this.#clock(),
        wakeOnAnyArrival: true,
        resolve,
        timer: setTimeout(() => {
          this.#waiters.delete(waiter);
          resolve({ frame: this.#latestFrame, fresh: false });
        }, boundedTimeout),
      };
      activeWaiter = waiter;
      this.#waiters.add(waiter);
    });
    return {
      promise,
      cancel: () => {
        if (activeWaiter && this.#waiters.delete(activeWaiter)) {
          clearTimeout(activeWaiter.timer);
          activeWaiter.resolve({ frame: this.#latestFrame, fresh: false });
        }
      },
    };
  }

  ingestCompanionFrame(
    meta: MediaFrameMetaData,
    jpeg: Uint8Array,
    options?: { readonly nativeSelfExcluded?: boolean },
  ): LiveIngestFrameResult {
    const ingestStartedAt = performance.now();
    const ts = this.#clock();
    const effectiveSelfExcluded =
      options?.nativeSelfExcluded ??
      this.#nativeSelfExcludedExplicit ??
      (typeof meta.exclusion_epoch === "number" && meta.exclusion_epoch > 0);
    this.#nativeSelfExcluded = effectiveSelfExcluded;
    const prevFrame = this.#latestFrame;
    const pointerMarker: [number, number] | undefined = meta.last_pointer_marker
      ? [meta.last_pointer_marker[0], meta.last_pointer_marker[1]]
      : undefined;
    const secureInput = meta.secure_input === true;

    // Fast path: raw input bytes identical to previous companion frame.
    if (
      prevFrame &&
      this.#lastRawCompanionJpeg &&
      byteEquals(this.#lastRawCompanionJpeg, jpeg)
    ) {
      const refreshed = this.#refreshDeduplicatedFrame(
        prevFrame,
        meta,
        ts,
        pointerMarker,
        secureInput,
      );
      if (
        !secureInput &&
        byteEquals(prevFrame.jpeg, jpeg) &&
        isValidVisionShmDescriptor(meta.vision_shm)
      ) {
        this.#frameVisionShm.set(refreshed, meta.vision_shm);
      } else if (!secureInput) {
        const prevShm = this.#frameVisionShm.get(prevFrame);
        if (prevShm && byteEquals(prevFrame.jpeg, jpeg)) {
          this.#frameVisionShm.set(refreshed, prevShm);
        }
      }
      this.#latestFrame = refreshed;
      this.#notifyFreshWaiters(refreshed);
      return {
        frame: refreshed,
        deduplicated: true,
        diffRatio: 0,
        prevFrame,
      };
    }

    let scaledJpeg: Uint8Array;
    let scaledWidth: number;
    let scaledHeight: number;
    let currGrid: Float32Array | undefined;

    const precomputedGrid = parseLumaGrid64x36Base64(meta.luma_grid_64x36_b64);
    const metaTileCount =
      meta.width > 0 && meta.height > 0
        ? Math.ceil(meta.width / 32) * Math.ceil(meta.height / 32)
        : Number.POSITIVE_INFINITY;
    const metaFitsMaxEdge =
      meta.width > 0 &&
      meta.height > 0 &&
      (Math.max(meta.width, meta.height) <= this.#params.frameMaxEdge ||
        (this.#params.frameMaxEdge >= 1280 &&
          metaTileCount <= 1280 &&
          Math.max(meta.width, meta.height) <= 2048));

    if (precomputedGrid && metaFitsMaxEdge) {
      // Zero-decode hot path: native companion already scaled the frame to
      // its tile budget (e.g. 1280x800 on 16:10, 1344x768 on 16:9, 1536x672
      // on 21:9) and supplied its CoreGraphics 64x36 grayscale grid.
      scaledJpeg = jpeg;
      scaledWidth = Math.round(meta.width);
      scaledHeight = Math.round(meta.height);
      currGrid = precomputedGrid;
      this.#zeroDecodeIngests += 1;
    } else {
      const decoded = decodeJpegSafe(jpeg, !meta.secure_input);
      if (decoded) {
        this.#jpegDecodeIngests += 1;
        const longest = Math.max(decoded.width, decoded.height);
        if (longest > this.#params.frameMaxEdge) {
          const scale = this.#params.frameMaxEdge / longest;
          scaledWidth = Math.max(1, Math.round(decoded.width * scale));
          scaledHeight = Math.max(1, Math.round(decoded.height * scale));
          const resized = resizeRgbaLanczos3(
            decoded,
            scaledWidth,
            scaledHeight,
          );
          scaledJpeg = encodeRgbaToJpeg(resized, this.#params.frameJpegQuality);
          currGrid = buildLumaGrid(resized);
        } else {
          scaledWidth = decoded.width;
          scaledHeight = decoded.height;
          scaledJpeg = jpeg;
          currGrid = precomputedGrid ?? buildLumaGrid(decoded);
        }
      } else {
        scaledJpeg = jpeg;
        scaledWidth = Math.max(0, Math.round(meta.width));
        scaledHeight = Math.max(0, Math.round(meta.height));
        currGrid = precomputedGrid;
      }
    }

    if (currGrid) {
      lumaGridCache.set(scaledJpeg, currGrid);
    }

    this.#lastRawCompanionJpeg = secureInput ? undefined : jpeg;

    // Scaled output bytes identical to previous stored frame -> deduplicate.
    if (prevFrame && byteEquals(prevFrame.jpeg, scaledJpeg)) {
      const refreshed = this.#refreshDeduplicatedFrame(
        prevFrame,
        meta,
        ts,
        pointerMarker,
        secureInput,
      );
      if (
        !secureInput &&
        scaledJpeg === jpeg &&
        isValidVisionShmDescriptor(meta.vision_shm)
      ) {
        this.#frameVisionShm.set(refreshed, meta.vision_shm);
      }
      this.#latestFrame = refreshed;
      this.#notifyFreshWaiters(refreshed);
      return {
        frame: refreshed,
        deduplicated: true,
        diffRatio: 0,
        prevFrame,
      };
    }

    //Scale pointerMarker if the companion JPEG was downscaled relative to meta.width/height.
    const scaledPointerMarker: [number, number] | undefined = pointerMarker
      ? [
          Math.round(
            pointerMarker[0] *
              (meta.width > 0 && scaledWidth > 0
                ? scaledWidth / meta.width
                : 1),
          ),
          Math.round(
            pointerMarker[1] *
              (meta.height > 0 && scaledHeight > 0
                ? scaledHeight / meta.height
                : 1),
          ),
        ]
      : undefined;

    const displaySwitched =
      prevFrame !== undefined &&
      (prevFrame.frameGen !== meta.frame_gen ||
        (prevFrame.activeDisplayId !== undefined &&
          prevFrame.activeDisplayId !== meta.display_id));
    if (
      displaySwitched ||
      (prevFrame?.frontmostApp &&
        meta.frontmost_app &&
        prevFrame.frontmostApp !== meta.frontmost_app)
    ) {
      this.resetPersistentMotionFilter();
    }

    let diffRatio: number;
    if (!prevFrame) {
      diffRatio = 1;
    } else if (currGrid && this.#lastLumaGrid) {
      const frameTs = meta.capture_monotonic_ms ?? ts;
      if (this.#enablePersistentMotionFilter && this.#idleMode) {
        this.#updatePersistentMotion(
          this.#lastLumaGrid,
          currGrid,
          this.#lastGridTs ?? frameTs,
          frameTs,
          effectiveSelfExcluded,
        );
      }
      diffRatio = computeGridDiffRatio(this.#lastLumaGrid, currGrid, {
        ...(this.#enablePersistentMotionFilter && this.#idleMode
          ? { persistentMask: this.#persistentMask }
          : {}),
        nativeSelfExcluded: effectiveSelfExcluded,
      });
    } else {
      diffRatio = computeVisualDiffRatio(prevFrame.jpeg, scaledJpeg, {
        nativeSelfExcluded: effectiveSelfExcluded,
      });
    }

    if (currGrid) {
      this.#lastLumaGrid = currGrid;
      this.#lastGridTs = meta.capture_monotonic_ms ?? ts;
    }

    const seq = this.#nextSeq;
    this.#nextSeq += 1;

    const frame: LiveFrame = {
      seq,
      ts,
      jpeg: scaledJpeg,
      width: scaledWidth,
      height: scaledHeight,
      companionSeq: meta.seq,
      frameGen: meta.frame_gen,
      ...sourceDimensions(meta),
      activeDisplayId: meta.display_id,
      activeDisplayRect: meta.active_display_rect,
      ...(meta.displays.length > 0 ? { displays: meta.displays } : {}),
      ...(meta.other_display_windows && meta.other_display_windows.length > 0
        ? { otherDisplayWindows: meta.other_display_windows }
        : {}),
      ...(meta.capture_monotonic_ms !== undefined
        ? { captureMonotonicMs: meta.capture_monotonic_ms }
        : {}),
      ...(scaledPointerMarker ? { pointerMarker: scaledPointerMarker } : {}),
      secureInput,
      ...(meta.frontmost_app !== undefined
        ? { frontmostApp: meta.frontmost_app }
        : {}),
    };

    if (
      !secureInput &&
      scaledJpeg === jpeg &&
      isValidVisionShmDescriptor(meta.vision_shm)
    ) {
      this.#frameVisionShm.set(frame, meta.vision_shm);
    }

    this.#latestFrame = frame;
    this.#metrics?.increment("framesIngested");
    this.#metrics?.recordCaptureResize?.(
      Math.max(0, performance.now() - ingestStartedAt),
    );
    this.#notifyFreshWaiters(frame);

    return {
      frame,
      deduplicated: false,
      diffRatio,
      ...(prevFrame ? { prevFrame } : {}),
    };
  }

  diffRatio(
    prevJpeg: Uint8Array | undefined,
    currJpeg: Uint8Array,
    options?: VisualDiffOptions,
  ): number {
    if (options) {
      return computeVisualDiffRatio(prevJpeg, currJpeg, {
        ...(options.nativeSelfExcluded === undefined && this.#nativeSelfExcluded
          ? { nativeSelfExcluded: true }
          : {}),
        ...options,
      });
    }
    if (this.#enablePersistentMotionFilter && this.#idleMode) {
      return computeVisualDiffRatio(prevJpeg, currJpeg, {
        persistentMask: this.#persistentMask,
        nativeSelfExcluded: this.#nativeSelfExcluded,
      });
    }
    return computeVisualDiffRatio(prevJpeg, currJpeg, {
      nativeSelfExcluded: this.#nativeSelfExcluded,
    });
  }

  /**
   * Crops a 1:1 high-resolution region from the latest un-downscaled raw
   * companion JPEG (falling back to `fallbackFrame.jpeg` or `this.#latestFrame.jpeg`).
   */
  cropLatestHighResRegion(
    rect: readonly [number, number, number, number],
    space: "pixels" | "norm1000",
    fallbackFrame?: LiveFrame,
  ): CroppedJpegRegionResult | undefined {
    const refFrame = fallbackFrame ?? this.#latestFrame;
    if (
      refFrame?.secureInput === true ||
      this.#latestFrame?.secureInput === true
    ) {
      return undefined;
    }
    const rawMatchesRef =
      this.#lastRawCompanionJpeg !== undefined &&
      (!fallbackFrame ||
        this.#latestFrame === undefined ||
        fallbackFrame.seq === this.#latestFrame.seq);
    const sourceJpeg = rawMatchesRef
      ? this.#lastRawCompanionJpeg
      : refFrame?.jpeg;
    if (!sourceJpeg) return undefined;
    return cropJpegRegion(sourceJpeg, rect, space, {
      quality: 90,
      maxEdge: 2048,
      ...(refFrame && refFrame.width > 0 && refFrame.height > 0
        ? {
            referenceDimensions: {
              width: refFrame.width,
              height: refFrame.height,
            },
          }
        : {}),
    });
  }

  sampleMotion(
    frames: readonly LiveFrame[],
    maxFrames: number = this.#params.motionSampleMaxFrames,
  ): LiveFrame[] {
    const attachable = frames.filter((f) => !f.secureInput);
    if (attachable.length === 0) return [];

    const cap = Math.min(
      HARD_CAP_SETTLED_MOTION_KEYFRAMES,
      Math.max(1, Math.floor(maxFrames)),
    );
    const picked = selectSettledMotionKeyframes(
      attachable,
      (prev, curr) =>
        computeVisualDiffRatio(prev.jpeg, curr.jpeg, {
          nativeSelfExcluded: this.#nativeSelfExcluded,
        }),
      { maxFrames: cap },
    );

    const result: LiveFrame[] = picked.map((frame, index) => {
      if (index === picked.length - 1) {
        return frame;
      }
      const prevGrid = lumaGridCache.get(frame.jpeg);
      const scaled = downscaleJpegWithDimensions(
        frame.jpeg,
        this.#params.motionFrameMaxEdge,
        this.#params.motionFrameJpegQuality,
        { width: frame.width, height: frame.height },
      );
      if (prevGrid) {
        lumaGridCache.set(scaled.jpeg, prevGrid);
      }
      return {
        ...frame,
        jpeg: scaled.jpeg,
        width: scaled.width,
        height: scaled.height,
      };
    });

    if (result.length >= 2) {
      this.#metrics?.increment("motionSamplesRecorded", result.length);
    }
    return result;
  }

  /**
   * Async motion sampler that offloads uncached luma-grid extraction and
   * intermediate Lanczos-3 JPEG downscaling to the pooled `worker_threads`
   * worker (`frames-worker.ts`), keeping Node's event loop unblocked for 50 Hz
   * audio/SSE while falling back synchronously for tiny/synthetic fixtures.
   */
  async sampleMotionAsync(
    frames: readonly LiveFrame[],
    maxFrames: number = this.#params.motionSampleMaxFrames,
  ): Promise<LiveFrame[]> {
    const attachable = frames.filter((f) => !f.secureInput);
    if (attachable.length === 0) return [];
    if (attachable.length === 1) return [...attachable];

    // Pre-populate missing luma grids via worker thread for candidate JPEGs so
    // `selectSettledMotionKeyframes` runs purely from cached 64x36 grids.
    const uncachedIndices: number[] = [];
    const uncachedJpegs: Uint8Array[] = [];
    for (let i = 0; i < attachable.length; i += 1) {
      const frame = attachable[i]!;
      if (!lumaGridCache.has(frame.jpeg) && isWorkerCandidateJpeg(frame.jpeg)) {
        const copy = new Uint8Array(frame.jpeg.byteLength);
        copy.set(frame.jpeg);
        uncachedIndices.push(i);
        uncachedJpegs.push(copy);
      }
    }
    if (uncachedJpegs.length > 0) {
      const gridRes = await runFramesWorkerOp((id) => ({
        id,
        op: "lumaGridBatch",
        items: uncachedJpegs,
      }));
      if (gridRes && "op" in gridRes && gridRes.op === "lumaGridBatch") {
        for (let j = 0; j < uncachedIndices.length; j += 1) {
          const grid = gridRes.results[j];
          const frame = attachable[uncachedIndices[j]!]!;
          if (grid) {
            lumaGridCache.set(frame.jpeg, grid);
          }
        }
      }
    }

    const cap = Math.min(
      HARD_CAP_SETTLED_MOTION_KEYFRAMES,
      Math.max(1, Math.floor(maxFrames)),
    );
    const picked = selectSettledMotionKeyframes(
      attachable,
      (prev, curr) =>
        computeVisualDiffRatio(prev.jpeg, curr.jpeg, {
          nativeSelfExcluded: this.#nativeSelfExcluded,
        }),
      { maxFrames: cap },
    );

    if (picked.length <= 1) {
      return [...picked];
    }

    const intermediatesCount = picked.length - 1;
    const result: LiveFrame[] = new Array<LiveFrame>(picked.length);
    result[intermediatesCount] = picked[intermediatesCount]!;

    const workerIndices: number[] = [];
    const workerItems: DownscaleWorkerItem[] = [];

    for (let i = 0; i < intermediatesCount; i += 1) {
      const frame = picked[i]!;
      if (isWorkerCandidateJpeg(frame.jpeg)) {
        const copy = new Uint8Array(frame.jpeg.byteLength);
        copy.set(frame.jpeg);
        workerIndices.push(i);
        workerItems.push({
          jpeg: copy,
          maxEdge: this.#params.motionFrameMaxEdge,
          quality: this.#params.motionFrameJpegQuality,
          width: frame.width,
          height: frame.height,
        });
      } else {
        syncFallbackJobsCount += 1;
        const prevGrid = lumaGridCache.get(frame.jpeg);
        const scaled = downscaleJpegWithDimensions(
          frame.jpeg,
          this.#params.motionFrameMaxEdge,
          this.#params.motionFrameJpegQuality,
          { width: frame.width, height: frame.height },
        );
        if (prevGrid) {
          lumaGridCache.set(scaled.jpeg, prevGrid);
        }
        result[i] = {
          ...frame,
          jpeg: scaled.jpeg,
          width: scaled.width,
          height: scaled.height,
        };
      }
    }

    if (workerItems.length > 0) {
      const workerRes = await runFramesWorkerOp((id) => ({
        id,
        op: "downscaleBatch",
        items: workerItems,
      }));
      for (let j = 0; j < workerIndices.length; j += 1) {
        const idx = workerIndices[j]!;
        const frame = picked[idx]!;
        const scaled: DownscaleWorkerResult | undefined =
          workerRes && "op" in workerRes && workerRes.op === "downscaleBatch"
            ? workerRes.results[j]
            : undefined;
        if (scaled) {
          const prevGrid = lumaGridCache.get(frame.jpeg);
          if (prevGrid) {
            lumaGridCache.set(scaled.jpeg, prevGrid);
          }
          result[idx] = {
            ...frame,
            jpeg: scaled.jpeg,
            width: scaled.width,
            height: scaled.height,
          };
        } else {
          syncFallbackJobsCount += 1;
          const prevGrid = lumaGridCache.get(frame.jpeg);
          const fallback = downscaleJpegWithDimensions(
            frame.jpeg,
            this.#params.motionFrameMaxEdge,
            this.#params.motionFrameJpegQuality,
            { width: frame.width, height: frame.height },
          );
          if (prevGrid) {
            lumaGridCache.set(fallback.jpeg, prevGrid);
          }
          result[idx] = {
            ...frame,
            jpeg: fallback.jpeg,
            width: fallback.width,
            height: fallback.height,
          };
        }
      }
    }

    if (result.length >= 2) {
      this.#metrics?.increment("motionSamplesRecorded", result.length);
    }
    return result;
  }

  #refreshDeduplicatedFrame(
    prevFrame: LiveFrame,
    meta: MediaFrameMetaData,
    ts: number,
    pointerMarker: [number, number] | undefined,
    secureInput: boolean,
  ): LiveFrame {
    const scaledPointerMarker: [number, number] | undefined = pointerMarker
      ? [
          Math.round(
            pointerMarker[0] *
              (meta.width > 0 && prevFrame.width > 0
                ? prevFrame.width / meta.width
                : 1),
          ),
          Math.round(
            pointerMarker[1] *
              (meta.height > 0 && prevFrame.height > 0
                ? prevFrame.height / meta.height
                : 1),
          ),
        ]
      : undefined;

    return {
      ...prevFrame,
      ts,
      companionSeq: meta.seq,
      frameGen: meta.frame_gen,
      ...sourceDimensions(meta),
      activeDisplayId: meta.display_id,
      activeDisplayRect: meta.active_display_rect,
      displays: meta.displays.length > 0 ? meta.displays : undefined,
      otherDisplayWindows:
        meta.other_display_windows && meta.other_display_windows.length > 0
          ? meta.other_display_windows
          : undefined,
      // Only pixels are shared. Never borrow observation metadata from a previous capture.
      captureMonotonicMs: meta.capture_monotonic_ms,
      pointerMarker: scaledPointerMarker,
      secureInput,
      ...(meta.frontmost_app !== undefined
        ? { frontmostApp: meta.frontmost_app }
        : {}),
    };
  }

  #notifyFreshWaiters(frame: LiveFrame): void {
    if (this.#waiters.size === 0) return;
    for (const waiter of [...this.#waiters]) {
      if (
        waiter.wakeOnAnyArrival === true ||
        (frame.seq !== waiter.changedFromSeq &&
          (waiter.accept?.(frame) ?? isFrameFreshAfter(frame, waiter.afterTs)))
      ) {
        clearTimeout(waiter.timer);
        this.#waiters.delete(waiter);
        waiter.resolve({ frame, fresh: true });
      }
    }
  }

  #updatePersistentMotion(
    prevGrid: Float32Array,
    currGrid: Float32Array,
    prevTs: number,
    currTs: number,
    nativeSelfExcluded = false,
  ): void {
    // Count unmasked changed cells first: full-window switches (> 25% of screen)
    // are genuine scene changes rather than localized blinking cursors/clocks.
    let changedTotal = 0;
    for (let row = 1; row < DIFF_GRID_ROWS; row += 1) {
      for (let col = 0; col < DIFF_GRID_COLS; col += 1) {
        if (isStaticMaskedCell(row, col, nativeSelfExcluded)) continue;
        const idx = row * DIFF_GRID_COLS + col;
        if (
          Math.abs((currGrid[idx] ?? 0) - (prevGrid[idx] ?? 0)) >=
          DIFF_CELL_DELTA_THRESHOLD
        ) {
          changedTotal += 1;
        }
      }
    }

    if (changedTotal / DIFF_DENOMINATOR > MAX_PERSISTENT_MOTION_FRACTION) {
      this.resetPersistentMotionFilter();
      return;
    }

    for (let idx = 0; idx < DIFF_GRID_CELLS; idx += 1) {
      const delta = Math.abs((currGrid[idx] ?? 0) - (prevGrid[idx] ?? 0));
      if (delta >= DIFF_CELL_DELTA_THRESHOLD) {
        const prevFlips = this.#flipCount[idx] ?? 0;
        if (prevFlips === 0) {
          this.#flipCount[idx] = 1;
          this.#flipStartTs[idx] = prevTs;
        } else {
          const nextFlips = Math.min(65_535, prevFlips + 1);
          this.#flipCount[idx] = nextFlips;
          const startedAt = this.#flipStartTs[idx] ?? prevTs;
          if (
            nextFlips >= 3 &&
            currTs - startedAt > this.#persistentMotionMinMs
          ) {
            this.#persistentMask[idx] = 1;
          }
        }
      } else {
        this.#flipCount[idx] = 0;
        this.#flipStartTs[idx] = 0;
        this.#persistentMask[idx] = 0;
      }
    }
  }
}

// Match textured blocks inside the receiving viewport. A positive wheel delta
// moves content in the negative direction. Count separated agreeing blocks,
// not just changed pixels (a blinking caret or a moving HUD is insufficient).
export function scrollProbe(
  before: LiveFrame,
  pane: readonly [number, number, number, number],
  horizontal: boolean,
  delta: number,
): ((after: LiveFrame) => boolean) | undefined {
  const rect = before.activeDisplayRect;
  const a = lumaGridCache.get(before.jpeg);
  if (!rect || !a) return;
  const [x, y, w, h] = pane,
    [ox, oy, dw, dh] = rect;
  const left = Math.ceil(((x - ox) * DIFF_GRID_COLS) / dw);
  const right = Math.floor(((x + w - ox) * DIFF_GRID_COLS) / dw);
  const top = Math.max(1, Math.ceil(((y - oy) * DIFF_GRID_ROWS) / dh));
  const bottom = Math.floor(((y + h - oy) * DIFF_GRID_ROWS) / dh);
  const range = Math.ceil((horizontal ? right - left : bottom - top) / 2);
  if (right - left < 12 || bottom - top < 10) return;
  return (after) => {
    if (
      before.width !== after.width ||
      before.height !== after.height ||
      before.frameGen !== after.frameGen ||
      before.activeDisplayId !== after.activeDisplayId ||
      before.companionSeq >= after.companionSeq ||
      !after.activeDisplayRect ||
      rect.some((v, i) => v !== after.activeDisplayRect![i])
    )
      return false;
    const b = lumaGridCache.get(after.jpeg);
    if (!b) return false;
    const votes = new Map<number, number>();
    for (let row = top; row + 5 <= bottom; row += 5) {
      for (let col = left; col + 6 <= right; col += 6) {
        let still = 0,
          negative = Infinity,
          positive = Infinity,
          shift = 0;
        for (let d = -range; d <= range; d++) {
          const dx = horizontal ? d : 0,
            dy = horizontal ? 0 : d;
          if (
            col + dx < left ||
            col + dx + 6 > right ||
            row + dy < top ||
            row + dy + 5 > bottom
          )
            continue;
          let error = 0;
          for (let i = row; i < row + 5; i++)
            for (let j = col; j < col + 6; j++) {
              error += Math.min(
                55,
                Math.abs(
                  a[i * DIFF_GRID_COLS + j]! -
                    b[(i + dy) * DIFF_GRID_COLS + j + dx]!,
                ),
              );
            }
          if (!d) still = error;
          else {
            if (error < Math.min(negative, positive)) shift = d;
            if (d < 0) negative = Math.min(negative, error);
            else positive = Math.min(positive, error);
          }
        }
        const best = Math.min(negative, positive);
        const other = Math.max(negative, positive);
        if (still > 150 && best < still * 0.65 && best < other * 0.85) {
          votes.set(shift, (votes.get(shift) ?? 0) + 1);
        }
      }
    }
    // Repeated rows can match at several offsets in both directions.
    // Compare the strongest signed clusters, allowing sub-cell rounding.
    const cells =
      delta * (horizontal ? DIFF_GRID_COLS / dw : DIFF_GRID_ROWS / dh);
    let expected = 0,
      reverse = 0;
    for (const [shift, n] of votes) {
      const support =
        n + (votes.get(shift - 1) ?? 0) + (votes.get(shift + 1) ?? 0);
      if (Math.abs(shift + cells) <= 1) expected = Math.max(expected, support);
      if (shift * delta > 0) reverse = Math.max(reverse, support);
    }
    if (expected >= 4 && expected > reverse * 1.25) return true;

    // Repeated lines can alias to one cell in the opposite direction. On an
    // ambiguous grid only, check the actual requested translation in pixels.
    if (!votes.size || before.width * before.height > 1920 * 1080) return false;
    for (const frame of [before, after]) {
      const dims = readJpegDimensions(frame.jpeg);
      if (dims?.width !== frame.width || dims.height !== frame.height)
        return false;
    }
    const first = decodeJpegSafe(before.jpeg),
      last = decodeJpegSafe(after.jpeg);
    if (!first || !last) return false;
    const sx = before.width / dw,
      sy = before.height / dh;
    const dx = horizontal ? Math.round(delta * sx) : 0,
      dy = horizontal ? 0 : Math.round(delta * sy);
    const x0 = Math.ceil((x - ox) * sx) + Math.abs(dx),
      y0 = Math.ceil((y - oy) * sy) + Math.abs(dy);
    const x1 = Math.floor((x + w - ox) * sx) - Math.abs(dx),
      y1 = Math.floor((y + h - oy) * sy) - Math.abs(dy);
    let forward = 0,
      backward = 0;
    // Compare both directions against the same stationary reference. A
    // single blinking caret, moving pointer or animated tile cannot win.
    for (let row = 0; row < 4; row++)
      for (let col = 0; col < 4; col++) {
        let still = 0,
          correct = 0,
          opposite = 0,
          samples = 0;
        for (let j = 0; j < 24; j++)
          for (let i = 0; i < 24; i++) {
            const px = Math.floor(
              x0 + ((col + (i + 0.5) / 24) * (x1 - x0)) / 4,
            );
            const py = Math.floor(
              y0 + ((row + (j + 0.5) / 24) * (y1 - y0)) / 4,
            );
            const now = sampleBilinearLuma(last, px, py);
            still += Math.abs(now - sampleBilinearLuma(first, px, py));
            correct += Math.abs(
              now - sampleBilinearLuma(first, px + dx, py + dy),
            );
            opposite += Math.abs(
              now - sampleBilinearLuma(first, px - dx, py - dy),
            );
            samples++;
          }
        if (still < samples * 3) continue;
        if (correct < Math.min(still, opposite) * 0.65) forward++;
        if (opposite < Math.min(still, correct) * 0.65) backward++;
      }
    return forward >= 4 && forward > backward * 2;
  };
}
