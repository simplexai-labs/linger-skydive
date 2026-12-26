/**
 * Worker thread helper for offloading `sampleMotion` JPEG decoding,
 * Lanczos-3 downscaling, JPEG re-encoding, and 64x36 luma-grid computation
 * off the Node.js event loop (M0B-1).
 *
 * Uses strictly erasable TypeScript syntax and zero relative runtime imports
 * so Node.js can execute it directly from `src/` (Vitest) as well as from
 * compiled `dist/`.
 */
import { parentPort } from "node:worker_threads";
import * as jpegJs from "jpeg-js";

const DIFF_GRID_COLS = 64;
const DIFF_GRID_ROWS = 36;
const DIFF_GRID_CELLS = DIFF_GRID_COLS * DIFF_GRID_ROWS;
const LANCZOS_A = 3;

interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

interface LanczosTapTable {
  readonly maxTaps: number;
  readonly starts: Int32Array;
  readonly counts: Int32Array;
  readonly weights: Float32Array;
}

export interface DownscaleWorkerItem {
  readonly jpeg: Uint8Array;
  readonly maxEdge: number;
  readonly quality: number;
  readonly width: number;
  readonly height: number;
}

export interface DownscaleWorkerResult {
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export type FramesWorkerRequest =
  | {
      readonly id: number;
      readonly op: "downscaleBatch";
      readonly items: readonly DownscaleWorkerItem[];
    }
  | {
      readonly id: number;
      readonly op: "lumaGridBatch";
      readonly items: readonly Uint8Array[];
    };

export type FramesWorkerResponse =
  | {
      readonly id: number;
      readonly op: "downscaleBatch";
      readonly results: readonly DownscaleWorkerResult[];
    }
  | {
      readonly id: number;
      readonly op: "lumaGridBatch";
      readonly results: readonly (Float32Array | undefined)[];
    }
  | {
      readonly id: number;
      readonly error: string;
    };

function decodeJpegSafe(jpeg: Uint8Array): DecodedRgbaImage | undefined {
  if (jpeg.byteLength < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return undefined;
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
    return {
      width: decoded.width,
      height: decoded.height,
      data: decoded.data,
    };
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
  const copy = new Uint8Array(encoded.data.byteLength);
  copy.set(
    new Uint8Array(
      encoded.data.buffer,
      encoded.data.byteOffset,
      encoded.data.byteLength,
    ),
  );
  return copy;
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

function downscaleOne(item: DownscaleWorkerItem): {
  readonly result: DownscaleWorkerResult;
  readonly transfer?: ArrayBuffer;
} {
  const safeMaxEdge = Math.max(1, Math.round(item.maxEdge));
  const decoded = decodeJpegSafe(item.jpeg);
  if (!decoded) {
    return {
      result: {
        jpeg: item.jpeg,
        width: Math.max(0, Math.round(item.width)),
        height: Math.max(0, Math.round(item.height)),
      },
    };
  }
  const longest = Math.max(decoded.width, decoded.height);
  const scale = longest > safeMaxEdge ? safeMaxEdge / longest : 1;
  const targetW = Math.max(1, Math.round(decoded.width * scale));
  const targetH = Math.max(1, Math.round(decoded.height * scale));
  const resized = resizeRgbaLanczos3(decoded, targetW, targetH);
  const outBytes = encodeRgbaToJpeg(resized, item.quality);
  return {
    result: {
      jpeg: outBytes,
      width: targetW,
      height: targetH,
    },
    transfer: outBytes.buffer as ArrayBuffer,
  };
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (msg: FramesWorkerRequest) => {
    try {
      if (msg.op === "downscaleBatch") {
        const results: DownscaleWorkerResult[] = [];
        const transfers: ArrayBuffer[] = [];
        for (const item of msg.items) {
          const out = downscaleOne(item);
          results.push(out.result);
          if (out.transfer) {
            transfers.push(out.transfer);
          }
        }
        const response: FramesWorkerResponse = {
          id: msg.id,
          op: "downscaleBatch",
          results,
        };
        port.postMessage(response, transfers);
        return;
      }

      if (msg.op === "lumaGridBatch") {
        const results: Array<Float32Array | undefined> = [];
        const transfers: ArrayBuffer[] = [];
        for (const jpeg of msg.items) {
          const decoded = decodeJpegSafe(jpeg);
          if (!decoded) {
            results.push(undefined);
          } else {
            const grid = buildLumaGrid(decoded);
            results.push(grid);
            transfers.push(grid.buffer as ArrayBuffer);
          }
        }
        const response: FramesWorkerResponse = {
          id: msg.id,
          op: "lumaGridBatch",
          results,
        };
        port.postMessage(response, transfers);
      }
    } catch (err) {
      const response: FramesWorkerResponse = {
        id: msg.id,
        error: err instanceof Error ? err.message : String(err),
      };
      port.postMessage(response);
    }
  });
}
