import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  CompanionExecutor,
  LiveLoop,
  NearPointClickWindow,
  createInMemoryCompanionTransportPair,
  isSingleTargetClickGoal,
  parseLiveCommand,
  shouldTriggerConditional4KRoiZoom,
  shouldTriggerHighResQuadrantRescue,
  type LiveActionResult,
  type LiveCommand,
  type LiveExecutor,
  type LiveFrame,
  type LiveFrameSource,
  type LiveFreshFrameResult,
  type LiveSlowCompletion,
} from "../packages/core/src/index.js";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};

function makeSolidJpeg(fill: number): Uint8Array {
  const w = 64;
  const h = 48;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = fill;
    rgba[i * 4 + 1] = fill;
    rgba[i * 4 + 2] = fill;
    rgba[i * 4 + 3] = 255;
  }
  const encoded = jpegJs.encode({ width: w, height: h, data: rgba }, 75);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeDownscaledRetinaFrame(
  seq: number,
  lumaFill: number,
): LiveFrame {
  return {
    seq,
    companionSeq: seq,
    frameGen: 1,
    ts: seq * 1_000,
    jpeg: makeSolidJpeg(lumaFill),
    width: 1280,
    height: 831,
    sourceWidth: 3024,
    sourceHeight: 1964,
  };
}

class SequenceFrameSource implements LiveFrameSource {
  #frames: LiveFrame[];
  #idx = 0;

  constructor(frames: LiveFrame[]) {
    this.#frames = frames;
  }

  latest(): LiveFrame | undefined {
    return this.#frames[Math.min(this.#idx, this.#frames.length - 1)];
  }

  async capture(): Promise<LiveFrame | undefined> {
    return this.latest();
  }

  async waitFresh(): Promise<LiveFreshFrameResult> {
    if (this.#idx < this.#frames.length - 1) {
      this.#idx += 1;
    }
    return { frame: this.latest(), fresh: true };
  }
}

