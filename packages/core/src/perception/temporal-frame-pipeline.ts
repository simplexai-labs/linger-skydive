import type { SkydiveCoordinateSpace } from "../protocol/index.js";

export type CapturedFrameMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface CapturedFrame {
  readonly seq: number;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly timestampMs: number;
  readonly mimeType: CapturedFrameMimeType;
  /** Optional 64x36 grayscale luma grid for zero-dependency masked visual diffing. */
  readonly lumaGrid?: Uint8Array;
}

export const DEFAULT_LUMA_COLS = 64;
export const DEFAULT_LUMA_ROWS = 36;
export const DEFAULT_MASK_TOP_ROWS = 2;
export const DEFAULT_PIXEL_DELTA_THRESHOLD = 16;

export interface MaskedVisualDiffOptions {
  readonly cols?: number;
  readonly rows?: number;
  readonly maskTopRows?: number;
  readonly maskBottomCapsule?: boolean;
  readonly pixelDeltaThreshold?: number;
}

/**
 * Computes the changed-cell fraction in [0, 1] over a coarse grayscale luma grid
 * (default 64x36), ignoring top status/menu-bar rows and the bottom-center
 * floating capsule area so OS chrome updates do not trigger false motion events.
 */
export function computeMaskedVisualDiffRatio(
  prevLuma: Uint8Array | null | undefined,
  currLuma: Uint8Array,
  options: MaskedVisualDiffOptions = {},
): number {
  if (currLuma.length === 0) {
    return 0;
  }
  if (!prevLuma || prevLuma.length === 0) {
    return 1;
  }
  if (prevLuma.length !== currLuma.length) {
    return 1;
  }

  const cols = Math.max(1, Math.floor(options.cols ?? DEFAULT_LUMA_COLS));
  const rows = Math.max(1, Math.floor(options.rows ?? DEFAULT_LUMA_ROWS));
  const maskTopRows = Math.min(
    rows,
    Math.max(0, Math.floor(options.maskTopRows ?? DEFAULT_MASK_TOP_ROWS)),
  );
  const maskBottomCapsule = options.maskBottomCapsule ?? true;
  const threshold =
    options.pixelDeltaThreshold ?? DEFAULT_PIXEL_DELTA_THRESHOLD;

  const capsuleStartRow = Math.floor(rows * 0.76);
  const capsuleStartCol = Math.floor(cols * 0.22);
  const capsuleEndCol = Math.floor(cols * 0.78);

  let unmaskedCells = 0;
  let changedCells = 0;

  for (let row = 0; row < rows; row++) {
    if (row < maskTopRows) {
      continue;
    }
    const rowOffset = row * cols;
    const inCapsuleBand = maskBottomCapsule && row >= capsuleStartRow;

    for (let col = 0; col < cols; col++) {
      if (inCapsuleBand && col >= capsuleStartCol && col < capsuleEndCol) {
        continue;
      }
      const idx = rowOffset + col;
      if (idx >= currLuma.length) {
        break;
      }
      const prevVal = prevLuma[idx];
      const currVal = currLuma[idx];
      if (prevVal === undefined || currVal === undefined) {
        continue;
      }
      unmaskedCells += 1;
      const delta = Math.abs(currVal - prevVal);
      if (threshold <= 0 ? delta > 0 : delta >= threshold) {
        changedCells += 1;
      }
    }
  }

  if (unmaskedCells === 0) {
    return 0;
  }
  return changedCells / unmaskedCells;
}

export const DEFAULT_FRESH_FRAME_TIMEOUT_MS = 400;
export const DEFAULT_FRESH_FRAME_POLL_INTERVAL_MS = 35;

