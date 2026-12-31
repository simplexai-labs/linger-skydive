import { expect, it } from "vitest";
import { resizeRgbaLanczos3 } from "./resize.js";
import { encode } from "./jpeg-codec.js";
import {
  downscaleJpegWithDimensions,
  downscaleJpegWithDimensionsAsync,
  getFramesWorkerPoolStats,
  shutdownFramesWorkerPool,
} from "./frames.js";

it("keeps the exact bounds and colours of an offset opaque frame", () => {
  const data = new Uint8Array(13 * 7 * 4 + 10).subarray(5, -5);
  for (let i = 0; i < data.length; i += 4) data.set([128, 95, 33, 255], i);
  const src = { width: 13, height: 7, data };
  expect(resizeRgbaLanczos3(src, 13, 7)).toBe(src);
  for (const [w, h] of [
    [1, 1],
    [1, 7],
    [9, 4],
  ] as const) {
    const out = resizeRgbaLanczos3(src, w, h);
    expect([out.width, out.height]).toEqual([w, h]);
    expect(out.data).toEqual(data.slice(0, w * h * 4));
  }
  expect(() => resizeRgbaLanczos3(src, 0, 2)).toThrow(RangeError);
  expect(() => resizeRgbaLanczos3(src, 5, 8)).toThrow(RangeError);
  expect(() =>
    resizeRgbaLanczos3({ ...src, data: data.subarray(1) }, 5, 3),
  ).toThrow(RangeError);
});
it("preserves both edges and suppresses alternating stripes", () => {
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++)
    data.set([(i % 2) * 255, i, 255 - i, 255], i * 4);
  const out = resizeRgbaLanczos3({ data, width: 256, height: 1 }, 32, 1);
  expect(out.data[1]).toBeLessThan(8);
  expect(out.data[31 * 4 + 1]).toBeGreaterThan(247);
  for (let i = 3; i < 29; i++)
    expect(Math.abs(out.data[i * 4]! - 127.5)).toBeLessThan(2);
});
it("produces identical portrait JPEGs on the main thread and a real worker", async () => {
  const width = 157,
    height = 351,
    data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 137) % 251;
  const jpg = encode({ width, height, data }, 85).data;
  const before = getFramesWorkerPoolStats();
  try {
    const sync = downscaleJpegWithDimensions(jpg, 123, 77);
    expect([sync.width, sync.height]).toEqual([55, 123]);
    const asyncResult = await downscaleJpegWithDimensionsAsync(jpg, 123, 77);
    expect(asyncResult).toEqual(sync);
    expect(getFramesWorkerPoolStats().completedWorkerJobs).toBe(
      before.completedWorkerJobs + 1,
    );
  } finally {
    await shutdownFramesWorkerPool();
  }
});
