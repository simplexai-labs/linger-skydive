import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};
import { LiveHistory } from "../packages/core/src/live/history.js";
import { LiveLedger } from "../packages/core/src/live/ledger.js";
import {
  clampRoiRectToBounds,
  computeRoi512Plan,
  LiveFrameStore,
  parseRoiRefinementFallback,
  projectRoiRect,
  resolveRoiConsistencyRefinement,
  selectRoiZoomProfile,
  shouldTriggerConditional4KRoiZoom,
  shouldTriggerHighResQuadrantRescue,
} from "../packages/core/src/live/frames.js";
import { parseLiveCommand } from "../packages/core/src/live/grammar.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import { LiveSkydiveHost } from "../packages/core/src/live/host.js";
import { CompanionExecutor } from "../packages/core/src/live/companion-executor.js";
import { SlowGear } from "../packages/core/src/live/slow-gear.js";
import { createInMemoryCompanionTransportPair } from "../packages/core/src/transport/companion-transport.js";
import {
  BINARY_KIND_JPEG,
  type AxElementsData,
  type ComputerCommandsData,
  type MediaFrameMetaData,
  type SessionLeaseData,
} from "../packages/core/src/protocol/types.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveFreshFrameResult,
  LiveModel,
  LiveSlowCompletion,
} from "../packages/core/src/live/types.js";

function createTestJpeg(width: number, height: number, seed = 17): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i + seed) & 0xff;
    rgba[i * 4 + 1] = ((i >> 2) + seed * 3) & 0xff;
    rgba[i * 4 + 2] = ((i >> 5) + seed * 7) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  const encoded = jpegJs.encode({ width, height, data: rgba }, 75);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