export interface CaptureMonotonicFreshFrameOptions {
  /** Minimum timestamp boundary; returned fresh frame MUST have `timestampMs > freshAfterMs`. */
  readonly freshAfterMs: number;
  /** Optional on-demand capture trigger tried first before polling. */
  readonly pullFresh?: () =>
    | Promise<CapturedFrame | null | undefined>
    | CapturedFrame
    | null
    | undefined;
  /** Poll latest available frame from the capture stream/buffer. */
  readonly pollLatest: () =>
    | Promise<CapturedFrame | null | undefined>
    | CapturedFrame
    | null
    | undefined;
  /** Maximum wait window in milliseconds (default 400ms). */
  readonly timeoutMs?: number;
  /** Delay between poll attempts in milliseconds (default 35ms). */
  readonly pollIntervalMs?: number;
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal;
  /** Optional monotonic/wall clock override for deterministic tests. */
  readonly now?: () => number;
  /** Optional sleep override for deterministic tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface MonotonicFreshFrameResult {
  readonly frame: CapturedFrame | null;
  readonly isFresh: boolean;
  readonly staleWarning?: string;
}

function isStrictlyFresh(
  frame: CapturedFrame | null | undefined,
  freshAfterMs: number,
): frame is CapturedFrame {
  return (
    frame !== null &&
    frame !== undefined &&
    Number.isFinite(frame.timestampMs) &&
    frame.timestampMs > freshAfterMs
  );
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function pickNewerFrame(
  current: CapturedFrame | null,
  candidate: CapturedFrame | null | undefined,
): CapturedFrame | null {
  if (!candidate) {
    return current;
  }
  if (!current) {
    return candidate;
  }
  if (
    candidate.timestampMs > current.timestampMs ||
    (candidate.timestampMs === current.timestampMs &&
      candidate.seq > current.seq)
  ) {
    return candidate;
  }
  return current;
}

function formatStaleWarning(
  frame: CapturedFrame | null,
  freshAfterMs: number,
  timeoutMs: number,
): string {
  const detail = frame
    ? `latest frame timestamp (${frame.timestampMs}ms) is not newer than action fence (${freshAfterMs}ms) after ${timeoutMs}ms`
    : `no post-action frame was observed after action fence (${freshAfterMs}ms) within ${timeoutMs}ms`;
  return (
    `STALE FRAME WARNING: Confirmation frame is not fresh (${detail}). ` +
    `Do NOT blindly repeat toggle actions (such as play/pause, mute, or checkboxes). ` +
    `Wait and re-observe the screen before issuing another action.`
  );
}

/**
 * Monotonic shutter fence guaranteeing that a post-action confirmation frame
 * strictly postdates `freshAfterMs` (`frame.timestampMs > freshAfterMs`).
 */
export async function captureMonotonicFreshFrame(
  options: CaptureMonotonicFreshFrameOptions,
): Promise<MonotonicFreshFrameResult> {
  const timeoutMs = Math.max(
    0,
    options.timeoutMs ?? DEFAULT_FRESH_FRAME_TIMEOUT_MS,
  );
  const pollIntervalMs = Math.max(
    1,
    options.pollIntervalMs ?? DEFAULT_FRESH_FRAME_POLL_INTERVAL_MS,
  );
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;

  let latestStale: CapturedFrame | null = null;

  if (options.pullFresh && !options.signal?.aborted) {
    try {
      const pulled = await options.pullFresh();
      if (isStrictlyFresh(pulled, options.freshAfterMs)) {
        return { frame: pulled, isFresh: true };
      }
      latestStale = pickNewerFrame(latestStale, pulled);
    } catch {
      // Fall back to polling the latest frame if on-demand pull fails transiently.
    }
  }

  while (!options.signal?.aborted) {
    const candidate = await options.pollLatest();
    if (isStrictlyFresh(candidate, options.freshAfterMs)) {
      return { frame: candidate, isFresh: true };
    }
    latestStale = pickNewerFrame(latestStale, candidate);

    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(pollIntervalMs, remainingMs), options.signal);
  }

  return {
    frame: latestStale,
    isFresh: false,
    staleWarning: formatStaleWarning(
      latestStale,
      options.freshAfterMs,
      timeoutMs,
    ),
  };
}

export interface SampledMotionTrajectory {
  readonly primary: CapturedFrame | null;
  readonly extras: CapturedFrame[];
}

/**
 * Evenly samples up to `maxFrames` chronological frames. When
 * `compactIntermediate` is provided, it is applied ONLY to intermediate
 * trajectory frames (`extras`) so the final `primary` frame always stays at
 * full resolution for exact coordinate grounding.
 */
