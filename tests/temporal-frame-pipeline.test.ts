import { describe, expect, it, vi } from "vitest";
import {
  buildCalibrationReticleOverlay,
  captureMonotonicFreshFrame,
  computeMaskedVisualDiffRatio,
  DEFAULT_LUMA_COLS,
  DEFAULT_LUMA_ROWS,
  sampleMotionTrajectory,
  ThinkMotionRecorder,
  type CapturedFrame,
} from "../packages/core/src/perception/temporal-frame-pipeline.js";

function makeLumaGrid(
  fill = 100,
  cols = DEFAULT_LUMA_COLS,
  rows = DEFAULT_LUMA_ROWS,
): Uint8Array {
  return new Uint8Array(cols * rows).fill(fill);
}

function paintRect(
  grid: Uint8Array,
  rowStart: number,
  rowEnd: number,
  colStart: number,
  colEnd: number,
  value: number,
  cols = DEFAULT_LUMA_COLS,
): void {
  for (let r = rowStart; r < rowEnd; r++) {
    for (let c = colStart; c < colEnd; c++) {
      grid[r * cols + c] = value;
    }
  }
}

function makeFrame(
  seq: number,
  timestampMs: number,
  options: {
    width?: number;
    height?: number;
    bytes?: Uint8Array;
    lumaGrid?: Uint8Array;
    mimeType?: "image/jpeg" | "image/png" | "image/webp";
  } = {},
): CapturedFrame {
  return {
    seq,
    timestampMs,
    width: options.width ?? 1920,
    height: options.height ?? 1080,
    bytes: options.bytes ?? new Uint8Array([0xff, 0xd8, 0xff, seq & 0xff]),
    mimeType: options.mimeType ?? "image/jpeg",
    ...(options.lumaGrid ? { lumaGrid: options.lumaGrid } : {}),
  };
}

describe("computeMaskedVisualDiffRatio", () => {
  it("returns 0 for identical luma grids and 1 when previous luma is missing", () => {
    const grid = makeLumaGrid(120);
    expect(computeMaskedVisualDiffRatio(null, grid)).toBe(1);
    expect(computeMaskedVisualDiffRatio(undefined, grid)).toBe(1);
    expect(computeMaskedVisualDiffRatio(grid, makeLumaGrid(120))).toBe(0);
  });

  it("ignores changes strictly inside the masked top menu bar rows", () => {
    const prev = makeLumaGrid(80);
    const curr = makeLumaGrid(80);
    // Mutate rows 0 and 1 (default maskTopRows = 2)
    paintRect(curr, 0, 2, 0, DEFAULT_LUMA_COLS, 240);

    expect(computeMaskedVisualDiffRatio(prev, curr)).toBe(0);
    // Disabling top mask detects the top-bar mutation
    expect(
      computeMaskedVisualDiffRatio(prev, curr, { maskTopRows: 0 }),
    ).toBeGreaterThan(0.05);
  });

  it("ignores changes strictly inside the bottom-center floating capsule region", () => {
    const prev = makeLumaGrid(90);
    const curr = makeLumaGrid(90);

    const capsuleStartRow = Math.floor(DEFAULT_LUMA_ROWS * 0.76);
    const capsuleStartCol = Math.floor(DEFAULT_LUMA_COLS * 0.22);
    const capsuleEndCol = Math.floor(DEFAULT_LUMA_COLS * 0.78);
    paintRect(
      curr,
      capsuleStartRow,
      DEFAULT_LUMA_ROWS,
      capsuleStartCol,
      capsuleEndCol,
      250,
    );

    expect(computeMaskedVisualDiffRatio(prev, curr)).toBe(0);
    // Disabling capsule mask reveals the change
    expect(
      computeMaskedVisualDiffRatio(prev, curr, { maskBottomCapsule: false }),
    ).toBeGreaterThan(0.1);
  });

  it("detects real content-area changes outside masked regions", () => {
    const prev = makeLumaGrid(50);
    const curr = makeLumaGrid(50);

    // Paint a 10x10 region in the center content area
    paintRect(curr, 10, 20, 20, 30, 200);
    const ratio = computeMaskedVisualDiffRatio(prev, curr);

    // Total unmasked cells on 64x36:
    // total = 2304; top 2 rows = 128; capsule = (36 - 27) * (49 - 14) = 9 * 35 = 315;
    // unmasked = 2304 - 128 - 315 = 1861; changed = 100
    expect(ratio).toBeCloseTo(100 / 1861, 6);
  });

  it("respects pixelDeltaThreshold to filter tiny compression jitter", () => {
    const prev = makeLumaGrid(100);
    const curr = makeLumaGrid(108); // delta = 8 < default 16
    expect(computeMaskedVisualDiffRatio(prev, curr)).toBe(0);
    expect(
      computeMaskedVisualDiffRatio(prev, curr, { pixelDeltaThreshold: 8 }),
    ).toBe(1);
  });
});