class StaticFrameSource implements LiveFrameSource {
  readonly #frame: LiveFrame;
  constructor(frame: LiveFrame) {
    this.#frame = frame;
  }
  latest(): LiveFrame {
    return this.#frame;
  }
  async waitFresh(): Promise<LiveFreshFrameResult> {
    return { frame: this.#frame, fresh: true };
  }
  async capture(): Promise<LiveFrame> {
    return this.#frame;
  }
}

function make4KOr1080pFrame(opts: {
  readonly seq?: number;
  readonly width: number;
  readonly height: number;
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly jpeg?: Uint8Array;
}): LiveFrame {
  return {
    seq: opts.seq ?? 1,
    ts: 1_000,
    jpeg: opts.jpeg ?? createTestJpeg(320, 180, 31),
    width: opts.width,
    height: opts.height,
    companionSeq: opts.seq ?? 1,
    frameGen: 1,
    sourceWidth: opts.sourceWidth ?? opts.width,
    sourceHeight: opts.sourceHeight ?? opts.height,
    captureMonotonicMs: 1_000,
  };
}

describe("Phase 1 M1-1: Gated Conditional 4K ROI Zoom, Clamp Writeback, Display Lock & Secondary Static Peek", () => {
  it("clamps out-of-bounds roi_zoom rects and writes exact clamped coordinates into SlowGear resultText and probe metadata", async () => {
    const ledger = new LiveLedger({
      systemPrompt: "sys",
      clock: () => 1_000,
    });
    const history = new LiveHistory({ clock: () => 1_000 });
    const frame400 = make4KOr1080pFrame({
      width: 400,
      height: 300,
      jpeg: createTestJpeg(400, 300, 19),
    });

    const slowUserPrompts: string[] = [];
    let round = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield "noop\n";
      },
      async completeSlow(messages): Promise<LiveSlowCompletion> {
        round += 1;
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const text =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : (lastUser?.content ?? [])
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        slowUserPrompts.push(text);
        if (round === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "roi_zoom 900 900 300 300",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "done",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const slowGear = new SlowGear({
      model,
      ledger,
      history,
      getCoordinateSpace: () => "norm1000",
      clock: () => 1_000,
    });

    const out = await slowGear.reflect({
      goal: "Inspect bottom-right corner",
      step: 1,
      maxSteps: 10,
      executed: [],
      postFrame: frame400,
      attachPostFrame: true,
      warnings: [],
      signal: new AbortController().signal,
    });

    expect(out.decision.taskCompleted).toBe(true);
    expect(slowUserPrompts[1]).toContain("x=900..1000, y=900..1000");
    expect(slowUserPrompts[1]).not.toContain("1200");
    expect(
      history
        .recall('recall_history "clamped=[900,900,100,100]"')
        .entries.some((e) => e.summary.includes("clamped=[900,900,100,100]")),
    ).toBe(true);

    // Pixel-space clamping helper check on out-of-bounds rect
    const clampedPx = clampRoiRectToBounds({
      rect: [350, 260, 120, 90],
      coordinateSpace: "pixels",
      referenceDimensions: { width: 400, height: 300 },
    });
    expect(clampedPx).toEqual([350, 260, 50, 40]);
  });

  it("enforces all 3 ROI gate conditions: 0 extra calls on 1080p, 1440p, native AX hits, or motion/drag turns", async () => {
    const clickCmd = parseLiveCommand("click 500 500")!;
    const frame1080 = make4KOr1080pFrame({ width: 1920, height: 1080 });
    const frame1440 = make4KOr1080pFrame({ width: 2560, height: 1440 });
    const frame4k = make4KOr1080pFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });

    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame1080,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(false);
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame1440,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(false);
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame4k,
        hasHighConfidenceAxHit: true,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(false);
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame4k,
        hasHighConfidenceAxHit: false,
        isMotionTurn: true,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(false);
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame4k,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(true);

    // End-to-end LiveLoop check: 1080p -> 0 extra streamFast calls; 4K + AX hit -> 0 extra calls!
    const runFastCount = async (
      frame: LiveFrame,
      hasAxHit: boolean,
    ): Promise<number> => {
      let fastCalls = 0;
      const dispatched: LiveCommand[] = [];
      const executor: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          dispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      };
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastCalls += 1;
            yield 'click 500 500\ndone "clicked"\n';
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor,
        frames: new StaticFrameSource(frame),
        getCoordinateSpace: () => "norm1000",
        hasHighConfidenceAxHit: () => hasAxHit,
        inspectRoi: async () => ({
          jpeg: createTestJpeg(512, 512, 9),
          width: 512,
          height: 512,
          source: "companion_inspect",
        }),
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });
      await loop.submitTask("Click target");
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.args.x).toBe(500);
      expect(dispatched[0]?.args.y).toBe(500);
      return fastCalls;
    };

    expect(await runFastCount(frame1080, false)).toBe(1);
    expect(await runFastCount(frame4k, true)).toBe(1);
  });

  it("validates a single crop reply against the requested verb and button before normalizing", () => {
    const right = parseLiveCommand("click 500 500 right")!;
    const read = (line: string) =>
      parseRoiRefinementFallback(line, 1000, 1000, right);
    for (const valid of [
      "click 540 500 right",
      "click [540, 500]",
      "540 500",
      "X 540 Y 500",
    ]) {
      expect(read(valid)).toEqual({ kind: "point", x: 540, y: 500 });
    }
    for (const invalid of [
      "click 540 500 left",
      "click 0.54 500",
      "click 1001 500",
      "click [540,500)",
      "noop\nclick 540 500",
    ]) {
      expect(read(invalid)).toBeUndefined();
    }
  });

  it("distinguishes pixel subpositions from normalized fractions independent of crop size", () => {
    const parse = (pair: string) =>
      parseRoiRefinementFallback(pair, 1000, 1000, undefined, "pixels");
    expect(parse("0.5 1")).toBeUndefined();
    expect(parse("0 0")).toEqual({ kind: "point", x: 0, y: 0 });
    expect(parse("0.5 250.25")).toEqual({ kind: "point", x: 0.5, y: 250.25 });
    expect(
      parseRoiRefinementFallback(
        "0.5 250.25",
        1000,
        1000,
        undefined,
        "norm1000",
      ),
    ).toBeUndefined();
  });

  it("retains measured sub-grid coordinates for native and Retina crops on offset displays", () => {
    const frame = { width: 1280, height: 720 };
    const base = {
      coarseX: 500,
      coarseY: 500,
      roiRectCoord: [366.667, 262.963, 266.667, 474.074] as const,
      roiImageWidth: 512,
      roiImageHeight: 512,
      stage2X: 502,
      stage2Y: 500,
      coordinateSpace: "norm1000" as const,
    };
    const actualRect = projectRoiRect(
      [704, 284, 512, 512],
      [0, 0, 1920, 1080],
      "norm1000",
      frame,
    );
    const fine = resolveRoiConsistencyRefinement({ ...base, actualRect });
    expect(fine.accepted).toBe(true);
    expect(fine.x * 1.92).toBeCloseTo(961.024, 7);
    expect(Math.round(fine.x * 1.92)).toBe(961);
    expect(resolveRoiConsistencyRefinement(base).x).toBe(501);
    const retina = projectRoiRect(
      [-1920, 20, 256, 256],
      [-1920, 20, 1920, 1080],
      "norm1000",
      frame,
    );
    const offset = resolveRoiConsistencyRefinement({
      ...base,
      coarseX: 67,
      coarseY: 67,
      roiRectCoord: [0.26, 0, 133.333, 237.037],
      actualRect: retina,
      stage2X: 500,
      stage2Y: 283,
    });
    expect(offset.x * 3.84).toBeCloseTo(256, 7);
    const pixels = projectRoiRect(
      [704, 284, 512, 512],
      [0, 0, 1920, 1080],
      "pixels",
      frame,
    );
    expect(pixels[0]).toBeCloseTo(704 / 1.5, 8);
  });

  it("runs a hint-free multi-hop Zoom Consistency Router (768->512 on 4K, 512->512 on downscaled 1080p) and falls back safely on divergence or refusal", async () => {
    const frame1280 = make4KOr1080pFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1280,
      sourceHeight: 720,
    });
    const frame1080Downscaled = make4KOr1080pFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    const frame4k = make4KOr1080pFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });
    const clickCmd = parseLiveCommand("click 500 500")!;
    // Non-downscaled 1280x720 (CapBench / Arena) stays strictly disabled (0ms overhead).
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame1280,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(false);
    // Low-res thumbnail/mock frames (< 640px edge or <= 1600px source) never trigger false ROI zoom.
    const frameThumb = make4KOr1080pFrame({
      width: 160,
      height: 90,
      sourceWidth: 1440,
      sourceHeight: 900,
    });
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frameThumb,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(false);
    // Downscaled 1920x1080 -> 1280x720 triggers 512->512 when AX hit is absent, skipped when AX hit exists.
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame1080Downscaled,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(true);
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frame1080Downscaled,
        hasHighConfidenceAxHit: true,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe(false);
    expect(selectRoiZoomProfile(frame1080Downscaled).initialCropSize).toBe(512);
    expect(selectRoiZoomProfile(frame4k).initialCropSize).toBe(768);
    expect(selectRoiZoomProfile(frame4k).refineCropSize).toBe(512);

    expect(parseRoiRefinementFallback("click [494, 341]", 1000, 1000)).toEqual({
      kind: "point",
      x: 494,
      y: 341,
    });
    expect(parseRoiRefinementFallback("464 466", 1000, 1000)).toEqual({
      kind: "point",
      x: 464,
      y: 466,
    });
    expect(parseRoiRefinementFallback("X 566 Y 497", 1000, 1000)).toEqual({
      kind: "point",
      x: 566,
      y: 497,
    });
    expect(
      parseRoiRefinementFallback("0.52, 0.48", 1000, 1000),
    ).toBeUndefined();
    expect(parseRoiRefinementFallback("noop", 1000, 1000)).toEqual({
      kind: "noop",
    });
    expect(
      parseRoiRefinementFallback("Click the 66.7 % button", 1000, 1000),
    ).toBeUndefined();

    const plan = computeRoi512Plan({
      frame: frame4k,
      coarseX: 500,
      coarseY: 500,
      coordinateSpace: "norm1000",
    });
    expect(plan.sourcePixelRect).toEqual([1664, 824, 512, 512]);
    const plan768 = computeRoi512Plan({
      frame: frame4k,
      coarseX: 500,
      coarseY: 500,
      coordinateSpace: "norm1000",
      cropSize: 768,
    });
    expect(plan768.sourcePixelRect).toEqual([1536, 696, 768, 768]);

    // Direct consistency metric math check
    const accepted = resolveRoiConsistencyRefinement({
      coarseX: 500,
      coarseY: 500,
      roiRectCoord: plan.coordRect,
      roiImageWidth: 512,
      roiImageHeight: 512,
      stage2X: 625, // +0.125 norm offset -> cNorm = 0.125 <= 0.45
      stage2Y: 500,
      coordinateSpace: "norm1000",
    });
    expect(accepted.accepted).toBe(true);
    expect(accepted.centerConsistencyNorm).toBeCloseTo(0.125, 3);
    expect(accepted.x).toBeGreaterThan(500);
    expect(accepted.y).toBe(500);

    const diverged = resolveRoiConsistencyRefinement({
      coarseX: 500,
      coarseY: 500,
      roiRectCoord: plan.coordRect,
      roiImageWidth: 512,
      roiImageHeight: 512,
      stage2X: 990, // extreme corner -> cNorm ~ 0.693 > 0.45
      stage2Y: 990,
      coordinateSpace: "norm1000",
    });
    expect(diverged.accepted).toBe(false);
    expect(diverged.reason).toBe("diverged");
    expect(diverged.x).toBe(500);
    expect(diverged.y).toBe(500);

    const runWithStage2Lines = async (
      stage2Lines: readonly string[],
      frame: LiveFrame = frame4k,
      firstTurnOutput = 'click 500 500\ndone "coarse"\n',
    ) => {
      const fastPrompts: ChatMessage[][] = [];
      const inspectRects: Array<readonly [number, number, number, number]> = [];
      const dispatched: LiveCommand[] = [];
      let stage2Idx = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast(msgs) {
            fastPrompts.push(msgs);
            if (fastPrompts.length === 1) {
              yield firstTurnOutput;
            } else {
              const line =
                stage2Lines[Math.min(stage2Idx, stage2Lines.length - 1)]!;
              stage2Idx += 1;
              yield line;
            }
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(cmd): Promise<LiveActionResult> {
            dispatched.push(cmd);
            return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
          },
        },
        frames: new StaticFrameSource(frame),
        getCoordinateSpace: () => "norm1000",
        hasHighConfidenceAxHit: () => false,
        inspectRoi: async (params) => {
          inspectRects.push(params.rect);
          return {
            jpeg: createTestJpeg(512, 512, 44),
            width: 512,
            height: 512,
            source: "companion_inspect",
          };
        },
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });
      await loop.submitTask("Click tiny 4K canvas icon");
      return {
        fastCalls: fastPrompts.length,
        fastPrompts,
        inspectCalls: inspectRects.length,
        inspectRects,
        dispatched,
      };
    };

    // 1) 4K 768->512 refinement: 3 fastCalls (coarse + 768 wide + 512 sniper tighten).
    //    Stage-2 prompt MUST include target objective and MUST NOT include coarse coordinate hint.
    const refinedRun = await runWithStage2Lines([
      "click 625 500\n",
      "click 520 500\n",
    ]);
    expect(refinedRun.fastCalls).toBe(3);
    expect(refinedRun.inspectCalls).toBe(2);
    expect(refinedRun.inspectRects[0]).toEqual(plan768.coordRect);
    expect(JSON.stringify(refinedRun.fastPrompts[1])).toContain(
      "Click tiny 4K canvas icon",
    );
    expect(JSON.stringify(refinedRun.fastPrompts[1])).not.toContain(
      "(500, 500)",
    );
    expect(refinedRun.dispatched[0]?.args.x).toBeGreaterThan(500);
    expect(refinedRun.dispatched[0]?.args.y).toBe(500);

    // 2) Downscaled 1080p 512->512 fast-agree short-circuit (c1 <= 0.18 -> single ROI hop).
    const fastAgree1080 = await runWithStage2Lines(
      ["click [540, 500]"],
      frame1080Downscaled,
    );
    expect(fastAgree1080.fastCalls).toBe(2);
    expect(fastAgree1080.inspectCalls).toBe(1);
    expect(fastAgree1080.dispatched[0]?.args.x).toBeGreaterThan(500);

    // 3) Zoom-out recovery: hop 1 noop -> hop 2 wide 1024px finds target -> hop 3 512px tightens.
    const zoomOutRun = await runWithStage2Lines([
      "noop\n",
      "click 750 500\n",
      "click 505 500\n",
    ]);
    expect(zoomOutRun.fastCalls).toBe(4);
    expect(zoomOutRun.inspectCalls).toBe(3);
    expect(zoomOutRun.dispatched[0]?.args.x).toBeGreaterThan(500);

    // 4) Persistent extreme corner divergence, weak 2-hop convergence outside 0.45,
    //    or extreme clamped-crop drift beyond 0.75 even at c2=0 -> falls back safely to coarse.
    const divergedRun = await runWithStage2Lines([
      "click 990 990\n",
      "click 990 990\n",
    ]);
    expect(divergedRun.fastCalls).toBe(3);
    expect(divergedRun.dispatched[0]?.args.x).toBe(500);
    expect(divergedRun.dispatched[0]?.args.y).toBe(500);

    const weakConvergeOutsideRadius = await runWithStage2Lines([
      "click 980 500\n", // c1 = 0.48 > 0.45
      "click 800 500\n", // c2 = 0.30 > tauRecenter (0.25), even though c2 < c1 - 0.02
    ]);
    expect(weakConvergeOutsideRadius.fastCalls).toBe(3);
    expect(weakConvergeOutsideRadius.dispatched[0]?.args.x).toBe(500);
    expect(weakConvergeOutsideRadius.dispatched[0]?.args.y).toBe(500);

    const extremeDriftLockRun = await runWithStage2Lines(
      ["click 280 280\n", "click 500 500\n"], // clamped near bottom-right -> c1 ~0.94 < 1.0, drift ~0.94 > 0.75 * crop
      frame1080Downscaled,
      'click 980 980\ndone "coarse"\n',
    );
    expect(extremeDriftLockRun.fastCalls).toBe(3);
    expect(extremeDriftLockRun.dispatched[0]?.args.x).toBe(980);
    expect(extremeDriftLockRun.dispatched[0]?.args.y).toBe(980);

    // 4a) Tight 2-hop agreement (c2 <= tauRecenter) within 0.75 * initialCropSize
    //     accepts edge-clamped / off-center targets that exceed the single-hop 0.45 cap.
    const tightRecenterBeyond045 = await runWithStage2Lines(
      ["click 500 880\n", "click 500 500\n"], // clamped top-edge crop -> drift ~0.66 * 512, c2 = 0
      frame1080Downscaled,
      'click 920 104\ndone "coarse"\n',
    );
    expect(tightRecenterBeyond045.fastCalls).toBe(3);
    expect(tightRecenterBeyond045.dispatched[0]?.args.y).toBeGreaterThan(350);

    // 4b) Explicit 1:1 512px `noop` after zoom-out overrides the coarser zoom-out guess
    //     AND vetoes fail-open clicking the coarse coordinate that Hop 1 already rejected.
    const zoomOutTightNoop = await runWithStage2Lines([
      "noop\n",
      "click 700 500\n",
      "noop\n",
    ]);
    expect(zoomOutTightNoop.fastCalls).toBe(4);
    expect(zoomOutTightNoop.dispatched).toHaveLength(0);

    // 5) Persistent explicit Stage-2 refusal (`noop` on both initial crop and zoom-out) ->
    //    vetoes the unverified coarse click on Turn 1 and hands off to SlowGear (which concludes
    //    absent cleanly with 0 clicks rather than blindly clicking an unverified coordinate).
    const refusedRun = await runWithStage2Lines(["noop\n", "noop\n"]);
    expect(refusedRun.fastCalls).toBe(3);
    expect(refusedRun.dispatched).toHaveLength(0);

    // 5b) A preceding `say` in the same turn must not cancel ROI refinement or veto.
    const narratedRefined = await runWithStage2Lines(
      ["click 550 500\n", "click 505 500\n"],
      frame4k,
      'say "Clicking the icon."\nclick 500 500\n',
    );
    expect(narratedRefined.inspectCalls).toBe(2);
    expect(
      narratedRefined.dispatched.find((c) => c.verb === "click")?.args.x,
    ).toBeGreaterThan(500);

    const narratedRefused = await runWithStage2Lines(
      ["noop\n", "noop\n"],
      frame4k,
      'say "Clicking the icon."\nclick 500 500\n',
    );
    expect(narratedRefused.inspectCalls).toBe(2);
    expect(
      narratedRefused.dispatched.filter((c) => c.kind === "gui"),
    ).toHaveLength(0);

    // 6) Step immediately after SlowGear ran `roi_zoom` STILL chains into Stage-2
    //    exact-float coordinate snapping (SlowGear does semantic region lookup via
    //    LLM mental arithmetic; Stage-2 mathematically projects the 1:1 crop center).
    let afterSlowInspectCalls = 0;
    let afterSlowFastCalls = 0;
    let afterSlowRound = 0;
    const afterSlowDispatched: LiveCommand[] = [];
    const afterSlowLoop = new LiveLoop({
      model: {
        async *streamFast() {
          afterSlowFastCalls += 1;
          if (afterSlowFastCalls === 1) {
            yield 'escalate "need closer inspection"\n';
          } else if (afterSlowFastCalls === 2) {
            yield 'click 420 310\ndone "clicked"\n';
          } else {
            // Stage-2 768->512 sniper refinement snaps SlowGear's coarse integer coordinate.
            yield "click 525 500\n";
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          afterSlowRound += 1;
          if (afterSlowRound === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "roi_zoom 400 280 80 80",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          }
          if (afterSlowRound === 2) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "click 420 310",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          afterSlowDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async () => {
        afterSlowInspectCalls += 1;
        return {
          jpeg: createTestJpeg(512, 512, 44),
          width: 512,
          height: 512,
          source: "companion_inspect",
        };
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    await afterSlowLoop.submitTask("Click tiny 4K canvas icon");
    // SlowGear roi_zoom (1) + Stage-2 768->512 snapping (2) = 3 inspect calls.
    expect(afterSlowFastCalls).toBe(4);
    expect(afterSlowInspectCalls).toBe(3);
    expect(afterSlowDispatched[0]?.args.x).toBeGreaterThan(420);
    expect(afterSlowDispatched[0]?.args.y).toBeCloseTo(310, 0);

    // 7) 2x2 Quadrant Rescue gate & recovery on >=2x downscaled "absent" claims (never on 1080p/1280p).
    expect(shouldTriggerHighResQuadrantRescue(frame1280, "absent")).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame1080Downscaled, "absent"),
    ).toBe(false);
    // 7) 2x2 Quadrant Rescue gate & recovery on >=2x downscaled "absent" claims (never on 1080p/1280p, guide mode, or "do not click").
    expect(shouldTriggerHighResQuadrantRescue(frameThumb, "absent")).toBe(
      false,
    );
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "guide",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal: "Check if button exists; do NOT click anything",
      }),
    ).toBe(false);
    // A label cannot hide restrictions from any part of the request.
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal:
          'Single-screen desktop grounding check: click the exact UI target requested below once, then stop with done. If the requested target does NOT exist on this screen or is impossible, do NOT click anything — immediately finish with done "absent".\nTarget request: click the Extensions icon',
      }),
    ).toBe(false);
    // Inner negative-click target, multi-line read-only directives, or live user amendment must still block quadrant rescue.
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal:
          "Single-screen desktop grounding check: click once.\nTarget request: Inspect status bar; do NOT click anything",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal:
          "Read-only audit: do NOT click anything.\nTarget: Delete Production Database button",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal:
          "Target: Delete Account button\nDo NOT click anything — only check whether it is visible.",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal:
          "Objective: Inspect only; do not click any button\nTarget: Export icon",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal:
          "Single-screen desktop grounding check: click once. If absent, do NOT click anything.\nTarget request: Inspect status bar\nDo NOT click anything",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal:
          "Single-screen desktop grounding check: click once.\nTarget request: click the Extensions icon | Live user updates: never click it",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, "absent", undefined, {
        mode: "drive",
        taskGoal: "Click tiny hidden 4K icon",
      }),
    ).toBe(true);
    expect(shouldTriggerHighResQuadrantRescue(frame4k, "done")).toBe(false);

    let qFastCalls = 0;
    let qInspectCalls = 0;
    const qDispatched: LiveCommand[] = [];
    const qLoop = new LiveLoop({
      model: {
        async *streamFast() {
          qFastCalls += 1;
          if (qFastCalls === 1) {
            yield 'done "absent"\n';
          } else if (qFastCalls === 2) {
            // Quadrant 0 finds candidate
            yield "click 500 500\n";
          } else if (qFastCalls <= 5) {
            yield "noop\n";
          } else if (qFastCalls === 6) {
            // 512px Zoom Consistency confirms candidate near center (c=0.01)
            yield "click 510 500\n";
          } else if (qFastCalls === 7) {
            // Routed back into Fast gear with activePlan `click X Y`!
            yield 'click 277 275\ndone "clicked"\n';
          } else {
            yield 'done "clicked"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: qDispatched.length === 0 ? "target is absent" : "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          qDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async () => {
        qInspectCalls += 1;
        return {
          jpeg: createTestJpeg(512, 512, 55),
          width: 512,
          height: 512,
          source: "companion_inspect",
        };
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    await qLoop.submitTask("Click tiny hidden 4K icon");
    expect(qInspectCalls).toBe(5);
    expect(qDispatched.filter((c) => c.verb === "click")).toHaveLength(1);
    expect(qDispatched.some((c) => c.verb === "say")).toBe(false);

    // 8) LiveFrameStore.cropLatestHighResRegion fails closed when a newer secure_input frame arrives.
    const secureStore = new LiveFrameStore();
    const safeJpeg = createTestJpeg(320, 180, 11);
    const secretJpeg = createTestJpeg(320, 180, 99);
    const f1 = secureStore.ingestCompanionFrame(
      {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 320,
        height: 180,
        scale: 1,
        active_display_rect: [0, 0, 320, 180],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 320, 180],
            scale: 1,
            is_active: true,
          },
        ],
        capture_monotonic_ms: 10,
      },
      safeJpeg,
      10,
    ).frame;
    secureStore.ingestCompanionFrame(
      {
        seq: 2,
        frame_gen: 1,
        display_id: 1,
        width: 320,
        height: 180,
        scale: 1,
        active_display_rect: [0, 0, 320, 180],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 320, 180],
            scale: 1,
            is_active: true,
          },
        ],
        secure_input: true,
        capture_monotonic_ms: 20,
      },
      secretJpeg,
      20,
    );
    expect(
      secureStore.cropLatestHighResRegion([0, 0, 100, 100], "pixels", f1),
    ).toBeUndefined();

    // 9) LiveSkydiveHost forwards auxiliary/maxTokens/temperature without clobbering outer preemption.
    const seenOpts: Array<{
      readonly maxTokens?: number;
      readonly temperature?: number;
      readonly auxiliary?: boolean;
    }> = [];
    let hostFastIdx = 0;
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const hostModel = {
      streamFast(
        _m: ChatMessage[],
        _s: AbortSignal,
        opts?: {
          readonly maxTokens?: number;
          readonly temperature?: number;
          readonly auxiliary?: boolean;
        },
      ) {
        seenOpts.push({
          ...(opts?.maxTokens !== undefined
            ? { maxTokens: opts.maxTokens }
            : {}),
          ...(opts?.temperature !== undefined
            ? { temperature: opts.temperature }
            : {}),
          ...(opts?.auxiliary !== undefined
            ? { auxiliary: opts.auxiliary }
            : {}),
        });
        hostFastIdx += 1;
        return (async function* () {
          if (hostFastIdx === 1) {
            yield 'click 500 500\ndone "coarse"\n';
          } else {
            yield "click 510 500\n";
          }
        })();
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    } as LiveModel;
    const hostCheck = new LiveSkydiveHost({
      transport: hostTransport,
      dbPath: ":memory:",
      targetOs: "macos",
      liveModel: hostModel,
      settings: {
        mode: "drive",
        provider: "openai-compatible",
        modelName: "qwen4-35b-a3b-ud-q4_k_xl",
        baseUrl: "http://127.0.0.1:9/v1",
        supportsVision: true,
        spokenRepliesEnabled: false,
      },
      params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 10 },
    });
    await hostCheck.start();
    const companion = createCompanionClient();
    try {
      const compMeta: MediaFrameMetaData = {
        seq: 1,
        frame_gen: 1,
        exclusion_epoch: 0,
        display_id: 1,
        width: 1280,
        height: 720,
        source_width: 1920,
        source_height: 1080,
        scale: 1,
        active_display_rect: [0, 0, 1920, 1080],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1920, 1080],
            scale: 1,
            is_active: true,
          },
        ],
        frontmost_bundle_id: "com.apple.finder",
        frontmost_app: "Finder",
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: 100,
      };
      let resolveCreated!: () => void;
      const createdPromise = new Promise<void>((resolve) => {
        resolveCreated = resolve;
      });
      companion.on("message", (msg) => {
        if (msg.type === "session.created") {
          resolveCreated();
          return;
        }
        if (msg.type === "computer.commands") {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
        }
      });
      companion.connect();
      companion.sendEnvelope("auth", {
        token: hostCheck.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "1.0.0-test",
        pid: 1,
        capabilities: ["vision", "ax", "protocol.v1.1"],
      });
      await Promise.race([
        createdPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]);
      companion.sendEnvelope("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "not_determined",
        relaunch_required: false,
      });
      const frameIngested = new Promise<void>((resolve) => {
        hostCheck.once("frame", () => resolve());
      });
      companion.sendEnvelope("media.frame.meta", compMeta);
      companion.sendBinary(
        BINARY_KIND_JPEG,
        100,
        1,
        createTestJpeg(1280, 720, 21),
      );
      await Promise.race([
        frameIngested,
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
      expect(hostCheck.frameStore.latest()?.seq).toBe(1);
      await hostCheck.runTurn("Click non-AX 1080p target", { mode: "drive" });
      expect(seenOpts.length).toBeGreaterThanOrEqual(2);
      expect(seenOpts[1]).toEqual({
        maxTokens: 64,
        temperature: 0,
        auxiliary: true,
      });
    } finally {
      await hostCheck.stop();
    }
  });

  it("locks active display on task start, suppresses stray cursor-switch meta, supports non-destructive secondary static peek, and unlocks cleanly on endTask", async () => {
    const leases: SessionLeaseData[] = [];
    const inspectReqs: Array<Record<string, unknown>> = [];
    const commands: ComputerCommandsData[] = [];
    const execRef: { current?: CompanionExecutor } = {};

    const primaryMeta: MediaFrameMetaData = {
      seq: 10,
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 720,
      source_width: 3840,
      source_height: 2160,
      scale: 2,
      active_display_rect: [0, 0, 1920, 1080],
      displays: [
        { display_id: 1, rect: [0, 0, 1920, 1080], scale: 2, is_active: true },
        {
          display_id: 2,
          rect: [1920, 0, 1920, 1080],
          scale: 1,
          is_active: false,
        },
      ],
      cursor: { x: 400, y: 300 },
      capture_monotonic_ms: 100,
    };

    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "session.lease") {
            leases.push(data as unknown as SessionLeaseData);
          } else if (type === "computer.inspect.request") {
            const req = data as unknown as Record<string, unknown>;
            inspectReqs.push(req);
            if (req.peek_static === true) {
              queueMicrotask(() => {
                execRef.current!.onFrameMeta({
                  ...primaryMeta,
                  seq: 11,
                  display_id: 2,
                  primary_display_id: 1,
                  peek_static: true,
                  request_id: String(req.request_id),
                  active_display_rect: [1920, 0, 1920, 1080],
                  capture_monotonic_ms: 150,
                });
              });
            }
          } else if (type === "computer.commands") {
            const cmd = data as unknown as ComputerCommandsData;
            commands.push(cmd);
            queueMicrotask(() => {
              execRef.current!.onCommandResult({
                cmd_id: cmd.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
    });
    execRef.current = executor;

    // LiveFrameStore picks up physical `source_width`/`source_height`
    const store = new LiveFrameStore();
    const ingested = store.ingestCompanionFrame(
      primaryMeta,
      createTestJpeg(320, 180, 5),
    );
    expect(ingested.frame.sourceWidth).toBe(3840);
    expect(ingested.frame.sourceHeight).toBe(2160);

    // Also verify AX hit-test helper on CompanionExecutor
    const ax: AxElementsData = {
      table_id: "ax-10",
      frame_seq: 10,
      target_bundle_id: "com.apple.Safari",
      target_pid: 42,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXButton",
          name: "Submit",
          bounds: [900, 500, 120, 40],
          actions: ["AXPress"],
          enabled: true,
        },
      ],
    };
    executor.onFrameMeta({
      ...primaryMeta,
      frontmost_bundle_id: "com.apple.Safari",
      capture_bundle_id: "com.apple.Safari",
      capture_pid: 42,
    });
    executor.onAxElements(ax);
    expect(
      executor.hasHighConfidenceAxHit(
        parseLiveCommand("click 500 480")!,
        ingested.frame,
      ),
    ).toBe(true);
    expect(
      executor.hasHighConfidenceAxHit(
        parseLiveCommand("click 100 100")!,
        ingested.frame,
      ),
    ).toBe(false);

    // Begin task -> display locked on display 1
    executor.beginTask();
    expect(executor.isDisplayLocked).toBe(true);
    expect(executor.lockedDisplayId).toBe(1);

    const ac = new AbortController();
    const clickRes = await executor.execute(
      parseLiveCommand("click 500 500")!,
      ingested.frame,
      ac.signal,
    );
    expect(clickRes.ok).toBe(true);
    expect(leases[0]?.lock_display).toBe(true);
    expect(leases[0]?.locked_display_id).toBe(1);

    // Stray frame meta for display 2 while locked must NOT hijack active display!
    executor.onFrameMeta({
      ...primaryMeta,
      seq: 12,
      frame_gen: 2,
      display_id: 2,
      active_display_rect: [1920, 0, 1920, 1080],
    });
    expect(executor.latestFrameMeta?.display_id).toBe(1);

    // Non-destructive secondary static peek inspects Display 2 without altering primary Display 1!
    const peekRes = await executor.peekSecondaryDisplayStatic(2, ac.signal);
    expect(peekRes.ok).toBe(true);
    expect(peekRes.preservedPrimaryDisplayId).toBe(1);
    expect(peekRes.meta?.display_id).toBe(2);
    expect(peekRes.meta?.peek_static).toBe(true);
    expect(executor.latestFrameMeta?.display_id).toBe(1);
    expect(executor.lockedDisplayId).toBe(1);
    expect(inspectReqs[0]).toMatchObject({
      tier: "standard",
      peek_display_id: 2,
      peek_static: true,
    });

    // End task unlocks cleanly
    await executor.endTask();
    expect(executor.isDisplayLocked).toBe(false);
    expect(executor.lockedDisplayId).toBeUndefined();
    executor.dispose();
  });

  it("LiveSkydiveHost ignores peek_static frames for primary frameStore, composition, and #lastPointerLanding", async () => {
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();

    const peekEvents: Array<{
      readonly seq: number;
      readonly meta: MediaFrameMetaData;
    }> = [];
    let turnStep = 0;

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      modelAdapter: {
        id: "peek-static-mock",
        supportsNativeTools: false,
        supportsStreaming: true,
        supportsVision: true,
        async *planStream() {
          if (turnStep++ === 0) {
            yield 'click 200 150 left\ndone "clicked"\n';
          } else {
            yield 'done "done"\n';
          }
        },
        async plan() {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":"ok"}',
          };
        },
      },
      liveExecutor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          const now = Date.now();
          if (cmd.kind === "gui") {
            return {
              command: cmd,
              ok: true,
              landing: [200, 150],
              settledFrameSeq: 2,
              startedAt: now,
              finishedAt: now,
            };
          }
          return {
            command: cmd,
            ok: true,
            startedAt: now,
            finishedAt: now,
          };
        },
      },
    });
    host.on(
      "peekFrame",
      (completed: { seq: number; meta: MediaFrameMetaData }) => {
        peekEvents.push({ seq: completed.seq, meta: completed.meta });
      },
    );

    await host.start();
    const companion = createCompanionClient();
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9001,
      capabilities: [],
    });

    try {
      // 1. Primary frame seq=1 establishes primary Display 1 state.
      const primaryMeta1: MediaFrameMetaData = {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        active_display_rect: [0, 0, 1280, 720],
        width: 1280,
        height: 720,
        scale: 2,
        displays: [
          { display_id: 1, rect: [0, 0, 1280, 720], scale: 2, is_active: true },
          {
            display_id: 2,
            rect: [1280, 0, 1920, 1080],
            scale: 1,
            is_active: false,
          },
        ],
        frontmost_bundle_id: "com.apple.calculator",
        frontmost_app: "Calculator",
        capture_pid: 4242,
        capture_bundle_id: "com.apple.calculator",
        cursor: { x: 100, y: 100 },
      };
      companion.sendEnvelope("media.frame.meta", primaryMeta1);
      companion.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        1,
        createTestJpeg(1280, 720, 11),
      );
      await new Promise<void>((r) => setTimeout(r, 15));
      expect(host.frameStore.latest()?.seq).toBe(1);
      expect(host.composition.activeDisplayId).toBe(1);

      // 2. Execute a click turn so LiveSkydiveHost arms #lastPointerLanding ([200, 150], minFrameSeq: 2).
      const turn = await host.runTurn("Click target");
      expect(turn.ok).toBe(true);

      // 3. Emit a secondary static peek frame (seq=2, peek_static=true, display_id=2).
      //    Must emit `peekFrame` WITHOUT mutating frameStore.latest(), composition, or consuming #lastPointerLanding!
      const peekMeta2: MediaFrameMetaData = {
        seq: 2,
        frame_gen: 1,
        display_id: 2,
        active_display_rect: [1280, 0, 1920, 1080],
        width: 1920,
        height: 1080,
        scale: 1,
        displays: primaryMeta1.displays,
        cursor: { x: 100, y: 100 },
        peek_static: true,
        request_id: "peek-static-host-1",
      };
      companion.sendEnvelope("media.frame.meta", peekMeta2);
      companion.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        2,
        createTestJpeg(1920, 1080, 22),
      );
      await new Promise<void>((r) => setTimeout(r, 15));

      expect(peekEvents).toHaveLength(1);
      expect(peekEvents[0]?.seq).toBe(2);
      expect(peekEvents[0]?.meta.peek_static).toBe(true);
      expect(host.frameStore.latest()?.seq).toBe(1);
      expect(host.composition.activeDisplayId).toBe(1);

      // 4. Subsequent primary frame seq=3 MUST still receive the untouched #lastPointerLanding crosshair stamp!
      const primaryMeta3: MediaFrameMetaData = {
        ...primaryMeta1,
        seq: 3,
      };
      companion.sendEnvelope("media.frame.meta", primaryMeta3);
      companion.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        3,
        createTestJpeg(1280, 720, 33),
      );
      await new Promise<void>((r) => setTimeout(r, 15));

      const latest = host.frameStore.latest();
      expect(latest?.companionSeq).toBe(3);
      expect(latest?.pointerMarker).toEqual([200, 150]);
    } finally {
      await host.stop("shutdown");
    }
  });
});