export function sampleMotionTrajectory(
  frames: readonly CapturedFrame[],
  maxFrames = 5,
  compactIntermediate?: (frame: CapturedFrame) => CapturedFrame,
): SampledMotionTrajectory {
  const limit = Math.floor(maxFrames);
  if (frames.length === 0 || limit <= 0) {
    return { primary: null, extras: [] };
  }

  const chronological = [...frames].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.seq - b.seq,
  );
  const lastIndex = chronological.length - 1;
  const primary = chronological[lastIndex] ?? null;

  if (!primary || limit === 1 || chronological.length === 1) {
    return { primary, extras: [] };
  }

  let selectedIntermediate: CapturedFrame[];
  if (chronological.length <= limit) {
    selectedIntermediate = chronological.slice(0, lastIndex);
  } else {
    selectedIntermediate = [];
    for (let k = 0; k < limit - 1; k++) {
      const idx = Math.round((k * lastIndex) / (limit - 1));
      const picked = chronological[idx];
      if (picked) {
        selectedIntermediate.push(picked);
      }
    }
  }

  const extras = compactIntermediate
    ? selectedIntermediate.map((frame) => compactIntermediate(frame))
    : selectedIntermediate;

  return { primary, extras };
}

export const DEFAULT_MOTION_BURST_DIFF_THRESHOLD = 0.035;
export const DEFAULT_MOTION_SETTLED_DIFF_THRESHOLD = 0.012;
export const DEFAULT_SETTLED_MOTION_MAX_KEYFRAMES = 5;
export const HARD_CAP_SETTLED_MOTION_KEYFRAMES = 8;

export interface SettledMotionKeyframesOptions {
  readonly maxFrames?: number;
  readonly burstDiffThreshold?: number;
  readonly settledDiffThreshold?: number;
}

/**
 * Segments a chronological sequence of frames via 64x36 inter-frame visual
 * deltas (`diffAt(i)`) into `[pre-burst onset anchor, peak-motion transition(s),
 * post-burst settled anchor, latest frame]`, bounded strictly to `<= 8` frames.
 */
export function selectSettledMotionKeyframes<T>(
  frames: readonly T[],
  diffBetween: (prev: T, curr: T) => number,
  options: SettledMotionKeyframesOptions = {},
): T[] {
  if (frames.length === 0) return [];
  const cap = Math.min(
    HARD_CAP_SETTLED_MOTION_KEYFRAMES,
    Math.max(
      1,
      Math.floor(options.maxFrames ?? DEFAULT_SETTLED_MOTION_MAX_KEYFRAMES),
    ),
  );
  if (frames.length <= cap) return [...frames];
  if (cap === 1) {
    const last = frames[frames.length - 1];
    return last !== undefined ? [last] : [];
  }

  const burstThreshold = Math.max(
    0.005,
    options.burstDiffThreshold ?? DEFAULT_MOTION_BURST_DIFF_THRESHOLD,
  );
  const settledThreshold = Math.max(
    0.001,
    Math.min(
      burstThreshold,
      options.settledDiffThreshold ?? DEFAULT_MOTION_SETTLED_DIFF_THRESHOLD,
    ),
  );

  const diffs = new Float32Array(frames.length);
  for (let i = 1; i < frames.length; i += 1) {
    const prev = frames[i - 1]!;
    const curr = frames[i]!;
    const d = diffBetween(prev, curr);
    diffs[i] = Number.isFinite(d) && d >= 0 ? d : 0;
  }

  const candidateIndices = new Set<number>([0, frames.length - 1]);
  let inBurst = false;
  let burstPeakIdx = -1;
  let burstPeakDiff = -1;

  for (let i = 1; i < frames.length; i += 1) {
    const d = diffs[i] ?? 0;
    if (!inBurst) {
      if (d >= burstThreshold) {
        inBurst = true;
        candidateIndices.add(Math.max(0, i - 1)); // Pre-burst onset anchor
        burstPeakIdx = i;
        burstPeakDiff = d;
      }
    } else if (d <= settledThreshold) {
      if (burstPeakIdx >= 0) {
        candidateIndices.add(burstPeakIdx); // Peak-motion transition keyframe
      }
      candidateIndices.add(i); // Post-burst settled anchor
      inBurst = false;
      burstPeakIdx = -1;
      burstPeakDiff = -1;
    } else if (d > burstPeakDiff) {
      burstPeakIdx = i;
      burstPeakDiff = d;
    }
  }
  if (inBurst && burstPeakIdx >= 0) {
    candidateIndices.add(burstPeakIdx);
  }

  let sorted = [...candidateIndices].sort((a, b) => a - b);

  // If fewer than `cap` keyframes were identified and `cap >= 3`, backfill
  // evenly spaced intermediate indices so temporal continuity stays visible.
  if (sorted.length < cap) {
    for (let k = 0; k < cap; k += 1) {
      const idx = Math.round((k * (frames.length - 1)) / (cap - 1));
      candidateIndices.add(idx);
      if (candidateIndices.size >= cap) break;
    }
    sorted = [...candidateIndices].sort((a, b) => a - b);
  }

  // If multiple bursts produced more than `cap` anchors, preserve index 0,
  // the final settled frame (`frames.length - 1`), and the highest-priority
  // settled/peak anchors evenly across the trajectory.
  if (sorted.length > cap) {
    const reduced: number[] = [];
    for (let k = 0; k < cap; k += 1) {
      const pos = Math.round((k * (sorted.length - 1)) / (cap - 1));
      const idx = sorted[pos]!;
      if (reduced.length === 0 || reduced[reduced.length - 1] !== idx) {
        reduced.push(idx);
      }
    }
    if (reduced[reduced.length - 1] !== frames.length - 1) {
      reduced[reduced.length - 1] = frames.length - 1;
    }
    sorted = reduced;
  }

  return sorted
    .map((idx) => frames[idx])
    .filter((item): item is T => item !== undefined);
}

