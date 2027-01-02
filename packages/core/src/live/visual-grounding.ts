/**
 * P1 static precision grounding: pre-execution F0->F_now patch freshness / small-shift
 * tracking, safe interior click refinement, and gap ambiguity veto.
 *
 * Pure pixel-level geometry without any app-specific or label-specific hardcoding.
 * Callers must preserve on-demand AX priority: invoke only when no reliable AX hit exists.
 */
import { decodeJpegToRgba, type DecodedRgbaImage } from "./frames.js";

export type StaticFreshnessStatus =
  | "matched"
  | "shifted"
  | "changed"
  | "ambiguous"
  | "unavailable";

export interface StaticTargetFreshnessResult {
  readonly status: StaticFreshnessStatus;
  readonly dx: number;
  readonly dy: number;
  readonly adjustedPoint: readonly [number, number];
  readonly ncc?: number;
  readonly secondPeakNcc?: number;
  readonly reason?: string;
}

export interface StaticTargetFreshnessOptions {
  /** Patch half-size in pixels (default 12 => 25x25 patch). */
  readonly patchRadius?: number;
  /** Maximum local shift search radius in pixels (default 16). */
  readonly maxShiftPx?: number;
  /** Maximum wide template-tracking radius for smoothly moving targets (default 0 = disabled; live preflight opts in with 96). */
  readonly maxTrackShiftPx?: number;
  /** Minimum NCC to consider a patch matched (default 0.80). */
  readonly minMatchNcc?: number;
  /** Minimum margin between best peak and competing distant peak (default 0.06). */
  readonly minPeakMargin?: number;
  /** Optional landing crosshair position on `fNow` to mask out during repeat-click verification. */
  readonly excludeMarker?: readonly [number, number];
  /** Optional landing crosshair position on `f0` to mask out during comparison. */
  readonly f0ExcludeMarker?: readonly [number, number];
}

export type StaticClickRefinementVerdict = "ok" | "refined" | "gap_ambiguous";

export interface StaticClickRefinementResult {
  readonly verdict: StaticClickRefinementVerdict;
  readonly point: readonly [number, number];
  readonly shiftPx: number;
  readonly reason?: string;
}

export interface StaticClickRefinementOptions {
  /** Local inspection half-window around candidate point (default 24 => 49x49). */
  readonly windowRadius?: number;
  /** Maximum safe interior nudge distance in pixels (default 8). */
  readonly maxNudgePx?: number;
  /** Minimum edge gradient strength (0..255) to recognize a sharp control border/gap (default 28). */
  readonly edgeThreshold?: number;
  /** Optional landing crosshair position stamped onto the image; skips edge analysis when overlapping `point`. */
  readonly excludeMarker?: readonly [number, number];
}

function isOnPointerCrosshair(
  px: number,
  py: number,
  marker: readonly [number, number] | undefined,
): boolean {
  if (!marker) return false;
  const dx = px - marker[0];
  const dy = py - marker[1];
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx > 25 || ady > 25) return false;
  const dist = Math.hypot(dx, dy);
  if (dist <= 6) return true;
  if (dist >= 10 && dist <= 19) return true;
  if ((adx <= 24 && ady <= 4) || (ady <= 24 && adx <= 4)) return true;
  return false;
}

function lumaAt(img: DecodedRgbaImage, x: number, y: number): number {
  const cx = Math.max(0, Math.min(img.width - 1, x));
  const cy = Math.max(0, Math.min(img.height - 1, y));
  const idx = (cy * img.width + cx) * 4;
  const r = img.data[idx]!;
  const g = img.data[idx + 1]!;
  const b = img.data[idx + 2]!;
  return (77 * r + 150 * g + 29 * b) >> 8;
}

function extractPatchLuma(
  img: DecodedRgbaImage,
  cx: number,
  cy: number,
  radius: number,
): Float32Array {
  const size = radius * 2 + 1;
  const out = new Float32Array(size * size);
  let k = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    const py = Math.max(0, Math.min(img.height - 1, cy + dy));
    for (let dx = -radius; dx <= radius; dx++) {
      const px = Math.max(0, Math.min(img.width - 1, cx + dx));
      const idx = (py * img.width + px) * 4;
      out[k++] =
        (77 * img.data[idx]! +
          150 * img.data[idx + 1]! +
          29 * img.data[idx + 2]!) /
        256;
    }
  }
  return out;
}

function extractLumaWindow(
  img: DecodedRgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
): Float32Array {
  const out = new Float32Array(w * h);
  let k = 0;
  for (let y = y0; y < y0 + h; y++) {
    const py = Math.max(0, Math.min(img.height - 1, y));
    const rowOff = py * img.width;
    for (let x = x0; x < x0 + w; x++) {
      const px = Math.max(0, Math.min(img.width - 1, x));
      const idx = (rowOff + px) * 4;
      out[k++] =
        (77 * img.data[idx]! +
          150 * img.data[idx + 1]! +
          29 * img.data[idx + 2]!) /
        256;
    }
  }
  return out;
}

interface PatchMatchStats {
  readonly ncc: number;
  readonly mean: number;
  readonly std: number;
}

interface ZeroMeanPatch {
  readonly raw: Float32Array;
  readonly zeroMean: Float32Array;
  readonly mean: number;
  readonly std: number;
  readonly norm: number;
}

interface CoarsePeak {
  readonly dx: number;
  readonly dy: number;
  readonly ncc: number;
}

interface RefinedPeak extends PatchMatchStats {
  readonly dx: number;
  readonly dy: number;
}

function buildZeroMeanPatch(data: Float32Array): ZeroMeanPatch {
  const n = data.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += data[i]!;
  mean /= Math.max(1, n);
  const zeroMean = new Float32Array(n);
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = data[i]! - mean;
    zeroMean[i] = d;
    sq += d * d;
  }
  return {
    raw: data,
    zeroMean,
    mean,
    std: Math.sqrt(sq / Math.max(1, n)),
    norm: Math.sqrt(sq),
  };
}

