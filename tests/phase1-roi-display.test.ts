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
  resolveRoiConsistencyRefinement,
  shouldTriggerConditional4KRoiZoom,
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

  it("runs a single 512x512 1:1 native ROI pass on gated 4K non-AX targets and falls back safely on Stage-2 divergence or refusal", async () => {
    const frame4k = make4KOr1080pFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });
    const plan = computeRoi512Plan({
      frame: frame4k,
      coarseX: 500,
      coarseY: 500,
      coordinateSpace: "norm1000",
    });
    expect(plan.sourcePixelRect).toEqual([1664, 824, 512, 512]);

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

    const runWithStage2Line = async (stage2Line: string) => {
      const fastPrompts: ChatMessage[][] = [];
      const dispatched: LiveCommand[] = [];
      let inspectCalls = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast(msgs) {
            fastPrompts.push(msgs);
            if (fastPrompts.length === 1) {
              yield 'click 500 500\ndone "coarse"\n';
            } else {
              yield stage2Line;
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
        frames: new StaticFrameSource(frame4k),
        getCoordinateSpace: () => "norm1000",
        hasHighConfidenceAxHit: () => false,
        inspectRoi: async (params) => {
          inspectCalls += 1;
          expect(params.rect).toEqual(plan.coordRect);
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
        inspectCalls,
        dispatched,
      };
    };

    // 1) Accepted refinement: 2 fastCalls (coarse + single 512x512 ROI pass) -> refined coordinate executed.
    //    Stage-2 prompt MUST include the user's target objective and coarse estimate inside the crop.
    const refinedRun = await runWithStage2Line("click 625 500\n");
    expect(refinedRun.fastCalls).toBe(2);
    expect(refinedRun.inspectCalls).toBe(1);
    expect(JSON.stringify(refinedRun.fastPrompts[1])).toContain(
      "Click tiny 4K canvas icon",
    );
    expect(JSON.stringify(refinedRun.fastPrompts[1])).toContain("(500, 500)");
    expect(refinedRun.dispatched[0]?.args.x).toBe(accepted.x);
    expect(refinedRun.dispatched[0]?.args.y).toBe(500);

    // 2) Wildly diverging Stage-2 coordinate -> falls back safely to coarse (500, 500).
    const divergedRun = await runWithStage2Line("click 990 990\n");
    expect(divergedRun.fastCalls).toBe(2);
    expect(divergedRun.dispatched[0]?.args.x).toBe(500);
    expect(divergedRun.dispatched[0]?.args.y).toBe(500);

    // 3) Stage-2 refusal (`noop`) -> falls back safely to coarse (500, 500).
    const refusedRun = await runWithStage2Line("noop\n");
    expect(refusedRun.fastCalls).toBe(2);
    expect(refusedRun.dispatched[0]?.args.x).toBe(500);
    expect(refusedRun.dispatched[0]?.args.y).toBe(500);

    // 4) Step immediately after SlowGear reflection (`after_slow`) skips redundant automatic Stage-2 zoom.
    let afterSlowInspectCalls = 0;
    let afterSlowFastCalls = 0;
    const afterSlowDispatched: LiveCommand[] = [];
    const afterSlowLoop = new LiveLoop({
      model: {
        async *streamFast() {
          afterSlowFastCalls += 1;
          if (afterSlowFastCalls === 1) {
            yield 'escalate "need closer inspection"\n';
          } else {
            yield 'click 420 310\ndone "clicked"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          if (afterSlowFastCalls === 1) {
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
    expect(afterSlowFastCalls).toBe(2);
    expect(afterSlowInspectCalls).toBe(0);
    expect(afterSlowDispatched[0]?.args.x).toBe(420);
    expect(afterSlowDispatched[0]?.args.y).toBe(310);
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
    host.on("peekFrame", (completed: { seq: number; meta: MediaFrameMetaData }) => {
      peekEvents.push({ seq: completed.seq, meta: completed.meta });
    });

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
          { display_id: 2, rect: [1280, 0, 1920, 1080], scale: 1, is_active: false },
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