export interface SettledMotionTrackerOptions
  extends SettledMotionKeyframesOptions {
  readonly maxHistoryFrames?: number;
  readonly diffOptions?: MaskedVisualDiffOptions;
}

/**
 * Stateful 64x36 luma-grid burst/settle tracker for streaming desktop frames.
 */
export class SettledMotionTracker {
  readonly #maxKeyframes: number;
  readonly #maxHistoryFrames: number;
  readonly #burstDiffThreshold: number;
  readonly #settledDiffThreshold: number;
  readonly #diffOptions: MaskedVisualDiffOptions;
  #history: CapturedFrame[] = [];
  #inBurst = false;

  constructor(options: SettledMotionTrackerOptions = {}) {
    this.#maxKeyframes = Math.min(
      HARD_CAP_SETTLED_MOTION_KEYFRAMES,
      Math.max(
        1,
        Math.floor(options.maxFrames ?? DEFAULT_SETTLED_MOTION_MAX_KEYFRAMES),
      ),
    );
    this.#maxHistoryFrames = Math.max(
      this.#maxKeyframes * 4,
      Math.floor(options.maxHistoryFrames ?? 48),
    );
    this.#burstDiffThreshold = Math.max(
      0.005,
      options.burstDiffThreshold ?? DEFAULT_MOTION_BURST_DIFF_THRESHOLD,
    );
    this.#settledDiffThreshold = Math.max(
      0.001,
      Math.min(
        this.#burstDiffThreshold,
        options.settledDiffThreshold ?? DEFAULT_MOTION_SETTLED_DIFF_THRESHOLD,
      ),
    );
    this.#diffOptions = options.diffOptions ?? {};
  }

  get inBurst(): boolean {
    return this.#inBurst;
  }

  get bufferedCount(): number {
    return this.#history.length;
  }

  pushFrame(frame: CapturedFrame): number {
    const prev = this.#history[this.#history.length - 1];
    let diff = prev ? 1 : 0;
    if (prev) {
      if (prev.lumaGrid && frame.lumaGrid) {
        diff = computeMaskedVisualDiffRatio(
          prev.lumaGrid,
          frame.lumaGrid,
          this.#diffOptions,
        );
      } else if (uint8ArraysEqual(prev.bytes, frame.bytes)) {
        diff = 0;
      }
    }
    if (!this.#inBurst && diff >= this.#burstDiffThreshold) {
      this.#inBurst = true;
    } else if (this.#inBurst && diff <= this.#settledDiffThreshold) {
      this.#inBurst = false;
    }
    this.#history.push(frame);
    if (this.#history.length > this.#maxHistoryFrames) {
      this.#history.splice(0, this.#history.length - this.#maxHistoryFrames);
    }
    return diff;
  }

  flushKeyframes(maxFrames = this.#maxKeyframes): CapturedFrame[] {
    const keyframes = selectSettledMotionKeyframes(
      this.#history,
      (a, b) =>
        a.lumaGrid && b.lumaGrid
          ? computeMaskedVisualDiffRatio(
              a.lumaGrid,
              b.lumaGrid,
              this.#diffOptions,
            )
          : uint8ArraysEqual(a.bytes, b.bytes)
            ? 0
            : 1,
      {
        maxFrames,
        burstDiffThreshold: this.#burstDiffThreshold,
        settledDiffThreshold: this.#settledDiffThreshold,
      },
    );
    this.#history = [];
    this.#inBurst = false;
    return keyframes;
  }

  reset(): void {
    this.#history = [];
    this.#inBurst = false;
  }
}

