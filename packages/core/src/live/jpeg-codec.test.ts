import { describe, expect, it } from "vitest";
import { decode, encode } from "./jpeg-codec.js";

describe("native screenshot JPEG", () => {
  const width = 17;
  const height = 11;
  const data = new Uint8Array(width * height * 4 + 8).subarray(4, -4);
  for (let i = 0; i < data.length; i += 4) data.set([220, 44, 92, 17], i);
  const frame = { width, height, data };

  it("respects both input offsets, 4:4:4 sampling and compact output ownership", () => {
    const jpg = encode(frame, 95).data;
    expect(jpg.buffer.byteLength).toBe(jpg.byteLength);
    const sof = jpg.indexOf(Buffer.from([255, 192]));
    expect(sof).toBeGreaterThan(0);
    expect([11, 14, 17].map((offset) => jpg[sof + offset])).toEqual([
      17, 17, 17,
    ]);
    const packet = Buffer.concat([Buffer.alloc(9), jpg, Buffer.alloc(4)]);
    const result = decode(packet.subarray(9, -4));
    expect([result.width, result.height]).toEqual([width, height]);
    expect(result.data.length).toBe(data.length);
    const copy = result.data.slice();
    copy[0] = 0;
    for (let i = 0; i < data.length; i++) {
      expect(
        Math.abs(result.data[i]! - (i % 4 === 3 ? 255 : data[i]!)),
      ).toBeLessThan(4);
    }
  });

  it("rejects malformed or oversized frames before allocating pixels", () => {
    expect(() => encode({ ...frame, data: data.subarray(1) })).toThrow(
      RangeError,
    );
    expect(() => encode(frame, NaN)).toThrow(RangeError);
    expect(() => decode(new Uint8Array([255, 216, 255, 217]))).toThrow();
    for (const [width, height] of [
      [65_501, 1],
      [1, 65_501],
    ] as const) {
      expect(() =>
        encode({ width, height, data: new Uint8Array(width * height * 4) }),
      ).toThrow(RangeError);
    }
    const jpg = encode(frame).data;
    const sof = jpg.indexOf(Buffer.from([255, 192]));
    jpg.writeUInt16BE(8001, sof + 5);
    jpg.writeUInt16BE(8001, sof + 7);
    expect(() => decode(jpg)).toThrow(/maxPixels/);
  });
});