describe("WHI-2014: Multi-step 4K ROI gating, ax.verified hint freshness, and progress-aware stall Slow", () => {
  it("gates stateless 4K ROI and quadrant rescue away from free-text multi-step goals on Step 1 and Step > 1 while preserving ScreenSpot-Pro / OSWorld-G", () => {
    const frameRetina = makeDownscaledRetinaFrame(1, 100);
    const clickCmd = parseLiveCommand("click 487 429")!;

    // Explicit single-target grounding prompts (ScreenSpot-Pro / OSWorld-G) MUST stay enabled on Step 1.
    expect(
      isSingleTargetClickGoal(
        "Single-screen desktop grounding check: click once.\nTarget request: 12x12 grid button",
      ),
    ).toBe(true);
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frameRetina,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
        hasPriorTaskActions: false,
        hasActivePlan: false,
        targetGoal:
          "Single-screen desktop grounding check.\nTarget request: Export icon",
      }),
    ).toBe(true);

    // Direct single-click free-text goals stay enabled on Step 1 (including buttons named "Next").
    expect(isSingleTargetClickGoal("Click tiny hidden 4K icon")).toBe(true);
    expect(isSingleTargetClickGoal("Click the 'Next' button")).toBe(true);
    expect(isSingleTargetClickGoal("Click the icon next to Settings")).toBe(
      true,
    );
    expect(isSingleTargetClickGoal("帮我点一下右上角设置图标")).toBe(true);

    // Multi-step / workflow / arithmetic goals MUST be rejected even on Step 1 (`hasPriorTaskActions = false`).
    for (const goal of [
      "计算 12×12",
      "打开设置关闭蓝牙",
      "在飞书里给张三发消息说晚上见",
      "Click Search and type weather",
      "点击搜索框然后输入小红书",
      "点击搜索框输入小红书",
      "关闭弹窗后点击保存",
      "Click 'New Message', write 'hello', send it",
      "Objective: Open Settings and disable Bluetooth",
    ]) {
      expect(isSingleTargetClickGoal(goal)).toBe(false);
      expect(
        shouldTriggerConditional4KRoiZoom({
          command: clickCmd,
          frame: frameRetina,
          hasHighConfidenceAxHit: false,
          isMotionTurn: false,
          isTaskKind: true,
          isSpeculative: false,
          hasPriorTaskActions: false,
          hasActivePlan: false,
          targetGoal: goal,
        }),
      ).toBe(false);
      expect(
        shouldTriggerHighResQuadrantRescue(frameRetina, "absent", undefined, {
          mode: "drive",
          taskGoal: goal,
        }),
      ).toBe(false);
    }

    // Any step after a prior GUI action OR with an active Slow plan MUST skip stateless global-goal ROI.
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frameRetina,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
        hasPriorTaskActions: true,
        targetGoal: "Target request: Export icon",
      }),
    ).toBe(false);
    expect(
      shouldTriggerConditional4KRoiZoom({
        command: clickCmd,
        frame: frameRetina,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
        hasPriorTaskActions: false,
        hasActivePlan: true,
        targetGoal: "Click tiny hidden 4K icon",
      }),
    ).toBe(false);
  });

  it("never hijacks Retina multi-step calculator clicks with stateless global-goal 4K ROI on Step 1 or subsequent steps", async () => {
    const frames = [
      makeDownscaledRetinaFrame(1, 20),
      makeDownscaledRetinaFrame(2, 60),
      makeDownscaledRetinaFrame(3, 100),
      makeDownscaledRetinaFrame(4, 140),
      makeDownscaledRetinaFrame(5, 180),
    ];
    const scripted = [
      "click 487 429\n",
      "click 468 531\n",
      "click 490 531\n",
      'click 533 569\ndone "144"\n',
    ];
    let fastIdx = 0;
    let roiInspectCalls = 0;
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
          const line = scripted[Math.min(fastIdx, scripted.length - 1)]!;
          fastIdx += 1;
          yield line;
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
      frames: new SequenceFrameSource(frames),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async () => {
        roiInspectCalls += 1;
        return {
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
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

    const done = await loop.submitTask("计算 12×12");
    expect(done.status).toBe("completed");
    expect(roiInspectCalls).toBe(0);
    expect(dispatched.map((c) => [c.args.x, c.args.y])).toEqual([
      [487, 429],
      [468, 531],
      [490, 531],
      [533, 569],
    ]);
  });

  it("honors ax.verified in CompanionExecutor.hasHighConfidenceAxHit across advancing video frames until invalidated", () => {
    const pair = createInMemoryCompanionTransportPair();
    const executor = new CompanionExecutor({
      server: pair.hostTransport,
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      getActiveDisplayRect: () => [0, 0, 1512, 982],
      getDisplays: () => [
        { display_id: 1, rect: [0, 0, 1512, 982], scale: 2, is_active: true },
      ],
    });

    const baseMeta = {
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 831,
      scale: 2,
      active_display_rect: [0, 0, 1512, 982] as [number, number, number, number],
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 1512, 982] as [number, number, number, number],
          scale: 2,
          is_active: true,
        },
      ],
      frontmost_bundle_id: "com.apple.calculator",
      frontmost_app: "Calculator",
      capture_bundle_id: "com.apple.calculator",
      capture_pid: 4242,
      cursor: { x: 100, y: 100 },
    };

    executor.onFrameMeta({ ...baseMeta, seq: 1 });
    executor.onAxElements({
      table_id: "tbl-calc-1",
      frame_seq: 1,
      target_bundle_id: "com.apple.calculator",
      target_pid: 4242,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXButton",
          name: "All Clear",
          bounds: [700, 400, 80, 50],
          actions: ["AXPress"],
        },
      ],
    });

    const clickAc = parseLiveCommand("click 489 433")!; // maps to ~(739, 425) inside [700..780, 400..450]
    const frame1 = makeDownscaledRetinaFrame(1, 50);
    expect(executor.hasHighConfidenceAxHit(clickAc, frame1)).toBe(true);

    // New video frame arrives without new ax.elements -> stale until verified.
    executor.onFrameMeta({ ...baseMeta, seq: 2 });
    const frame2 = makeDownscaledRetinaFrame(2, 50);
    expect(executor.hasHighConfidenceAxHit(clickAc, frame2)).toBe(false);

    // Companion attests the tree is unchanged via ax.verified -> hint freshness restored!
    executor.onAxVerified({
      frame_seq: 2,
      table_id: "tbl-calc-1",
      target_pid: 4242,
      target_bundle_id: "com.apple.calculator",
      scan: { id: 2, generation: 1, revision: 1, started_ms: 10, finished_ms: 12 },
    });
    expect(executor.hasHighConfidenceAxHit(clickAc, frame2)).toBe(true);

    // Invalidation clears hint freshness immediately.
    executor.invalidateAx();
    expect(executor.hasHighConfidenceAxHit(clickAc, frame2)).toBe(false);
  });

  it("detects jittering near-point click loops without colliding adjacent calculator keys or double-taps, and wakes Slow after 4 zero-progress static GUI steps", async () => {
    const win = new NearPointClickWindow();
    // Adjacent calculator keys '1' (468,531) and '2' (490,531) are 22 norm1000 units apart -> NO false collision!
    expect(win.push({ verb: "click", x: 468, y: 531 }, 12, false)).toBe(0);
    expect(win.push({ verb: "click", x: 490, y: 531 }, 12, false)).toBe(0);
    // Double-tapping '0' (typing "100") -> 2 taps is allowed; only 3 consecutive no-progress near-clicks triggers!
    expect(win.push({ verb: "click", x: 468, y: 569 }, 12, false)).toBe(0);
    expect(win.push({ verb: "click", x: 470, y: 569 }, 12, false)).toBe(0);
    expect(win.push({ verb: "click", x: 467, y: 571 }, 12, false)).toBe(1);

    // Visible screen movement clears the window (clicking "Next" repeatedly while pages advance never false-fires).
    expect(win.push({ verb: "click", x: 500, y: 500 }, 12, true)).toBe(0);
    expect(win.push({ verb: "click", x: 501, y: 500 }, 12, false)).toBe(0);
    expect(win.push({ verb: "click", x: 499, y: 501 }, 12, false)).toBe(0);

    // End-to-end A: 4 consecutive distinct-coordinate clicks on a completely unchanged screen wake Slow at step 4.
    const identicalFrames = [
      makeDownscaledRetinaFrame(1, 80),
      makeDownscaledRetinaFrame(2, 80),
      makeDownscaledRetinaFrame(3, 80),
      makeDownscaledRetinaFrame(4, 80),
      makeDownscaledRetinaFrame(5, 80),
      makeDownscaledRetinaFrame(6, 80),
    ];
    let stepIdx = 0;
    let slowCalls = 0;
    const executedClicks: LiveCommand[] = [];
    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          stepIdx += 1;
          yield `click ${String(100 + stepIdx * 60)} 300\n`;
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "Stopped after detecting zero screen change",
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
          if (cmd.kind === "gui") executedClicks.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new SequenceFrameSource(identicalFrames),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => true,
      params: {
        fastBurstMaxSteps: 12,
        staticNoProgressSlowSteps: 4,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });

    const result = await loop.submitTask("点击未响应的面板");
    expect(result.status).toBe("completed");
    expect(result.steps).toBe(4);
    expect(executedClicks).toHaveLength(4);
    expect(slowCalls).toBe(1);

    // End-to-end B: 3 jittering clicks within <= 12 norm1000 radius wake Slow at step 3 (before staticNoProgressSlowSteps=4).
    const jitterCoords: ReadonlyArray<readonly [number, number]> = [
      [490, 457],
      [491, 458],
      [489, 460],
    ];
    let jitterIdx = 0;
    let jitterSlowCalls = 0;
    const jitterLoop = new LiveLoop({
      model: {
        async *streamFast() {
          const pt = jitterCoords[Math.min(jitterIdx, jitterCoords.length - 1)]!;
          jitterIdx += 1;
          yield `click ${String(pt[0])} ${String(pt[1])}\n`;
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          jitterSlowCalls += 1;
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "Stopped after near-point click loop",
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
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new SequenceFrameSource(identicalFrames),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => true,
      params: {
        fastBurstMaxSteps: 12,
        staticNoProgressSlowSteps: 6,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    const jitterRes = await jitterLoop.submitTask("计算 12×12");
    expect(jitterRes.status).toBe("completed");
    expect(jitterRes.steps).toBe(3);
    expect(jitterSlowCalls).toBe(1);
  });
});
