/**
 * P1 bounded 2-5 step visually verified static short sequences (Target ROI + Effect ROI).
 *
 * Designed to work even under default macOS on-demand AX (`ax_on_demand_v1`) where
 * full AX trees are not continuously streamed. Every step requires:
 *   1. Native execution receipt `ok === true`
 *   2. Proof of expected effect (high-res 16x16 tiled pixel diff in Effect ROI,
 *      or verified AX/OCR readback change)
 *   3. Next target compatibility (`F0 -> F_now` patch NCC)
 *
 * Any failed check aborts remaining steps immediately and returns `effect_unknown`
 * (or `stale_context`) with the exact dispatched command list.
 */
import { decodeJpegToRgba, type RoiRect } from "./frames.js";
import { capturedAfterAction, type ActionBoundary } from "./observation-time.js";
import { verifyStaticTargetFreshness } from "./visual-grounding.js";
import type { LiveCommand, LiveFrame } from "./types.js";

export const MAX_STATIC_SEQUENCE_STEPS = 5;
export const STATIC_SEQUENCE_DISTINCT_PACING_MS = 40;
export const STATIC_SEQUENCE_REPEAT_TARGET_PACING_MS = 180;
export const STATIC_SEQUENCE_SAME_TARGET_RADIUS_PX = 16;
export const STATIC_SEQUENCE_EFFECT_TILE_SIZE = 16;
export const STATIC_SEQUENCE_POINTER_EXCLUSION_RADIUS_PX = 24;

export interface TiledEffectDiffOptions {
  /** Explicit Effect ROI `[x, y, w, h]` in frame pixels. Omit to scan full frame excluding click area. */
  readonly effectRoi?: RoiRect;
  /** Click point `[x, y]` in frame pixels whose immediate hover/crosshair area is excluded when no explicit Effect ROI is given. */
  readonly clickPoint?: readonly [number, number];
  /** Additional exclusion rects `[x, y, w, h]` (e.g., cursor, HUD, persistent animation). */
  readonly excludeRects?: readonly RoiRect[];
  /** Per-pixel luma change threshold (default 14). */
  readonly pixelDeltaThreshold?: number;
  /** Minimum changed pixels inside a single 16x16 tile to count as a real UI effect (default 6). */
  readonly minChangedPixelsPerTile?: number;
  /** Minimum tile mean luma delta (default 4.0) to suppress JPEG compression noise. */
  readonly minTileMeanDelta?: number;
}

export interface TiledEffectDiffResult {
  readonly changed: boolean;
  readonly changedTiles: number;
  readonly changedPixels: number;
  readonly maxTileMeanDelta: number;
  readonly bestTileRect?: RoiRect;
}

function rectContains(rect: RoiRect, x: number, y: number): boolean {
  return (
    x >= rect[0] &&
    x < rect[0] + rect[2] &&
    y >= rect[1] &&
    y < rect[1] + rect[3]
  );
}

/**
 * Computes a high-resolution 16x16 tiled grayscale diff between `beforeJpeg` and `afterJpeg`
 * so localized UI state updates (such as a single digit appearing in a display readout)
 * are reliably detected even when whole-screen 64x36 diff is near zero.
 */
