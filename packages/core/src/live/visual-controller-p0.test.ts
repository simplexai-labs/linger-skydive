import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMPANION_CAPABILITIES,
  DEFAULT_HOST_CAPABILITIES,
  DEFAULT_VISUAL_PRIMITIVE_PROFILE,
  negotiateSkydiveCapabilities,
  validateCompanionMessage,
  validateHostMessage,
} from "../protocol/index.js";
import { LiveMetrics } from "./metrics.js";
import { computeActionTiming } from "./observation-time.js";

describe("P0 single-clock-domain action timing", () => {
  it("computes modelFrameAgeMs, executionFrameAgeMs, and nativeExecMs strictly in monotonic domain", () => {
    const timing = computeActionTiming({
      modelFrame: { captureMonotonicMs: 10_000 },
      observedFrame: { captureMonotonicMs: 12_250 },
      result: {
        startedMonotonicMs: 12_310,
        completedMonotonicMs: 12_345,
        localVisionProcessMs: 8.4,
      },
    });
    expect(timing).toEqual({
      tModelMs: 10_000,
      tObservedMs: 12_250,
      tDispatchMs: 12_310,
      tEffectMs: 12_345,
      modelFrameAgeMs: 2_310,
      executionFrameAgeMs: 60,
      nativeExecMs: 35,
      localVisionProcessMs: 8.4,
    });
  });

  it("prefers companion-reported observedMonotonicMs over host frame timestamp", () => {
    const timing = computeActionTiming({
      modelFrame: { captureMonotonicMs: 10_000 },
      observedFrame: { captureMonotonicMs: 12_100 },
      result: {
        observedMonotonicMs: 12_295,
        startedMonotonicMs: 12_310,
        completedMonotonicMs: 12_330,
      },
    });
    expect(timing.tObservedMs).toBe(12_295);
    expect(timing.executionFrameAgeMs).toBe(15);
    expect(timing.modelFrameAgeMs).toBe(2_310);
  });

  it("never derives ages when native monotonic timestamps are absent", () => {
    const timing = computeActionTiming({
      modelFrame: { captureMonotonicMs: undefined },
      observedFrame: { captureMonotonicMs: 5_000 },
      result: { startedMonotonicMs: undefined, completedMonotonicMs: 5_100 },
    });
    expect(timing.modelFrameAgeMs).toBeUndefined();
    expect(timing.executionFrameAgeMs).toBeUndefined();
    expect(timing.nativeExecMs).toBeUndefined();
    expect(timing.tEffectMs).toBe(5_100);
  });
});

describe("P0 LiveMetrics stage breakdown and separated FPS counters", () => {
  it("records firstCmd, frame ages, local vision processing, and separated pipeline FPS", () => {
    const metrics = new LiveMetrics();
    metrics.recordFastStepTiming({
      ttftMs: 420,
      firstCmdMs: 460,
      firstStep: true,
      visionJoined: true,
      modelDecodeMs: 90,
      actionExecMs: 35,
      modelFrameAgeMs: 2_100,
      executionFrameAgeMs: 45,
      localVisionProcessMs: 9.5,
    });
    metrics.recordVisualPipelineFrame("nativeCapture", 20);
    metrics.recordVisualPipelineFrame("localControl", 19.6);
    metrics.recordVisualPipelineFrame("jpegPublish", undefined, 1_000);
    metrics.recordVisualPipelineFrame("jpegPublish", undefined, 1_250);
    metrics.recordVisualPipelineFrame("jpegPublish", undefined, 1_500);
    metrics.recordVisualPipelineFrame("modelVisionOffer", undefined, 1_000);
    metrics.recordVisualPipelineFrame("modelVisionOffer", undefined, 1_500);

    const snap = metrics.snapshot();
    expect(snap.fastTtft?.stages?.firstCmd?.p50Ms).toBe(460);
    expect(snap.fastTtft?.stages?.modelFrameAge?.p50Ms).toBe(2_100);
    expect(snap.fastTtft?.stages?.executionFrameAge?.p50Ms).toBe(45);
    expect(snap.fastTtft?.stages?.localVisionProcess?.p50Ms).toBe(9.5);
    expect(snap.visualPipeline).toEqual({
      jpegPublishedFrames: 3,
      modelVisionOfferedFrames: 2,
      jpegPublishFps: 4,
      modelVisionOfferFps: 2,
      nativeCaptureFps: 20,
      localControlFps: 19.6,
    });

    metrics.reset();
    expect(metrics.snapshot().visualPipeline).toBeUndefined();
    expect(metrics.snapshot().fastTtft).toBeUndefined();
  });
});