export const DEFAULT_MIN_CHANGE_RATIO = 0.015;
export const DEFAULT_MAX_BUFFERED_FRAMES = 24;
export const DEFAULT_MOTION_POLL_INTERVAL_MS = 250;

export interface ThinkMotionRecorderOptions {
  readonly minChangeRatio?: number;
  readonly maxBufferedFrames?: number;
  readonly intervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly pollFrame?: () =>
    | Promise<CapturedFrame | null | undefined>
    | CapturedFrame
    | null
    | undefined;
  readonly diffOptions?: MaskedVisualDiffOptions;
  readonly baselineFrame?: CapturedFrame | null;
}

function uint8ArraysEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Background motion-frame sampler that collects distinct visually changed
 * frames (either pushed live or polled) while an Arbiter reasoning pass is in
 * flight, bounded in memory and cleanly cancellable.
 */
export class ThinkMotionRecorder {
  readonly #minChangeRatio: number;
  readonly #maxBufferedFrames: number;
  readonly #pollIntervalMs: number;
  readonly #pollFrame?: () =>
    | Promise<CapturedFrame | null | undefined>
    | CapturedFrame
    | null
    | undefined;
  readonly #diffOptions: MaskedVisualDiffOptions;
  readonly #defaultBaseline: CapturedFrame | null;

  #running = false;
  #cancelled = false;
  #runToken = 0;
  #pollTimer: ReturnType<typeof setTimeout> | undefined;
  #frames: CapturedFrame[] = [];
  #lastLuma: Uint8Array | null = null;
  #lastBytes: Uint8Array | null = null;
  #lastSeq: number | null = null;
  #lastTimestampMs: number | null = null;

  constructor(options: ThinkMotionRecorderOptions = {}) {
    this.#minChangeRatio = Math.max(
      0,
      options.minChangeRatio ?? DEFAULT_MIN_CHANGE_RATIO,
    );
    this.#maxBufferedFrames = Math.max(
      1,
      Math.floor(options.maxBufferedFrames ?? DEFAULT_MAX_BUFFERED_FRAMES),
    );
    this.#pollIntervalMs = Math.max(
      5,
      Math.floor(
        options.intervalMs ??
          options.pollIntervalMs ??
          DEFAULT_MOTION_POLL_INTERVAL_MS,
      ),
    );
    this.#pollFrame = options.pollFrame;
    this.#diffOptions = options.diffOptions ?? {};
    this.#defaultBaseline = options.baselineFrame ?? null;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  get intervalMs(): number {
    return this.#pollIntervalMs;
  }

  get bufferedCount(): number {
    return this.#frames.length;
  }

  start(baselineFrame?: CapturedFrame | null): void {
    this.#clearPollTimer();
    this.#runToken += 1;
    const token = this.#runToken;
    this.#running = true;
    this.#cancelled = false;
    this.#frames = [];

    const baseline =
      baselineFrame !== undefined ? baselineFrame : this.#defaultBaseline;
    this.#lastLuma = baseline?.lumaGrid ?? null;
    this.#lastBytes = baseline?.bytes ?? null;
    this.#lastSeq = baseline?.seq ?? null;
    this.#lastTimestampMs = baseline?.timestampMs ?? null;

    if (this.#pollFrame) {
      this.#scheduleNextPoll(token, 0);
    }
  }

  pushLiveFrame(frame: CapturedFrame): boolean {
    if (!this.#running || this.#cancelled) {
      return false;
    }

    if (
      this.#lastSeq !== null &&
      this.#lastTimestampMs !== null &&
      frame.seq === this.#lastSeq &&
      frame.timestampMs === this.#lastTimestampMs
    ) {
      return false;
    }

    if (frame.lumaGrid) {
      if (this.#lastLuma) {
        const diffRatio = computeMaskedVisualDiffRatio(
          this.#lastLuma,
          frame.lumaGrid,
          this.#diffOptions,
        );
        if (diffRatio < this.#minChangeRatio) {
          return false;
        }
      }
    } else if (uint8ArraysEqual(this.#lastBytes, frame.bytes)) {
      return false;
    }

    this.#lastLuma = frame.lumaGrid ?? null;
    this.#lastBytes = frame.bytes;
    this.#lastSeq = frame.seq;
    this.#lastTimestampMs = frame.timestampMs;

    if (this.#frames.length >= this.#maxBufferedFrames) {
      this.#frames.shift();
    }
    this.#frames.push(frame);
    return true;
  }

  snapshot(): CapturedFrame[] {
    return [...this.#frames];
  }

  stop(): CapturedFrame[] {
    this.#running = false;
    this.#runToken += 1;
    this.#clearPollTimer();
    return [...this.#frames];
  }

  cancel(): void {
    this.#cancelled = true;
    this.#running = false;
    this.#runToken += 1;
    this.#clearPollTimer();
    this.#frames = [];
  }

  #scheduleNextPoll(token: number, delayMs: number): void {
    if (!this.#running || this.#cancelled || token !== this.#runToken) {
      return;
    }
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = undefined;
      void this.#runPollIteration(token);
    }, delayMs);
    this.#pollTimer.unref?.();
  }

  async #runPollIteration(token: number): Promise<void> {
    if (
      !this.#pollFrame ||
      !this.#running ||
      this.#cancelled ||
      token !== this.#runToken
    ) {
      return;
    }
    try {
      const frame = await this.#pollFrame();
      if (
        frame &&
        this.#running &&
        !this.#cancelled &&
        token === this.#runToken
      ) {
        this.pushLiveFrame(frame);
      }
    } catch {
      // Ignore transient capture errors while thinking; next tick will retry.
    }
    this.#scheduleNextPoll(token, this.#pollIntervalMs);
  }

  #clearPollTimer(): void {
    if (this.#pollTimer !== undefined) {
      clearTimeout(this.#pollTimer);
      this.#pollTimer = undefined;
    }
  }
}