export function measureTiledEffectDiff(
  beforeJpeg: Uint8Array,
  afterJpeg: Uint8Array,
  options: TiledEffectDiffOptions = {},
): TiledEffectDiffResult {
  const before = decodeJpegToRgba(beforeJpeg);
  const after = decodeJpegToRgba(afterJpeg);
  if (
    !before ||
    !after ||
    before.width !== after.width ||
    before.height !== after.height
  ) {
    return {
      changed: false,
      changedTiles: 0,
      changedPixels: 0,
      maxTileMeanDelta: 0,
    };
  }

  const w = before.width;
  const h = before.height;
  const tile = STATIC_SEQUENCE_EFFECT_TILE_SIZE;
  const pixelThresh = options.pixelDeltaThreshold ?? 14;
  const minTilePixels = options.minChangedPixelsPerTile ?? 6;
  const minTileMean = options.minTileMeanDelta ?? 4.0;

  const roi: RoiRect = options.effectRoi
    ? [
        Math.max(0, Math.floor(options.effectRoi[0])),
        Math.max(0, Math.floor(options.effectRoi[1])),
        Math.max(
          0,
          Math.min(
            w - Math.max(0, Math.floor(options.effectRoi[0])),
            Math.ceil(options.effectRoi[2]),
          ),
        ),
        Math.max(
          0,
          Math.min(
            h - Math.max(0, Math.floor(options.effectRoi[1])),
            Math.ceil(options.effectRoi[3]),
          ),
        ),
      ]
    : [0, 0, w, h];

  if (roi[2] < 4 || roi[3] < 4) {
    return {
      changed: false,
      changedTiles: 0,
      changedPixels: 0,
      maxTileMeanDelta: 0,
    };
  }

  const exclusions: RoiRect[] = [...(options.excludeRects ?? [])];
  if (!options.effectRoi && options.clickPoint) {
    const r = STATIC_SEQUENCE_POINTER_EXCLUSION_RADIUS_PX;
    exclusions.push([
      options.clickPoint[0] - r,
      options.clickPoint[1] - r,
      r * 2,
      r * 2,
    ]);
  }

  // Skip top 3% menu bar clock when scanning full screen without explicit Effect ROI.
  const startY = options.effectRoi ? roi[1] : Math.max(roi[1], Math.ceil(h * 0.03));
  const endY = Math.min(h, roi[1] + roi[3]);
  const startX = roi[0];
  const endX = Math.min(w, roi[0] + roi[2]);

  let changedTiles = 0;
  let totalChangedPixels = 0;
  let maxTileMeanDelta = 0;
  let bestTileRect: RoiRect | undefined;

  for (let ty = startY; ty < endY; ty += tile) {
    const tyEnd = Math.min(endY, ty + tile);
    for (let tx = startX; tx < endX; tx += tile) {
      const txEnd = Math.min(endX, tx + tile);
      let evaluated = 0;
      let tileChangedPixels = 0;
      let tileDeltaSum = 0;

      for (let y = ty; y < tyEnd; y++) {
        const rowOff = y * w;
        for (let x = tx; x < txEnd; x++) {
          if (exclusions.some((ex) => rectContains(ex, x, y))) continue;
          const idx = (rowOff + x) * 4;
          const l1 =
            (77 * before.data[idx]! +
              150 * before.data[idx + 1]! +
              29 * before.data[idx + 2]!) >>
            8;
          const l2 =
            (77 * after.data[idx]! +
              150 * after.data[idx + 1]! +
              29 * after.data[idx + 2]!) >>
            8;
          const d = Math.abs(l1 - l2);
          evaluated += 1;
          tileDeltaSum += d;
          if (d >= pixelThresh) {
            tileChangedPixels += 1;
          }
        }
      }

      if (evaluated < 8) continue;
      const meanDelta = tileDeltaSum / evaluated;
      if (tileChangedPixels >= minTilePixels && meanDelta >= minTileMean) {
        changedTiles += 1;
        totalChangedPixels += tileChangedPixels;
        if (meanDelta > maxTileMeanDelta) {
          maxTileMeanDelta = meanDelta;
          bestTileRect = [tx, ty, txEnd - tx, tyEnd - ty];
        }
      }
    }
  }

  return {
    changed: changedTiles > 0,
    changedTiles,
    changedPixels: totalChangedPixels,
    maxTileMeanDelta: Number(maxTileMeanDelta.toFixed(2)),
    ...(bestTileRect ? { bestTileRect } : {}),
  };
}

/** Extracts pixel coordinates `[x, y]` for a simple single left-click command, or `undefined`. */
export function extractStaticSequenceClickPoint(
  cmd: LiveCommand,
  frame: Pick<LiveFrame, "width" | "height"> | undefined,
  coordinateSpace: "pixels" | "norm1000" = "pixels",
): readonly [number, number] | undefined {
  if (cmd.kind !== "gui" || cmd.verb !== "click") return undefined;
  if (
    cmd.args.button !== undefined &&
    String(cmd.args.button).trim().toLowerCase() !== "left"
  ) {
    return undefined;
  }
  const rawX = cmd.args.x;
  const rawY = cmd.args.y;
  if (
    typeof rawX !== "number" ||
    typeof rawY !== "number" ||
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY)
  ) {
    return undefined;
  }
  if (!frame || frame.width <= 0 || frame.height <= 0) {
    return [rawX, rawY];
  }
  if (coordinateSpace === "norm1000") {
    if (rawX < 0 || rawX > 1000 || rawY < 0 || rawY > 1000) {
      return undefined;
    }
    return [
      Math.min(frame.width - 1, (rawX / 1000) * frame.width),
      Math.min(frame.height - 1, (rawY / 1000) * frame.height),
    ];
  }
  if (rawX < 0 || rawX >= frame.width || rawY < 0 || rawY >= frame.height) {
    return undefined;
  }
  return [rawX, rawY];
}

