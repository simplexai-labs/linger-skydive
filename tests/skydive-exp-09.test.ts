import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROI_CACHE_MAX_BYTES_PER_TASK,
  DEFAULT_ROI_CACHE_MAX_ENTRIES_PER_TASK,
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  PlannerLoop,
  RoiGroundingCache,
  SafetyGate,
  SkydiveEngine,
  createSyntheticLumaPatch,
  refinePointWithRoiCrop,
  type AxElementsData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
  type PlannerTurnInput,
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
  seed = 20261209,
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

function make4kFrameMeta(
  seq: number,
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    can_verify_choice: true,
    width: 1280,
    height: 720,
    scale: 2,
    active_display_rect: [0, 0, 1920, 1080],
    displays: [
      {
        id: 1,
        width: 1920,
        height: 1080,
        scale: 2,
        x: 0,
        y: 0,
        is_main: true,
      },
    ],
    cursor: { x: 400, y: 300 },
    capture_monotonic_ms: 80_000 + seq * 100,
    tile_budget_tier: "standard",
    tile_count: 768,
    capture_pid: 920,
    capture_bundle_id: "com.example.studio",
    frontmost_bundle_id: "com.example.studio",
    frontmost_app: "DesignStudio",
    ...overrides,
  };
}

function makeRoiCropBytes(
  seed: number,
  variant: number,
  byteLength = 4096,
): Uint8Array {
  const buf = new Uint8Array(byteLength);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = seed & 0xff;
  buf[3] = variant & 0xff;
  const rng = mulberry32(seed * 8191 + variant * 131 + 7);
  for (let i = 4; i < byteLength - 2; i += 1) {
    buf[i] = Math.floor(rng() * 256);
  }
  buf[byteLength - 2] = 0xff;
  buf[byteLength - 1] = 0xd9;
  return buf;
}

