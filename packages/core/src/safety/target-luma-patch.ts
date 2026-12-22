import { createHash } from "node:crypto";

export const TARGET_PATCH_POINTS_EDGE = 32;
export const TARGET_PATCH_GRID_SIDE = 16;
export const TARGET_PATCH_CELL_COUNT =
  TARGET_PATCH_GRID_SIDE * TARGET_PATCH_GRID_SIDE;

export interface TargetPatchOverlay {
  readonly ownerPid: number;
  readonly windowId: number;
  readonly layer: number;
  readonly alpha: number;
}

export interface TargetSurfaceIdentity {
  readonly pid: number;
  readonly bundleId?: string;
  readonly windowId: number;
  readonly windowTitle?: string;
  readonly windowBounds?: readonly [number, number, number, number];
  readonly displayId: number;
  readonly displayRect?: readonly [number, number, number, number];
  readonly frameGen: number;
  readonly scale: 1 | 2;
  readonly point: { readonly x: number; readonly y: number };
  readonly controlRole?: string;
  readonly controlLabel?: string;
  readonly controlIdentifier?: string;
  readonly isDefaultButton?: boolean;
  readonly inDialog?: boolean;
  readonly overlays?: readonly TargetPatchOverlay[];
}

export interface TargetLumaPatch {
  readonly lumaGrid: Uint8Array;
  readonly targetPatchHash: bigint;
  readonly targetPatchHashHex: string;
  readonly pixelSha256: string;
  readonly windowPixelSha256?: string;
  readonly identity?: TargetSurfaceIdentity;
}

export interface SampleTargetLumaPatchInput {
  /** Raw 32-bit BGRA pixel buffer (or RGBA when pixelFormat is "rgba"). */
  readonly pixels: Uint8Array;
  /** Buffer width in native pixels. */
  readonly bufferWidth: number;
  /** Buffer height in native pixels. */
  readonly bufferHeight: number;
  /** Optional row stride in bytes (defaults to bufferWidth * 4). */
  readonly bytesPerRow?: number;
  /** Origin of `pixels` in global desktop points (defaults to displayRect origin or [0, 0]). */
  readonly sourceOrigin?: { readonly x: number; readonly y: number };
  readonly pixelFormat?: "bgra" | "rgba";
  readonly identity: TargetSurfaceIdentity;
  readonly secureRects?: readonly (readonly [number, number, number, number])[];
  readonly excludedOverlayRects?: readonly (readonly [
    number,
    number,
    number,
    number,
  ])[];
  /** Optional uncomposited window-only patch when pass-through overlays are present. */
  readonly rawWindowPixels?: Uint8Array;
}

export interface VerifyTargetLumaPatchOptions {
  /**
   * Maximum allowed bit-Hamming distance on 64-bit targetPatchHash.
   * Defaults to 0 (strict zero-Hamming, matching NativeGuardian).
   */
  readonly maxHashHammingBits?: number;
  /**
   * Maximum number of 16x16 luma cells allowed to exceed maxCellLumaDelta.
   * Defaults to 0 (strict zero changed cells).
   */
  readonly maxChangedCells?: number;
  /**
   * Per-cell luma tolerance (0..255) before a cell counts as changed in diagnostic mode.
   * Defaults to 0.
   */
  readonly maxCellLumaDelta?: number;
  /**
   * Require exact SHA-256 raw pixel digest match.
   * Defaults to true when maxHashHammingBits === 0 && maxChangedCells === 0 && maxCellLumaDelta === 0.
   */
  readonly requireExactPixelDigest?: boolean;
}

export type TargetLumaPatchFailureReason =
  | "missing_target_identity"
  | "target_identity_changed"
  | "window_proof_missing"
  | "window_pixels_changed"
  | "luma_grid_changed"
  | "hash_hamming_exceeded"
  | "pixel_digest_changed";

export interface TargetLumaPatchVerificationResult {
  readonly ok: boolean;
  readonly reason?: TargetLumaPatchFailureReason;
  readonly hashHammingBits: number;
  readonly changedCells: number;
  readonly maxObservedCellDelta: number;
  readonly meanAbsCellDelta: number;
  readonly pixelDigestMatched: boolean;
  readonly identityMatched: boolean;
}

