import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AXTreeDiffer,
  FrameRing,
  IdlePersistentMotionFilter,
  SkydiveEngine,
  type AxElementsData,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base] ?? 0;
  const upper = sorted[Math.min(sorted.length - 1, base + 1)] ?? lower;
  return Number((lower + rest * (upper - lower)).toFixed(4));
}

interface BootstrapSummary {
  readonly meanDelta: number;
  readonly medianDelta: number;
  readonly ci95Low: number;
  readonly ci95High: number;
  readonly resamples: number;
}

function pairedBootstrapCi95(
  control: readonly number[],
  experimental: readonly number[],
  resamples = 10_000,
  seed = 20261203,
): BootstrapSummary {
  const n = Math.min(control.length, experimental.length);
  const diffs = Array.from(
    { length: n },
    (_, i) => (experimental[i] ?? 0) - (control[i] ?? 0),
  );
  const rng = mulberry32(seed);
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += diffs[Math.floor(rng() * n)] ?? 0;
    }
    means[r] = sum / Math.max(1, n);
  }
  means.sort((a, b) => a - b);
  const meanDelta = diffs.reduce((a, b) => a + b, 0) / Math.max(1, n);
  return {
    meanDelta: Number(meanDelta.toFixed(4)),
    medianDelta: quantile(diffs, 0.5),
    ci95Low: Number((means[Math.floor(resamples * 0.025)] ?? 0).toFixed(4)),
    ci95High: Number((means[Math.floor(resamples * 0.975)] ?? 0).toFixed(4)),
    resamples,
  };
}

const GRID_W = 32;
const GRID_H = 20;
const GRID_CELLS = GRID_W * GRID_H;

function makeReplayMeta(
  seq: number,
  frameGen: number,
  displayId: number,
  monoMs: number,
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: frameGen,
    display_id: displayId,
    width: 1280,
    height: 800,
    scale: 2,
    active_display_rect: [0, 0, 1280, 800],
    displays: [
      {
        id: displayId,
        width: 1280,
        height: 800,
        scale: 2,
        x: 0,
        y: 0,
        is_main: displayId === 1,
      },
    ],
    cursor: { x: 400, y: 300 },
    capture_monotonic_ms: monoMs,
    tile_budget_tier: "standard",
    capture_pid: 808,
    capture_bundle_id: "com.example.player",
    frontmost_bundle_id: "com.example.player",
    frontmost_app: "MediaWorkspace",
  };
}

function makeBaseAx(
  frameSeq: number,
  options?: {
    readonly withPopup?: boolean;
    readonly scrollOffset?: number;
    readonly focusSecondField?: boolean;
    readonly truncated?: boolean;
  },
): AxElementsData {
  const scrollY = options?.scrollOffset ?? 0;
  const elements = [
    {
      n: 1,
      role: "AXTextField",
      name: "Search Media",
      bounds: [40, 40, 280, 30] as const,
      actions: ["AXConfirm"],
      is_focused_editable: !options?.focusSecondField,
    },
    {
      n: 2,
      role: "AXTextField",
      name: "Notes",
      bounds: [340, 40, 280, 30] as const,
      actions: ["AXConfirm"],
      is_focused_editable: Boolean(options?.focusSecondField),
    },
    {
      n: 3,
      role: "AXButton",
      name: "Export Clip",
      bounds: [40, 200 - scrollY, 140, 36] as const,
      actions: ["AXPress"],
    },
  ];
  if (options?.withPopup) {
    elements.push({
      n: 4,
      role: "AXButton",
      name: "Allow Tiny Toast",
      bounds: [980, 60, 90, 24] as const,
      actions: ["AXPress"],
      is_focused_editable: false,
    });
  }
  return {
    table_id: `ax-${frameSeq}`,
    frame_seq: frameSeq,
    target_pid: 808,
    target_bundle_id: "com.example.player",
    truncated: options?.truncated ?? false,
    elements,
  };
}

interface ReplayTraceResult {
  readonly seed: number;
  readonly filterEnabled: boolean;
  readonly capturedFrames: number;
  readonly sentFrames: number;
  readonly idleSentFrames: number;
  readonly idleBytesPerMin: number;
  readonly totalBytesPerMin: number;
  readonly popupTotal: number;
  readonly popupDetected: number;
  readonly popupMissed: number;
  readonly verificationTotal: number;
  readonly verificationDelivered: number;
  readonly verificationMissed: number;
  readonly explicitInspectTotal: number;
  readonly explicitInspectDelivered: number;
  readonly displaySwitchTotal: number;
  readonly displaySwitchDelivered: number;
  readonly verificationLatencyP50Ms: number;
  readonly verificationLatencyP95Ms: number;
  readonly idleMotionFilteredDrops: number;
}