describe("captureMonotonicFreshFrame", () => {
  it("returns immediately when pullFresh provides a strictly newer frame", async () => {
    const freshFrame = makeFrame(5, 1050);
    const pollLatest = vi.fn(() => makeFrame(4, 900));

    const result = await captureMonotonicFreshFrame({
      freshAfterMs: 1000,
      pullFresh: () => freshFrame,
      pollLatest,
    });

    expect(result.isFresh).toBe(true);
    expect(result.frame).toBe(freshFrame);
    expect(result.staleWarning).toBeUndefined();
    expect(pollLatest).not.toHaveBeenCalled();
  });

  it("rejects stale cached frames (including equal timestamp) until a fresh frame arrives", async () => {
    let clock = 1000;
    const sequence: Array<CapturedFrame | null> = [
      makeFrame(1, 950), // stale (< freshAfterMs)
      makeFrame(2, 1000), // boundary stale (=== freshAfterMs)
      makeFrame(3, 1001), // strictly fresh (> freshAfterMs)
    ];
    let pollIdx = 0;

    const result = await captureMonotonicFreshFrame({
      freshAfterMs: 1000,
      pullFresh: () => makeFrame(0, 900),
      pollLatest: () => sequence[pollIdx++] ?? null,
      timeoutMs: 400,
      pollIntervalMs: 35,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    expect(result.isFresh).toBe(true);
    expect(result.frame?.seq).toBe(3);
    expect(result.frame?.timestampMs).toBe(1001);
    expect(result.staleWarning).toBeUndefined();
    expect(pollIdx).toBe(3);
  });

  it("falls back to pollLatest when pullFresh throws transiently", async () => {
    const result = await captureMonotonicFreshFrame({
      freshAfterMs: 2000,
      pullFresh: () => {
        throw new Error("capture busy");
      },
      pollLatest: () => makeFrame(9, 2050),
    });

    expect(result.isFresh).toBe(true);
    expect(result.frame?.seq).toBe(9);
  });

  it("emits explicit non-repeat toggle staleWarning on timeout", async () => {
    let clock = 5000;
    const stale = makeFrame(7, 4990);

    const result = await captureMonotonicFreshFrame({
      freshAfterMs: 5000,
      pollLatest: () => stale,
      timeoutMs: 120,
      pollIntervalMs: 35,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    expect(result.isFresh).toBe(false);
    expect(result.frame).toBe(stale);
    expect(result.staleWarning).toBeDefined();
    expect(result.staleWarning).toMatch(/do not blindly repeat toggle/i);
    expect(result.staleWarning).toMatch(/play\/pause|checkbox/i);
    expect(result.staleWarning).toMatch(/wait and re-observe/i);
  });

  it("stops waiting cleanly when aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await captureMonotonicFreshFrame({
      freshAfterMs: 1000,
      pollLatest: () => makeFrame(1, 500),
      signal: controller.signal,
    });

    expect(result.isFresh).toBe(false);
    expect(result.frame).toBeNull();
    expect(result.staleWarning).toBeDefined();
  });
});

describe("ThinkMotionRecorder and sampleMotionTrajectory", () => {
  it("records distinct visually changed live frames while filtering duplicates and static/masked frames", () => {
    const baseGrid = makeLumaGrid(60);
    const baseline = makeFrame(1, 1000, { lumaGrid: baseGrid });

    const recorder = new ThinkMotionRecorder({
      minChangeRatio: 0.015,
      maxBufferedFrames: 24,
    });
    recorder.start(baseline);

    // Static identical frame -> ignored
    expect(
      recorder.pushLiveFrame(
        makeFrame(2, 1100, { lumaGrid: makeLumaGrid(60) }),
      ),
    ).toBe(false);

    // Only top menu bar & bottom capsule changed -> ignored
    const maskedOnly = makeLumaGrid(60);
    paintRect(maskedOnly, 0, 2, 0, 64, 240);
    paintRect(maskedOnly, 28, 36, 15, 48, 240);
    expect(
      recorder.pushLiveFrame(makeFrame(3, 1200, { lumaGrid: maskedOnly })),
    ).toBe(false);

    // Real content change (>1.5% unmasked cells) -> accepted
    const changed1 = makeLumaGrid(60);
    paintRect(changed1, 6, 16, 10, 25, 220); // 150 cells (~8%)
    const frame4 = makeFrame(4, 1300, { lumaGrid: changed1 });
    expect(recorder.pushLiveFrame(frame4)).toBe(true);

    // Duplicate seq + timestamp -> ignored
    expect(recorder.pushLiveFrame(frame4)).toBe(false);

    // Another real change -> accepted
    const changed2 = new Uint8Array(changed1);
    paintRect(changed2, 16, 24, 30, 45, 10); // 120 cells
    const frame5 = makeFrame(5, 1400, { lumaGrid: changed2 });
    expect(recorder.pushLiveFrame(frame5)).toBe(true);

    const collected = recorder.stop();
    expect(collected.map((f) => f.seq)).toEqual([4, 5]);
    expect(recorder.isRunning).toBe(false);
  });

  it("collects polled motion frames during an async thinking pass and stops cleanly", async () => {
    const grids = [
      makeLumaGrid(40),
      makeLumaGrid(40), // duplicate static
      (() => {
        const g = makeLumaGrid(40);
        paintRect(g, 8, 18, 8, 28, 200);
        return g;
      })(),
      (() => {
        const g = makeLumaGrid(40);
        paintRect(g, 8, 18, 8, 28, 200);
        paintRect(g, 18, 26, 20, 40, 10);
        return g;
      })(),
    ];
    let idx = 0;

    const recorder = new ThinkMotionRecorder({
      pollIntervalMs: 10,
      pollFrame: () => {
        const grid = grids[Math.min(idx, grids.length - 1)]!;
        const seq = idx + 1;
        idx += 1;
        return makeFrame(seq, 2000 + seq * 50, { lumaGrid: grid });
      },
    });

    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const collected = recorder.stop();
    const countAfterStop = idx;

    await new Promise((resolve) => setTimeout(resolve, 30));
    // Verify polling stopped completely
    expect(idx).toBe(countAfterStop);
    // Seq 1 accepted as first frame, seq 2 ignored (static), seq 3 & 4 accepted
    expect(collected.map((f) => f.seq)).toEqual([1, 3, 4]);
  });

  it("enforces maxBufferedFrames cap and supports cancel()", () => {
    const recorder = new ThinkMotionRecorder({ maxBufferedFrames: 3 });
    recorder.start();

    for (let i = 1; i <= 5; i++) {
      const grid = makeLumaGrid((i * 45) % 255);
      recorder.pushLiveFrame(makeFrame(i, 1000 + i * 100, { lumaGrid: grid }));
    }

    expect(recorder.bufferedCount).toBe(3);
    expect(recorder.snapshot().map((f) => f.seq)).toEqual([3, 4, 5]);

    recorder.cancel();
    expect(recorder.isRunning).toBe(false);
    expect(recorder.bufferedCount).toBe(0);
    expect(recorder.stop()).toEqual([]);
  });

  it("evenly samples trajectory frames and compacts ONLY intermediate frames while preserving full-res final frame", () => {
    const frames: CapturedFrame[] = [];
    for (let i = 0; i < 9; i++) {
      frames.push(
        makeFrame(i + 1, 1000 + i * 100, {
          width: 1920,
          height: 1080,
          bytes: new Uint8Array(1000).fill(i + 1),
        }),
      );
    }

    // Pass out-of-order to verify chronological sorting
    const shuffled = [
      frames[4]!,
      frames[0]!,
      frames[8]!,
      frames[2]!,
      frames[6]!,
      frames[1]!,
      frames[7]!,
      frames[3]!,
      frames[5]!,
    ];

    const compactedSeqs: number[] = [];
    const compactIntermediate = (frame: CapturedFrame): CapturedFrame => {
      compactedSeqs.push(frame.seq);
      return {
        ...frame,
        width: 960,
        height: 540,
        bytes: frame.bytes.subarray(0, 200),
      };
    };

    const result = sampleMotionTrajectory(shuffled, 5, compactIntermediate);

    // Final frame (seq 9) MUST stay full resolution and NEVER be passed to compactIntermediate
    expect(result.primary).toBe(frames[8]);
    expect(result.primary?.width).toBe(1920);
    expect(result.primary?.height).toBe(1080);
    expect(result.primary?.bytes.byteLength).toBe(1000);

    // 4 evenly sampled intermediate frames: indices 0, 2, 4, 6 -> seqs 1, 3, 5, 7
    expect(result.extras.map((f) => f.seq)).toEqual([1, 3, 5, 7]);
    expect(compactedSeqs).toEqual([1, 3, 5, 7]);
    for (const extra of result.extras) {
      expect(extra.width).toBe(960);
      expect(extra.height).toBe(540);
      expect(extra.bytes.byteLength).toBe(200);
    }
  });
});

describe("buildCalibrationReticleOverlay", () => {
  it("computes in-memory reticle specs across pointer verbs and coordinate spaces", () => {
    const clickSpec = buildCalibrationReticleOverlay(
      { verb: "click", target: { x: 500, y: 250, space: "norm1000" } },
      { width: 1920, height: 1080 },
      "pixels",
    );
    expect(clickSpec).toEqual({
      cx: 960,
      cy: 270,
      outerRadiusPx: 27,
      colorHex: "#06b6d4",
      accentHex: "#f59e0b",
      label: "click (960, 270)",
      verb: "click",
    });

    const dragSpec = buildCalibrationReticleOverlay(
      { verb: "drag", args: [100, 200, 800, 600] },
      { width: 1920, height: 1080 },
      "pixels",
    );
    expect(dragSpec).toMatchObject({
      cx: 100,
      cy: 200,
      endCx: 800,
      endCy: 600,
      colorHex: "#06b6d4",
      accentHex: "#f59e0b",
      verb: "drag",
    });

    for (const verb of ["double_click", "right_click", "move", "scroll"]) {
      const spec = buildCalibrationReticleOverlay(
        { verb, x: 500, y: 500 },
        { width: 1440, height: 900 },
        "auto",
      );
      expect(spec).not.toBeNull();
      expect(spec?.cx).toBe(720);
      expect(spec?.cy).toBe(450);
    }
  });

  it("returns null for non-pointer commands or invalid geometry", () => {
    expect(
      buildCalibrationReticleOverlay(
        { verb: "type", args: ["hello"] },
        { width: 1920, height: 1080 },
        "pixels",
      ),
    ).toBeNull();
    expect(
      buildCalibrationReticleOverlay(
        { verb: "click", x: 100, y: 100 },
        { width: 0, height: 1080 },
        "pixels",
      ),
    ).toBeNull();
  });
});