function computePatchStatsFromWindow(
  refZeroMean: Float32Array,
  refNorm: number,
  win: Float32Array,
  winW: number,
  topLeftX: number,
  topLeftY: number,
  patchSize: number,
): PatchMatchStats {
  const count = patchSize * patchSize;
  let sum = 0;
  let sumSq = 0;
  let dot = 0;
  let k = 0;
  for (let py = 0; py < patchSize; py++) {
    let wIdx = (topLeftY + py) * winW + topLeftX;
    for (let px = 0; px < patchSize; px++) {
      const v = win[wIdx++]!;
      sum += v;
      sumSq += v * v;
      dot += refZeroMean[k++]! * v;
    }
  }
  const mean = sum / count;
  const variance = Math.max(0, sumSq - count * mean * mean);
  const candNorm = Math.sqrt(variance);
  const std = Math.sqrt(variance / count);
  const ncc = candNorm < 1e-3 || refNorm < 1e-3 ? 0 : dot / (refNorm * candNorm);
  return { ncc, mean, std };
}

function computeNccFromWindow(
  refZeroMean: Float32Array,
  refNorm: number,
  win: Float32Array,
  winW: number,
  topLeftX: number,
  topLeftY: number,
  patchSize: number,
): number {
  return computePatchStatsFromWindow(
    refZeroMean,
    refNorm,
    win,
    winW,
    topLeftX,
    topLeftY,
    patchSize,
  ).ncc;
}

function downsampleBoxLuma(
  buf: Float32Array,
  w: number,
  h: number,
  scale: number,
): { readonly data: Float32Array; readonly width: number; readonly height: number } {
  const dw = Math.floor(w / scale);
  const dh = Math.floor(h / scale);
  const out = new Float32Array(dw * dh);
  const inv = 1 / (scale * scale);
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = dy * scale;
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = dx * scale;
      let sum = 0;
      for (let oy = 0; oy < scale; oy++) {
        const rowOff = (sy0 + oy) * w + sx0;
        for (let ox = 0; ox < scale; ox++) {
          sum += buf[rowOff + ox]!;
        }
      }
      out[dy * dw + dx] = sum * inv;
    }
  }
  return { data: out, width: dw, height: dh };
}

function patchRgbMean(
  img: DecodedRgbaImage,
  cx: number,
  cy: number,
  radius: number,
): readonly [number, number, number] {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    const py = Math.max(0, Math.min(img.height - 1, cy + dy));
    const rowOff = py * img.width;
    for (let dx = -radius; dx <= radius; dx++) {
      const px = Math.max(0, Math.min(img.width - 1, cx + dx));
      const idx = (rowOff + px) * 4;
      rSum += img.data[idx]!;
      gSum += img.data[idx + 1]!;
      bSum += img.data[idx + 2]!;
      count += 1;
    }
  }
  const n = Math.max(1, count);
  return [rSum / n, gSum / n, bSum / n];
}

/**
 * Verifies RGB channel consistency so same-luminance colored decoys (e.g.
 * primary blue #2563eb vs danger red #dc2626) are never matched across a shift.
 */
function hasConsistentPatchRgb(
  f0: DecodedRgbaImage,
  fNow: DecodedRgbaImage,
  cx0: number,
  cy0: number,
  cx1: number,
  cy1: number,
  radius: number,
): boolean {
  const [r0, g0, b0] = patchRgbMean(f0, cx0, cy0, radius);
  const [r1, g1, b1] = patchRgbMean(fNow, cx1, cy1, radius);
  const dr = Math.abs(r0 - r1);
  const dg = Math.abs(g0 - g1);
  const db = Math.abs(b0 - b1);
  return (
    Math.max(dr, dg, db) <= 24 &&
    Math.hypot(dr, dg, db) <= 32
  );
}

function selectTexturedReferencePatch(
  f0: DecodedRgbaImage,
  cx: number,
  cy: number,
  baseRadius: number,
): { readonly radius: number; readonly patch: ZeroMeanPatch } | undefined {
  const maxSafeRadius = Math.floor(Math.min(f0.width, f0.height) / 6);
  const candidateRadii =
    baseRadius < 20 && maxSafeRadius >= 20 ? [baseRadius, 20] : [baseRadius];
  for (const r of candidateRadii) {
    if (cx < r || cx >= f0.width - r || cy < r || cy >= f0.height - r) {
      continue;
    }
    const patch = buildZeroMeanPatch(extractPatchLuma(f0, cx, cy, r));
    if (patch.std >= 8.0 && patch.norm >= 1e-3) {
      return { radius: r, patch };
    }
  }
  return undefined;
}

function findCoarseNmsSeeds(
  refPatch: Float32Array,
  patchSize: number,
  searchWin: Float32Array,
  winW: number,
  winH: number,
  minDx: number,
  maxDx: number,
  minDy: number,
  maxDy: number,
  pyrScale: number,
): readonly CoarsePeak[] {
  const refPyr = downsampleBoxLuma(refPatch, patchSize, patchSize, pyrScale);
  const winPyr = downsampleBoxLuma(searchWin, winW, winH, pyrScale);
  if (
    refPyr.width < 4 ||
    refPyr.height < 4 ||
    winPyr.width < refPyr.width ||
    winPyr.height < refPyr.height
  ) {
    return [];
  }
  const refPyrStats = buildZeroMeanPatch(refPyr.data);
  if (refPyrStats.norm < 1e-3) return [];

  const coarseCandidates: CoarsePeak[] = [];
  const maxPy = winPyr.height - refPyr.height;
  const maxPx = winPyr.width - refPyr.width;
  for (let py = 0; py <= maxPy; py++) {
    const dy = minDy + py * pyrScale;
    if (dy > maxDy) break;
    for (let px = 0; px <= maxPx; px++) {
      const dx = minDx + px * pyrScale;
      if (dx > maxDx) break;
      const ncc = computeNccFromWindow(
        refPyrStats.zeroMean,
        refPyrStats.norm,
        winPyr.data,
        winPyr.width,
        px,
        py,
        refPyr.width,
      );
      if (ncc >= 0.55) {
        coarseCandidates.push({ dx, dy, ncc });
      }
    }
  }
  coarseCandidates.sort((a, b) => b.ncc - a.ncc);

  const nmsSeeds: CoarsePeak[] = [];
  for (const cand of coarseCandidates) {
    if (
      nmsSeeds.every((s) => Math.hypot(cand.dx - s.dx, cand.dy - s.dy) >= 8)
    ) {
      nmsSeeds.push(cand);
      if (nmsSeeds.length >= 24) break;
    }
  }
  return nmsSeeds;
}