export type PointerReticleVerb =
  | "click"
  | "double_click"
  | "right_click"
  | "move"
  | "scroll"
  | "drag";

export interface ReticleTargetPoint {
  readonly x: number;
  readonly y: number;
  readonly space?: "points" | "norm1000" | "pixels";
}

export interface ReticleCommandInput {
  readonly verb: string;
  readonly args?: readonly (string | number)[];
  readonly target?: ReticleTargetPoint;
  readonly end_target?: ReticleTargetPoint;
  readonly x?: number;
  readonly y?: number;
  readonly endX?: number;
  readonly endY?: number;
}

export interface FrameSize {
  readonly width: number;
  readonly height: number;
}

export interface CalibrationReticleSpec {
  readonly cx: number;
  readonly cy: number;
  readonly outerRadiusPx: number;
  readonly colorHex: "#06b6d4";
  readonly accentHex: "#f59e0b";
  readonly label: string;
  readonly verb: PointerReticleVerb;
  readonly endCx?: number;
  readonly endCy?: number;
}

const POINTER_RETICLE_VERBS = new Set<PointerReticleVerb>([
  "click",
  "double_click",
  "right_click",
  "move",
  "scroll",
  "drag",
]);

function normalizePointerVerb(verb: string): PointerReticleVerb | null {
  const normalized = verb.trim().toLowerCase().replace(/-/g, "_");
  if (POINTER_RETICLE_VERBS.has(normalized as PointerReticleVerb)) {
    return normalized as PointerReticleVerb;
  }
  return null;
}

function parseNumericArg(value: string | number | undefined): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function projectCoord(
  rawX: number,
  rawY: number,
  frameSize: FrameSize,
  coordSpace: SkydiveCoordinateSpace | "points",
): readonly [number, number] {
  const useNorm1000 =
    coordSpace === "norm1000" ||
    (coordSpace === "auto" &&
      rawX >= 0 &&
      rawX <= 1000 &&
      rawY >= 0 &&
      rawY <= 1000 &&
      (frameSize.width > 1000 || frameSize.height > 1000));

  const pxX = useNorm1000 ? (rawX / 1000) * frameSize.width : rawX;
  const pxY = useNorm1000 ? (rawY / 1000) * frameSize.height : rawY;

  const maxX = Math.max(0, Math.floor(frameSize.width) - 1);
  const maxY = Math.max(0, Math.floor(frameSize.height) - 1);

  const cx = Math.min(maxX, Math.max(0, Math.round(pxX)));
  const cy = Math.min(maxY, Math.max(0, Math.round(pxY)));
  return [cx, cy];
}

