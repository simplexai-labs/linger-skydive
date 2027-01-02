import * as jpegCodec from "./jpeg-codec.js";
import { describe, expect, it } from "vitest";
import type { MediaFrameMetaData } from "../protocol/types.js";
import { drawPointerCrosshair } from "./frames.js";
import { ObservationStore } from "./observation-store.js";
import {
  extractStaticSequenceClickPoint,
  isCompatibleStaticGroundingFrame,
  isValidStaticPostStepFrame,
  measureTiledEffectDiff,
  requiredStaticSequencePacingMs,
  STATIC_SEQUENCE_DISTINCT_PACING_MS,
  STATIC_SEQUENCE_REPEAT_TARGET_PACING_MS,
  StaticVisualSequenceState,
  verifyStaticSequenceTransition,
} from "./static-sequence.js";
import type { LiveFrame } from "./types.js";
import {
  refineStaticClickPoint,
  verifyStaticTargetFreshness,
} from "./visual-grounding.js";

function encodeGrayCanvas(
  width: number,
  height: number,
  draw: (setPx: (x: number, y: number, v: number) => void) => void,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 28;
    rgba[i * 4 + 1] = 28;
    rgba[i * 4 + 2] = 28;
    rgba[i * 4 + 3] = 255;
  }
  const setPx = (x: number, y: number, v: number): void => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = (y * width + x) * 4;
    const clamped = Math.max(0, Math.min(255, Math.round(v)));
    rgba[idx] = clamped;
    rgba[idx + 1] = clamped;
    rgba[idx + 2] = clamped;
    rgba[idx + 3] = 255;
  };
  draw(setPx);
  const encoded = jpegCodec.encode({ width, height, data: rgba }, 92);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function drawRect(
  setPx: (x: number, y: number, v: number) => void,
  x0: number,
  y0: number,
  w: number,
  h: number,
  fill: number,
  border?: number,
): void {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const isEdge =
        border !== undefined &&
        (x === x0 || x === x0 + w - 1 || y === y0 || y === y0 + h - 1);
      setPx(x, y, isEdge ? border : fill);
    }
  }
}

function drawUniqueButtonGlyph(
  setPx: (x: number, y: number, v: number) => void,
  cx: number,
  cy: number,
  seed: number,
): void {
  // Asymmetric pixel glyph inside button so NCC has a single sharp peak.
  for (let dy = -6; dy <= 6; dy++) {
    for (let dx = -6; dx <= 6; dx++) {
      const on =
        ((dx + 7) * (seed * 3 + 5) + (dy + 7) * (seed * 5 + 7)) % 5 === 0 ||
        (dx === seed % 4 && dy >= -5 && dy <= 5);
      if (on) setPx(cx + dx, cy + dy, 240);
    }
  }
}

function makeKeypadScene(options: {
  readonly digitsShown: number;
  readonly shiftX?: number;
  readonly shiftY?: number;
  readonly hoverAt?: readonly [number, number];
  readonly wipeButtonAt?: number;
}): Uint8Array {
  const sx = options.shiftX ?? 0;
  const sy = options.shiftY ?? 0;
  return encodeGrayCanvas(320, 240, (setPx) => {
    // Display bar at top [40, 20, 180, 36]
    drawRect(setPx, 40 + sx, 20 + sy, 180, 36, 40, 140);
    // Draw small bright digit blocks inside the display bar (simulating "1", "10", ..., "10000")
    for (let i = 0; i < options.digitsShown; i++) {
      drawRect(setPx, 54 + sx + i * 16, 30 + sy, 10, 16, 245);
    }

    // Two adjacent control buttons with a 4px dark gap between them:
    // Button 1 ("1"): [50, 90, 40, 34] -> center (70, 107)
    // Gap: x in [90..93] (4px dark gap at luma 28)
    // Button 2 ("0"): [94, 90, 40, 34] -> center (114, 107)
    if (options.wipeButtonAt !== 1) {
      drawRect(setPx, 50 + sx, 90 + sy, 40, 34, 165, 220);
      drawUniqueButtonGlyph(setPx, 70 + sx, 107 + sy, 1);
    }
    if (options.wipeButtonAt !== 2) {
      drawRect(setPx, 94 + sx, 90 + sy, 40, 34, 165, 220);
      drawUniqueButtonGlyph(setPx, 114 + sx, 107 + sy, 2);
    }

    if (options.hoverAt) {
      // Simulate localized hover glow strictly around the clicked point
      drawRect(setPx, options.hoverAt[0] - 8, options.hoverAt[1] - 8, 16, 16, 210);
    }
  });
}