function computePatchHash64(lumaGrid: Uint8Array): {
  readonly hash: bigint;
  readonly hex: string;
} {
  const digest = createHash("sha256").update(lumaGrid).digest();
  let hash = 0n;
  for (let i = 0; i < 8; i += 1) {
    hash = (hash << 8n) | BigInt(digest[i]!);
  }
  return {
    hash,
    hex: hash.toString(16).padStart(16, "0"),
  };
}

export function popcount64(value: bigint): number {
  let v = BigInt.asUintN(64, value);
  let count = 0;
  while (v !== 0n) {
    v &= v - 1n;
    count += 1;
  }
  return count;
}

function rectsIntersect(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): boolean {
  return (
    a[0] < b[0] + b[2] &&
    a[0] + a[2] > b[0] &&
    a[1] < b[1] + b[3] &&
    a[1] + a[3] > b[1]
  );
}

function rectContains(
  outer: readonly [number, number, number, number],
  inner: readonly [number, number, number, number],
): boolean {
  return (
    inner[0] >= outer[0] &&
    inner[1] >= outer[1] &&
    inner[0] + inner[2] <= outer[0] + outer[2] &&
    inner[1] + inner[3] <= outer[1] + outer[3]
  );
}

export function hasValidTargetSurfaceIdentity(
  identity: TargetSurfaceIdentity | undefined,
): identity is TargetSurfaceIdentity {
  if (!identity) return false;
  if (
    !Number.isInteger(identity.pid) ||
    identity.pid <= 0 ||
    !Number.isInteger(identity.windowId) ||
    identity.windowId <= 0 ||
    !Number.isInteger(identity.displayId) ||
    identity.displayId <= 0 ||
    !Number.isInteger(identity.frameGen) ||
    identity.frameGen <= 0 ||
    (identity.scale !== 1 && identity.scale !== 2) ||
    !Number.isFinite(identity.point.x) ||
    !Number.isFinite(identity.point.y)
  ) {
    return false;
  }
  return true;
}

function overlaysEqual(
  a: readonly TargetPatchOverlay[] | undefined,
  b: readonly TargetPatchOverlay[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i]!;
    const y = right[i]!;
    if (
      x.ownerPid !== y.ownerPid ||
      x.windowId !== y.windowId ||
      x.layer !== y.layer ||
      x.alpha !== y.alpha
    ) {
      return false;
    }
  }
  return true;
}