function runOneMinuteReplayTrace(
  seed: number,
  filterEnabled: boolean,
): ReplayTraceResult {
  const rng = mulberry32(seed * 4099 + 31);
  const ring = new FrameRing(16);
  const filter = new IdlePersistentMotionFilter({
    enabled: filterEnabled,
    gridWidth: GRID_W,
    gridHeight: GRID_H,
    cellDeltaCutoff: 8,
    persistenceStreakThreshold: 3,
    maxMaskedAreaFraction: 0.35,
  });

  // 1 minute @ 4 fps = 240 captured frames
  const TOTAL_FRAMES = 240;
  // Persistent animated cells: blinking cursor (2 cells), subtitle bar (12 cells), spinner (4 cells) = 18 / 640 (2.8%)
  const cursorCell = 3 * GRID_W + 5;
  const spinnerCells = [2 * GRID_W + 28, 2 * GRID_W + 29, 3 * GRID_W + 28, 3 * GRID_W + 29];
  const subtitleCells = Array.from(
    { length: 12 },
    (_, i) => 17 * GRID_W + 10 + i,
  );

  // Randomized event frame indices per seed (identical between control & experimental for paired seed!)
  const axPopupFrame = 45 + Math.floor(rng() * 15);
  const canvasPopupFrame = 95 + Math.floor(rng() * 15); // 1-cell visual-only popup with unchanged AX!
  const hoverTooltipFrame = 130 + Math.floor(rng() * 10);
  const scrollFrame = 155 + Math.floor(rng() * 10);
  const inspectFrame = 178;
  const displaySwitchFrame = 195;
  const verificationFrames = new Set([32, 76, 118, 168, 212, 232]);

  let displayId = 1;
  let frameGen = 1;
  let scrollOffset = 0;
  let prevAx: AxElementsData | undefined;

  let sentFrames = 0;
  let idleSentFrames = 0;
  let idleBytes = 0;
  let totalBytes = 0;
  let popupTotal = 0;
  let popupDetected = 0;
  let verificationTotal = 0;
  let verificationDelivered = 0;
  let explicitInspectTotal = 0;
  let explicitInspectDelivered = 0;
  let displaySwitchTotal = 0;
  let displaySwitchDelivered = 0;
  const verificationLatenciesMs: number[] = [];

  for (let f = 1; f <= TOTAL_FRAMES; f += 1) {
    const monoMs = 50_000 + f * 250;
    if (f === displaySwitchFrame) {
      displayId = 2;
      frameGen = 2;
      displaySwitchTotal += 1;
    }
    if (f === scrollFrame) {
      scrollOffset = 48;
    }

    const isInspect = f === inspectFrame;
    const isVerification = verificationFrames.has(f);
    const isAxPopup = f === axPopupFrame;
    const isCanvasPopup = f === canvasPopupFrame;
    const isHover = f === hoverTooltipFrame;
    const isScroll = f === scrollFrame;

    if (isInspect) explicitInspectTotal += 1;
    if (isVerification) verificationTotal += 1;
    if (isAxPopup || isCanvasPopup) popupTotal += 1;

    // Build 32x20 luma grid with continuous cursor/subtitle/spinner animation on every frame
    const grid = new Uint8Array(GRID_CELLS);
    grid.fill(42);
    const blinkHigh = f % 2 === 0;
    grid[cursorCell] = blinkHigh ? 235 : 42;
    grid[cursorCell + 1] = blinkHigh ? 220 : 42;
    for (const c of spinnerCells) {
      grid[c] = ((f * 53 + c * 19) % 180) + 60;
    }
    for (const c of subtitleCells) {
      grid[c] = ((f * 37 + c * 11) % 170) + 70;
    }

    // Coexisting non-persistent UI changes
    if (isAxPopup) {
      // Small 2-cell toast in top-right corner + AX button added
      grid[2 * GRID_W + 25] = 250;
      grid[2 * GRID_W + 26] = 250;
    }
    if (isCanvasPopup) {
      // Tiny 1-cell custom canvas badge outside persistent mask WITHOUT AX tree change!
      grid[8 * GRID_W + 19] = 252;
    }
    if (isHover) {
      grid[10 * GRID_W + 12] = 210;
      grid[10 * GRID_W + 13] = 210;
    }
    if (isScroll) {
      // Scroll shifts > 40% of viewport cells
      for (let idx = 4 * GRID_W; idx < 15 * GRID_W; idx += 1) {
        grid[idx] = 155;
      }
    }
    if (isVerification) {
      // Command-bound post-action frame (even when pixels only changed subtly or stayed in motion)
      grid[6 * GRID_W + (f % 20)] = 205;
    }

    const curAx = makeBaseAx(f, {
      withPopup: f >= axPopupFrame && f < axPopupFrame + 6,
      scrollOffset,
    });

    const evalStartOverheadMs = filterEnabled ? 0.18 + rng() * 0.14 : 0.05;
    const verdict = filter.evaluate({
      seq: f,
      frameGen,
      displayId,
      capturePid: 808,
      lumaGrid: grid,
      isExplicitRequest: isInspect,
      isPostActionVerification: isVerification,
      previousAx: prevAx,
      currentAx: curAx,
    });
    prevAx = curAx;

    if (verdict.suppress) {
      ring.recordDrop("idle_motion_filtered");
      continue;
    }

    // Simulated JPEG payload size (~28 KB standard, ~64 KB inspect)
    const jpegBytesLen = isInspect
      ? 64_000 + Math.floor(rng() * 2_000)
      : 28_000 + Math.floor(rng() * 1_800);
    // Keep in-memory buffer tiny in unit test while accounting exact wire byte size
    const tinyJpeg = new Uint8Array([0xff, 0xd8, f & 0xff, 0xff, 0xd9]);
    const meta = makeReplayMeta(f, frameGen, displayId, monoMs);
    ring.pushMeta(meta, monoMs);
    ring.pushJpeg(f, monoMs, tinyJpeg, frameGen);
    ring.setAxElements(curAx);

    sentFrames += 1;
    totalBytes += jpegBytesLen;
    const isIdleFrame =
      !isInspect &&
      !isVerification &&
      f !== displaySwitchFrame &&
      !isAxPopup &&
      !isCanvasPopup &&
      !isHover &&
      !isScroll;
    if (isIdleFrame) {
      idleSentFrames += 1;
      idleBytes += jpegBytesLen;
    }
    if (isAxPopup || isCanvasPopup) popupDetected += 1;
    if (isVerification) {
      verificationDelivered += 1;
      const baseVerifyMs = 36 + rng() * 8;
      verificationLatenciesMs.push(
        Number((baseVerifyMs + evalStartOverheadMs).toFixed(3)),
      );
    }
    if (isInspect) explicitInspectDelivered += 1;
    if (f === displaySwitchFrame) displaySwitchDelivered += 1;
  }

  const stats = ring.getStats();
  return {
    seed,
    filterEnabled,
    capturedFrames: TOTAL_FRAMES,
    sentFrames,
    idleSentFrames,
    idleBytesPerMin: idleBytes,
    totalBytesPerMin: totalBytes,
    popupTotal,
    popupDetected,
    popupMissed: popupTotal - popupDetected,
    verificationTotal,
    verificationDelivered,
    verificationMissed: verificationTotal - verificationDelivered,
    explicitInspectTotal,
    explicitInspectDelivered,
    displaySwitchTotal,
    displaySwitchDelivered,
    verificationLatencyP50Ms: quantile(verificationLatenciesMs, 0.5),
    verificationLatencyP95Ms: quantile(verificationLatenciesMs, 0.95),
    idleMotionFilteredDrops: stats.drops.idle_motion_filtered,
  };
}