function makeFrame(seq: number, jpeg: Uint8Array, ts = seq * 100): LiveFrame {
  return {
    seq,
    ts,
    jpeg,
    width: 320,
    height: 240,
    companionSeq: seq,
    frameGen: 1,
    captureMonotonicMs: ts,
  };
}

function makeMeta(seq: number): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 320,
    height: 240,
    scale: 2,
    active_display_rect: [0, 0, 320, 240],
    displays: [{ display_id: 1, rect: [0, 0, 320, 240], scale: 2 }],
    cursor: { x: 0, y: 0 },
    capture_pid: 123,
    capture_bundle_id: "com.example.app",
    frontmost_bundle_id: "com.example.app",
    capture_monotonic_ms: seq * 100,
  };
}

describe("P1 ObservationStore reference frame pinning", () => {
  it("keeps pinned F0 frame across ring eviction and clears on scope change", () => {
    const store = new ObservationStore(() => 10_000, () => 10_000);
    const f0 = makeFrame(1, new Uint8Array([0xff, 0xd8, 1, 2]));
    store.record(f0, makeMeta(1));
    store.pinReference(f0);

    for (let seq = 2; seq <= 22; seq++) {
      store.record(makeFrame(seq, new Uint8Array([0xff, 0xd8, seq, 2])), makeMeta(seq));
    }

    expect(store.contains(f0)).toBe(true);
    expect(store.pinnedReference(1)).toBe(f0);

    // Task boundary reset unpins old planning reference without clearing active frames.
    store.resetTask();
    expect(store.pinnedReference(1)).toBeUndefined();
    store.pinReference(store.latest());
    expect(store.pinnedReference(22)).toBe(store.latest());

    // Scope change (new bundle) clears pinned references immediately.
    const nextBundleMeta: MediaFrameMetaData = {
      ...makeMeta(23),
      frontmost_bundle_id: "com.example.other",
      capture_bundle_id: "com.example.other",
    };
    store.record(makeFrame(23, new Uint8Array([0xff, 0xd8, 23, 2])), nextBundleMeta);
    expect(store.contains(f0)).toBe(false);
    expect(store.pinnedReference(22)).toBeUndefined();
  });
});