function refineSeedsAtFullRes(
  seeds: readonly CoarsePeak[],
  refineRadius: number,
  bounds: {
    readonly minDx: number;
    readonly maxDx: number;
    readonly minDy: number;
    readonly maxDy: number;
  },
  ref: ZeroMeanPatch,
  searchWin: Float32Array,
  winW: number,
  patchSize: number,
  visited: Set<number>,
  onCandidate: (peak: RefinedPeak) => void,
): void {
  const spanX = bounds.maxDx - bounds.minDx + 1;
  for (const seed of seeds) {
    const yStart = Math.max(bounds.minDy, seed.dy - refineRadius);
    const yEnd = Math.min(bounds.maxDy, seed.dy + refineRadius);
    const xStart = Math.max(bounds.minDx, seed.dx - refineRadius);
    const xEnd = Math.min(bounds.maxDx, seed.dx + refineRadius);
    for (let dy = yStart; dy <= yEnd; dy++) {
      const topY = dy - bounds.minDy;
      for (let dx = xStart; dx <= xEnd; dx++) {
        const key = (dy - bounds.minDy) * spanX + (dx - bounds.minDx);
        if (visited.has(key)) continue;
        visited.add(key);
        const stats = computePatchStatsFromWindow(
          ref.zeroMean,
          ref.norm,
          searchWin,
          winW,
          dx - bounds.minDx,
          topY,
          patchSize,
        );
        onCandidate({ dx, dy, ...stats });
      }
    }
  }
}

/**
 * Wide coarse-to-fine local template tracker invoked only when the tight ±16 px
 * check misses (e.g. a button sliding continuously during model inference).
 * Uses a 2x2 box-filtered coarse pyramid (alias-free on 1-2 px text strokes)
 * followed by exact 1 px full-resolution refinement. Requires a textured
 * reference patch, high NCC (>= 0.90), luma + RGB consistency, destination
 * change (stationary-sibling guard), and a unique peak (margin >= 0.10).
 */
function trackWideMovingTarget(
  f0: DecodedRgbaImage,
  fNow: DecodedRgbaImage,
  point: readonly [number, number],
  cx: number,
  cy: number,
  baseRadius: number,
  maxTrackShift: number,
): StaticTargetFreshnessResult | undefined {
  if (maxTrackShift <= 0) return undefined;
  const selected = selectTexturedReferencePatch(f0, cx, cy, baseRadius);
  if (!selected) return undefined;
  const { radius: trackRadius, patch: ref } = selected;

  const patchSize = trackRadius * 2 + 1;
  const bounds = {
    minDx: Math.max(-maxTrackShift, trackRadius - cx),
    maxDx: Math.min(maxTrackShift, fNow.width - 1 - trackRadius - cx),
    minDy: Math.max(-maxTrackShift, trackRadius - cy),
    maxDy: Math.min(maxTrackShift, fNow.height - 1 - trackRadius - cy),
  };
  if (bounds.minDx > bounds.maxDx || bounds.minDy > bounds.maxDy) {
    return undefined;
  }

  const winX0 = cx + bounds.minDx - trackRadius;
  const winY0 = cy + bounds.minDy - trackRadius;
  const winW = bounds.maxDx - bounds.minDx + patchSize;
  const winH = bounds.maxDy - bounds.minDy + patchSize;
  const searchWin = extractLumaWindow(fNow, winX0, winY0, winW, winH);

  const pyrScale = 2;
  const nmsSeeds = findCoarseNmsSeeds(
    ref.raw,
    patchSize,
    searchWin,
    winW,
    winH,
    bounds.minDx,
    bounds.maxDx,
    bounds.minDy,
    bounds.maxDy,
    pyrScale,
  );
  if (nmsSeeds.length === 0) return undefined;

  const visited = new Set<number>();
  const refinedPeaks: RefinedPeak[] = [];
  refineSeedsAtFullRes(
    nmsSeeds.slice(0, 6),
    pyrScale + 1,
    bounds,
    ref,
    searchWin,
    winW,
    patchSize,
    visited,
    (p) => refinedPeaks.push(p),
  );
  if (refinedPeaks.length === 0) return undefined;

  let best = refinedPeaks[0]!;
  for (const p of refinedPeaks) {
    if (p.ncc > best.ncc) best = p;
  }
  if (best.ncc < 0.9) return undefined;
  if (
    Math.abs(best.mean - ref.mean) > 18.0 ||
    Math.abs(best.std - ref.std) > Math.max(8.0, ref.std * 0.35) ||
    !hasConsistentPatchRgb(
      f0,
      fNow,
      cx,
      cy,
      cx + best.dx,
      cy + best.dy,
      trackRadius,
    )
  ) {
    return undefined;
  }

  // Stationary-sibling guard: a genuinely moving target occupies pixels that
  // were NOT already identical at the destination in F0.
  const destF0 = extractPatchLuma(f0, cx + best.dx, cy + best.dy, trackRadius);
  const destFNow = extractPatchLuma(
    fNow,
    cx + best.dx,
    cy + best.dy,
    trackRadius,
  );
  let destAbsDiff = 0;
  for (let i = 0; i < destF0.length; i++) {
    destAbsDiff += Math.abs(destF0[i]! - destFNow[i]!);
  }
  if (destAbsDiff / destF0.length <= 10.0) {
    return undefined;
  }

  let secondPeakNcc = -1;
  for (const p of refinedPeaks) {
    if (
      p.ncc > secondPeakNcc &&
      Math.hypot(p.dx - best.dx, p.dy - best.dy) >= 6
    ) {
      secondPeakNcc = p.ncc;
    }
  }
  const distantSeeds = nmsSeeds
    .slice(6)
    .filter((c) => Math.hypot(c.dx - best.dx, c.dy - best.dy) >= 10);
  refineSeedsAtFullRes(
    distantSeeds,
    pyrScale,
    bounds,
    ref,
    searchWin,
    winW,
    patchSize,
    visited,
    (p) => {
      if (
        p.ncc > secondPeakNcc &&
        Math.hypot(p.dx - best.dx, p.dy - best.dy) >= 6
      ) {
        secondPeakNcc = p.ncc;
      }
    },
  );

  if (secondPeakNcc >= best.ncc - 0.1) {
    return {
      status: "ambiguous",
      dx: best.dx,
      dy: best.dy,
      adjustedPoint: [point[0], point[1]],
      ncc: Number(best.ncc.toFixed(4)),
      secondPeakNcc: Number(secondPeakNcc.toFixed(4)),
      reason: "wide_track_competing_peaks",
    };
  }

  return {
    status: "shifted",
    dx: best.dx,
    dy: best.dy,
    adjustedPoint: [
      Math.max(0, Math.min(fNow.width - 1, point[0] + best.dx)),
      Math.max(0, Math.min(fNow.height - 1, point[1] + best.dy)),
    ],
    ncc: Number(best.ncc.toFixed(4)),
    ...(secondPeakNcc > -1
      ? { secondPeakNcc: Number(secondPeakNcc.toFixed(4)) }
      : {}),
    reason: "wide_motion_track",
  };
}