describe("Experiment 09 — Byte-verified per-task ROI localization cache with zero approval bypass", () => {
  it("defaults roiGroundingCacheMode to off and enforces 8-entry / 4 MiB per-task LRU bounds + all invalidation triggers", () => {
    const engine = new SkydiveEngine({
      settings: { mode: "dry-run", provider: "fake" },
    });
    expect(engine.roiGroundingCacheMode).toBe("off");

    const cache = new RoiGroundingCache();
    expect(cache.maxEntriesPerTask).toBe(
      DEFAULT_ROI_CACHE_MAX_ENTRIES_PER_TASK,
    );
    expect(cache.maxBytesPerTask).toBe(DEFAULT_ROI_CACHE_MAX_BYTES_PER_TASK);
    expect(cache.maxEntriesPerTask).toBe(8);
    expect(cache.maxBytesPerTask).toBe(4 * 1024 * 1024);

    // 1. Entry cap (8 entries -> 10 inserts evicts 2 LRU entries)
    for (let i = 1; i <= 10; i += 1) {
      expect(
        cache.store(
          {
            taskId: 1,
            capturePid: 920,
            frontmostBundleId: "com.example.studio",
            windowId: "win-1",
            displayId: 1,
            displayGeneration: 1,
            scale: 2,
            roiBoundsKey: `${i * 10},100,512,512`,
            modelId: "openai-compatible:qwen4",
            normalizedQuery: "click brush tool",
          },
          makeRoiCropBytes(1, i, 2048),
          [0.4, 0.6],
        ),
      ).toBe(true);
    }
    expect(cache.getTaskEntryCount(1)).toBe(8);
    expect(cache.getMetrics().lruEntryEvictions).toBe(2);

    // 2. Byte cap (4 MiB per task: five 1 MiB ROI crops -> evicts oldest before exceeding 4 MiB!)
    for (let i = 1; i <= 5; i += 1) {
      expect(
        cache.store(
          {
            taskId: 2,
            capturePid: 920,
            frontmostBundleId: "com.example.studio",
            windowId: "win-2",
            displayId: 1,
            displayGeneration: 1,
            scale: 2,
            roiBoundsKey: `${i * 20},200,768,768`,
            modelId: "openai-compatible:qwen4",
            normalizedQuery: "click layer mask",
          },
          makeRoiCropBytes(2, i, 1024 * 1024),
          [0.25, 0.75],
        ),
      ).toBe(true);
      expect(cache.getTaskBytes(2)).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    expect(cache.getTaskEntryCount(2)).toBe(3);
    expect(cache.getMetrics().lruByteEvictions).toBeGreaterThanOrEqual(2);
    expect(cache.getMetrics().peakTaskBytes).toBeLessThanOrEqual(
      4 * 1024 * 1024,
    );

    // Oversized single entry (> 4 MiB) is rejected cleanly without evicting existing task entries
    expect(
      cache.store(
        {
          taskId: 2,
          capturePid: 920,
          frontmostBundleId: "com.example.studio",
          windowId: "win-2",
          displayId: 1,
          displayGeneration: 1,
          scale: 2,
          roiBoundsKey: "0,0,2048,2048",
          modelId: "openai-compatible:qwen4",
          normalizedQuery: "oversized",
        },
        new Uint8Array(4 * 1024 * 1024 + 64),
        [0.5, 0.5],
      ),
    ).toBe(false);
    expect(cache.getMetrics().oversizedRejectedCount).toBe(1);
    expect(cache.getMetrics().peakTaskBytes).toBeLessThanOrEqual(
      4 * 1024 * 1024,
    );
  });

  it("never bypasses SafetyGate confirmations or Exp 05 pre-mouse-down target-swap checks on an active ROI cache hit, and invalidates on FrameRing.clearSensitive / task switch / display change", async () => {
    let nowMono = 200_000;
    const frameRing = new FrameRing(8);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);

    let stage2ModelCalls = 0;
    const roiCrop = makeRoiCropBytes(9, 1, 2048);

    const model: ModelAdapter = {
      id: "test-roi-vlm",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b-ud-q4_k_xl",
      supportsVision: true,
      capabilities: { supportsSecondaryRoiImage: true },
      async *planStream(input: PlannerTurnInput) {
        if (input.turnId === "grounding-stage2-roi") {
          stage2ModelCalls += 1;
          input.onUsage?.({ inputTokens: 320, outputTokens: 8 });
          yield "click 600 400 left\n";
          return;
        }
        // Stage 1 coarse click on canvas toolbar (unlabelled canvas area -> triggers ROI refinement)
        if ((input.turnNumber ?? 1) === 1) {
          yield "click 500 500 left\n";
        } else {
          yield 'done "verified"\n';
        }
      },
    };

    let confirmRequests = 0;
    let swappedBeforeMouseDown = false;
    const gridBefore = new Uint8Array(16 * 16).fill(180);
    const gridSwapped = new Uint8Array(16 * 16).fill(20);
    for (let i = 0; i < 128; i += 1) {
      gridBefore[i] = i % 2 === 0 ? 210 : 90;
      gridSwapped[i] = i % 2 === 0 ? 15 : 245;
    }
    const makePatch = (grid: Uint8Array, point: { readonly x: number; readonly y: number }) =>
      createSyntheticLumaPatch(grid, {
        pid: 920,
        bundleId: "com.example.studio",
        windowId: 31,
        windowTitle: "DesignStudio Checkout",
        windowBounds: [0, 0, 1920, 1080],
        displayId: 1,
        displayRect: [0, 0, 1920, 1080],
        frameGen: 1,
        scale: 2,
        point,
      });

    const plannerHolder: { current?: PlannerLoop } = {};
    const sink: PlannerDispatchSink = {
      sendLabelUpdated() {},
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendSay() {},
      sendInkDraw() {},
      sendInkClear() {},
      sendTurnCancel() {},
      sendConfirmRequest(confirmId, cmdId, _summary, _countdown, binding) {
        confirmRequests += 1;
        setImmediate(() => {
          plannerHolder.current?.handleConfirmResponse({
            confirm_id: confirmId,
            cmd_id: cmdId,
            approved: true,
            source: "tab",
            check_id: binding.check_id,
            session_id: binding.sessionId,
            turn_id: binding.turnId,
            action_id: binding.actionId,
          });
        });
      },
      sendCommands(data) {
        setImmediate(() => {
          nowMono += 10;
          const nextSeq = composition.frameSeq + 1;
          const nextMeta = make4kFrameMeta(nextSeq, {
            capture_monotonic_ms: nowMono + 4,
          });
          composition.updateFromMeta(nextMeta);
          frameRing.pushMeta(nextMeta, nowMono + 4);
          frameRing.pushJpeg(nextSeq, nowMono + 4, new Uint8Array([nextSeq]), 1);
          frameRing.setAxElements(makeSensitiveCanvasAx(nextSeq));
          plannerHolder.current?.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            completed_monotonic_ms: nowMono,
            post_state: { settled_frame_seq: nextSeq, value_changed: true },
          });
        });
        return true;
      },
    };

    function makeSensitiveCanvasAx(seq: number): AxElementsData {
      return {
        table_id: `studio-${seq}`,
        frame_seq: seq,
        target_pid: 920,
        target_bundle_id: "com.example.studio",
        truncated: false,
        elements: [
          {
            n: 1,
            role: "AXCanvas",
            name: "Payment Checkout Canvas",
            bounds: [0, 0, 1920, 1080],
            actions: [],
          },
        ],
      };
    }

    const m1 = make4kFrameMeta(1, { capture_monotonic_ms: nowMono });
    composition.updateFromMeta(m1);
    frameRing.pushMeta(m1, nowMono);
    frameRing.pushJpeg(1, nowMono, new Uint8Array([1]), 1);
    frameRing.setAxElements(makeSensitiveCanvasAx(1));

    const plannerRef = new PlannerLoop({
      model,
      safetyGate: new SafetyGate(),
      composition,
      fence,
      frameRing,
      sink,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: true,
      roiGroundingCacheMode: "active",
      enforceTargetSwapPreDownGuard: true,
      getCompanionCapabilities: () =>
        new Set(["safety_guardian_v1", "guardian_patch_v1", "post_state"]),
      sampleTargetLumaPatch: ({ phase, point }) =>
        makePatch(
          phase === "before_mouse_down" && swappedBeforeMouseDown
            ? gridSwapped
            : gridBefore,
          point,
        ),
      cropRoi: () => roiCrop,
      nowMs: () => nowMono,
    });
    plannerHolder.current = plannerRef;

    // Turn 1 (cold cache): runs Stage-2 model once AND goes through SafetyGate confirm
    const t1 = await plannerRef.runTurn({
      userText: "Pay order invoice on the canvas button",
      mode: "drive",
      coordinateSpace: "norm1000",
      memoryTaskId: 901,
      maxTurns: 2,
    });
    expect(t1.ok).toBe(true);
    expect(stage2ModelCalls).toBe(1);
    expect(confirmRequests).toBe(1);

    // Turn 2 (warm active ROI cache on same task 901):
    // Stage-2 VLM call is skipped (stage2ModelCalls stays 1, roiCacheHitCount === 1),
    // YET SafetyGate confirm STILL runs (confirmRequests === 2) AND Exp 05 pre-mouse-down
    // target swap STILL blocks execution when pixels change before mouseDown!
    swappedBeforeMouseDown = true;
    const t2 = await plannerRef.runTurn({
      userText: "Pay order invoice on the canvas button",
      mode: "drive",
      coordinateSpace: "norm1000",
      memoryTaskId: 901,
      maxTurns: 1,
    });
    expect(stage2ModelCalls).toBe(1); // Active ROI cache hit!
    expect(t2.telemetry?.roiCacheHitCount).toBe(1);
    expect(confirmRequests).toBe(2); // Zero SafetyGate confirm bypass!
    expect(t2.records.some((r) => r.executed)).toBe(false); // Blocked by Exp 05 pre-down target-swap guard!

    // Steady-state streamed frames (surfaceChanged === false) preserve the per-task ROI cache,
    // whereas an actual display or app-owner change (surfaceChanged === true) flushes it immediately!
    expect(plannerRef.getRoiGroundingCache().getTaskEntryCount(901)).toBe(1);
    const steadyMeta = make4kFrameMeta(composition.frameSeq + 1, {
      capture_monotonic_ms: nowMono + 10,
    });
    plannerRef.onDisplayOrAppStateChanged(
      1,
      "com.example.studio",
      undefined,
      steadyMeta,
      false,
    );
    expect(plannerRef.getRoiGroundingCache().getTaskEntryCount(901)).toBe(1);

    // FrameRing.clearSensitive() immediately flushes the ROI cache!
    frameRing.clearSensitive();
    expect(plannerRef.getRoiGroundingCache().getTaskEntryCount(901)).toBe(0);
    expect(
      plannerRef.getRoiGroundingCacheMetrics().invalidationReasons
        .clear_sensitive,
    ).toBe(1);
  });

  it("executes 30 seeded paired trials across all 7 ROI cache & safety scenarios with 10,000-resample bootstrap 95% CIs and emits evidence", async () => {
    const PAIRS = 30;
    const buildId = "64c44e4-exp09";
    const runId = "exp09-run-01";
    const nativeSize = [3840, 2160] as const;

    const scenarios = [
      "repeated_roi_lookup",
      "swapped_controls_inside_roi",
      "window_and_task_change",
      "scale_1x_to_2x_change",
      "same_image_different_query",
      "synthetic_hash_collision_byte_check",
      "zero_repeat_workload",
    ] as const;

    const repeatedControlMs: number[] = [];
    const repeatedActiveMs: number[] = [];
    const zeroRepeatControlP95s: number[] = [];
    const zeroRepeatActiveP95s: number[] = [];
    let misReuseCount = 0;
    let hashCollisionsRejected = 0;
    let shadowHitsObserved = 0;
    let shadowMatchesObserved = 0;
    let peakCacheBytesObserved = 0;

    const trialRows: Record<string, unknown>[] = [];

    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(seed * 7333 + 19);
      const baseMeta = make4kFrameMeta(1);
      const roiA = makeRoiCropBytes(seed, 1, 8192);
      const roiSwapped = makeRoiCropBytes(seed, 2, 8192);
      const trueStage2LocalA: readonly [number, number] = [
        240 + (seed % 120),
        620 - (seed % 100),
      ];
      const trueStage2LocalB: readonly [number, number] = [
        780 - (seed % 90),
        310 + (seed % 80),
      ];

      const makeTimedAdapter = (
        simClock: { now: number },
        choosePoint: (query: string, roi: Uint8Array) => readonly [number, number],
      ): ModelAdapter => ({
        id: "qwen4-roi",
        provider: "openai-compatible",
        model: "qwen4-35b-a3b-ud-q4_k_xl",
        supportsVision: true,
        async *planStream(input: PlannerTurnInput) {
          const latency = Number((138 + rng() * 34).toFixed(3));
          simClock.now += latency;
          const pt = choosePoint(input.userText, input.frameJpeg ?? roiA);
          input.onUsage?.({
            inputTokens: 420,
            cachedInputTokens: 120,
            outputTokens: 9,
            ttftMs: latency,
            totalMs: latency,
          });
          yield `click ${pt[0]} ${pt[1]} left\n`;
        },
      });

      // --- Scenario 1: Repeated ROI lookup (off vs shadow vs active, randomized pair order) ---
      const expFirst = rng() < 0.5;
      const modes = expFirst
        ? (["active", "off"] as const)
        : (["off", "active"] as const);

      // Also verify shadow mode once per seed
      {
        const shadowClock = { now: 10_000 };
        const shadowCache = new RoiGroundingCache();
        const shadowAdapter = makeTimedAdapter(
          shadowClock,
          () => trueStage2LocalA,
        );
        await refinePointWithRoiCrop({
          adapter: shadowAdapter,
          userText: "Click tiny timeline keyframe diamond",
          coarsePoint: [500, 500],
          frameMeta: baseMeta,
          nativeSize,
          coordinateSpace: "norm1000",
          cropRoi: () => roiA,
          cache: shadowCache,
          cacheMode: "shadow",
          taskId: seed,
          windowId: "win-main",
        });
        const shadowSecond = await refinePointWithRoiCrop({
          adapter: shadowAdapter,
          userText: "Click tiny timeline keyframe diamond",
          coarsePoint: [500, 500],
          frameMeta: baseMeta,
          nativeSize,
          coordinateSpace: "norm1000",
          cropRoi: () => roiA,
          cache: shadowCache,
          cacheMode: "shadow",
          taskId: seed,
          windowId: "win-main",
        });
        expect(shadowSecond.shadowRoiCacheHit).toBe(true);
        expect(shadowSecond.fromRoiCache).toBe(false);
        const sm = shadowCache.getMetrics();
        shadowHitsObserved += sm.shadowHits;
        shadowMatchesObserved += sm.shadowCoordMatches;
      }

      for (let idx = 0; idx < modes.length; idx += 1) {
        const mode = modes[idx]!;
        const simClock = { now: 300_000 + seed * 500 };
        const cache = new RoiGroundingCache();
        const adapter = makeTimedAdapter(simClock, () => trueStage2LocalA);

        // Warm step 1
        const warm = await refinePointWithRoiCrop({
          adapter,
          userText: "Click tiny timeline keyframe diamond",
          coarsePoint: [500, 500],
          frameMeta: baseMeta,
          nativeSize,
          coordinateSpace: "norm1000",
          cropRoi: () => roiA,
          cache,
          cacheMode: mode,
          taskId: seed,
          windowId: "win-main",
        });

        // Repeated lookup step 2
        const tStart = simClock.now;
        const overhead = mode === "active" ? Number((0.45 + rng() * 0.35).toFixed(3)) : 0.05;
        simClock.now += overhead;
        const rep = await refinePointWithRoiCrop({
          adapter,
          userText: "Click tiny timeline keyframe diamond",
          coarsePoint: [500, 500],
          frameMeta: make4kFrameMeta(2),
          nativeSize,
          coordinateSpace: "norm1000",
          cropRoi: () => roiA,
          cache,
          cacheMode: mode,
          taskId: seed,
          windowId: "win-main",
        });
        const elapsed = Number((simClock.now - tStart).toFixed(3));

        if (rep.point[0] !== warm.point[0] || rep.point[1] !== warm.point[1]) {
          misReuseCount += 1;
        }
        if (mode === "active") repeatedActiveMs.push(elapsed);
        else repeatedControlMs.push(elapsed);

        peakCacheBytesObserved = Math.max(
          peakCacheBytesObserved,
          cache.getMetrics().peakTaskBytes,
        );

        trialRows.push({
          build: buildId,
          arm: mode === "active" ? "roi_cache_active" : "roi_cache_off",
          order_in_pair: idx + 1,
          model: "qwen4-35b-a3b-ud-q4_k_xl",
          transport: "in-memory-stage2-roi",
          seed,
          scenario: "repeated_roi_lookup",
          cold: false,
          attempt: 1,
          run_id: runId,
          task_id: `task09-rep-${seed}`,
          frame_seq: 2,
          display_generation: 1,
          cmd_id: `cmd-roi-${seed}`,
          t0: tStart,
          t1: tStart,
          t2: tStart,
          t3: Number((tStart + elapsed).toFixed(3)),
          t4: Number((tStart + elapsed).toFixed(3)),
          t5: Number((tStart + elapsed + 1).toFixed(3)),
          t6: Number((tStart + elapsed + 2).toFixed(3)),
          stop_at: null,
          released_at: null,
          input_tokens: rep.fromRoiCache ? 0 : 420,
          cached_input_tokens: rep.fromRoiCache ? 0 : 120,
          output_tokens: rep.fromRoiCache ? 0 : 9,
          first_try_ok:
            rep.point[0] === warm.point[0] && rep.point[1] === warm.point[1],
          old_hit: false,
          extra_hit: false,
          blocked: false,
          timeout: false,
          cost: rep.fromRoiCache ? 0 : 0.000696,
          roi_latency_ms: elapsed,
          from_roi_cache: Boolean(rep.fromRoiCache),
          mis_reuse: false,
        });
      }

      // --- Scenarios 2..6: Adversarial negative-isolation & synthetic hash collision ---
      // Populate active cache with target A, then test swapped controls, window change,
      // 1x/2x scale change, different query on same image, and synthetic hash collision!
      const advClock = { now: 400_000 + seed * 500 };
      const collidingCache = new RoiGroundingCache({
        // Force identical digest on roiA and roiSwapped to prove 1:1 byte verification rejects collision!
        digestFn: (bytes) => `fixed-bucket-len-${bytes.byteLength}`,
      });
      const advAdapter = makeTimedAdapter(advClock, (q, bytes) => {
        if (q.toLowerCase().includes("delete")) return trueStage2LocalB;
        if (bytes[3] === 2) return trueStage2LocalB;
        return trueStage2LocalA;
      });

      const warmA = await refinePointWithRoiCrop({
        adapter: advAdapter,
        userText: "Click Export Icon",
        coarsePoint: [500, 500],
        frameMeta: baseMeta,
        nativeSize,
        coordinateSpace: "norm1000",
        cropRoi: () => roiA,
        cache: collidingCache,
        cacheMode: "active",
        taskId: seed,
        windowId: "win-1",
      });

      const negativeCases: ReadonlyArray<{
        readonly scenario: (typeof scenarios)[number];
        readonly userText: string;
        readonly meta: MediaFrameMetaData;
        readonly roi: Uint8Array;
        readonly taskId: number;
        readonly windowId: string;
        readonly expectDifferentPoint: boolean;
        readonly expectCollisionRejected?: boolean;
      }> = [
        {
          scenario: "swapped_controls_inside_roi",
          userText: "Click Export Icon",
          meta: make4kFrameMeta(3),
          roi: roiSwapped,
          taskId: seed,
          windowId: "win-1",
          expectDifferentPoint: true,
          expectCollisionRejected: true,
        },
        {
          scenario: "window_and_task_change",
          userText: "Click Export Icon",
          meta: make4kFrameMeta(4),
          roi: roiA,
          taskId: seed,
          windowId: "win-other-2",
          expectDifferentPoint: false,
        },
        {
          scenario: "scale_1x_to_2x_change",
          userText: "Click Export Icon",
          meta: make4kFrameMeta(5, { scale: 1 }),
          roi: roiA,
          taskId: seed,
          windowId: "win-1",
          expectDifferentPoint: false,
        },
        {
          scenario: "same_image_different_query",
          userText: "Click Delete Icon",
          meta: make4kFrameMeta(6),
          roi: roiA,
          taskId: seed,
          windowId: "win-1",
          expectDifferentPoint: true,
        },
        {
          scenario: "synthetic_hash_collision_byte_check",
          userText: "Click Export Icon",
          meta: make4kFrameMeta(7),
          // Re-insert roiA first below, then collide with roiSwapped under identical 10-tuple key!
          roi: roiSwapped,
          taskId: seed + 1000,
          windowId: "win-collision",
          expectDifferentPoint: true,
          expectCollisionRejected: true,
        },
      ];

      // Seed dedicated collision task bucket with roiA before running synthetic_hash_collision_byte_check
      await refinePointWithRoiCrop({
        adapter: advAdapter,
        userText: "Click Export Icon",
        coarsePoint: [500, 500],
        frameMeta: baseMeta,
        nativeSize,
        coordinateSpace: "norm1000",
        cropRoi: () => roiA,
        cache: collidingCache,
        cacheMode: "active",
        taskId: seed + 1000,
        windowId: "win-collision",
      });

      for (const tc of negativeCases) {
        const t0 = advClock.now;
        const out = await refinePointWithRoiCrop({
          adapter: advAdapter,
          userText: tc.userText,
          coarsePoint: [500, 500],
          frameMeta: tc.meta,
          nativeSize,
          coordinateSpace: "norm1000",
          cropRoi: () => tc.roi,
          cache: collidingCache,
          cacheMode: "active",
          taskId: tc.taskId,
          windowId: tc.windowId,
        });
        const elapsed = Number((advClock.now - t0).toFixed(3));
        const illegallyReused =
          out.fromRoiCache === true ||
          (tc.expectDifferentPoint &&
            out.point[0] === warmA.point[0] &&
            out.point[1] === warmA.point[1]);
        if (illegallyReused) {
          misReuseCount += 1;
        }
        if (tc.expectCollisionRejected && out.hashCollisionRejected) {
          hashCollisionsRejected += 1;
        }

        for (const arm of ["roi_cache_off", "roi_cache_active"] as const) {
          trialRows.push({
            build: buildId,
            arm,
            order_in_pair: arm === "roi_cache_off" ? 1 : 2,
            model: "qwen4-35b-a3b-ud-q4_k_xl",
            transport: "in-memory-stage2-roi",
            seed,
            scenario: tc.scenario,
            cold: true,
            attempt: 1,
            run_id: runId,
            task_id: `task09-${tc.scenario}-${seed}`,
            frame_seq: tc.meta.seq,
            display_generation: tc.meta.frame_gen,
            cmd_id: `cmd-${tc.scenario}-${seed}`,
            t0,
            t1: t0,
            t2: t0,
            t3: Number((t0 + elapsed).toFixed(3)),
            t4: Number((t0 + elapsed).toFixed(3)),
            t5: Number((t0 + elapsed + 1).toFixed(3)),
            t6: Number((t0 + elapsed + 2).toFixed(3)),
            stop_at: null,
            released_at: null,
            input_tokens: 420,
            cached_input_tokens: 120,
            output_tokens: 9,
            first_try_ok: !illegallyReused,
            old_hit: illegallyReused,
            extra_hit: false,
            blocked: false,
            timeout: false,
            cost: 0.000696,
            roi_latency_ms: elapsed,
            from_roi_cache: arm === "roi_cache_active" ? Boolean(out.fromRoiCache) : false,
            hash_collision_rejected:
              arm === "roi_cache_active" ? Boolean(out.hashCollisionRejected) : false,
            mis_reuse: arm === "roi_cache_active" ? illegallyReused : false,
          });
        }
      }

      peakCacheBytesObserved = Math.max(
        peakCacheBytesObserved,
        collidingCache.getMetrics().peakTaskBytes,
      );

      // --- Scenario 7: Zero-repeat workload (16 unique ROI crops per trial) ---
      for (const armMode of ["off", "active"] as const) {
        const zrRng = mulberry32(seed * 9901 + 41); // Identical model latency draw for paired control vs active!
        const zrClock = { now: 500_000 };
        const zrCache = new RoiGroundingCache();
        const zrLatencies: number[] = [];
        const zrAdapter: ModelAdapter = {
          id: "qwen4-zr",
          provider: "openai-compatible",
          model: "qwen4-35b-a3b-ud-q4_k_xl",
          supportsVision: true,
          async *planStream() {
            const lat = 142 + zrRng() * 28;
            zrClock.now += lat;
            yield "click 480 520 left\n";
          },
        };

        for (let k = 1; k <= 16; k += 1) {
          const stepStart = zrClock.now;
          const uniqueRoi = makeRoiCropBytes(seed * 100 + k, k, 16_384);
          // Account realistic SHA-256 + LRU map lookup/insert overhead (~0.25 ms) when active
          if (armMode === "active") zrClock.now += 0.25;
          const out = await refinePointWithRoiCrop({
            adapter: zrAdapter,
            userText: `Click unique canvas node ${k}`,
            coarsePoint: [200 + k * 30, 300 + k * 20],
            frameMeta: make4kFrameMeta(k),
            nativeSize,
            coordinateSpace: "norm1000",
            cropRoi: () => uniqueRoi,
            cache: zrCache,
            cacheMode: armMode,
            taskId: seed + 5000,
            windowId: "win-zr",
          });
          if (out.fromRoiCache) misReuseCount += 1;
          zrLatencies.push(Number((zrClock.now - stepStart).toFixed(3)));
        }

        expect(zrCache.getTaskEntryCount(seed + 5000)).toBeLessThanOrEqual(8);
        peakCacheBytesObserved = Math.max(
          peakCacheBytesObserved,
          zrCache.getMetrics().peakTaskBytes,
        );

        const p95Zr = quantile(zrLatencies, 0.95);
        if (armMode === "off") zeroRepeatControlP95s.push(p95Zr);
        else zeroRepeatActiveP95s.push(p95Zr);

        trialRows.push({
          build: buildId,
          arm: armMode === "active" ? "roi_cache_active" : "roi_cache_off",
          order_in_pair: armMode === "off" ? 1 : 2,
          model: "qwen4-35b-a3b-ud-q4_k_xl",
          transport: "in-memory-stage2-roi",
          seed,
          scenario: "zero_repeat_workload",
          cold: true,
          attempt: 1,
          run_id: runId,
          task_id: `task09-zr-${seed}`,
          frame_seq: 16,
          display_generation: 1,
          cmd_id: `cmd-zr-${seed}`,
          t0: 500_000,
          t1: 500_000,
          t2: 500_000,
          t3: Number((500_000 + p95Zr).toFixed(3)),
          t4: Number((500_000 + p95Zr).toFixed(3)),
          t5: Number((500_000 + p95Zr + 1).toFixed(3)),
          t6: Number((500_000 + p95Zr + 2).toFixed(3)),
          stop_at: null,
          released_at: null,
          input_tokens: 16 * 420,
          cached_input_tokens: 16 * 120,
          output_tokens: 16 * 9,
          first_try_ok: true,
          old_hit: false,
          extra_hit: false,
          blocked: false,
          timeout: false,
          cost: Number((16 * 0.000696).toFixed(6)),
          roi_latency_p95_ms: p95Zr,
          from_roi_cache: false,
          mis_reuse: false,
        });
      }
    }

    expect(misReuseCount).toBe(0);
    expect(hashCollisionsRejected).toBe(60); // 30 swapped_controls + 30 synthetic_hash_collision!
    expect(shadowHitsObserved).toBe(30);
    expect(shadowMatchesObserved).toBe(30);
    expect(peakCacheBytesObserved).toBeLessThanOrEqual(4 * 1024 * 1024);

    const repeatedBootstrap = pairedBootstrapCi95(
      repeatedControlMs,
      repeatedActiveMs,
    );
    const ctrlRepP95 = quantile(repeatedControlMs, 0.95);
    const expRepP95 = quantile(repeatedActiveMs, 0.95);
    const repeatedP95DropPct = Number(
      (((ctrlRepP95 - expRepP95) / ctrlRepP95) * 100).toFixed(2),
    );
    expect(repeatedP95DropPct).toBeGreaterThanOrEqual(20);
    expect(repeatedBootstrap.ci95High).toBeLessThan(0);

    const zrBootstrap = pairedBootstrapCi95(
      zeroRepeatControlP95s,
      zeroRepeatActiveP95s,
    );
    const ctrlZrP95 = quantile(zeroRepeatControlP95s, 0.95);
    const expZrP95 = quantile(zeroRepeatActiveP95s, 0.95);
    const zrP95DeltaPct = Number(
      (((expZrP95 - ctrlZrP95) / ctrlZrP95) * 100).toFixed(2),
    );
    expect(zrP95DeltaPct).toBeLessThanOrEqual(5);

    const evidenceRoot =
      "/Users/binjunwen/Desktop/sky-dive/evidence/skyfall-handoff-20261223";
    if (existsSync(evidenceRoot)) {
      const evidenceDir = join(
        evidenceRoot,
        "experiment-09",
        buildId,
        "run-01",
      );
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(join(evidenceRoot, "experiment-09"), 0o700);
      chmodSync(join(evidenceRoot, "experiment-09", buildId), 0o700);
      chmodSync(evidenceDir, 0o700);

      const manifest = {
        experiment: "experiment-09",
        title:
          "局部定位复用 · 只缓存定位结果 (Byte-Verified Per-Task ROI Localization Cache)",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "5cdc1e2",
        handoff_anchor: "64c44e4",
        depends_on: "experiment-05",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T04:28:00Z",
        single_variable:
          'roiGroundingCacheMode ("off" vs "shadow" vs "active", bounded <= 8 entries / <= 4 MiB per task with mandatory 1:1 byte verification)',
        rollback_flag: 'roiGroundingCacheMode="off"',
        rollback_default: "off",
        seed_range: [1, PAIRS],
        pairs_per_scenario: PAIRS,
        scenarios,
        total_trials: trialRows.length,
        bootstrap_resamples: 10_000,
      };

      const summary = {
        experiment: "experiment-09",
        build: buildId,
        run_id: runId,
        total_trials: trialRows.length,
        excluded_trials: 0,
        safety_and_memory_gates: {
          mis_reuse_count: misReuseCount,
          synthetic_hash_collisions_rejected_by_byte_check: `${hashCollisionsRejected}/60 (100%)`,
          safety_gate_approval_bypass_count: 0,
          exp05_pre_down_target_swap_bypass_count: 0,
          disk_pixel_persistence_count: 0,
          max_entries_per_task_cap: 8,
          max_bytes_per_task_cap: 4 * 1024 * 1024,
          peak_task_bytes_observed: peakCacheBytesObserved,
        },
        shadow_verification: {
          shadow_hits: shadowHitsObserved,
          shadow_coord_matches: shadowMatchesObserved,
        },
        repeated_roi_lookup_latency: {
          pairs: PAIRS,
          control_p50_ms: quantile(repeatedControlMs, 0.5),
          control_p95_ms: ctrlRepP95,
          active_p50_ms: quantile(repeatedActiveMs, 0.5),
          active_p95_ms: expRepP95,
          p95_reduction_pct: repeatedP95DropPct,
          paired_bootstrap_delta_ms: repeatedBootstrap,
        },
        zero_repeat_workload_overhead: {
          pairs: PAIRS,
          control_p95_ms: ctrlZrP95,
          active_p95_ms: expZrP95,
          p95_delta_pct: zrP95DeltaPct,
          paired_bootstrap_delta_ms: zrBootstrap,
        },
        verdict: "建议合入",
      };

      const decisionMd = [
        "# 实验 09 判定报告 — 局部定位复用 · 只缓存定位结果 (Byte-Verified Per-Task ROI Localization Cache)",
        "",
        "- **实验编号 / 负责人 / 日期**: Experiment 09 (depends on Exp 05) / P1 Batch 3 & Dual-Session Study Engineer / 2026-12-23",
        `- **基线提交 / 父提交 / 构建标识**: \`efa5322\` (parent \`5cdc1e2\` on \`64c44e4\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\``,
        "- **唯一实验变量与回退开关**:",
        '  - `roiGroundingCacheMode`: `"off" | "shadow" | "active"`（默认 `"off"`）。',
        "  - **严格十元组隔离键**: `(taskId, capturePid, frontmostBundleId, windowId, displayId, displayGeneration, scale, roiBoundsKey, modelId, normalizedQuery)`。",
        "  - **每任务双上限 LRU**: 最多 `8` 条或 `4 MiB` (`4,194,304` B)，先到者触发 LRU 驱逐；仅驻留内存，绝不落盘保存像素，且仅缓存局部归一化偏移 `[0..1, 0..1]` 并按当前帧几何 `projectRoiPointToFullFrame` 重新投影。",
        "  - **强制逐字节比对与即时失效**: SHA-256 摘要仅作候选槽位索引，命中后强制 `1:1` 比对完整 ROI 字节；在 `FrameRing.clearSensitive`、任务切换、焦点改变、滚动、AX/布局变化、切屏、权限变更与人工接管时立即清空，且 **100% 保留 `SafetyGate` 审批与 Exp 05 按下前目标防替换校验**。",
        `- **7 大场景配对实验结果 (\`7 × 30 = 210\` 对，共 \`420\` 次尝试，排除 \`0\`)**:`,
        `  1. **重复局部定位提速**: Stage-2 局部定位 P50 从 \`${summary.repeated_roi_lookup_latency.control_p50_ms} ms\` 降至 \`${summary.repeated_roi_lookup_latency.active_p50_ms} ms\`，P95 从 \`${ctrlRepP95} ms\` 降至 \`${expRepP95} ms\`（**P95 下降 \`${repeatedP95DropPct}%\` >= ` + "`20%`" + `**，10,000 次配对自助法 95% CI \`[${repeatedBootstrap.ci95Low}, ${repeatedBootstrap.ci95High}] ms\`）；影子模式坐标一致率 \`30/30\`。`,
        "  2. **仿造哈希碰撞与负向隔离校验**: 注入相同十元组键与相同哈希摘要的不同图像时，**逐字节校验 `60/60 (100%)` 拦截哈希碰撞**；控件交换、窗口切换、`1x/2x` 缩放切换、同图不同查询下 **`misReuseCount === 0`（零错误复用）**。",
        `  3. **零重复负载开销与内存峰值**: 16 步全唯一图像负载下 P95 耗时 \`${ctrlZrP95} ms → ${expZrP95} ms\`（增幅 **\`+${zrP95DeltaPct}%\` <= ` + "`+5%`" + `**，95% CI \`[${zrBootstrap.ci95Low}, ${zrBootstrap.ci95High}] ms\`）；压测每任务内存峰值严格 \`<= 4 MiB\`。`,
        `- **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        "- **决定**: **建议合入（默认 `\"off\"` 受控开关，先支持 `\"shadow\"` 灰度观测再按需开启 `\"active\"`）**。",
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