describe("P1 static precision grounding", () => {
  it("matches unchanged targets, tracks small shifts, and rejects vanished targets", () => {
    const f0 = makeKeypadScene({ digitsShown: 0 });
    const fSame = makeKeypadScene({ digitsShown: 1 });
    const fShifted = makeKeypadScene({ digitsShown: 0, shiftX: 7, shiftY: -4 });
    const fWiped = makeKeypadScene({ digitsShown: 0, wipeButtonAt: 1 });

    const same = verifyStaticTargetFreshness(f0, fSame, [70, 107]);
    expect(same.status).toBe("matched");
    expect(same.adjustedPoint).toEqual([70, 107]);

    const shifted = verifyStaticTargetFreshness(f0, fShifted, [70, 107]);
    expect(shifted.status).toBe("shifted");
    expect(Math.abs(shifted.adjustedPoint[0] - 77)).toBeLessThanOrEqual(1);
    expect(Math.abs(shifted.adjustedPoint[1] - 103)).toBeLessThanOrEqual(1);

    const changed = verifyStaticTargetFreshness(f0, fWiped, [70, 107]);
    expect(changed.status).toBe("changed");
  });

  it("vetoes ambiguous clicks on the gap between adjacent controls and nudges near-border clicks inward", () => {
    // Clean solid-fill adjacent buttons separated by a 4px dark gap (x=90..93)
    const cleanButtons = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 50, 90, 40, 34, 180);
      drawRect(setPx, 94, 90, 40, 34, 180);
    });

    // Dead center of the gap (x=92, y=107) -> must be vetoed as gap_ambiguous!
    const onGap = refineStaticClickPoint(cleanButtons, [92, 107]);
    expect(onGap.verdict).toBe("gap_ambiguous");
    expect(onGap.reason).toBe("candidate_on_control_gap");

    // Near left border of button 1 (x=52, y=107) -> nudged inward toward safe interior.
    const nearEdge = refineStaticClickPoint(cleanButtons, [52, 107]);
    expect(nearEdge.verdict).toBe("refined");
    expect(nearEdge.point[0]).toBeGreaterThan(52);
    expect(nearEdge.point[0]).toBeLessThan(88);

    // Center of button 1 (x=70, y=107) -> untouched ok.
    const centered = refineStaticClickPoint(cleanButtons, [70, 107]);
    expect(centered.verdict).toBe("ok");
    expect(centered.point).toEqual([70, 107]);

    // 2px OUTSIDE button 1 on open background (x=48, y=107) -> must NOT push further away.
    const outside = refineStaticClickPoint(cleanButtons, [48, 107]);
    expect(outside.verdict).toBe("ok");
    expect(outside.point).toEqual([48, 107]);

    // Center of button with high-contrast glyph inside -> must NOT false-positive as gap_ambiguous.
    const withGlyph = refineStaticClickPoint(
      makeKeypadScene({ digitsShown: 0 }),
      [70, 107],
    );
    expect(withGlyph.verdict).not.toBe("gap_ambiguous");
  });

  it("handles repeat-click targets overlaid with Skydive's red landing crosshair without false stale rejects or missed disappearances", () => {
    const f0 = makeKeypadScene({ digitsShown: 1 });
    const fStillThereMarked = drawPointerCrosshair(
      makeKeypadScene({ digitsShown: 2 }),
      114,
      107,
    );
    const fVanishedMarked = drawPointerCrosshair(
      makeKeypadScene({ digitsShown: 2, wipeButtonAt: 2 }),
      114,
      107,
    );

    const sameUnderCrosshair = verifyStaticTargetFreshness(
      f0,
      fStillThereMarked,
      [114, 107],
      { excludeMarker: [114, 107] },
    );
    expect(sameUnderCrosshair.status).toBe("matched");

    const vanishedUnderCrosshair = verifyStaticTargetFreshness(
      f0,
      fVanishedMarked,
      [114, 107],
      { excludeMarker: [114, 107] },
    );
    expect(vanishedUnderCrosshair.status).toBe("changed");

    const refinedUnderCrosshair = refineStaticClickPoint(
      fStillThereMarked,
      [114, 107],
      { excludeMarker: [114, 107] },
    );
    expect(refinedUnderCrosshair.verdict).toBe("ok");
  });
});