function tuple4Equal(
  a: readonly [number, number, number, number] | undefined,
  b: readonly [number, number, number, number] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

export function sameTargetSurfaceIdentity(
  a: TargetSurfaceIdentity | undefined,
  b: TargetSurfaceIdentity | undefined,
): boolean {
  if (!hasValidTargetSurfaceIdentity(a) || !hasValidTargetSurfaceIdentity(b)) {
    return false;
  }
  return (
    a.pid === b.pid &&
    (a.bundleId ?? "") === (b.bundleId ?? "") &&
    a.windowId === b.windowId &&
    (a.windowTitle ?? "") === (b.windowTitle ?? "") &&
    tuple4Equal(a.windowBounds, b.windowBounds) &&
    a.displayId === b.displayId &&
    tuple4Equal(a.displayRect, b.displayRect) &&
    a.frameGen === b.frameGen &&
    a.scale === b.scale &&
    a.point.x === b.point.x &&
    a.point.y === b.point.y &&
    (a.controlRole ?? "") === (b.controlRole ?? "") &&
    (a.controlLabel ?? "") === (b.controlLabel ?? "") &&
    (a.controlIdentifier ?? "") === (b.controlIdentifier ?? "") &&
    Boolean(a.isDefaultButton) === Boolean(b.isDefaultButton) &&
    Boolean(a.inDialog) === Boolean(b.inDialog) &&
    overlaysEqual(a.overlays, b.overlays)
  );
}

function readSquarePatch(
  pixels: Uint8Array,
  bufferWidth: number,
  bufferHeight: number,
  bytesPerRow: number,
  leftPx: number,
  topPx: number,
  scale: 1 | 2,
  pixelFormat: "bgra" | "rgba",
): { readonly lumaGrid: Uint8Array; readonly pixelSha256: string } | undefined {
  const edge = TARGET_PATCH_POINTS_EDGE * scale;
  const cell = 2 * scale;
  if (
    bufferWidth <= 0 ||
    bufferHeight <= 0 ||
    bytesPerRow < bufferWidth * 4 ||
    pixels.byteLength < bytesPerRow * bufferHeight ||
    leftPx < 0 ||
    topPx < 0 ||
    leftPx + edge > bufferWidth ||
    topPx + edge > bufferHeight
  ) {
    return undefined;
  }
  const sums = new Int32Array(TARGET_PATCH_CELL_COUNT);
  const sha = createHash("sha256");
  for (let y = 0; y < edge; y += 1) {
    const rowStart = (topPx + y) * bytesPerRow + leftPx * 4;
    const rowSlice = pixels.subarray(rowStart, rowStart + edge * 4);
    sha.update(rowSlice);
    const gridRow = Math.floor(y / cell) * TARGET_PATCH_GRID_SIDE;
    for (let x = 0; x < edge; x += 1) {
      const offset = x * 4;
      const c0 = rowSlice[offset]!;
      const c1 = rowSlice[offset + 1]!;
      const c2 = rowSlice[offset + 2]!;
      const alpha = rowSlice[offset + 3]!;
      // Match GuardianPatch.swift: every sampled pixel in the 32x32pt square must be opaque.
      if (alpha !== 255) return undefined;
      const r = pixelFormat === "bgra" ? c2 : c0;
      const g = c1;
      const b = pixelFormat === "bgra" ? c0 : c2;
      const weightedLuma = 77 * r + 150 * g + 29 * b;
      sums[gridRow + Math.floor(x / cell)]! += weightedLuma;
    }
  }
  const denom = 256 * cell * cell;
  const lumaGrid = new Uint8Array(TARGET_PATCH_CELL_COUNT);
  for (let i = 0; i < TARGET_PATCH_CELL_COUNT; i += 1) {
    lumaGrid[i] = Math.floor(sums[i]! / denom);
  }
  return {
    lumaGrid,
    pixelSha256: sha.digest("hex"),
  };
}

/**
 * Samples a 32x32-point square centered on `identity.point` into a 16x16 luma grid
 * plus a full raw-pixel SHA-256 digest, matching `GuardianPatch.Capture.read` in SkydiveKit.
 */
export function sampleTargetLumaPatch(
  input: SampleTargetLumaPatchInput,
): TargetLumaPatch | undefined {
  const { identity } = input;
  if (!hasValidTargetSurfaceIdentity(identity)) return undefined;

  const areaMinX = Math.floor(identity.point.x - 16);
  const areaMinY = Math.floor(identity.point.y - 16);
  const areaMaxX = Math.ceil(identity.point.x + 16);
  const areaMaxY = Math.ceil(identity.point.y + 16);
  const areaRect: readonly [number, number, number, number] = [
    areaMinX,
    areaMinY,
    areaMaxX - areaMinX,
    areaMaxY - areaMinY,
  ];

  if (identity.displayRect && !rectContains(identity.displayRect, areaRect)) {
    return undefined;
  }
  if (identity.windowBounds && !rectContains(identity.windowBounds, areaRect)) {
    return undefined;
  }
  if (input.secureRects) {
    for (const s of input.secureRects) {
      const padded: readonly [number, number, number, number] = [
        s[0] - 4,
        s[1] - 4,
        s[2] + 8,
        s[3] + 8,
      ];
      if (rectsIntersect(padded, areaRect)) return undefined;
    }
  }
  if (input.excludedOverlayRects) {
    for (const o of input.excludedOverlayRects) {
      if (rectsIntersect(o, areaRect)) return undefined;
    }
  }

  let transmission = 1.0;
  if (identity.overlays) {
    for (const ov of identity.overlays) {
      if (ov.alpha < 0 || ov.alpha > 1) return undefined;
      transmission *= 1 - ov.alpha;
      if (transmission < 0.5) return undefined;
    }
  }

  const originX = input.sourceOrigin?.x ?? identity.displayRect?.[0] ?? 0;
  const originY = input.sourceOrigin?.y ?? identity.displayRect?.[1] ?? 0;
  const leftPx = Math.round((identity.point.x - originX - 16) * identity.scale);
  const topPx = Math.round((identity.point.y - originY - 16) * identity.scale);
  const stride = input.bytesPerRow ?? input.bufferWidth * 4;
  const fmt = input.pixelFormat ?? "bgra";

  const main = readSquarePatch(
    input.pixels,
    input.bufferWidth,
    input.bufferHeight,
    stride,
    leftPx,
    topPx,
    identity.scale,
    fmt,
  );
  if (!main) return undefined;

  let windowPixelSha256: string | undefined;
  if (identity.overlays && identity.overlays.length > 0) {
    if (!input.rawWindowPixels) return undefined;
    const rawWin = readSquarePatch(
      input.rawWindowPixels,
      input.bufferWidth,
      input.bufferHeight,
      stride,
      leftPx,
      topPx,
      identity.scale,
      fmt,
    );
    if (!rawWin) return undefined;
    windowPixelSha256 = rawWin.pixelSha256;
  }

  const { hash, hex } = computePatchHash64(main.lumaGrid);
  return {
    lumaGrid: main.lumaGrid,
    targetPatchHash: hash,
    targetPatchHashHex: hex,
    pixelSha256: main.pixelSha256,
    windowPixelSha256,
    identity,
  };
}

/**
 * Creates a synthetic 16x16 luma patch directly from a 256-entry luma array.
 * Mirrors `GuardianPatch(luma:)`: synthetic patches without a valid `identity`
 * can be hashed for unit checks, but `verifyTargetLumaPatch` ALWAYS fails closed
 * when either side lacks a valid `TargetSurfaceIdentity`.
 */
export function createSyntheticLumaPatch(
  luma: Uint8Array | readonly number[],
  identity?: TargetSurfaceIdentity,
  pixelSha256Override?: string,
): TargetLumaPatch | undefined {
  if (luma.length !== TARGET_PATCH_CELL_COUNT) return undefined;
  const grid = new Uint8Array(TARGET_PATCH_CELL_COUNT);
  for (let i = 0; i < TARGET_PATCH_CELL_COUNT; i += 1) {
    const v = luma[i]!;
    if (!Number.isFinite(v) || v < 0 || v > 255) return undefined;
    grid[i] = Math.floor(v);
  }
  const { hash, hex } = computePatchHash64(grid);
  const pixelSha256 =
    pixelSha256Override ?? createHash("sha256").update(grid).digest("hex");
  return {
    lumaGrid: grid,
    targetPatchHash: hash,
    targetPatchHashHex: hex,
    pixelSha256,
    identity,
  };
}

/**
 * Verifies a pre-down live target patch against the approved/planned patch.
 * - Never allows missing or mismatched TargetSurfaceIdentity to pass, regardless of threshold.
 * - Default threshold is strict zero-Hamming + exact raw-pixel SHA-256 match.
 * - Configurable thresholds support held-out diagnostic sweeps (Exp 05).
 */
export function verifyTargetLumaPatch(
  expected: TargetLumaPatch | undefined,
  live: TargetLumaPatch | undefined,
  options: VerifyTargetLumaPatchOptions = {},
): TargetLumaPatchVerificationResult {
  if (
    !expected ||
    !live ||
    expected.lumaGrid.length !== TARGET_PATCH_CELL_COUNT ||
    live.lumaGrid.length !== TARGET_PATCH_CELL_COUNT ||
    !hasValidTargetSurfaceIdentity(expected.identity) ||
    !hasValidTargetSurfaceIdentity(live.identity)
  ) {
    return {
      ok: false,
      reason: "missing_target_identity",
      hashHammingBits: 64,
      changedCells: TARGET_PATCH_CELL_COUNT,
      maxObservedCellDelta: 255,
      meanAbsCellDelta: 255,
      pixelDigestMatched: false,
      identityMatched: false,
    };
  }

  const maxCellLumaDelta = Math.max(
    0,
    Math.floor(options.maxCellLumaDelta ?? 0),
  );
  const maxChangedCells = Math.max(0, Math.floor(options.maxChangedCells ?? 0));
  const maxHashHammingBits = Math.max(
    0,
    Math.min(64, Math.floor(options.maxHashHammingBits ?? 0)),
  );
  const strictDefault =
    maxHashHammingBits === 0 && maxChangedCells === 0 && maxCellLumaDelta === 0;
  const requireExactPixelDigest =
    options.requireExactPixelDigest ?? strictDefault;

  const hashHammingBits = popcount64(
    expected.targetPatchHash ^ live.targetPatchHash,
  );
  let changedCells = 0;
  let maxObservedCellDelta = 0;
  let sumAbsDelta = 0;
  for (let i = 0; i < TARGET_PATCH_CELL_COUNT; i += 1) {
    const diff = Math.abs(expected.lumaGrid[i]! - live.lumaGrid[i]!);
    sumAbsDelta += diff;
    if (diff > maxObservedCellDelta) maxObservedCellDelta = diff;
    if (diff > maxCellLumaDelta) changedCells += 1;
  }
  const meanAbsCellDelta = Number(
    (sumAbsDelta / TARGET_PATCH_CELL_COUNT).toFixed(4),
  );
  const pixelDigestMatched = expected.pixelSha256 === live.pixelSha256;
  const identityMatched = sameTargetSurfaceIdentity(
    expected.identity,
    live.identity,
  );

  if (!identityMatched) {
    return {
      ok: false,
      reason: "target_identity_changed",
      hashHammingBits,
      changedCells,
      maxObservedCellDelta,
      meanAbsCellDelta,
      pixelDigestMatched,
      identityMatched: false,
    };
  }

  const needsWindowProof = (expected.identity.overlays?.length ?? 0) > 0;
  if (
    needsWindowProof &&
    (!expected.windowPixelSha256 || !live.windowPixelSha256)
  ) {
    return {
      ok: false,
      reason: "window_proof_missing",
      hashHammingBits,
      changedCells,
      maxObservedCellDelta,
      meanAbsCellDelta,
      pixelDigestMatched,
      identityMatched: true,
    };
  }
  if (
    expected.windowPixelSha256 !== live.windowPixelSha256 &&
    requireExactPixelDigest
  ) {
    return {
      ok: false,
      reason: "window_pixels_changed",
      hashHammingBits,
      changedCells,
      maxObservedCellDelta,
      meanAbsCellDelta,
      pixelDigestMatched,
      identityMatched: true,
    };
  }

  if (changedCells > maxChangedCells) {
    return {
      ok: false,
      reason: "luma_grid_changed",
      hashHammingBits,
      changedCells,
      maxObservedCellDelta,
      meanAbsCellDelta,
      pixelDigestMatched,
      identityMatched: true,
    };
  }

  if (hashHammingBits > maxHashHammingBits) {
    return {
      ok: false,
      reason: "hash_hamming_exceeded",
      hashHammingBits,
      changedCells,
      maxObservedCellDelta,
      meanAbsCellDelta,
      pixelDigestMatched,
      identityMatched: true,
    };
  }

  if (requireExactPixelDigest && !pixelDigestMatched) {
    return {
      ok: false,
      reason: "pixel_digest_changed",
      hashHammingBits,
      changedCells,
      maxObservedCellDelta,
      meanAbsCellDelta,
      pixelDigestMatched: false,
      identityMatched: true,
    };
  }

  return {
    ok: true,
    hashHammingBits,
    changedCells,
    maxObservedCellDelta,
    meanAbsCellDelta,
    pixelDigestMatched,
    identityMatched: true,
  };
}
