import * as jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import {
  hasRoiLookalike,
  roiContextCrop,
  resolveRoiContext,
} from "./frames.js";
import { LiveLoop } from "./loop.js";
import type { LiveFrame, LiveCommand, ChatMessage } from "./types.js";

function screen(split?: number): LiveFrame {
  const width = 1280,
    height = 720;
  const data = new Uint8Array(width * height * 4).fill(255);
  if (split !== undefined) {
    for (let y = 0; y < height; y++) {
      const start = (y * width + split) * 4;
      data.fill(0, start, start + 4 * 4);
    }
  }
  return {
    width,
    height,
    sourceWidth: 1920,
    sourceHeight: 1080,
    seq: 1,
    frameGen: 1,
    ts: 1000,
    companionSeq: 1,
    jpeg: jpeg.encode({ data, width, height }, 90).data,
  };
}

describe("same-frame context review for competing click targets", () => {
  const divided = screen(660);
  function icons(duplicate: boolean) {
    const data = new Uint8Array(512 * 512 * 4).fill(255);
    for (const x of [260, 320])
      for (let j = -9; j <= 9; j++)
        for (let i = -9; i <= 9; i++) {
          if (x === 320 || duplicate ? Math.abs(i) <= 2 : Math.abs(j) <= 2) {
            const offset = ((256 + j) * 512 + x + i) * 4;
            data.fill(0, offset, offset + 3);
          }
        }
    return jpeg.encode({ width: 512, height: 512, data }, 90).data;
  }
  const nativeCrop = icons(true);
  it("requires two distinct matching features, allowing for coarse error", () => {
    const crop = {
      actualRect: [30, 20, 512, 512] as const,
      width: 512,
      height: 512,
      jpeg: nativeCrop,
    };
    const check = (jpeg: Uint8Array) =>
      hasRoiLookalike({ ...crop, jpeg }, [286, 276], [350, 276]);
    expect(check(nativeCrop)).toBe(true);
    expect(check(icons(false))).toBe(false);
    expect(check(new Uint8Array())).toBe(false);
    expect(hasRoiLookalike(crop, [30, 20], [350, 276])).toBe(false);
    expect(hasRoiLookalike(crop, [349, 275], [350, 276])).toBe(false);
    expect(hasRoiLookalike(crop, [80, 80], [210, 80])).toBe(false);
  });
  it("uses the original layout in both coordinate spaces and respects screen edges", () => {
    const pixels = roiContextCrop(
      divided,
      "pixels",
      [640, 20],
      [680, 20],
      1024,
    )!;
    const norm = roiContextCrop(
      divided,
      "norm1000",
      [500, 20],
      [531.25, 20],
      1024,
    )!;
    expect(pixels.pixelRect).toEqual(norm.pixelRect);
    expect(pixels.actualRect).toEqual(pixels.pixelRect);
    expect(norm.actualRect[0]).toBeCloseTo((pixels.pixelRect[0] * 1000) / 1280);
    expect(pixels.pixelRect[1]).toBe(0);
    expect(pixels.width).toBeGreaterThan(512);
    expect(jpeg.decode(pixels.jpeg).width).toBe(pixels.width);
  });
  it("skips protected frames and invalid geometry", () => {
    const check = (frame: LiveFrame) =>
      roiContextCrop(frame, "pixels", [640, 360], [680, 360], 1024);
    expect(check({ ...divided, secureInput: true })).toBeUndefined();
    expect(check({ ...divided, width: 640 })).toBeUndefined();
    expect(check({ ...divided, jpeg: new Uint8Array() })).toBeUndefined();
  });
  it("treats overlapping observations as inconclusive at every zoom level", () => {
    for (const scale of [0.5, 1, 4]) {
      const other = [30 * scale, 0] as const;
      expect(resolveRoiContext([0, 0], other, [10 * scale, 0])).toBe(
        "inconclusive",
      );
      expect(resolveRoiContext([0, 0], other, [9 * scale, 0])).toBe("coarse");
      expect(resolveRoiContext([0, 0], other, [21 * scale, 0])).toBe("refined");
    }
  });
  it("declines to break ties or pick a third distant target", () => {
    expect(resolveRoiContext([20, 10], [20, 50], [20, 30])).toBe(
      "inconclusive",
    );
    expect(resolveRoiContext([20, 10], [20, 50], [180, 60])).toBe(
      "inconclusive",
    );
  });
  it.each([
    ["click 470 500", "coarse", 500],
    ["click 532 500", "refined", 533.333],
    // A point between the candidates, slightly nearer the original click,
    // must not discard the native correction.
    ["click 495 500", "inconclusive", 533.333],
    ["click 100 900", "inconclusive", 533.333],
    ["not_in_crop", "inconclusive", 533.333],
    ["type unexpected", "inconclusive", 533.333],
    ['mismatch "disabled control"', "mismatch", null],
  ] as const)(
    "checks the same objective once, with %s",
    async (answer, expected, clickX) => {
      const calls: ChatMessage[][] = [],
        actions: LiveCommand[] = [],
        reviews: unknown[] = [];
      let inspections = 0;
      const loop = new LiveLoop({
        frames: {
          latest: () => divided,
          capture: async () => divided,
          waitFresh: async () => ({ frame: divided, fresh: true }),
        },
        inspectRoi: async ({ rect }) => {
          inspections++;
          return {
            source: "companion_inspect",
            width: 512,
            height: 512,
            jpeg: nativeCrop,
            actualRect: rect,
          };
        },
        getCoordinateSpace: () => "norm1000",
        model: {
          async *streamFast(messages) {
            calls.push(messages);
            yield (["click 500 500", "click 625 500", answer][
              calls.length - 1
            ] ?? 'refuse "unavailable"') + "\n";
          },
          async completeSlow() {
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131072;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(command) {
            actions.push(command);
            return { ok: true, command, startedAt: 1, finishedAt: 2 };
          },
        },
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });
      loop.onDiagnostic((name, data) => {
        if (name === "roi.context") reviews.push(data.decision);
      });
      try {
        await loop.submitTask("Click the highlighted icon");
        expect(reviews).toEqual([expected]);
        expect(inspections).toBe(1);
        expect(calls[2]?.[1]?.content).toEqual([
          { type: "text", text: "Locate: Click the highlighted icon" },
          {
            type: "image_url",
            image_url: {
              url: expect.stringMatching(/^data:image\/jpeg;base64,/),
            },
          },
        ]);
        const clicks = actions.filter((c) => c.verb === "click");
        if (clickX === null) expect(clicks).toHaveLength(0);
        else {
          expect(clicks).toHaveLength(1);
          expect(clicks[0]?.args.x).toBeCloseTo(clickX, 2);
        }
      } finally {
        await loop.close();
      }
    },
  );
});