/**
 * Verifies that the visual patch around `point` on reference frame `F0` still matches
 * live frame `F_now`, following bounded small shifts and rejecting altered or ambiguous regions.
 */
export function verifyStaticTargetFreshness(
  f0Jpeg: Uint8Array,
  fNowJpeg: Uint8Array,
  point: readonly [number, number],
  options: StaticTargetFreshnessOptions = {},
): StaticTargetFreshnessResult {
  if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
    return {
      status: "unavailable",
      dx: 0,
      dy: 0,
      adjustedPoint: [0, 0],
      reason: "invalid_point",
    };
  }
  const f0 = decodeJpegToRgba(f0Jpeg);
  const fNow = decodeJpegToRgba(fNowJpeg);
  if (!f0 || !fNow || f0.width !== fNow.width || f0.height !== fNow.height) {
    return {
      status: "unavailable",
      dx: 0,
      dy: 0,
      adjustedPoint: [point[0], point[1]],
      reason: "frame_unavailable_or_resized",
    };
  }
  const cx = Math.round(point[0]);
  const cy = Math.round(point[1]);
  if (cx < 0 || cx >= f0.width || cy < 0 || cy >= f0.height) {
    return {
      status: "unavailable",
      dx: 0,
      dy: 0,
      adjustedPoint: [point[0], point[1]],
      reason: "point_out_of_bounds",
    };
  }

  const radius = Math.max(4, Math.min(24, options.patchRadius ?? 12));
  const maxShift = Math.max(2, Math.min(32, options.maxShiftPx ?? 16));
  const maxTrackShift =
    options.maxTrackShiftPx === undefined
      ? 0
      : Math.max(0, Math.min(160, Math.round(options.maxTrackShiftPx)));
  const minMatchNcc = options.minMatchNcc ?? 0.8;
  const minPeakMargin = options.minPeakMargin ?? 0.06;

  const markerOverlaps = (marker: readonly [number, number] | undefined): boolean =>
    marker !== undefined &&
    Math.abs(marker[0] - cx) <= radius + 25 &&
    Math.abs(marker[1] - cy) <= radius + 25;

  // When a landing crosshair is stamped over/near the target (e.g. repeated clicks
  // on the same button), evaluate masked NCC + MAD strictly on unmasked pixels in an
  // expanded neighborhood so the crosshair neither breaks repeat hits nor hides vanishing targets.
  if (
    markerOverlaps(options.excludeMarker) ||
    markerOverlaps(options.f0ExcludeMarker)
  ) {
    const maskRadius = Math.max(radius, 20);
    const f0Vals: number[] = [];
    const fNowVals: number[] = [];
    for (let dy = -maskRadius; dy <= maskRadius; dy++) {
      const py = cy + dy;
      if (py < 0 || py >= f0.height) continue;
      for (let dx = -maskRadius; dx <= maskRadius; dx++) {
        const px = cx + dx;
        if (px < 0 || px >= f0.width) continue;
        if (
          isOnPointerCrosshair(px, py, options.excludeMarker) ||
          isOnPointerCrosshair(px, py, options.f0ExcludeMarker)
        ) {
          continue;
        }
        f0Vals.push(lumaAt(f0, px, py));
        fNowVals.push(lumaAt(fNow, px, py));
      }
    }
    const n = f0Vals.length;
    if (n >= 64) {
      let mean0 = 0;
      let mean1 = 0;
      let absDiff = 0;
      for (let i = 0; i < n; i++) {
        mean0 += f0Vals[i]!;
        mean1 += fNowVals[i]!;
        absDiff += Math.abs(f0Vals[i]! - fNowVals[i]!);
      }
      mean0 /= n;
      mean1 /= n;
      const mad = absDiff / n;
      let var0 = 0;
      let var1 = 0;
      let dot = 0;
      for (let i = 0; i < n; i++) {
        const a = f0Vals[i]! - mean0;
        const b = fNowVals[i]! - mean1;
        var0 += a * a;
        var1 += b * b;
        dot += a * b;
      }
      const std0 = Math.sqrt(var0 / n);
      const denom = Math.sqrt(var0 * var1);
      const ncc = denom > 1e-3 ? dot / denom : 0;
      if (std0 < 4.0) {
        if (mad <= 12.0) {
          return {
            status: "matched",
            dx: 0,
            dy: 0,
            adjustedPoint: [point[0], point[1]],
            ncc: 1,
          };
        }
        return {
          status: "changed",
          dx: 0,
          dy: 0,
          adjustedPoint: [point[0], point[1]],
          ncc: 0,
          reason: "masked_uniform_patch_changed",
        };
      }
      if (ncc >= minMatchNcc && mad <= 22.0) {
        return {
          status: "matched",
          dx: 0,
          dy: 0,
          adjustedPoint: [point[0], point[1]],
          ncc: Number(ncc.toFixed(4)),
        };
      }
      return {
        status: "changed",
        dx: 0,
        dy: 0,
        adjustedPoint: [point[0], point[1]],
        ncc: Number(ncc.toFixed(4)),
        reason: "masked_patch_changed",
      };
    }
  }

  const refPatch = extractPatchLuma(f0, cx, cy, radius);
  const count = refPatch.length;
  let refMean = 0;
  for (let i = 0; i < count; i++) refMean += refPatch[i]!;
  refMean /= count;

  const refZeroMean = new Float32Array(count);
  let refSq = 0;
  for (let i = 0; i < count; i++) {
    const d = refPatch[i]! - refMean;
    refZeroMean[i] = d;
    refSq += d * d;
  }
  const refStd = Math.sqrt(refSq / count);

  // Uniform interior patch (e.g. solid flat button fill): compare direct mean abs delta.
  if (refStd < 4.0) {
    const nowPatch = extractPatchLuma(fNow, cx, cy, radius);
    let absSum = 0;
    for (let i = 0; i < count; i++) {
      absSum += Math.abs(refPatch[i]! - nowPatch[i]!);
    }
    const mad = absSum / count;
    if (mad <= 10.0) {
      return {
        status: "matched",
        dx: 0,
        dy: 0,
        adjustedPoint: [point[0], point[1]],
        ncc: 1,
      };
    }
    if (maxTrackShift > maxShift) {
      const wideTracked = trackWideMovingTarget(
        f0,
        fNow,
        point,
        cx,
        cy,
        radius,
        maxTrackShift,
      );
      if (wideTracked) return wideTracked;
    }
    return {
      status: "changed",
      dx: 0,
      dy: 0,
      adjustedPoint: [point[0], point[1]],
      ncc: 0,
      reason: "uniform_patch_changed",
    };
  }

  const refNorm = Math.sqrt(refSq);
  const patchSize = radius * 2 + 1;
  const winRadius = maxShift + radius;
  const winSize = winRadius * 2 + 1;
  const searchWin = extractLumaWindow(
    fNow,
    cx - winRadius,
    cy - winRadius,
    winSize,
    winSize,
  );
  const zeroNcc = computeNccFromWindow(
    refZeroMean,
    refNorm,
    searchWin,
    winSize,
    maxShift,
    maxShift,
    patchSize,
  );

  // Fast path: unchanged at exact coordinates.
  if (zeroNcc >= 0.94) {
    return {
      status: "matched",
      dx: 0,
      dy: 0,
      adjustedPoint: [point[0], point[1]],
      ncc: Number(zeroNcc.toFixed(4)),
    };
  }

  let bestDx = 0;
  let bestDy = 0;
  let bestNcc = zeroNcc;
  const gridDim = maxShift * 2 + 1;
  const scores = new Float32Array(gridDim * gridDim).fill(-2);

  for (let dy = -maxShift; dy <= maxShift; dy++) {
    const ny = cy + dy;
    if (ny < radius || ny >= fNow.height - radius) continue;
    const rowOff = (dy + maxShift) * gridDim;
    for (let dx = -maxShift; dx <= maxShift; dx++) {
      const nx = cx + dx;
      if (nx < radius || nx >= fNow.width - radius) continue;
      const ncc = computeNccFromWindow(
        refZeroMean,
        refNorm,
        searchWin,
        winSize,
        dx + maxShift,
        dy + maxShift,
        patchSize,
      );
      scores[rowOff + (dx + maxShift)] = ncc;
      if (ncc > bestNcc) {
        bestNcc = ncc;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // Competing distant peak check: avoid snapping to an identical neighboring button.
  let secondPeakNcc = -1;
  for (let dy = -maxShift; dy <= maxShift; dy++) {
    const rowOff = (dy + maxShift) * gridDim;
    for (let dx = -maxShift; dx <= maxShift; dx++) {
      const ncc = scores[rowOff + (dx + maxShift)]!;
      if (ncc > secondPeakNcc && Math.hypot(dx - bestDx, dy - bestDy) >= 5) {
        secondPeakNcc = ncc;
      }
    }
  }

  if (bestNcc < minMatchNcc) {
    if (maxTrackShift > maxShift) {
      const wideTracked = trackWideMovingTarget(
        f0,
        fNow,
        point,
        cx,
        cy,
        radius,
        maxTrackShift,
      );
      if (wideTracked) return wideTracked;
    }
    return {
      status: "changed",
      dx: bestDx,
      dy: bestDy,
      adjustedPoint: [point[0], point[1]],
      ncc: Number(bestNcc.toFixed(4)),
      reason: "patch_ncc_below_threshold",
    };
  }

  const shiftDist = Math.hypot(bestDx, bestDy);
  if (shiftDist <= 2) {
    return {
      status: "matched",
      dx: 0,
      dy: 0,
      adjustedPoint: [point[0], point[1]],
      ncc: Number(bestNcc.toFixed(4)),
      ...(secondPeakNcc > -1 ? { secondPeakNcc: Number(secondPeakNcc.toFixed(4)) } : {}),
    };
  }

  if (secondPeakNcc >= bestNcc - minPeakMargin && zeroNcc < minMatchNcc) {
    return {
      status: "ambiguous",
      dx: bestDx,
      dy: bestDy,
      adjustedPoint: [point[0], point[1]],
      ncc: Number(bestNcc.toFixed(4)),
      secondPeakNcc: Number(secondPeakNcc.toFixed(4)),
      reason: "competing_match_peaks",
    };
  }

  return {
    status: "shifted",
    dx: bestDx,
    dy: bestDy,
    adjustedPoint: [
      Math.max(0, Math.min(fNow.width - 1, point[0] + bestDx)),
      Math.max(0, Math.min(fNow.height - 1, point[1] + bestDy)),
    ],
    ncc: Number(bestNcc.toFixed(4)),
    ...(secondPeakNcc > -1 ? { secondPeakNcc: Number(secondPeakNcc.toFixed(4)) } : {}),
  };
}

interface AxisProfileAnalysis {
  /** Distance from center (0) to nearest sharp boundary on negative side, or undefined. */
  readonly negEdgeDist?: number;
  /** Distance from center (0) to nearest sharp boundary on positive side, or undefined. */
  readonly posEdgeDist?: number;
  /** True when center lies inside a sharp gap/seam separating two interior regions. */
  readonly onSymmetricGap: boolean;
  /** Offsets into the two flanking regions when `onSymmetricGap` is true. */
  readonly gapFlankOffsets?: readonly [number, number];
  /** True when negative side [+1..+12] away from center is flat. */
  readonly negSideFlat: boolean;
  /** True when positive side [+1..+12] away from center is flat. */
  readonly posSideFlat: boolean;
}

function analyzeAxisProfile(
  profile: readonly number[],
  radius: number,
  edgeThreshold: number,
): AxisProfileAnalysis {
  // Signed central difference along axis: (p[i+1] - p[i-1]) / 2.
  const signedGrad = new Float32Array(profile.length);
  const absGrad = new Float32Array(profile.length);
  for (let i = 1; i < profile.length - 1; i++) {
    const g = (profile[i + 1]! - profile[i - 1]!) * 0.5;
    signedGrad[i] = g;
    absGrad[i] = Math.abs(g);
  }

  const isFlatBand = (startOffset: number, endOffset: number): boolean => {
    const a = radius + startOffset;
    const b = radius + endOffset;
    if (a < 1 || b >= profile.length - 1 || b - a < 3) return false;
    let maxG = 0;
    for (let i = a; i <= b; i++) {
      if (absGrad[i]! > maxG) maxG = absGrad[i]!;
    }
    return maxG < edgeThreshold * 0.45;
  };

  let onSymmetricGap = false;
  let gapFlankOffsets: readonly [number, number] | undefined;

  // Pattern 1: Narrow trough/ridge gap around center (two opposite-signed sharp edges
  // closely flanking center, e.g. button_A -> dark gap -> button_B).
  let innerNegEdge: number | undefined;
  let innerPosEdge: number | undefined;
  for (let d = 1; d <= Math.min(6, radius - 4); d++) {
    if (innerNegEdge === undefined && (absGrad[radius - d] ?? 0) >= edgeThreshold) {
      innerNegEdge = d;
    }
    if (innerPosEdge === undefined && (absGrad[radius + d] ?? 0) >= edgeThreshold) {
      innerPosEdge = d;
    }
  }
  if (
    innerNegEdge !== undefined &&
    innerPosEdge !== undefined &&
    Math.abs(innerNegEdge - innerPosEdge) <= 2 &&
    innerNegEdge + innerPosEdge <= 10
  ) {
    const negSign = Math.sign(signedGrad[radius - innerNegEdge] ?? 0);
    const posSign = Math.sign(signedGrad[radius + innerPosEdge] ?? 0);
    if (negSign !== 0 && posSign !== 0 && negSign === -posSign) {
      const outerLeftFlat = isFlatBand(-(innerNegEdge + 8), -(innerNegEdge + 2));
      const outerRightFlat = isFlatBand(innerPosEdge + 2, innerPosEdge + 8);
      if (outerLeftFlat && outerRightFlat) {
        onSymmetricGap = true;
        gapFlankOffsets = [-(innerNegEdge + 4), innerPosEdge + 4];
      }
    }
  }

  // Pattern 2: Candidate lies literally ON the seam pixel itself (offset 0 is peak gradient
  // separating two distinct flat interiors). A point 2px inside a button has absGrad[radius] ~= 0
  // and peak gradient at offset +/-2, so it is NOT flagged here.
  if (!onSymmetricGap && (absGrad[radius] ?? 0) >= edgeThreshold) {
    const cGrad = absGrad[radius]!;
    const isPeakAtCenter =
      cGrad >= (absGrad[radius - 1] ?? 0) &&
      cGrad >= (absGrad[radius + 1] ?? 0) &&
      cGrad >= (absGrad[radius - 2] ?? 0) &&
      cGrad >= (absGrad[radius + 2] ?? 0);
    if (isPeakAtCenter && isFlatBand(-10, -3) && isFlatBand(3, 10)) {
      onSymmetricGap = true;
      gapFlankOffsets = [-6, 6];
    }
  }

  let negEdgeDist: number | undefined;
  let posEdgeDist: number | undefined;
  for (let d = 1; d <= radius - 2; d++) {
    if (negEdgeDist === undefined && (absGrad[radius - d] ?? 0) >= edgeThreshold) {
      negEdgeDist = d;
    }
    if (posEdgeDist === undefined && (absGrad[radius + d] ?? 0) >= edgeThreshold) {
      posEdgeDist = d;
    }
  }

  const negSideFlat = isFlatBand(-12, -2);
  const posSideFlat = isFlatBand(2, 12);

  return {
    negEdgeDist,
    posEdgeDist,
    onSymmetricGap,
    ...(gapFlankOffsets ? { gapFlankOffsets } : {}),
    negSideFlat,
    posSideFlat,
  };
}

function sampleAxisStrip(
  img: DecodedRgbaImage,
  cx: number,
  cy: number,
  axis: "x" | "y",
  radius: number,
  orthoOffset: number,
  halfThickness: number,
): number[] {
  const len = radius * 2 + 1;
  const out = new Array<number>(len).fill(0);
  const thickness = halfThickness * 2 + 1;
  for (let i = -radius; i <= radius; i++) {
    let sum = 0;
    for (let s = -halfThickness; s <= halfThickness; s++) {
      if (axis === "x") {
        sum += lumaAt(img, cx + i, cy + orthoOffset + s);
      } else {
        sum += lumaAt(img, cx + orthoOffset + s, cy + i);
      }
    }
    out[i + radius] = sum / thickness;
  }
  return out;
}

/**
 * Inspects local high-res image structure around `point` to veto ambiguous clicks
 * on inter-control gaps and nudge near-border clicks into a safe control interior.
 */
export function refineStaticClickPoint(
  jpeg: Uint8Array,
  point: readonly [number, number],
  options: StaticClickRefinementOptions = {},
): StaticClickRefinementResult {
  if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
    return { verdict: "ok", point: [0, 0], shiftPx: 0 };
  }
  const img = decodeJpegToRgba(jpeg);
  if (!img) {
    return { verdict: "ok", point: [point[0], point[1]], shiftPx: 0 };
  }
  const cx = Math.round(point[0]);
  const cy = Math.round(point[1]);
  const requestedRadius = Math.max(24, Math.min(64, options.windowRadius ?? 48));
  const maxNudge = Math.max(2, Math.min(12, options.maxNudgePx ?? 8));
  const edgeThreshold = options.edgeThreshold ?? 28;

  if (
    options.excludeMarker &&
    Math.hypot(options.excludeMarker[0] - cx, options.excludeMarker[1] - cy) <= 26
  ) {
    return { verdict: "ok", point: [point[0], point[1]], shiftPx: 0 };
  }

  const availX = Math.min(cx, img.width - 1 - cx);
  const availY = Math.min(cy, img.height - 1 - cy);
  const radiusX = Math.min(requestedRadius, availX);
  const radiusY = Math.min(requestedRadius, availY);
  if (radiusX < 14 || radiusY < 14) {
    return { verdict: "ok", point: [point[0], point[1]], shiftPx: 0 };
  }

  // Primary 5px-thick strip along X and Y through (cx, cy).
  const horiz = sampleAxisStrip(img, cx, cy, "x", radiusX, 0, 2);
  const vert = sampleAxisStrip(img, cx, cy, "y", radiusY, 0, 2);

  const xAxis = analyzeAxisProfile(horiz, radiusX, edgeThreshold);
  const yAxis = analyzeAxisProfile(vert, radiusY, edgeThreshold);

  // Distinguish a real gap between two flanking controls from a narrow control (<= 11px tall/wide,
  // e.g. slider track, scrollbar, or thin button) sitting on a flat uniform background:
  // true flanking controls possess outer boundaries or internal structure along either axis,
  // whereas open background flanking a thin control stays flat along both axes.
  const hasAnySharpEdge = (
    strip: readonly number[],
    fromIdx: number,
    toIdx: number,
  ): boolean => {
    const start = Math.max(1, fromIdx);
    const end = Math.min(strip.length - 2, toIdx);
    for (let i = start; i <= end; i++) {
      if (Math.abs((strip[i + 1]! - strip[i - 1]!) * 0.5) >= edgeThreshold * 0.7) {
        return true;
      }
    }
    return false;
  };

  const flanksAreControls = (
    axis: "x" | "y",
    primary: AxisProfileAnalysis,
    profile: readonly number[],
    axisRadius: number,
    orthoRadius: number,
  ): boolean => {
    const offsets = primary.gapFlankOffsets;
    if (!offsets) return false;
    const [negOff, posOff] = offsets;
    const negOuterHasEdge = hasAnySharpEdge(profile, 1, axisRadius + negOff - 3);
    const posOuterHasEdge = hasAnySharpEdge(
      profile,
      axisRadius + posOff + 3,
      profile.length - 2,
    );
    if (negOuterHasEdge && posOuterHasEdge) return true;
    const orthoAxis: "x" | "y" = axis === "x" ? "y" : "x";
    const negFlankOrtho = sampleAxisStrip(img, cx, cy, orthoAxis, orthoRadius, negOff, 1);
    const posFlankOrtho = sampleAxisStrip(img, cx, cy, orthoAxis, orthoRadius, posOff, 1);
    const negHasControl =
      negOuterHasEdge || hasAnySharpEdge(negFlankOrtho, 1, negFlankOrtho.length - 2);
    const posHasControl =
      posOuterHasEdge || hasAnySharpEdge(posFlankOrtho, 1, posFlankOrtho.length - 2);
    return negHasControl && posHasControl;
  };

  // Confirm gap persistence across perpendicular bands (+/- 7px) so short text glyphs
  // inside a button never trigger false-positive gap vetoes.
  const confirmAxisGap = (
    axis: "x" | "y",
    primary: AxisProfileAnalysis,
    profile: readonly number[],
    axisRadius: number,
    orthoRadius: number,
    orthoAvail: number,
  ): boolean => {
    if (!primary.onSymmetricGap) return false;
    if (!flanksAreControls(axis, primary, profile, axisRadius, orthoRadius)) {
      return false;
    }
    if (orthoAvail < 10) return true;
    const upper = analyzeAxisProfile(
      sampleAxisStrip(img, cx, cy, axis, axisRadius, -7, 1),
      axisRadius,
      edgeThreshold,
    );
    const lower = analyzeAxisProfile(
      sampleAxisStrip(img, cx, cy, axis, axisRadius, 7, 1),
      axisRadius,
      edgeThreshold,
    );
    return upper.onSymmetricGap && lower.onSymmetricGap;
  };

  if (
    confirmAxisGap("x", xAxis, horiz, radiusX, radiusY, availY) ||
    confirmAxisGap("y", yAxis, vert, radiusY, radiusX, availX)
  ) {
    return {
      verdict: "gap_ambiguous",
      point: [point[0], point[1]],
      shiftPx: 0,
      reason: "candidate_on_control_gap",
    };
  }

  const isEnclosed = (axis: AxisProfileAnalysis, axisRadius: number): boolean => {
    if (axis.negEdgeDist === undefined || axis.posEdgeDist === undefined) {
      return false;
    }
    const span = axis.negEdgeDist + axis.posEdgeDist;
    return span >= 12 && span <= axisRadius * 2 - 2;
  };

  const xEnclosed = isEnclosed(xAxis, radiusX);
  const yEnclosed = isEnclosed(yAxis, radiusY);

  const confirmBorderPersistence = (
    axisName: "x" | "y",
    signedOffset: number,
    axisRadius: number,
    orthoAvail: number,
  ): boolean => {
    if (orthoAvail < 10) return true;
    const hasEdgeNear = (strip: readonly number[]): boolean => {
      const targetIdx = axisRadius + signedOffset;
      for (let d = -1; d <= 1; d++) {
        const i = targetIdx + d;
        if (i >= 1 && i < strip.length - 1) {
          const g = Math.abs(strip[i + 1]! - strip[i - 1]!) * 0.5;
          if (g >= edgeThreshold * 0.7) return true;
        }
      }
      return false;
    };
    const upper = sampleAxisStrip(img, cx, cy, axisName, axisRadius, -7, 1);
    const lower = sampleAxisStrip(img, cx, cy, axisName, axisRadius, 7, 1);
    return hasEdgeNear(upper) && hasEdgeNear(lower);
  };

  // Only nudge inward when enclosed on BOTH axes (proving the point lies inside a bounded
  // control rather than inside an open inter-button gap or outside a wide control border).
  const sampleAt = (x: number, y: number): number | undefined => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= img.width || iy < 0 || iy >= img.height) {
      return undefined;
    }
    return lumaAt(img, ix, iy);
  };

  const looksLikeInterControlGap = (
    axisName: "x" | "y",
    axis: AxisProfileAnalysis,
    orthoAxis: AxisProfileAnalysis,
  ): boolean => {
    if (
      axis.negEdgeDist === undefined ||
      axis.posEdgeDist === undefined ||
      orthoAxis.negEdgeDist === undefined ||
      orthoAxis.posEdgeDist === undefined
    ) {
      return false;
    }
    const centerLum = sampleAt(cx, cy);
    if (centerLum === undefined) return false;
    const flankNeg =
      axisName === "x"
        ? sampleAt(cx - axis.negEdgeDist - 3, cy)
        : sampleAt(cx, cy - axis.negEdgeDist - 3);
    const flankPos =
      axisName === "x"
        ? sampleAt(cx + axis.posEdgeDist + 3, cy)
        : sampleAt(cx, cy + axis.posEdgeDist + 3);
    if (flankNeg === undefined || flankPos === undefined) return false;
    // In a gap between two filled controls, both flanks diverge from the gap luminance
    // while the outer background past the orthogonal span matches the gap luminance.
    if (
      Math.abs(flankNeg - centerLum) < 10 ||
      Math.abs(flankPos - centerLum) < 10
    ) {
      return false;
    }
    const orthoNeg =
      axisName === "x"
        ? sampleAt(cx, cy - orthoAxis.negEdgeDist - 3)
        : sampleAt(cx - orthoAxis.negEdgeDist - 3, cy);
    const orthoPos =
      axisName === "x"
        ? sampleAt(cx, cy + orthoAxis.posEdgeDist + 3)
        : sampleAt(cx + orthoAxis.posEdgeDist + 3, cy);
    const matchesOuterNeg =
      orthoNeg !== undefined && Math.abs(orthoNeg - centerLum) < 10;
    const matchesOuterPos =
      orthoPos !== undefined && Math.abs(orthoPos - centerLum) < 10;
    return matchesOuterNeg || matchesOuterPos;
  };

  const computeNudge = (
    axisName: "x" | "y",
    axis: AxisProfileAnalysis,
    orthoAxis: AxisProfileAnalysis,
    axisRadius: number,
    orthoAvail: number,
    orthoEnclosed: boolean,
  ): number => {
    if (!orthoEnclosed) return 0;
    if (axis.negEdgeDist !== undefined && axis.posEdgeDist !== undefined) {
      const span = axis.negEdgeDist + axis.posEdgeDist;
      if (span < 12 || span > axisRadius * 2 - 2) return 0;
      const minEdge = Math.min(axis.negEdgeDist, axis.posEdgeDist);
      if (minEdge > 4) return 0;
      if (looksLikeInterControlGap(axisName, axis, orthoAxis)) {
        return 0;
      }
      const nearSignedOffset =
        axis.negEdgeDist <= axis.posEdgeDist
          ? -axis.negEdgeDist
          : axis.posEdgeDist;
      if (
        !confirmBorderPersistence(
          axisName,
          nearSignedOffset,
          axisRadius,
          orthoAvail,
        )
      ) {
        return 0;
      }
      const centerOffset = Math.round((axis.posEdgeDist - axis.negEdgeDist) / 2);
      if (Math.abs(centerOffset) < 2) return 0;
      const maxSafe = Math.max(axis.negEdgeDist, axis.posEdgeDist) - 2;
      const clamped = Math.max(-maxNudge, Math.min(maxNudge, centerOffset));
      return Math.abs(clamped) < maxSafe ? clamped : 0;
    }
    return 0;
  };

  const nudgeX = computeNudge("x", xAxis, yAxis, radiusX, availY, yEnclosed);
  const nudgeY = computeNudge("y", yAxis, xAxis, radiusY, availX, xEnclosed);

  if (nudgeX !== 0 || nudgeY !== 0) {
    const nextX = Math.max(0, Math.min(img.width - 1, point[0] + nudgeX));
    const nextY = Math.max(0, Math.min(img.height - 1, point[1] + nudgeY));
    return {
      verdict: "refined",
      point: [nextX, nextY],
      shiftPx: Number(Math.hypot(nudgeX, nudgeY).toFixed(1)),
      reason: "nudged_into_control_interior",
    };
  }

  return { verdict: "ok", point: [point[0], point[1]], shiftPx: 0 };
}