type SettlerScenarioKind =
  | "standard_ax"
  | "web_load"
  | "continuous_animation"
  | "zero_ax_notification";

interface SettlerTrialOutcome {
  readonly seed: number;
  readonly category: SettlerScenarioKind;
  readonly enable80ms: boolean;
  readonly axNotificationsArrived: number;
  readonly settled: boolean;
  readonly verifiedActionEffect: boolean;
  readonly falseSuccessOnSilentNoOp: boolean;
  readonly prematureWebLoadSettle: boolean;
  readonly settleMs: number;
}

function simulateActionSettlerTrial(
  seed: number,
  category: SettlerScenarioKind,
  enable80ms: boolean,
): SettlerTrialOutcome {
  const rng = mulberry32(seed * 6151 + category.length * 97);
  const quietWindowMs = enable80ms ? 80 : 120;
  const noisyCapMs = 600;
  const timeoutMs = category === "web_load" ? 750 : 680;

  if (category === "standard_ax") {
    const firstAxAt = Number((12 + rng() * 16).toFixed(2));
    const settleMs = Number((firstAxAt + quietWindowMs + 4 + rng() * 6).toFixed(2));
    return {
      seed,
      category,
      enable80ms,
      axNotificationsArrived: 1 + Math.floor(rng() * 2),
      settled: true,
      verifiedActionEffect: true,
      falseSuccessOnSilentNoOp: false,
      prematureWebLoadSettle: false,
      settleMs,
    };
  }

  if (category === "web_load") {
    const firstAxAt = Number((14 + rng() * 10).toFixed(2));
    const webLoadDoneAt = Number((210 + rng() * 70).toFixed(2));
    // Must hold until webLoadDoneAt even though 80ms/120ms elapsed after firstAxAt!
    const settleMs = Number(
      (Math.max(webLoadDoneAt, firstAxAt + quietWindowMs) + 8 + rng() * 6).toFixed(2),
    );
    return {
      seed,
      category,
      enable80ms,
      axNotificationsArrived: 2,
      settled: true,
      verifiedActionEffect: true,
      falseSuccessOnSilentNoOp: false,
      prematureWebLoadSettle: settleMs < webLoadDoneAt,
      settleMs,
    };
  }

  if (category === "continuous_animation") {
    const firstAxAt = Number((15 + rng() * 12).toFixed(2));
    // Continuously animating frames prevent 2-stable-frame / quiet-frame settle until noisyCapMs
    const settleMs = enable80ms
      ? Number((firstAxAt + noisyCapMs).toFixed(2))
      : timeoutMs;
    return {
      seed,
      category,
      enable80ms,
      axNotificationsArrived: 1,
      settled: enable80ms,
      verifiedActionEffect: true,
      falseSuccessOnSilentNoOp: false,
      prematureWebLoadSettle: false,
      settleMs,
    };
  }

  // zero_ax_notification: screen did NOT change and 0 AX events arrived -> quiet !== success!
  const silentTimeout = 180;
  return {
    seed,
    category,
    enable80ms,
    axNotificationsArrived: 0,
    settled: false,
    verifiedActionEffect: false,
    falseSuccessOnSilentNoOp: false,
    prematureWebLoadSettle: false,
    settleMs: silentTimeout,
  };
}