describe("P0 visual_primitive_v1 negotiation and wire validation", () => {
  it("is not advertised by default prior to P2 wiring", () => {
    expect(DEFAULT_HOST_CAPABILITIES).not.toContain("visual_primitive_v1");
    expect(DEFAULT_COMPANION_CAPABILITIES).not.toContain("visual_primitive_v1");
    const neg = negotiateSkydiveCapabilities(
      DEFAULT_HOST_CAPABILITIES,
      DEFAULT_COMPANION_CAPABILITIES,
    );
    expect(neg.supportsVisualPrimitiveV1).toBe(false);
    expect(neg.visualPrimitives).toBeUndefined();
  });

  it("intersects declared visual primitive profiles across host and companion", () => {
    const neg = negotiateSkydiveCapabilities(
      [...DEFAULT_HOST_CAPABILITIES, "visual_primitive_v1"],
      [...DEFAULT_COMPANION_CAPABILITIES, "visual_primitive_v1"],
      DEFAULT_VISUAL_PRIMITIVE_PROFILE,
      {
        version: 1,
        operations: ["hold_until"],
        conditions: ["cross_x", "enter"],
        anchor: ["point"],
        max_targets: 1,
      },
    );
    expect(neg.supportsVisualPrimitiveV1).toBe(true);
    expect(neg.visualPrimitives).toEqual({
      version: 1,
      operations: ["hold_until"],
      conditions: ["enter", "cross_x"],
      anchor: ["point"],
      max_targets: 1,
    });
  });

  it("drops visual_primitive_v1 if companion omits capability (Windows/legacy fallback)", () => {
    const neg = negotiateSkydiveCapabilities(
      [...DEFAULT_HOST_CAPABILITIES, "visual_primitive_v1"],
      DEFAULT_COMPANION_CAPABILITIES,
    );
    expect(neg.supportsVisualPrimitiveV1).toBe(false);
    expect(neg.negotiated).not.toContain("visual_primitive_v1");
  });

  it("validates visual_primitive commands, results, and FPS metadata", () => {
    const authEnv = validateCompanionMessage({
      type: "auth",
      id: "1",
      seq: 1,
      ts: 1000,
      data: {
        token: "tok",
        protocol_version: 1,
        app_version: "0.3.0",
        pid: 42,
        capabilities: ["protocol.v1.1", "visual_primitive_v1"],
        visual_primitives: DEFAULT_VISUAL_PRIMITIVE_PROFILE,
      },
    });
    expect(authEnv.type).toBe("auth");

    const cmdEnv = validateHostMessage({
      type: "computer.commands",
      id: "2",
      seq: 2,
      ts: 1001,
      data: {
        cmd_id: "cmd-1",
        mode: "drive",
        frame_seq: 10,
        frame_gen: 1,
        cmds: [
          {
            line: "hold_until key=d target=240,180 cross_x=320 timeout=2000",
            verb: "hold_until",
            args: ["d"],
            visual_primitive: {
              operation: "hold_until",
              condition: "cross_x",
              anchor: { x: 240, y: 180 },
              threshold: 320,
              direction: "increasing",
              reference_frame_seq: 10,
              timeout_ms: 2000,
              key: "d",
            },
          },
        ],
      },
    });
    expect(cmdEnv.type).toBe("computer.commands");

    // Missing `region` when condition is `enter` must fail validation.
    expect(() =>
      validateHostMessage({
        type: "computer.commands",
        id: "3",
        seq: 3,
        ts: 1002,
        data: {
          cmd_id: "cmd-bad",
          mode: "drive",
          frame_seq: 10,
          frame_gen: 1,
          cmds: [
            {
              line: "trigger_once key=w target=100,100 enter=bad",
              verb: "trigger_once",
              args: ["w"],
              visual_primitive: {
                operation: "trigger_once",
                condition: "enter",
                anchor: { x: 100, y: 100 },
                reference_frame_seq: 10,
                timeout_ms: 1500,
                key: "w",
              },
            },
          ],
        },
      }),
    ).toThrow(/Invalid computer\.commands payload/);

    const resEnv = validateCompanionMessage({
      type: "computer.command.results",
      id: "4",
      seq: 4,
      ts: 1005,
      data: {
        cmd_id: "cmd-1",
        ok: true,
        observed_monotonic_ms: 10_200,
        local_vision_process_ms: 7.2,
        visual_outcome: {
          status: "released",
          tracker_state: "tracking",
          frames_processed: 14,
          backtrack_ms: 6.1,
          lead_compensation_ms: 48,
          final_point: [318, 180],
          second_final_point: [420, 180],
          tracker_backend: "hybrid_vision_ncc",
        },
      },
    });
    expect(resEnv.type).toBe("computer.command.results");

    // Live-tracking primitive where observedMonotonicMs > startedMonotonicMs reports trigger frame age (tEffect - tObserved).
    const liveTiming = computeActionTiming({
      modelFrame: { captureMonotonicMs: 1_000 },
      result: {
        startedMonotonicMs: 1_756,
        observedMonotonicMs: 1_995,
        completedMonotonicMs: 2_010,
      },
    });
    expect(liveTiming.executionFrameAgeMs).toBe(15);

    // hold_until with click_point and mismatched verb/operation must fail validation.
    expect(() =>
      validateHostMessage({
        type: "computer.commands",
        id: "5",
        seq: 5,
        ts: 1006,
        data: {
          cmd_id: "cmd-bad-2",
          mode: "drive",
          frame_seq: 10,
          frame_gen: 1,
          cmds: [
            {
              line: "hold_until key=d target=100,100 cross_x=200",
              verb: "hold_until",
              args: ["d"],
              visual_primitive: {
                operation: "hold_until",
                condition: "cross_x",
                anchor: { x: 100, y: 100 },
                threshold: 200,
                reference_frame_seq: 10,
                timeout_ms: 1500,
                key: "d",
                click_point: [100, 100],
              },
            },
          ],
        },
      }),
    ).toThrow(/Invalid computer\.commands payload/);

    // 2-target relative condition with hold_ms and while_held validates cleanly.
    const relEnv = validateHostMessage({
      type: "computer.commands",
      id: "6",
      seq: 6,
      ts: 1007,
      data: {
        cmd_id: "cmd-rel",
        mode: "drive",
        frame_seq: 11,
        frame_gen: 1,
        cmds: [
          {
            line: "trigger_once key=up hold_ms=220 while_held=right target=200,600 ref_target=480,600 gap_x_lt=80",
            verb: "trigger_once",
            args: ["up"],
            visual_primitive: {
              operation: "trigger_once",
              condition: "gap_x_lt",
              anchor: { x: 200, y: 600 },
              second_anchor: { x: 480, y: 600 },
              threshold: 80,
              reference_frame_seq: 11,
              timeout_ms: 2500,
              key: "up",
              hold_ms: 220,
              while_held: "right",
            },
          },
        ],
      },
    });
    expect(relEnv.type).toBe("computer.commands");

    // max_targets: 1 strips 2-target relative conditions automatically during negotiation.
    const singleTargetNeg = negotiateSkydiveCapabilities(
      [...DEFAULT_HOST_CAPABILITIES, "visual_primitive_v1"],
      [...DEFAULT_COMPANION_CAPABILITIES, "visual_primitive_v1"],
      DEFAULT_VISUAL_PRIMITIVE_PROFILE,
      {
        ...DEFAULT_VISUAL_PRIMITIVE_PROFILE,
        max_targets: 1,
      },
    );
    expect(singleTargetNeg.visualPrimitives?.conditions).toEqual([
      "enter",
      "cross_x",
      "cross_y",
    ]);
  });
});
