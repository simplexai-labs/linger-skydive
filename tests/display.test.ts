import { describe, expect, it } from "vitest";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
} from "../packages/core/src/index.js";

describe("MultiDisplayComposition, DisplayFrameFence, and FrameRing", () => {
  it("maps norm1000 and pixel coordinates across secondary offset displays", () => {
    const comp = new MultiDisplayComposition();
    comp.updateFromMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 2,
      width: 1920,
      height: 1080,
      scale: 2,
      active_display_rect: [-1920, 0, 1920, 1080],
      displays: [
        { display_id: 1, rect: [0, 0, 1440, 900], scale: 2 },
        {
          display_id: 2,
          rect: [-1920, 0, 1920, 1080],
          scale: 2,
          is_active: true,
        },
      ],
      cursor: { x: -960, y: 540 },
    });

    const normPt = comp.toGlobalPoint(500, 500, "norm1000");
    expect(normPt).toEqual({ x: -960, y: 540, displayId: 2 });

    const pxPt = comp.toGlobalPoint(960, 270, "pixels");
    expect(pxPt).toEqual({ x: -960, y: 270, displayId: 2 });

    const rect = comp.toGlobalRect(100, 100, 200, 100, "norm1000");
    expect(rect).toEqual({
      x: -1728,
      y: 108,
      width: 384,
      height: 108,
      displayId: 2,
    });
  });

  it("rejects stale display frames when frame_gen advances", () => {
    const comp = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(comp);

    comp.updateFromMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1440,
      height: 900,
      scale: 2,
      active_display_rect: [0, 0, 1440, 900],
      displays: [],
      cursor: { x: 10, y: 10 },
    });
    expect(fence.check(1).ok).toBe(true);

    comp.updateFromMeta({
      seq: 2,
      frame_gen: 2,
      display_id: 2,
      width: 1920,
      height: 1080,
      scale: 2,
      active_display_rect: [1440, 0, 1920, 1080],
      displays: [],
      cursor: { x: 1500, y: 100 },
    });

    const stale = fence.check(1);
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe("stale_display_frame");
  });

  it("keeps bounded FrameRing capacity, strips AXSecureTextField, and clears sensitive data", () => {
    const ring = new FrameRing(3);
    for (let i = 1; i <= 5; i += 1) {
      ring.pushJpeg(i, i * 100, new Uint8Array([i]), 1);
    }
    expect(ring.size).toBe(3);
    expect(ring.snapshot().map((f) => f.seq)).toEqual([3, 4, 5]);

    const sanitized = ring.setAxElements({
      table_id: "t1",
      frame_seq: 5,
      target_bundle_id: "com.example.app",
      target_pid: 101,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXTextField",
          name: "Username",
          bounds: [0, 0, 100, 20],
          actions: [],
        },
        {
          n: 2,
          role: "AXSecureTextField",
          name: "Password",
          value: "secret",
          bounds: [0, 30, 100, 20],
          actions: [],
        },
      ],
    });
    expect(sanitized.elements).toHaveLength(1);
    expect(ring.findAxElement(2)).toBeUndefined();

    ring.clearSensitive();
    expect(ring.size).toBe(0);
    expect(ring.latestAx).toBeUndefined();
  });
});