export function requiredStaticSequencePacingMs(
  prevPoint: readonly [number, number],
  nextPoint: readonly [number, number],
): number {
  const dist = Math.hypot(
    nextPoint[0] - prevPoint[0],
    nextPoint[1] - prevPoint[1],
  );
  return dist <= STATIC_SEQUENCE_SAME_TARGET_RADIUS_PX
    ? STATIC_SEQUENCE_REPEAT_TARGET_PACING_MS
    : STATIC_SEQUENCE_DISTINCT_PACING_MS;
}

export interface StaticStepVerificationInput {
  readonly baselineFrame: Pick<
    LiveFrame,
    "jpeg" | "width" | "height" | "pointerMarker"
  >;
  readonly prevStepFrame: Pick<
    LiveFrame,
    "jpeg" | "width" | "height" | "pointerMarker"
  >;
  readonly afterStepFrame:
    | Pick<LiveFrame, "jpeg" | "width" | "height" | "pointerMarker">
    | undefined;
  readonly prevClickPoint: readonly [number, number];
  readonly nextClickPoint: readonly [number, number];
  readonly receiptOk: boolean;
  readonly effectRoi?: RoiRect;
  readonly excludeRects?: readonly RoiRect[];
  readonly axEffectConfirmed?: boolean;
  readonly labelEffectConfirmed?: boolean;
}

export type StaticStepVerificationResult =
  | {
      readonly ok: true;
      readonly adjustedNextPoint: readonly [number, number];
      readonly effectProof: "ax" | "label" | "effect_roi_diff";
      readonly effectDiff?: TiledEffectDiffResult;
    }
  | {
      readonly ok: false;
      readonly code: "effect_unknown" | "stale_context";
      readonly reason: string;
      readonly effectDiff?: TiledEffectDiffResult;
    };

export function verifyStaticSequenceTransition(
  input: StaticStepVerificationInput,
): StaticStepVerificationResult {
  // Layer 1: Native receipt proof.
  if (!input.receiptOk) {
    return {
      ok: false,
      code: "effect_unknown",
      reason: "prior_receipt_not_ok",
    };
  }

  // Layer 2: Post-step effect proof (AX, visual label, or high-res Effect ROI tiled diff).
  let effectProof: "ax" | "label" | "effect_roi_diff" | undefined;
  let effectDiff: TiledEffectDiffResult | undefined;
  if (input.axEffectConfirmed === true) {
    effectProof = "ax";
  } else if (input.labelEffectConfirmed === true) {
    effectProof = "label";
  } else {
    if (!input.afterStepFrame) {
      return {
        ok: false,
        code: "effect_unknown",
        reason: "missing_post_step_frame",
      };
    }
    const markerRects: Array<readonly [number, number, number, number]> = [
      ...(input.excludeRects ?? []),
    ];
    for (const marker of [
      input.prevStepFrame.pointerMarker,
      input.afterStepFrame.pointerMarker,
    ]) {
      if (marker) {
        markerRects.push([marker[0] - 25, marker[1] - 25, 50, 50]);
      }
    }
    effectDiff = measureTiledEffectDiff(
      input.prevStepFrame.jpeg,
      input.afterStepFrame.jpeg,
      {
        ...(input.effectRoi ? { effectRoi: input.effectRoi } : {}),
        clickPoint: input.prevClickPoint,
        ...(markerRects.length > 0 ? { excludeRects: markerRects } : {}),
      },
    );
    if (effectDiff.changed) {
      effectProof = "effect_roi_diff";
    }
  }

  if (!effectProof) {
    return {
      ok: false,
      code: "effect_unknown",
      reason: "no_verified_effect_in_roi",
      ...(effectDiff ? { effectDiff } : {}),
    };
  }

  // Layer 3: Next target ROI compatibility against planning reference F0 (fail-closed).
  if (!input.afterStepFrame) {
    return {
      ok: false,
      code: "stale_context",
      reason: "missing_after_step_frame",
      ...(effectDiff ? { effectDiff } : {}),
    };
  }
  const freshness = verifyStaticTargetFreshness(
    input.baselineFrame.jpeg,
    input.afterStepFrame.jpeg,
    input.nextClickPoint,
    {
      excludeMarker: input.afterStepFrame.pointerMarker,
      f0ExcludeMarker: input.baselineFrame.pointerMarker,
    },
  );
  if (freshness.status !== "matched" && freshness.status !== "shifted") {
    return {
      ok: false,
      code: "stale_context",
      reason: `next_target_${freshness.status}:${freshness.reason ?? "mismatch"}`,
      ...(effectDiff ? { effectDiff } : {}),
    };
  }
  return {
    ok: true,
    adjustedNextPoint: freshness.adjustedPoint,
    effectProof,
    ...(effectDiff ? { effectDiff } : {}),
  };
}