describe("P1 bounded 2-5 step visually verified static short sequences", () => {
  it("verifies a 5-step keypad sequence (10000) via 16x16 tiled Effect ROI diff and enforces tiered pacing", () => {
    const frames = [0, 1, 2, 3, 4, 5].map((digits) =>
      makeFrame(digits + 1, makeKeypadScene({ digitsShown: digits })),
    );
    const btn1: readonly [number, number] = [70, 107];
    const btn0: readonly [number, number] = [114, 107];
    const targets: ReadonlyArray<readonly [number, number]> = [
      btn1,
      btn0,
      btn0,
      btn0,
      btn0,
    ];

    // Distinct target pacing (1 -> 0) vs repeat target anti-double-click pacing (0 -> 0).
    expect(requiredStaticSequencePacingMs(btn1, btn0)).toBe(
      STATIC_SEQUENCE_DISTINCT_PACING_MS,
    );
    expect(requiredStaticSequencePacingMs(btn0, btn0)).toBe(
      STATIC_SEQUENCE_REPEAT_TARGET_PACING_MS,
    );

    const seq = new StaticVisualSequenceState(frames[0]!);
    seq.recordDispatched(
      { verb: "click", kind: "gui", args: { x: btn1[0], y: btn1[1] }, raw: "click 70 107" },
      btn1,
      frames[0]!,
      100,
    );

    for (let stepIdx = 1; stepIdx < targets.length; stepIdx++) {
      const check = verifyStaticSequenceTransition({
        baselineFrame: seq.baselineFrame,
        prevStepFrame: frames[stepIdx - 1]!,
        afterStepFrame: frames[stepIdx]!,
        prevClickPoint: targets[stepIdx - 1]!,
        nextClickPoint: targets[stepIdx]!,
        receiptOk: true,
      });
      expect(check.ok).toBe(true);
      if (check.ok) {
        expect(check.effectProof).toBe("effect_roi_diff");
      }
      seq.recordDispatched(
        {
          verb: "click",
          kind: "gui",
          args: { x: targets[stepIdx]![0], y: targets[stepIdx]![1] },
          raw: `click ${targets[stepIdx]![0]} ${targets[stepIdx]![1]}`,
        },
        targets[stepIdx]!,
        frames[stepIdx]!,
        100 + stepIdx * 200,
      );
    }

    expect(seq.dispatchedCommands).toHaveLength(5);
    expect(seq.armed).toBe(false); // Reached MAX_STATIC_SEQUENCE_STEPS = 5 cap
  });

  it("aborts immediately with effect_unknown when a click produces only local hover glow and no Effect ROI change", () => {
    const f0 = makeFrame(1, makeKeypadScene({ digitsShown: 1 }));
    // Only localized hover change inside the 24px pointer exclusion radius; display bar unchanged!
    const fHoverOnly = makeFrame(
      2,
      makeKeypadScene({ digitsShown: 1, hoverAt: [70, 107] }),
    );

    const diff = measureTiledEffectDiff(f0.jpeg, fHoverOnly.jpeg, {
      clickPoint: [70, 107],
    });
    expect(diff.changed).toBe(false);

    const seq = new StaticVisualSequenceState(f0);
    seq.recordDispatched(
      { verb: "click", kind: "gui", args: { x: 70, y: 107 }, raw: "click 70 107" },
      [70, 107],
      f0,
      100,
    );

    const check = verifyStaticSequenceTransition({
      baselineFrame: f0,
      prevStepFrame: f0,
      afterStepFrame: fHoverOnly,
      prevClickPoint: [70, 107],
      nextClickPoint: [114, 107],
      receiptOk: true,
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.code).toBe("effect_unknown");
      const abort = seq.buildAbortReport(check.code, check.reason);
      expect(abort.dispatchedCount).toBe(1);
      expect(abort.dispatchedCommands).toEqual(["click 70 107"]);
      expect(abort.failedAtIndex).toBe(1);
    }
  });

  it("aborts with stale_context when the next target disappears after the prior step", () => {
    const f0 = makeFrame(1, makeKeypadScene({ digitsShown: 0 }));
    const fAfter = makeFrame(
      2,
      makeKeypadScene({ digitsShown: 1, wipeButtonAt: 2 }),
    );

    const check = verifyStaticSequenceTransition({
      baselineFrame: f0,
      prevStepFrame: f0,
      afterStepFrame: fAfter,
      prevClickPoint: [70, 107],
      nextClickPoint: [114, 107],
      receiptOk: true,
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.code).toBe("stale_context");
    }
  });

  it("extractStaticSequenceClickPoint only accepts left clicks and rejects right/middle clicks", () => {
    const f = makeFrame(1, makeKeypadScene({ digitsShown: 0 }));
    expect(
      extractStaticSequenceClickPoint(
        { kind: "gui", verb: "click", args: { x: 70, y: 107 }, raw: "click 70 107" },
        f,
      ),
    ).toEqual([70, 107]);
    expect(
      extractStaticSequenceClickPoint(
        {
          kind: "gui",
          verb: "click",
          args: { x: 70, y: 107, button: "left" },
          raw: "click 70 107 left",
        },
        f,
      ),
    ).toEqual([70, 107]);
    expect(
      extractStaticSequenceClickPoint(
        {
          kind: "gui",
          verb: "click",
          args: { x: 70, y: 107, button: "right" },
          raw: "click 70 107 right",
        },
        f,
      ),
    ).toBeUndefined();
    expect(
      extractStaticSequenceClickPoint(
        {
          kind: "gui",
          verb: "click",
          args: { x: 70, y: 107, button: "middle" },
          raw: "click 70 107 middle",
        },
        f,
      ),
    ).toBeUndefined();
  });

  it("gates static grounding and post-step verification on scope compatibility and monotonic action completion", () => {
    const jpeg = makeKeypadScene({ digitsShown: 0 });
    const f0: LiveFrame = {
      ...makeFrame(1, jpeg),
      companionSeq: 10,
      frameGen: 2,
      activeDisplayId: 1,
      captureMonotonicMs: 1000,
    };

    expect(isCompatibleStaticGroundingFrame(f0, { ...f0, seq: 2 })).toBe(true);
    expect(
      isCompatibleStaticGroundingFrame(f0, { ...f0, seq: 2, secureInput: true }),
    ).toBe(false);
    expect(
      isCompatibleStaticGroundingFrame(f0, { ...f0, seq: 2, frameGen: 3 }),
    ).toBe(false);
    expect(
      isCompatibleStaticGroundingFrame(f0, { ...f0, seq: 2, activeDisplayId: 2 }),
    ).toBe(false);
    expect(
      isCompatibleStaticGroundingFrame(f0, { ...f0, seq: 2, width: f0.width + 1 }),
    ).toBe(false);

    // Pre-action frame with higher seq but captureMonotonicMs < completedMonotonicMs MUST be rejected.
    const inFlightFrame: LiveFrame = {
      ...f0,
      seq: 2,
      companionSeq: 11,
      captureMonotonicMs: 1040,
      ts: 2040,
    };
    const afterFrame: LiveFrame = {
      ...f0,
      seq: 3,
      companionSeq: 12,
      captureMonotonicMs: 1085,
      ts: 2085,
    };
    const boundary = { completedMonotonicMs: 1060, settledFrameSeq: 12 };
    expect(
      isValidStaticPostStepFrame(inFlightFrame, f0, f0, boundary, 2060),
    ).toBe(false);
    expect(
      isValidStaticPostStepFrame(
        { ...afterFrame, frameGen: 3 },
        f0,
        f0,
        boundary,
        2060,
      ),
    ).toBe(false);
    expect(
      isValidStaticPostStepFrame(afterFrame, f0, f0, boundary, 2060),
    ).toBe(true);
  });

  it("does not false-veto narrow <=11px controls, does not push clicks outside controls or into wide gaps, and fails closed on unavailable frames", () => {
    // 1) Thin 80x10 horizontal slider centered on flat background -> must NOT be gap_ambiguous.
    const thinSlider = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 50, 102, 80, 10, 185);
    });
    const onThinCenter = refineStaticClickPoint(thinSlider, [90, 107]);
    expect(onThinCenter.verdict).toBe("ok");
    expect(onThinCenter.point).toEqual([90, 107]);

    // 2) Wide button inside a vertically bounded bar, click 2px outside left border -> never pushed further away.
    const wideButton = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 100, 90, 180, 34, 180);
    });
    const outsideLeft = refineStaticClickPoint(wideButton, [98, 107]);
    expect(outsideLeft.verdict).toBe("ok");
    expect(outsideLeft.point).toEqual([98, 107]);

    // 3) Click 2px inside a 20px gap between two 34px-tall buttons (with or without a
    // vertically bounded toolbar bar) -> must NOT nudge into the empty gap center.
    const wideGapButtons = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 50, 90, 40, 34, 180);
      drawRect(setPx, 110, 90, 40, 34, 180);
    });
    const insideWideGap = refineStaticClickPoint(wideGapButtons, [92, 107]);
    expect(insideWideGap.verdict).toBe("ok");
    expect(insideWideGap.point).toEqual([92, 107]);

    const toolbarWideGap = encodeGrayCanvas(320, 240, (setPx) => {
      // Vertically bounded toolbar strip (1px borders at y=84 and y=130) enclosing two filled buttons
      // with a 20px background-colored gap between x=90 and x=110.
      drawRect(setPx, 40, 84, 120, 1, 140);
      drawRect(setPx, 40, 130, 120, 1, 140);
      drawRect(setPx, 50, 90, 40, 34, 180);
      drawRect(setPx, 110, 90, 40, 34, 180);
    });
    const insideToolbarGap = refineStaticClickPoint(toolbarWideGap, [92, 107]);
    expect(insideToolbarGap.verdict).toBe("ok");
    expect(insideToolbarGap.point).toEqual([92, 107]);

    // 4) Non-finite coordinates never throw.
    expect(refineStaticClickPoint(thinSlider, [Number.NaN, 107]).verdict).toBe("ok");
    expect(verifyStaticTargetFreshness(thinSlider, thinSlider, [Number.NaN, 107]).status).toBe("unavailable");

    // 5) Out-of-range norm1000 clicks rejected cleanly.
    const f0 = makeFrame(1, makeKeypadScene({ digitsShown: 0 }));
    expect(
      extractStaticSequenceClickPoint(
        { kind: "gui", verb: "click", args: { x: 1050, y: 500 }, raw: "click 1050 500" },
        f0,
        "norm1000",
      ),
    ).toBeUndefined();

    // 6) Resized/unavailable afterStepFrame fails closed with stale_context even if AX confirmed effect.
    const resizedJpeg = encodeGrayCanvas(160, 120, () => {});
    const resizedAfter: LiveFrame = {
      ...f0,
      seq: 2,
      width: 160,
      height: 120,
      jpeg: resizedJpeg,
    };
    const resizedCheck = verifyStaticSequenceTransition({
      baselineFrame: f0,
      prevStepFrame: f0,
      afterStepFrame: resizedAfter,
      prevClickPoint: [70, 107],
      nextClickPoint: [114, 107],
      receiptOk: true,
      axEffectConfirmed: true,
    });
    expect(resizedCheck.ok).toBe(false);
    if (!resizedCheck.ok) {
      expect(resizedCheck.code).toBe("stale_context");
    }
  });

  it("keeps strict ±16 px by default and tracks smoothly moving targets when maxTrackShiftPx is opted in, while rejecting vanished siblings and duplicate matches", () => {
    // 1) Smoothly moving button (+58 px horizontally, e.g. 110 px/s over ~520 ms inference).
    const f0Moving = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 50, 90, 64, 34, 150, 220);
      drawUniqueButtonGlyph(setPx, 82, 107, 3);
    });
    const fNowMoving = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 108, 90, 64, 34, 150, 220);
      drawUniqueButtonGlyph(setPx, 140, 107, 3);
    });
    // Default (maxTrackShiftPx omitted = 0) stays strictly fail-closed at ±16 px
    // so bounded static sequences never jump across a layout change.
    expect(verifyStaticTargetFreshness(f0Moving, fNowMoving, [82, 107]).status).toBe(
      "changed",
    );

    // Live preflight opts in with maxTrackShiftPx: 96 -> tracks smoothly to live position.
    const tracked = verifyStaticTargetFreshness(f0Moving, fNowMoving, [82, 107], {
      maxTrackShiftPx: 96,
    });
    expect(tracked.status).toBe("shifted");
    expect(tracked.reason).toBe("wide_motion_track");
    expect(Math.abs(tracked.adjustedPoint[0] - 140)).toBeLessThanOrEqual(1);
    expect(Math.abs(tracked.adjustedPoint[1] - 107)).toBeLessThanOrEqual(1);

    // 1b) Thin 1px outline icon shifted by (+55, +1) -> 2x2 pyramid avoids phase aliasing.
    const f0Thin = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 72, 97, 20, 20, 40, 235);
      drawRect(setPx, 78, 103, 8, 1, 235);
      drawRect(setPx, 82, 103, 1, 8, 235);
    });
    const fNowThin = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 127, 98, 20, 20, 40, 235);
      drawRect(setPx, 133, 104, 8, 1, 235);
      drawRect(setPx, 137, 104, 1, 8, 235);
    });
    const trackedThin = verifyStaticTargetFreshness(f0Thin, fNowThin, [82, 107], {
      maxTrackShiftPx: 96,
    });
    expect(trackedThin.status).toBe("shifted");
    expect(Math.abs(trackedThin.adjustedPoint[0] - 137)).toBeLessThanOrEqual(1);
    expect(Math.abs(trackedThin.adjustedPoint[1] - 108)).toBeLessThanOrEqual(1);

    // 2) Stationary-sibling guard: left identical button disappears while right identical button
    // remains stationary at +60 px -> must NOT jump to the stationary sibling.
    const f0Siblings = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 50, 90, 40, 34, 165, 220);
      drawUniqueButtonGlyph(setPx, 70, 107, 5);
      drawRect(setPx, 110, 90, 40, 34, 165, 220);
      drawUniqueButtonGlyph(setPx, 130, 107, 5);
    });
    const fNowLeftVanished = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 110, 90, 40, 34, 165, 220);
      drawUniqueButtonGlyph(setPx, 130, 107, 5);
    });
    const vanishedSibling = verifyStaticTargetFreshness(
      f0Siblings,
      fNowLeftVanished,
      [70, 107],
      { maxTrackShiftPx: 96 },
    );
    expect(vanishedSibling.status).toBe("changed");

    // 3) Duplicate moving targets shifting into empty space -> rejected as ambiguous.
    const fNowTwinCopies = encodeGrayCanvas(320, 240, (setPx) => {
      drawRect(setPx, 108, 90, 64, 34, 150, 220);
      drawUniqueButtonGlyph(setPx, 140, 107, 3);
      drawRect(setPx, 108, 146, 64, 34, 150, 220);
      drawUniqueButtonGlyph(setPx, 140, 163, 3);
    });
    const ambiguousMove = verifyStaticTargetFreshness(
      f0Moving,
      fNowTwinCopies,
      [82, 107],
      { maxTrackShiftPx: 96 },
    );
    expect(ambiguousMove.status).toBe("ambiguous");

    // 4) Same-luminance color-swap decoy guard: primary blue (#2563eb, luma ~95.8)
    // vs danger red (#dc2626, luma ~92.7) with identical shape/glyph at dy = -56 px
    // MUST be rejected as "changed" rather than redirecting onto the red danger decoy.
    const makeColoredButtonFrame = (
      y0: number,
      r: number,
      g: number,
      b: number,
    ): Uint8Array => {
      const w = 320;
      const h = 240;
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 244;
        rgba[i * 4 + 1] = 246;
        rgba[i * 4 + 2] = 250;
        rgba[i * 4 + 3] = 255;
      }
      for (let y = y0; y < y0 + 36; y++) {
        for (let x = 90; x < 210; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = r;
          rgba[idx + 1] = g;
          rgba[idx + 2] = b;
          rgba[idx + 3] = 255;
        }
      }
      // White glyph centered inside the button so luma NCC is ~1.0.
      const cx = 150;
      const cy = y0 + 18;
      for (let dy = -6; dy <= 6; dy++) {
        for (let dx = -12; dx <= 12; dx++) {
          if (((dx + 13) * 7 + (dy + 7) * 5) % 4 === 0) {
            const idx = ((cy + dy) * w + (cx + dx)) * 4;
            rgba[idx] = 255;
            rgba[idx + 1] = 255;
            rgba[idx + 2] = 255;
            rgba[idx + 3] = 255;
          }
        }
      }
      return new Uint8Array(
        jpegCodec.encode({ width: w, height: h, data: rgba }, 92).data,
      );
    };
    const f0BlueContinue = makeColoredButtonFrame(140, 0x25, 0x63, 0xeb);
    const fNowRedDelete = makeColoredButtonFrame(84, 0xdc, 0x26, 0x26);
    const redDecoyCheck = verifyStaticTargetFreshness(
      f0BlueContinue,
      fNowRedDelete,
      [150, 158],
      { maxTrackShiftPx: 96 },
    );
    expect(redDecoyCheck.status).toBe("changed");
  });
});