/**
 * Computes an in-memory calibration reticle specification for pointer commands
 * so post-action frames can be annotated internally for vision grounding
 * without ever drawing onto the user's visible desktop.
 */
export function buildCalibrationReticleOverlay(
  lastCommand: ReticleCommandInput | null | undefined,
  frameSize: FrameSize,
  coordSpace: SkydiveCoordinateSpace | "points" = "pixels",
): CalibrationReticleSpec | null {
  if (!lastCommand) {
    return null;
  }
  if (
    !Number.isFinite(frameSize.width) ||
    !Number.isFinite(frameSize.height) ||
    frameSize.width <= 0 ||
    frameSize.height <= 0
  ) {
    return null;
  }

  const verb = normalizePointerVerb(lastCommand.verb);
  if (!verb) {
    return null;
  }

  let rawX: number | null = null;
  let rawY: number | null = null;
  let effectiveSpace: SkydiveCoordinateSpace | "points" = coordSpace;

  if (
    lastCommand.target &&
    Number.isFinite(lastCommand.target.x) &&
    Number.isFinite(lastCommand.target.y)
  ) {
    rawX = lastCommand.target.x;
    rawY = lastCommand.target.y;
    effectiveSpace = lastCommand.target.space ?? coordSpace;
  } else if (
    typeof lastCommand.x === "number" &&
    Number.isFinite(lastCommand.x) &&
    typeof lastCommand.y === "number" &&
    Number.isFinite(lastCommand.y)
  ) {
    rawX = lastCommand.x;
    rawY = lastCommand.y;
  } else if (lastCommand.args && lastCommand.args.length >= 2) {
    const arg0 = parseNumericArg(lastCommand.args[0]);
    const arg1 = parseNumericArg(lastCommand.args[1]);
    if (arg0 !== null && arg1 !== null) {
      rawX = arg0;
      rawY = arg1;
    }
  }

  if (rawX === null || rawY === null) {
    return null;
  }

  const [cx, cy] = projectCoord(rawX, rawY, frameSize, effectiveSpace);
  const outerRadiusPx = Math.max(
    14,
    Math.min(
      36,
      Math.round(Math.min(frameSize.width, frameSize.height) * 0.025),
    ),
  );

  let endCx: number | undefined;
  let endCy: number | undefined;

  if (verb === "drag") {
    let rawEndX: number | null = null;
    let rawEndY: number | null = null;
    let endSpace: SkydiveCoordinateSpace | "points" = effectiveSpace;

    if (
      lastCommand.end_target &&
      Number.isFinite(lastCommand.end_target.x) &&
      Number.isFinite(lastCommand.end_target.y)
    ) {
      rawEndX = lastCommand.end_target.x;
      rawEndY = lastCommand.end_target.y;
      endSpace = lastCommand.end_target.space ?? effectiveSpace;
    } else if (
      typeof lastCommand.endX === "number" &&
      Number.isFinite(lastCommand.endX) &&
      typeof lastCommand.endY === "number" &&
      Number.isFinite(lastCommand.endY)
    ) {
      rawEndX = lastCommand.endX;
      rawEndY = lastCommand.endY;
    } else if (lastCommand.args && lastCommand.args.length >= 4) {
      const arg2 = parseNumericArg(lastCommand.args[2]);
      const arg3 = parseNumericArg(lastCommand.args[3]);
      if (arg2 !== null && arg3 !== null) {
        rawEndX = arg2;
        rawEndY = arg3;
      }
    }

    if (rawEndX !== null && rawEndY !== null) {
      [endCx, endCy] = projectCoord(rawEndX, rawEndY, frameSize, endSpace);
    }
  }

  const label =
    endCx !== undefined && endCy !== undefined
      ? `${verb} (${cx}, ${cy}) -> (${endCx}, ${endCy})`
      : `${verb} (${cx}, ${cy})`;

  return {
    cx,
    cy,
    outerRadiusPx,
    colorHex: "#06b6d4",
    accentHex: "#f59e0b",
    label,
    verb,
    ...(endCx !== undefined && endCy !== undefined ? { endCx, endCy } : {}),
  };
}
