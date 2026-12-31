/**
 * Worker thread helper for offloading `sampleMotion` JPEG decoding,
 * Lanczos-3 downscaling, JPEG re-encoding, and 64x36 luma-grid computation
 * off the Node.js event loop (M0B-1).
 *
 * Uses erasable TypeScript and relative imports rewritten on build
 * so Node.js can execute it directly from `src/` (Vitest) as well as from
 * compiled `dist/`.
 */
import { parentPort } from "node:worker_threads";
import { resizeRgbaLanczos3 } from "./resize.ts";
import * as jpegCodec from "./jpeg-codec.ts";

import type {
  DownscaleWorkerItem,
  DownscaleWorkerResult,
  FramesWorkerRequest,
  FramesWorkerResponse,
} from "./frames-worker-protocol.js";

const DIFF_GRID_COLS = 64;
const DIFF_GRID_ROWS = 36;
const DIFF_GRID_CELLS = DIFF_GRID_COLS * DIFF_GRID_ROWS;

interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

function decodeJpegSafe(jpeg: Uint8Array): DecodedRgbaImage | undefined {
  if (jpeg.byteLength < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return undefined;
  }
  try {
    const decoded = jpegCodec.decode(jpeg);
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
  const { data } = jpegCodec.encode(image, quality);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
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