export interface StaticSequenceAbortReport {
  readonly code: "effect_unknown" | "stale_context";
  readonly reason: string;
  readonly dispatchedCount: number;
  readonly dispatchedCommands: readonly string[];
  readonly failedAtIndex: number;
}

/**
 * Verifies a live candidate frame shares the exact privacy, generation, display,
 * and pixel coordinate space of `reference` before comparing or refining clicks on it.
 */
export function isCompatibleStaticGroundingFrame(
  reference: Pick<
    LiveFrame,
    "width" | "height" | "frameGen" | "activeDisplayId"
  >,
  candidate: LiveFrame | undefined,
): candidate is LiveFrame {
  if (!candidate || candidate.secureInput) return false;
  return (
    candidate.frameGen === reference.frameGen &&
    candidate.activeDisplayId === reference.activeDisplayId &&
    candidate.width === reference.width &&
    candidate.height === reference.height
  );
}

/**
 * Accepts a post-step frame only when it matches the baseline scope/dimensions AND
 * was captured strictly after the prior action's monotonic completion boundary.
 */
export function isValidStaticPostStepFrame(
  candidate: LiveFrame | undefined,
  baselineFrame: LiveFrame,
  prevStepFrame: LiveFrame,
  boundary: ActionBoundary,
  completedAtMs: number,
): candidate is LiveFrame {
  if (!isCompatibleStaticGroundingFrame(baselineFrame, candidate)) {
    return false;
  }
  const after = capturedAfterAction(candidate, boundary);
  if (after === true) return true;
  if (after === false) return false;
  // Legacy peers without native monotonic timing or settledFrameSeq fall back to host ts/seq.
  return candidate.seq > prevStepFrame.seq && candidate.ts >= completedAtMs;
}

/**
 * Per-step bounded 2-5 step state tracker used by `LiveSkydiveHost` when AX
 * coalesced clicks are unavailable (e.g., default macOS `ax_on_demand_v1`).
 */
export class StaticVisualSequenceState {
  readonly baselineFrame: LiveFrame;
  readonly dispatchedCommands: string[] = [];
  lastStepFrame: LiveFrame;
  lastClickPoint: readonly [number, number] | undefined;
  lastClickCompletedAtMs = 0;
  lastActionBoundary: ActionBoundary = {};
  armed = false;

  constructor(baselineFrame: LiveFrame) {
    this.baselineFrame = baselineFrame;
    this.lastStepFrame = baselineFrame;
  }

  recordDispatched(
    cmd: LiveCommand,
    point: readonly [number, number],
    stepFrame: LiveFrame,
    completedAtMs: number,
    actionBoundary: ActionBoundary = {},
  ): void {
    this.dispatchedCommands.push(cmd.raw);
    this.lastClickPoint = point;
    this.lastStepFrame = stepFrame;
    this.lastClickCompletedAtMs = completedAtMs;
    this.lastActionBoundary = actionBoundary;
    this.armed = this.dispatchedCommands.length < MAX_STATIC_SEQUENCE_STEPS;
  }

  buildAbortReport(
    code: "effect_unknown" | "stale_context",
    reason: string,
  ): StaticSequenceAbortReport {
    this.armed = false;
    return {
      code,
      reason,
      dispatchedCount: this.dispatchedCommands.length,
      dispatchedCommands: [...this.dispatchedCommands],
      failedAtIndex: this.dispatchedCommands.length,
    };
  }
}
