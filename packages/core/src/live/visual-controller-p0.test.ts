import { describe, expect, it } from "vitest";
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

  it("computes post-start trigger frame age when observedMonotonicMs > startedMonotonicMs", () => {
    const liveTiming = computeActionTiming({
      modelFrame: { captureMonotonicMs: 1_000 },
      result: {
        startedMonotonicMs: 1_756,
        observedMonotonicMs: 1_995,
        completedMonotonicMs: 2_010,
      },
    });
    expect(liveTiming.executionFrameAgeMs).toBe(15);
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
  it("records firstCmd, frame ages, and separated pipeline FPS", () => {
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
    });
    metrics.recordVisualPipelineFrame("jpegPublish", 1_000);
    metrics.recordVisualPipelineFrame("jpegPublish", 1_250);
    metrics.recordVisualPipelineFrame("jpegPublish", 1_500);
    metrics.recordVisualPipelineFrame("modelVisionOffer", 1_000);
    metrics.recordVisualPipelineFrame("modelVisionOffer", 1_500);

    const snap = metrics.snapshot();
    expect(snap.fastTtft?.stages?.firstCmd?.p50Ms).toBe(460);
    expect(snap.fastTtft?.stages?.modelFrameAge?.p50Ms).toBe(2_100);
    expect(snap.fastTtft?.stages?.executionFrameAge?.p50Ms).toBe(45);
    expect(snap.visualPipeline).toEqual({
      jpegPublishedFrames: 3,
      modelVisionOfferedFrames: 2,
      jpegPublishFps: 4,
      modelVisionOfferFps: 2,
    });

    metrics.reset();
    expect(metrics.snapshot().visualPipeline).toBeUndefined();
    expect(metrics.snapshot().fastTtft).toBeUndefined();
  });
});