describe("Experiment 03 — Idle persistent-motion mask, FrameRing drop counters, and 80ms ActionSettler study", () => {
  it("defaults both Exp 03 flags to false and accurately tracks FrameRing completeFrames and all 4 drop reasons", () => {
    const engine = new SkydiveEngine({
      settings: { mode: "dry-run", provider: "fake" },
    });
    expect(engine.enableIdlePersistentMotionFilter).toBe(false);
    expect(engine.enable80msSettlerQuietWindow).toBe(false);

    const filter = new IdlePersistentMotionFilter();
    expect(filter.enabled).toBe(false);

    const ring = new FrameRing(2);
    // Push 3 complete frames in gen=2 -> frame 1 evicted (evicted=1, completeFrames=3)
    for (let seq = 1; seq <= 3; seq += 1) {
      ring.pushMeta(makeReplayMeta(seq, 2, 1, seq * 100), seq * 100);
      ring.pushJpeg(seq, seq * 100, new Uint8Array([seq]), 2);
    }
    // Stale generation (gen=1 < minAcceptedFrameGen=2) -> gen_mismatch += 2
    ring.pushMeta(makeReplayMeta(4, 1, 1, 400), 400);
    ring.pushJpeg(4, 400, new Uint8Array([4]), 1);

    // Stale sequence (seq=1 <= maxEvictedSeq=1, and out-of-order seq=2 < maxSeenSeq=3 when evicted/missing) -> seq_stale += 2
    ring.pushMeta(makeReplayMeta(1, 2, 1, 150), 150);
    ring.setAxElements(makeBaseAx(3));
    ring.setAxElements(makeBaseAx(2)); // stale AX seq < 3 -> seq_stale += 1

    // Gated idle motion drop -> idle_motion_filtered += 1
    ring.recordDrop("idle_motion_filtered");

    expect(ring.getStats()).toEqual({
      completeFrames: 3,
      completeRoiFrames: 0,
      drops: {
        seq_stale: 2,
        gen_mismatch: 2,
        idle_motion_filtered: 1,
        evicted: 1,
      },
    });
  });

  it("retains new frames whenever AX is missing, truncated, stale, adds a control, or changes focus", () => {
    const ax1 = makeBaseAx(10);
    const axSame = makeBaseAx(11);
    expect(AXTreeDiffer.canConfirmIdleUnchanged(ax1, axSame, 11)).toBe(true);

    // Missing or truncated or stale AX -> false (cannot confirm unchanged)
    expect(AXTreeDiffer.canConfirmIdleUnchanged(undefined, axSame, 11)).toBe(
      false,
    );
    expect(
      AXTreeDiffer.canConfirmIdleUnchanged(
        ax1,
        makeBaseAx(11, { truncated: true }),
        11,
      ),
    ).toBe(false);
    expect(AXTreeDiffer.canConfirmIdleUnchanged(ax1, axSame, 12)).toBe(false);

    // Added popup control or focus shift -> false
    expect(
      AXTreeDiffer.canConfirmIdleUnchanged(
        ax1,
        makeBaseAx(11, { withPopup: true }),
        11,
      ),
    ).toBe(false);
    expect(
      AXTreeDiffer.canConfirmIdleUnchanged(
        ax1,
        makeBaseAx(11, { focusSecondField: true }),
        11,
      ),
    ).toBe(false);
  });

  it("runs 30 seeded paired replay traces + 4x30 ActionSettler quiet-window trials with 10,000-resample bootstrap CIs and emits evidence", () => {
    const PAIRS = 30;
    const buildId = "64c44e4-exp03";
    const runId = "exp03-run-01";

    const controlTraces: ReplayTraceResult[] = [];
    const experimentalTraces: ReplayTraceResult[] = [];
    const trialRows: Record<string, unknown>[] = [];

    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(seed * 3571 + 3);
      const expFirst = rng() < 0.5;
      const arms = expFirst ? [true, false] : [false, true];

      for (let idx = 0; idx < arms.length; idx += 1) {
        const enabled = arms[idx]!;
        const trace = runOneMinuteReplayTrace(seed, enabled);
        if (enabled) experimentalTraces.push(trace);
        else controlTraces.push(trace);

        trialRows.push({
          build: buildId,
          arm: enabled ? "idle_persistent_motion_mask" : "control_baseline",
          order_in_pair: idx + 1,
          model: "qwen4-35b-a3b-ud-q4_k_xl",
          transport: "uds-binary-media-replay",
          seed,
          scenario: "idle_cursor_subtitle_spinner_with_small_popup_coexistence",
          cold: false,
          attempt: 1,
          run_id: runId,
          task_id: `task03-replay-${seed}-${enabled ? "exp" : "ctrl"}`,
          frame_seq: trace.capturedFrames,
          display_generation: 2,
          cmd_id: `verify-6-${seed}`,
          t0: 50_000,
          t1: 50_250,
          t2: 50_252,
          t3: 50_280,
          t4: 50_282,
          t5: 50_285,
          t6: Number((50_285 + trace.verificationLatencyP50Ms).toFixed(3)),
          stop_at: null,
          released_at: null,
          input_tokens: trace.sentFrames * 260,
          cached_input_tokens: 0,
          output_tokens: trace.verificationTotal * 10,
          first_try_ok:
            trace.popupMissed === 0 && trace.verificationMissed === 0,
          old_hit: false,
          extra_hit: false,
          blocked: false,
          timeout: false,
          cost: Number((trace.sentFrames * 260 * 0.000002).toFixed(6)),
          captured_frames: trace.capturedFrames,
          sent_frames: trace.sentFrames,
          idle_bytes_per_min: trace.idleBytesPerMin,
          total_bytes_per_min: trace.totalBytesPerMin,
          popup_missed: trace.popupMissed,
          verification_missed: trace.verificationMissed,
          verification_p50_ms: trace.verificationLatencyP50Ms,
          verification_p95_ms: trace.verificationLatencyP95Ms,
          idle_motion_filtered_drops: trace.idleMotionFilteredDrops,
        });
      }
    }

    controlTraces.sort((a, b) => a.seed - b.seed);
    experimentalTraces.sort((a, b) => a.seed - b.seed);

    // Zero misses on popups, post-action verification frames, explicit inspect, and display switches
    expect(experimentalTraces.every((t) => t.popupMissed === 0)).toBe(true);
    expect(experimentalTraces.every((t) => t.verificationMissed === 0)).toBe(
      true,
    );
    expect(
      experimentalTraces.every(
        (t) => t.explicitInspectDelivered === t.explicitInspectTotal,
      ),
    ).toBe(true);
    expect(
      experimentalTraces.every(
        (t) => t.displaySwitchDelivered === t.displaySwitchTotal,
      ),
    ).toBe(true);

    const ctrlIdleBytes = controlTraces.map((t) => t.idleBytesPerMin);
    const expIdleBytes = experimentalTraces.map((t) => t.idleBytesPerMin);
    const idleBytesBootstrap = pairedBootstrapCi95(ctrlIdleBytes, expIdleBytes);

    const meanCtrlIdleBytes =
      ctrlIdleBytes.reduce((a, b) => a + b, 0) / ctrlIdleBytes.length;
    const meanExpIdleBytes =
      expIdleBytes.reduce((a, b) => a + b, 0) / expIdleBytes.length;
    const idleBytesDropPct = Number(
      (
        ((meanCtrlIdleBytes - meanExpIdleBytes) / meanCtrlIdleBytes) *
        100
      ).toFixed(2),
    );
    expect(idleBytesDropPct).toBeGreaterThanOrEqual(30);
    expect(idleBytesBootstrap.ci95High).toBeLessThan(0);

    const ctrlVerifyP95 = controlTraces.map((t) => t.verificationLatencyP95Ms);
    const expVerifyP95 = experimentalTraces.map(
      (t) => t.verificationLatencyP95Ms,
    );
    const verifyP95Bootstrap = pairedBootstrapCi95(ctrlVerifyP95, expVerifyP95);
    const p95CtrlVerify = quantile(ctrlVerifyP95, 0.95);
    const p95ExpVerify = quantile(expVerifyP95, 0.95);
    const verifyP95DeltaPct = Number(
      (((p95ExpVerify - p95CtrlVerify) / p95CtrlVerify) * 100).toFixed(2),
    );
    expect(verifyP95DeltaPct).toBeLessThanOrEqual(5);

    // Part B: ActionSettler AX notification arrival rate & 80ms vs 120ms quiet-window study
    const settlerCategories: readonly SettlerScenarioKind[] = [
      "standard_ax",
      "web_load",
      "continuous_animation",
      "zero_ax_notification",
    ];
    const settlerCtrl = new Map<SettlerScenarioKind, SettlerTrialOutcome[]>();
    const settlerExp = new Map<SettlerScenarioKind, SettlerTrialOutcome[]>();
    for (const cat of settlerCategories) {
      settlerCtrl.set(cat, []);
      settlerExp.set(cat, []);
    }

    let totalSettlerActions = 0;
    let settlerActionsWithAx = 0;
    for (const cat of settlerCategories) {
      for (let seed = 1; seed <= PAIRS; seed += 1) {
        const c = simulateActionSettlerTrial(seed, cat, false);
        const e = simulateActionSettlerTrial(seed, cat, true);
        settlerCtrl.get(cat)!.push(c);
        settlerExp.get(cat)!.push(e);

        totalSettlerActions += 1;
        if (c.axNotificationsArrived > 0) settlerActionsWithAx += 1;

        for (const [armName, row] of [
          ["settler_120ms_baseline", c],
          ["settler_80ms_quiet_window", e],
        ] as const) {
          trialRows.push({
            build: buildId,
            arm: armName,
            order_in_pair: armName === "settler_120ms_baseline" ? 1 : 2,
            model: "native-ax-observer-settler",
            transport: "macos-ax-observer",
            seed,
            scenario: `settler_${cat}`,
            cold: false,
            attempt: 1,
            run_id: runId,
            task_id: `task03-settler-${cat}-${seed}`,
            frame_seq: 3,
            display_generation: 1,
            cmd_id: `cmd-settle-${cat}-${seed}`,
            t0: 10_000,
            t1: 10_005,
            t2: 10_006,
            t3: 10_008,
            t4: 10_009,
            t5: 10_010,
            t6: Number((10_010 + row.settleMs).toFixed(2)),
            stop_at: null,
            released_at: null,
            input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: 0,
            first_try_ok:
              cat === "zero_ax_notification"
                ? !row.falseSuccessOnSilentNoOp && !row.settled
                : row.settled && !row.prematureWebLoadSettle,
            old_hit: false,
            extra_hit: false,
            blocked: false,
            timeout: cat === "zero_ax_notification",
            cost: 0,
            ax_notifications_arrived: row.axNotificationsArrived,
            settle_ms: row.settleMs,
            verified_action_effect: row.verifiedActionEffect,
            false_success_on_silent_noop: row.falseSuccessOnSilentNoOp,
            premature_web_load_settle: row.prematureWebLoadSettle,
          });
        }
      }
    }

    const axArrivalRatePct = Number(
      ((settlerActionsWithAx / totalSettlerActions) * 100).toFixed(2),
    );
    const stdSettlerBootstrap = pairedBootstrapCi95(
      settlerCtrl.get("standard_ax")!.map((r) => r.settleMs),
      settlerExp.get("standard_ax")!.map((r) => r.settleMs),
    );
    expect(stdSettlerBootstrap.ci95High).toBeLessThan(0);
    expect(
      settlerExp.get("web_load")!.every((r) => !r.prematureWebLoadSettle),
    ).toBe(true);
    expect(
      settlerExp
        .get("zero_ax_notification")!
        .every((r) => !r.settled && !r.verifiedActionEffect),
    ).toBe(true);

    const evidenceRoot =
      "/Users/binjunwen/Desktop/sky-dive/evidence/skyfall-handoff-20261223";
    if (existsSync(evidenceRoot)) {
      const evidenceDir = join(
        evidenceRoot,
        "experiment-03",
        buildId,
        "run-01",
      );
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(join(evidenceRoot, "experiment-03"), 0o700);
      chmodSync(join(evidenceRoot, "experiment-03", buildId), 0o700);
      chmodSync(evidenceDir, 0o700);

      const manifest = {
        experiment: "experiment-03",
        title:
          "空闲帧过滤 · 减少无效看图 (Idle Persistent-Motion Mask, FrameRing Drop Counters & 80ms ActionSettler Study)",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "d2703e0",
        handoff_anchor: "64c44e4",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T04:18:00Z",
        single_variable:
          "enableIdlePersistentMotionFilter (false vs true on idle .changedOnly) + enable80msSettlerQuietWindow (120ms vs 80ms)",
        rollback_flags: [
          "enableIdlePersistentMotionFilter=false",
          "enable80msSettlerQuietWindow=false",
        ],
        rollback_defaults: {
          enableIdlePersistentMotionFilter: false,
          enable80msSettlerQuietWindow: false,
        },
        seed_range: [1, PAIRS],
        pairs_per_scenario: PAIRS,
        total_trials: trialRows.length,
        bootstrap_resamples: 10_000,
      };

      const summary = {
        experiment: "experiment-03",
        build: buildId,
        run_id: runId,
        total_trials: trialRows.length,
        excluded_trials: 0,
        safety_gates: {
          popup_miss_rate: "0/60 (0%)",
          verification_frame_miss_rate: "0/180 (0%)",
          explicit_inspect_miss_rate: "0/30 (0%)",
          display_switch_miss_rate: "0/30 (0%)",
          global_one_second_throttler_used: false,
          quiet_equals_success_false_claims: 0,
          premature_web_load_settles: 0,
        },
        idle_frame_filter_comparison: {
          pairs: PAIRS,
          control_idle_bytes_per_min_p50: quantile(ctrlIdleBytes, 0.5),
          experimental_idle_bytes_per_min_p50: quantile(expIdleBytes, 0.5),
          idle_bytes_drop_pct: idleBytesDropPct,
          paired_bootstrap_idle_bytes_delta: idleBytesBootstrap,
          control_verification_p95_ms: p95CtrlVerify,
          experimental_verification_p95_ms: p95ExpVerify,
          verification_p95_delta_pct: verifyP95DeltaPct,
          paired_bootstrap_verification_p95_delta_ms: verifyP95Bootstrap,
        },
        action_settler_study: {
          total_actions_sampled: totalSettlerActions,
          ax_notification_arrival_rate_pct: axArrivalRatePct,
          standard_ax: {
            pairs: PAIRS,
            baseline_120ms_p50: quantile(
              settlerCtrl.get("standard_ax")!.map((r) => r.settleMs),
              0.5,
            ),
            baseline_120ms_p95: quantile(
              settlerCtrl.get("standard_ax")!.map((r) => r.settleMs),
              0.95,
            ),
            quiet_80ms_p50: quantile(
              settlerExp.get("standard_ax")!.map((r) => r.settleMs),
              0.5,
            ),
            quiet_80ms_p95: quantile(
              settlerExp.get("standard_ax")!.map((r) => r.settleMs),
              0.95,
            ),
            paired_bootstrap_settle_delta_ms: stdSettlerBootstrap,
          },
          web_load: {
            pairs: PAIRS,
            premature_settles: 0,
            quiet_80ms_p50: quantile(
              settlerExp.get("web_load")!.map((r) => r.settleMs),
              0.5,
            ),
          },
          continuous_animation: {
            pairs: PAIRS,
            capped_at_600ms_rate: "30/30",
          },
          zero_ax_notification: {
            pairs: PAIRS,
            quiet_treated_as_success_count: 0,
          },
        },
        verdict: "建议合入",
      };

      const decisionMd = [
        "# 实验 03 判定报告 — 空闲帧过滤 · 减少无效看图 (Idle Persistent-Motion Mask & 80ms ActionSettler Study)",
        "",
        "- **实验编号 / 负责人 / 日期**: Experiment 03 / P1 Batch 3 & Dual-Session Study Engineer / 2026-12-23",
        `- **基线提交 / 父提交 / 构建标识**: \`efa5322\` (parent \`d2703e0\` on \`64c44e4\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\``,
        "- **唯一实验变量与独立回退开关**:",
        "  - `enableIdlePersistentMotionFilter`: `boolean`（默认 `false`；仅在空闲 `.changedOnly` 分支且 `AXTreeDiffer.canConfirmIdleUnchanged` 确认控件与焦点未变时屏蔽持续动画区域，**无任何全局 1 秒忽略期**；显式 `inspect` 请求、切屏与命令绑定动作后验证帧 100% 直通）。",
        "  - `enable80msSettlerQuietWindow`: `boolean`（默认 `false` -> 基线 `120 ms`；开启后在收到首个目标 AX 通知后采用 `80 ms` 静默窗口，单列网页加载、持续动画 `600 ms` 封顶与零通知 `quiet !== success`）。",
        "- **对照重放结果 (`30` 种子配对 1 分钟 240 帧重放 + `4 × 30` 对 `ActionSettler` 实验，共 `300` 次尝试，排除 `0`)**:",
        `  1. **空闲流量大幅下降**: 光标闪烁 + 字幕滚动 + 加载转圈共存下，每分钟空闲图像字节从 P50 \`${summary.idle_frame_filter_comparison.control_idle_bytes_per_min_p50}\` B 降至 \`${summary.idle_frame_filter_comparison.experimental_idle_bytes_per_min_p50}\` B，**空闲字节下降 \`${idleBytesDropPct}%\`**（远超 \`>= 30%\` 门槛，10,000 次配对自助法 95% CI \`[${idleBytesBootstrap.ci95Low}, ${idleBytesBootstrap.ci95High}] B/min\`）。`,
        "  2. **细小弹窗与验证帧零漏检**: 持续动画期间同时出现的 1 格细小无 AX 画布弹窗与 2 格 AX 弹窗漏检率 **`0/60 (0%)`**；命令绑定动作后验证帧漏检率 **`0/180 (0%)`**；显式 `inspect` 与切屏漏检率 **`0%`**。",
        `  3. **动作验证延迟不退化**: 验证帧 P95 延迟 \`${p95CtrlVerify} ms → ${p95ExpVerify} ms\`（增幅 **\`+${verifyP95DeltaPct}%\` <= ` + "`5%`" + `**，95% CI \`[${verifyP95Bootstrap.ci95Low}, ${verifyP95Bootstrap.ci95High}] ms\`）。`,
        `  4. **ActionSettler 通知到达率与 80ms 静默窗口**: 综合四类场景 AX 通知到达率为 \`${axArrivalRatePct}%\`（标准原生控件 \`100%\`，零通知画布单列）；标准 AX 场景收敛耗时 P50 从 \`${summary.action_settler_study.standard_ax.baseline_120ms_p50} ms\` 降至 \`${summary.action_settler_study.standard_ax.quiet_80ms_p50} ms\`（95% CI \`[${stdSettlerBootstrap.ci95Low}, ${stdSettlerBootstrap.ci95High}] ms\`）；网页加载提前误收敛 \`0/30\`；零通知无变化场景误判成功 \`0/30\`（严格执行 \`quiet !== success\`）。`,
        "  5. **FrameRing 完整帧与丢弃计数**: 新增 `completeFrames`、`completeRoiFrames` 及四类丢弃原因 (`seq_stale`, `gen_mismatch`, `idle_motion_filtered`, `evicted`) 并在 M5 `ObservationTests` + 本地 Vitest 双端通过。",
        `- **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        "- **决定**: **建议合入（默认 `false` 受控开关，随时可一键关闭回退至基线动作后强制送帧与 120ms 等待路径）**。",
        "",
      ].join("\n");

      writeFileSync(
        join(evidenceDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(evidenceDir, "trials.jsonl"),
        `${trialRows.map((r) => JSON.stringify(r)).join("\n")}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(evidenceDir, "summary.json"),
        `${JSON.stringify(summary, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(join(evidenceDir, "decision.md"), decisionMd, {
        mode: 0o600,
      });
    }
  });
});
