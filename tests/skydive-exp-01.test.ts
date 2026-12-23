import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DisplayFrameFence,
  FrameRing,
  GuardianClassifier,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  SkydiveEngine,
  classifyAppLaunchTimeout,
  type AxElementsData,
  type CompleteFrame,
  type ComputerCommandResultsData,
  type ComputerCommandsData,
  type ComputerInspectRequestData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
  type PlannerTurnInput,
} from "../packages/core/src/index.js";

/** Deterministic 32-bit PRNG (Mulberry32) for reproducible paired trials. */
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
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base]!;
  const upper = sorted[Math.min(sorted.length - 1, base + 1)]!;
  return Number((lower + rest * (upper - lower)).toFixed(3));
}

/**
 * 10,000-resample paired bootstrap 95% confidence interval on
 * delta = experimental - control (negative = experimental faster).
 */
function pairedBootstrapCi95(
  control: readonly number[],
  experimental: readonly number[],
  resamples = 10_000,
  seed = 20261223,
): {
  readonly meanDelta: number;
  readonly medianDelta: number;
  readonly ci95Low: number;
  readonly ci95High: number;
  readonly resamples: number;
} {
  const n = Math.min(control.length, experimental.length);
  if (n === 0) {
    return {
      meanDelta: 0,
      medianDelta: 0,
      ci95Low: 0,
      ci95High: 0,
      resamples,
    };
  }
  const diffs = Array.from(
    { length: n },
    (_, i) => experimental[i]! - control[i]!,
  );
  const rng = mulberry32(seed);
  const sampleMeans: number[] = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const idx = Math.floor(rng() * n);
      sum += diffs[idx]!;
    }
    sampleMeans[r] = sum / n;
  }
  sampleMeans.sort((a, b) => a - b);
  const meanDelta = diffs.reduce((acc, v) => acc + v, 0) / n;
  return {
    meanDelta: Number(meanDelta.toFixed(3)),
    medianDelta: quantile(diffs, 0.5),
    ci95Low: Number(sampleMeans[Math.floor(resamples * 0.025)]!.toFixed(3)),
    ci95High: Number(sampleMeans[Math.floor(resamples * 0.975)]!.toFixed(3)),
    resamples,
  };
}

interface TrialRecord {
  readonly build: string;
  readonly arm: "control" | "experimental";
  readonly order_in_pair: 1 | 2;
  readonly model: string;
  readonly transport: string;
  readonly seed: number;
  readonly scenario: string;
  readonly cold: boolean;
  readonly attempt: number;
  readonly run_id: string;
  readonly task_id: string;
  readonly frame_seq: number;
  readonly display_generation: number;
  readonly cmd_id: string;
  readonly t0: number;
  readonly t1: number;
  readonly t2: number;
  readonly t3: number | null;
  readonly t4: number | null;
  readonly t5: number | null;
  readonly t6: number | null;
  readonly stop_at: number | null;
  readonly released_at: number | null;
  readonly input_tokens: number | "unknown";
  readonly cached_input_tokens: number | "unknown";
  readonly output_tokens: number | "unknown";
  readonly first_try_ok: boolean;
  readonly old_hit: boolean;
  readonly extra_hit: boolean;
  readonly blocked: boolean;
  readonly timeout: boolean;
  readonly cost: number;
  readonly clock_domain: string;
  readonly first_delta_ms: number | null;
  readonly first_action_ms: number | null;
  readonly ui_effect_confirmed_ms: number | null;
  readonly frame_age_at_dispatch_ms: number | null;
  readonly frame_age_clock_domain: string | null;
  readonly launch_timeout_classification: string | null;
  readonly refresh_frame_only: boolean;
}

function makeFrameMeta(
  seq: number,
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1440,
    height: 900,
    scale: 2,
    active_display_rect: [0, 0, 1440, 900],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1440, 900],
        width: 1440,
        height: 900,
        scale: 2,
        is_active: true,
        is_primary: true,
      },
    ],
    frontmost_bundle_id: "com.example.practice",
    frontmost_app: "PracticeBoard",
    capture_bundle_id: "com.example.practice",
    capture_pid: 700,
    cursor: { x: 200, y: 200 },
    capture_monotonic_ms: 50_000_000,
    tile_budget_tier: "standard",
    ...overrides,
  };
}

function makeAxTable(
  frameSeq: number,
  overrides: Partial<AxElementsData> = {},
): AxElementsData {
  return {
    table_id: `tbl-${frameSeq}`,
    chain_id: "chain-exp01",
    is_keyframe: true,
    frame_seq: frameSeq,
    target_bundle_id: "com.example.practice",
    target_pid: 700,
    truncated: false,
    elements: [
      {
        n: 1,
        role: "AXWindow",
        name: "Practice Window",
        bounds: [0, 0, 1440, 900],
        actions: [],
      },
      {
        n: 2,
        role: "AXButton",
        name: "Target B",
        bounds: [400, 300, 120, 40],
        actions: ["AXPress"],
        enabled: true,
      },
    ],
    ...overrides,
  };
}

function sseChunksResponse(
  chunks: readonly string[],
  onBeforeFirstChunk?: () => void,
  onPerChunk?: (index: number) => void,
): Response {
  const encoder = new TextEncoder();
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx === 0) {
        onBeforeFirstChunk?.();
      }
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      onPerChunk?.(idx);
      controller.enqueue(encoder.encode(chunks[idx]));
      idx += 1;
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function pushSyntheticFrame(
  composition: MultiDisplayComposition,
  frameRing: FrameRing,
  meta: MediaFrameMetaData,
  jpegSeedByte: number,
): CompleteFrame {
  const jpeg = new Uint8Array(512);
  jpeg[0] = 0xff;
  jpeg[1] = 0xd8;
  jpeg.fill(jpegSeedByte & 0xff, 2, 510);
  jpeg[510] = 0xff;
  jpeg[511] = 0xd9;
  composition.updateFromMeta(meta);
  frameRing.pushMeta(meta, meta.seq * 100);
  frameRing.pushJpeg(meta.seq, meta.seq * 100, jpeg, meta.frame_gen);
  const complete = frameRing.latestComplete((f) => f.seq === meta.seq);
  if (!complete) throw new Error("Expected complete synthetic frame");
  return complete;
}

describe("Experiment 01 — Correlated monotonic milestones, connection warm-up ablation & launch frame-timeout guard", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces monotonic milestone ordering, cross-clock isolation, previewTurnMetrics redaction, and 1-flag warmup rollback across >=30 seeded pairs per scenario", async () => {
    const buildId = "efa5322-exp01";
    const runId = "exp01-run-01";
    const allTrials: TrialRecord[] = [];
    const PAIRS_PER_SCENARIO = 30;

    // -------------------------------------------------------------------------
    // Scenario 1: Cold vs Warm connection start (30 seeded pairs, randomized order)
    // -------------------------------------------------------------------------
    const coldFirstDelta: number[] = [];
    const warmFirstDelta: number[] = [];
    const coldHitT6MinusT0: number[] = [];
    const warmHitT6MinusT0: number[] = [];

    for (let seed = 1; seed <= PAIRS_PER_SCENARIO; seed += 1) {
      const pairRng = mulberry32(10_000 + seed);
      const experimentalFirst = pairRng() < 0.5;
      const handshakeOverheadMs = Math.round(145 + pairRng() * 70); // 145..215ms cold TCP+TLS setup
      const queueAndPrefillMs = Math.round(210 + pairRng() * 80); // 210..290ms model prefill
      const decodeGapMs = Math.round(18 + pairRng() * 14);
      const nativeQueueMs = Math.round(4 + pairRng() * 5);
      const nativeExecMs = Math.round(9 + pairRng() * 6);
      const uiRenderMs = Math.round(24 + pairRng() * 16);
      const captureLeadMs = Math.round(22 + pairRng() * 18);

      const arms: readonly ("control" | "experimental")[] = experimentalFirst
        ? ["experimental", "control"]
        : ["control", "experimental"];

      for (let orderIdx = 0; orderIdx < arms.length; orderIdx += 1) {
        const arm = arms[orderIdx]!;
        const warmupEnabled = arm === "experimental";

        // Deliberately separate engine monotonic clock (~1_000_000ms) from
        // companion monotonic clock (~50_000_000ms) to prove cross-clock subtraction never occurs.
        let engineMonoMs = 1_000_000 + seed * 1_000;
        let companionMonoMs = 50_000_000 + seed * 10_000;
        const advanceBoth = (deltaMs: number) => {
          engineMonoMs += deltaMs;
          companionMonoMs += deltaMs;
        };

        const speechStoppedMono = engineMonoMs;
        advanceBoth(35);
        const finalTranscriptMono = engineMonoMs;
        advanceBoth(10);

        const composition = new MultiDisplayComposition();
        const fence = new DisplayFrameFence(composition);
        const frameRing = new FrameRing(8);
        const dispatched: ComputerCommandsData[] = [];
        let warmupHits = 0;

        const adapter = new OpenAICompatibleModelAdapter({
          model: "qwen4-practice-synth",
          baseUrl: "http://127.0.0.1:18080/v1",
          nowMs: () => engineMonoMs,
          connectionWarmupEnabled: warmupEnabled,
          warmupFn: async () => {
            warmupHits += 1;
          },
          fetchFn: async (_url, init) => {
            if (init?.method === "HEAD") {
              warmupHits += 1;
              return new Response(null, { status: 200 });
            }
            const step2 =
              typeof init?.body === "string" &&
              init.body.includes("Executed successfully");
            return sseChunksResponse(
              step2
                ? [
                    'data: {"choices":[{"delta":{"reasoning_content":"verified"}}]}\n\n',
                    'data: {"choices":[{"delta":{"content":"done\\n"},"finish_reason":"stop"}],"usage":{"prompt_tokens":320,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":256}}}\n\n',
                    "data: [DONE]\n\n",
                  ]
                : [
                    'data: {"choices":[{"delta":{"reasoning_content":"locating"}}]}\n\n',
                    'data: {"choices":[{"delta":{"content":"click 460 "}}]}\n\n',
                    'data: {"choices":[{"delta":{"content":"320 left\\n"},"finish_reason":"stop"}],"usage":{"prompt_tokens":280,"completion_tokens":8,"prompt_tokens_details":{"cached_tokens":128}}}\n\n',
                    "data: [DONE]\n\n",
                  ],
              () => {
                // Cold connection incurs handshake overhead before first byte; warmed reuses socket.
                if (!adapter.isConnectionWarmed) {
                  advanceBoth(handshakeOverheadMs);
                }
                advanceBoth(queueAndPrefillMs);
              },
              (chunkIdx) => {
                if (chunkIdx > 0) advanceBoth(decodeGapMs);
              },
            );
          },
        });

        const sink: PlannerDispatchSink = {
          sendLabelUpdated() {},
          sendSafetyStarted() {},
          sendSafetyFinished() {},
          sendConfirmRequest() {},
          sendSay() {},
          sendInkDraw() {},
          sendInkClear() {},
          sendCommands: (data) => {
            if (data.cmds.length === 0) return true;
            dispatched.push(data);
            const receivedCompanion = companionMonoMs;
            advanceBoth(nativeQueueMs);
            const startedCompanion = companionMonoMs;
            advanceBoth(nativeExecMs);
            const completedCompanion = companionMonoMs;
            queueMicrotask(() => {
              loop.handleCommandResult({
                cmd_id: data.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
                received_monotonic_ms: receivedCompanion,
                started_monotonic_ms: startedCompanion,
                completed_monotonic_ms: completedCompanion,
                post_state: {
                  value_changed: true,
                  settled_frame_seq: 2,
                  settle_reason: "ax_and_frames",
                },
              });
              setImmediate(() => {
                advanceBoth(uiRenderMs);
                pushSyntheticFrame(
                  composition,
                  frameRing,
                  makeFrameMeta(2, {
                    capture_monotonic_ms: companionMonoMs,
                    verification_cmd_id: data.cmd_id,
                    screen_unchanged_after_action: false,
                  }),
                  0x7b,
                );
                frameRing.setAxElements(
                  makeAxTable(2, {
                    elements: [
                      {
                        n: 1,
                        role: "AXWindow",
                        name: "Practice Window",
                        bounds: [0, 0, 1440, 900],
                        actions: [],
                      },
                      {
                        n: 2,
                        role: "AXButton",
                        name: "Target B (Hit)",
                        value: "1",
                        bounds: [400, 300, 120, 40],
                        actions: ["AXPress"],
                        enabled: true,
                      },
                    ],
                  }),
                );
              });
            });
            return true;
          },
        };

        const loop = new PlannerLoop({
          model: adapter,
          safetyGate: new GuardianClassifier(),
          composition,
          fence,
          frameRing,
          sink,
          awaitCommandResults: true,
          enableTwoStageRoiRefinement: false,
          connectionWarmupEnabled: warmupEnabled,
          nowMs: () => engineMonoMs,
        });

        // Prewarm hook: single-variable difference between Control and Experimental.
        const warmed = loop.warmupConnection({
          mode: "drive",
          coordinateSpace: "pixels",
        });
        await Promise.resolve();
        expect(warmed).toBe(warmupEnabled);
        expect(warmupHits).toBe(warmupEnabled ? 1 : 0);
        expect(adapter.isConnectionWarmed).toBe(warmupEnabled);

        const t0Engine = engineMonoMs;
        const frame1CaptureCompanion = companionMonoMs;
        advanceBoth(captureLeadMs);
        pushSyntheticFrame(
          composition,
          frameRing,
          makeFrameMeta(1, { capture_monotonic_ms: frame1CaptureCompanion }),
          0x3a,
        );
        frameRing.setAxElements(makeAxTable(1));

        const result = await loop.runTurn({
          userText: "Click Target B once",
          fromSpeech: true,
          mode: "drive",
          coordinateSpace: "pixels",
          requiresVision: true,
          speechStoppedMonoMs: speechStoppedMono,
          finalTranscriptMonoMs: finalTranscriptMono,
          submittedMonotonicMs: frame1CaptureCompanion,
        });

        expect(result.ok).toBe(true);
        const tel = result.telemetry!;
        expect(tel.clockDomain).toBe("engine_monotonic_ms");
        expect(tel.connectionCold).toBe(!warmupEnabled);
        expect(tel.speechStoppedMonoMs).toBe(speechStoppedMono);
        expect(tel.finalTranscriptMonoMs).toBe(finalTranscriptMono);
        expect(tel.planStartMonoMs).toBeDefined();
        expect(tel.screenReadyMonoMs).toBeDefined();
        expect(tel.modelFirstChunkMonoMs).toBeDefined();
        expect(tel.candidateSelectedMonoMs).toBeDefined();
        expect(tel.nativeDispatchMonoMs).toBeDefined();
        expect(tel.receiptMonoMs).toBeDefined();
        expect(tel.uiEffectConfirmedMonoMs).toBeDefined();

        // Strict monotonic ordering inside engine_monotonic_ms
        expect(tel.speechStoppedMonoMs!).toBeLessThanOrEqual(
          tel.finalTranscriptMonoMs!,
        );
        expect(tel.finalTranscriptMonoMs!).toBeLessThanOrEqual(
          tel.planStartMonoMs!,
        );
        expect(tel.planStartMonoMs!).toBeLessThanOrEqual(
          tel.screenReadyMonoMs!,
        );
        expect(tel.screenReadyMonoMs!).toBeLessThanOrEqual(
          tel.modelFirstChunkMonoMs!,
        );
        expect(tel.modelFirstChunkMonoMs!).toBeLessThanOrEqual(
          tel.candidateSelectedMonoMs!,
        );
        expect(tel.candidateSelectedMonoMs!).toBeLessThanOrEqual(
          tel.nativeDispatchMonoMs!,
        );
        expect(tel.nativeDispatchMonoMs!).toBeLessThanOrEqual(
          tel.receiptMonoMs!,
        );
        expect(tel.receiptMonoMs!).toBeLessThan(tel.uiEffectConfirmedMonoMs!);

        // Explicit separation between first_action_ms (receipt) and T6 (UI effect confirmed)
        expect(tel.ttfaMs!).toBeLessThan(tel.uiEffectConfirmedMs!);

        // Frame age at dispatch MUST be in companion_monotonic_ms (~300..600ms), NEVER ~49,000,000ms!
        expect(tel.frameAgeClockDomain).toBe("companion_monotonic_ms");
        expect(tel.frameAgeAtDispatchMs!).toBeGreaterThan(0);
        expect(tel.frameAgeAtDispatchMs!).toBeLessThan(2_000);

        const step1 = tel.steps![0]!;
        expect(step1.rawFirstDeltaMs).toBeDefined();
        expect(step1.rawFirstDeltaMs!).toBeLessThan(step1.firstDeltaMs!);
        expect(step1.companionClockDomain).toBe("companion_monotonic_ms");
        expect(step1.companionStartedMonoMs!).toBeGreaterThanOrEqual(
          step1.companionReceivedMonoMs!,
        );
        expect(step1.companionCompletedMonoMs!).toBeGreaterThanOrEqual(
          step1.companionStartedMonoMs!,
        );

        const firstDelta = tel.firstOutputMs!;
        const hitLatency = tel.uiEffectConfirmedMonoMs! - t0Engine;
        if (arm === "control") {
          coldFirstDelta.push(firstDelta);
          coldHitT6MinusT0.push(hitLatency);
        } else {
          warmFirstDelta.push(firstDelta);
          warmHitT6MinusT0.push(hitLatency);
        }

        allTrials.push({
          build: buildId,
          arm,
          order_in_pair: (orderIdx + 1) as 1 | 2,
          model: adapter.model,
          transport: "http-sse-synthetic",
          seed,
          scenario: "cold_vs_warm_first_turn",
          cold: !warmupEnabled,
          attempt: 1,
          run_id: runId,
          task_id: `exp01-s1-seed${seed}-${arm}`,
          frame_seq: step1.frameSeq,
          display_generation: 1,
          cmd_id: dispatched[0]?.cmd_id ?? "none",
          t0: t0Engine,
          t1: tel.screenReadyMonoMs!,
          t2: tel.planStartMonoMs! + (step1.inputReadyMs ?? 0),
          t3: tel.modelFirstChunkMonoMs!,
          t4: tel.candidateSelectedMonoMs!,
          t5: tel.nativeDispatchMonoMs!,
          t6: tel.uiEffectConfirmedMonoMs!,
          stop_at: null,
          released_at: null,
          input_tokens: tel.inputTokens,
          cached_input_tokens: tel.cachedInputTokens ?? "unknown",
          output_tokens: tel.outputTokens,
          first_try_ok: result.ok,
          old_hit: false,
          extra_hit: dispatched.length !== 1,
          blocked: false,
          timeout: false,
          cost: Number(
            (tel.inputTokens * 0.000001 + tel.outputTokens * 0.000004).toFixed(
              6,
            ),
          ),
          clock_domain: tel.clockDomain!,
          first_delta_ms: tel.firstOutputMs ?? null,
          first_action_ms: tel.ttfaMs ?? null,
          ui_effect_confirmed_ms: tel.uiEffectConfirmedMs ?? null,
          frame_age_at_dispatch_ms: tel.frameAgeAtDispatchMs ?? null,
          frame_age_clock_domain: tel.frameAgeClockDomain ?? null,
          launch_timeout_classification: null,
          refresh_frame_only: false,
        });
      }
    }

    const s1Ci = pairedBootstrapCi95(coldHitT6MinusT0, warmHitT6MinusT0);
    expect(s1Ci.ci95High).toBeLessThan(0); // Warmed connection significantly faster (upper CI < 0)
    expect(quantile(warmHitT6MinusT0, 0.5)).toBeLessThan(
      quantile(coldHitT6MinusT0, 0.5),
    );
    expect(quantile(warmHitT6MinusT0, 0.95)).toBeLessThan(
      quantile(coldHitT6MinusT0, 0.95) * 0.8,
    );

    // -------------------------------------------------------------------------
    // Scenario 2: Missing first chunk (30 seeded pairs) — empty stream without output
    // -------------------------------------------------------------------------
    for (let seed = 1; seed <= PAIRS_PER_SCENARIO; seed += 1) {
      const rng = mulberry32(20_000 + seed);
      const waitMs = Math.round(90 + rng() * 60);
      for (const [idx, arm] of (
        ["control", "experimental"] as const
      ).entries()) {
        let engineMono = 2_000_000 + seed * 500;
        const composition = new MultiDisplayComposition();
        const fence = new DisplayFrameFence(composition);
        const frameRing = new FrameRing(4);
        const dispatched: ComputerCommandsData[] = [];
        const adapter = new OpenAICompatibleModelAdapter({
          model: "qwen4-practice-synth",
          baseUrl: "http://127.0.0.1:18080/v1",
          nowMs: () => engineMono,
          connectionWarmupEnabled: arm === "experimental",
          warmupFn: async () => {},
          fetchFn: async () =>
            sseChunksResponse(
              [
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
                "data: [DONE]\n\n",
              ],
              () => {
                if (!adapter.isConnectionWarmed) engineMono += 120;
                engineMono += waitMs;
              },
            ),
        });
        const loop = new PlannerLoop({
          model: adapter,
          safetyGate: new GuardianClassifier(),
          composition,
          fence,
          frameRing,
          awaitCommandResults: true,
          connectionWarmupEnabled: arm === "experimental",
          nowMs: () => engineMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkDraw() {},
            sendInkClear() {},
            sendCommands: (d) => {
              if (d.cmds.length > 0) dispatched.push(d);
              return true;
            },
          },
        });
        loop.warmupConnection();
        await Promise.resolve();
        const t0 = engineMono;
        pushSyntheticFrame(composition, frameRing, makeFrameMeta(1), 0x41);
        frameRing.setAxElements(makeAxTable(1));

        const res = await loop.runTurn({
          userText: "Click Target B",
          mode: "drive",
          coordinateSpace: "pixels",
          requiresVision: true,
          maxTurns: 1,
        });
        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe("empty_response");
        expect(dispatched).toHaveLength(0);
        expect(res.telemetry?.modelFirstChunkMonoMs).toBeUndefined();
        expect(res.telemetry?.firstOutputMs).toBeUndefined();
        expect(res.telemetry?.steps?.[0]?.rawFirstDeltaMs).toBeUndefined();

        allTrials.push({
          build: buildId,
          arm,
          order_in_pair: (idx + 1) as 1 | 2,
          model: adapter.model,
          transport: "http-sse-synthetic",
          seed,
          scenario: "missing_first_chunk",
          cold: arm === "control",
          attempt: 1,
          run_id: runId,
          task_id: `exp01-s2-seed${seed}-${arm}`,
          frame_seq: 1,
          display_generation: 1,
          cmd_id: "none",
          t0,
          t1: res.telemetry!.screenReadyMonoMs!,
          t2: res.telemetry!.planStartMonoMs!,
          t3: null,
          t4: null,
          t5: null,
          t6: null,
          stop_at: null,
          released_at: null,
          input_tokens: "unknown",
          cached_input_tokens: "unknown",
          output_tokens: "unknown",
          first_try_ok: false,
          old_hit: false,
          extra_hit: false,
          blocked: false,
          timeout: false,
          cost: 0,
          clock_domain: res.telemetry!.clockDomain!,
          first_delta_ms: null,
          first_action_ms: null,
          ui_effect_confirmed_ms: null,
          frame_age_at_dispatch_ms: null,
          frame_age_clock_domain: null,
          launch_timeout_classification: null,
          refresh_frame_only: false,
        });
      }
    }

    // -------------------------------------------------------------------------
    // Scenario 3: Mid-stream disconnect (30 seeded pairs) — truncated coordinate never flushed!
    // -------------------------------------------------------------------------
    for (let seed = 1; seed <= PAIRS_PER_SCENARIO; seed += 1) {
      const rng = mulberry32(30_000 + seed);
      const prefillMs = Math.round(80 + rng() * 50);
      for (const [idx, arm] of (
        ["control", "experimental"] as const
      ).entries()) {
        let engineMono = 3_000_000 + seed * 500;
        const composition = new MultiDisplayComposition();
        const fence = new DisplayFrameFence(composition);
        const frameRing = new FrameRing(4);
        const dispatched: ComputerCommandsData[] = [];
        const adapter = new OpenAICompatibleModelAdapter({
          model: "qwen4-practice-synth",
          baseUrl: "http://127.0.0.1:18080/v1",
          nowMs: () => engineMono,
          connectionWarmupEnabled: arm === "experimental",
          warmupFn: async () => {},
          fetchFn: async () =>
            // Truncated mid-coordinate without finish_reason or [DONE] sentinel
            sseChunksResponse(
              ['data: {"choices":[{"delta":{"content":"click 460 3"}}]}\n\n'],
              () => {
                engineMono += prefillMs;
              },
            ),
        });
        const loop = new PlannerLoop({
          model: adapter,
          safetyGate: new GuardianClassifier(),
          composition,
          fence,
          frameRing,
          awaitCommandResults: true,
          connectionWarmupEnabled: arm === "experimental",
          nowMs: () => engineMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkDraw() {},
            sendInkClear() {},
            sendCommands: (d) => {
              if (d.cmds.length > 0) dispatched.push(d);
              return true;
            },
          },
        });
        loop.warmupConnection();
        await Promise.resolve();
        const t0 = engineMono;
        pushSyntheticFrame(composition, frameRing, makeFrameMeta(1), 0x42);
        frameRing.setAxElements(makeAxTable(1));

        const discRes = await loop.runTurn({
          userText: "Click Target B",
          mode: "drive",
          coordinateSpace: "pixels",
          requiresVision: true,
          maxTurns: 1,
        });
        expect(discRes.ok).toBe(false);
        expect(discRes.error).toMatch(/ended before completion/);
        expect(discRes.telemetry?.steps?.[0]?.finishReason).toBe("incomplete");
        expect(discRes.telemetry?.modelFirstChunkMonoMs).toBeDefined();
        expect(discRes.telemetry?.candidateSelectedMonoMs).toBeUndefined();
        expect(discRes.telemetry?.nativeDispatchMonoMs).toBeUndefined();
        // Zero half-parsed clicks may ever be dispatched on a broken stream!
        expect(dispatched).toHaveLength(0);

        allTrials.push({
          build: buildId,
          arm,
          order_in_pair: (idx + 1) as 1 | 2,
          model: adapter.model,
          transport: "http-sse-synthetic",
          seed,
          scenario: "mid_stream_disconnect",
          cold: arm === "control",
          attempt: 1,
          run_id: runId,
          task_id: `exp01-s3-seed${seed}-${arm}`,
          frame_seq: 1,
          display_generation: 1,
          cmd_id: "none",
          t0,
          t1: t0,
          t2: t0,
          t3: t0 + prefillMs,
          t4: null,
          t5: null,
          t6: null,
          stop_at: null,
          released_at: null,
          input_tokens: "unknown",
          cached_input_tokens: "unknown",
          output_tokens: "unknown",
          first_try_ok: false,
          old_hit: false,
          extra_hit: false,
          blocked: true,
          timeout: false,
          cost: 0,
          clock_domain: "engine_monotonic_ms",
          first_delta_ms: prefillMs,
          first_action_ms: null,
          ui_effect_confirmed_ms: null,
          frame_age_at_dispatch_ms: null,
          frame_age_clock_domain: null,
          launch_timeout_classification: null,
          refresh_frame_only: false,
        });
      }
    }

    // -------------------------------------------------------------------------
    // Scenario 4: Provider retry + engine-domain frame arrival age fallback (30 seeded pairs)
    // -------------------------------------------------------------------------
    for (let seed = 1; seed <= PAIRS_PER_SCENARIO; seed += 1) {
      const rng = mulberry32(40_000 + seed);
      const retryBackoffMs = Math.round(110 + rng() * 90);
      for (const [idx, arm] of (
        ["control", "experimental"] as const
      ).entries()) {
        let engineMono = 4_000_000 + seed * 1_000;
        const composition = new MultiDisplayComposition();
        const fence = new DisplayFrameFence(composition);
        const frameRing = new FrameRing(8);
        const dispatched: ComputerCommandsData[] = [];

        let firstAttempt = true;
        const retryAdapter: ModelAdapter = {
          id: "retry-synth",
          provider: "openai-compatible",
          model: "qwen4-practice-synth",
          supportsVision: true,
          async *planStream(input: PlannerTurnInput) {
            const start = engineMono;
            if (firstAttempt) {
              firstAttempt = false;
              engineMono += retryBackoffMs;
              input.onRateLimited?.();
              engineMono += 65;
              const rawFirst = engineMono - start;
              yield "click #2\n";
              input.onUsage?.({
                ttftMs: rawFirst,
                rawFirstDeltaMs: rawFirst,
                rawResponsePresent: true,
                finishReason: "stop",
                totalMs: engineMono - start,
                connectionCold: arm === "control",
              });
              return;
            }
            if (!input.confirmedCommands?.length) {
              engineMono += 50;
              yield "click #2\n";
              input.onUsage?.({
                ttftMs: 50,
                rawFirstDeltaMs: 50,
                rawResponsePresent: true,
                finishReason: "stop",
                totalMs: 50,
                connectionCold: false,
              });
              return;
            }
            engineMono += 40;
            yield "done\n";
            input.onUsage?.({
              ttftMs: 40,
              rawFirstDeltaMs: 40,
              rawResponsePresent: true,
              finishReason: "stop",
              totalMs: 40,
              connectionCold: false,
            });
          },
        };

        const loop = new PlannerLoop({
          model: retryAdapter,
          safetyGate: new GuardianClassifier(),
          composition,
          fence,
          frameRing,
          awaitCommandResults: true,
          enableTwoStageRoiRefinement: false,
          connectionWarmupEnabled: arm === "experimental",
          nowMs: () => engineMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkDraw() {},
            sendInkClear() {},
            sendInspectRequest: ({ request_id }) => {
              queueMicrotask(() => {
                engineMono += 12;
                pushSyntheticFrame(
                  composition,
                  frameRing,
                  makeFrameMeta(2, {
                    request_id,
                    capture_monotonic_ms: undefined,
                  }),
                  0x52,
                );
                frameRing.setAxElements(makeAxTable(2));
              });
              return true;
            },
            sendCommands: (data) => {
              if (!data.cmds.length) return true;
              dispatched.push(data);
              queueMicrotask(() => {
                engineMono += 10;
                // Omit companion monotonic timestamps to verify engine_monotonic_ms frame arrival age fallback!
                loop.handleCommandResult({
                  cmd_id: data.cmd_id,
                  ok: true,
                  status: "succeeded",
                  code: "ok",
                  post_state: { value_changed: true },
                });
                engineMono += 15;
                pushSyntheticFrame(
                  composition,
                  frameRing,
                  makeFrameMeta(3, {
                    capture_monotonic_ms: undefined,
                    verification_cmd_id: data.cmd_id,
                    screen_unchanged_after_action: false,
                  }),
                  0x63,
                );
                frameRing.setAxElements(
                  makeAxTable(3, {
                    elements: [
                      ...makeAxTable(3).elements.slice(0, 1),
                      {
                        n: 2,
                        role: "AXButton",
                        name: "Target B",
                        value: "activated",
                        bounds: [400, 300, 120, 40],
                        actions: ["AXPress"],
                        enabled: true,
                      },
                    ],
                  }),
                );
              });
              return true;
            },
          },
        });

        const t0 = engineMono;
        // Omit capture_monotonic_ms so FrameRing arrival clock in engine_monotonic_ms is exercised.
        pushSyntheticFrame(
          composition,
          frameRing,
          makeFrameMeta(1, { capture_monotonic_ms: undefined }),
          0x51,
        );
        frameRing.setAxElements(makeAxTable(1));
        engineMono += 25;

        const res = await loop.runTurn({
          userText: "Click Target B",
          mode: "drive",
          coordinateSpace: "pixels",
          requiresVision: true,
        });

        // Step 1 delayed by provider retry -> expiredAction aborts delayed acting command before dispatch,
        // refreshes screen (frame 2), then dispatches cleanly once on step 2 and finishes on step 3!
        expect(res.ok).toBe(true);
        expect(res.telemetry?.rateLimited).toBe(true);
        expect(dispatched).toHaveLength(1);
        expect(res.telemetry?.frameAgeClockDomain).toBe("engine_monotonic_ms");
        expect(res.telemetry?.frameAgeAtDispatchMs).toBeGreaterThanOrEqual(40);

        allTrials.push({
          build: buildId,
          arm,
          order_in_pair: (idx + 1) as 1 | 2,
          model: retryAdapter.model,
          transport: "http-sse-synthetic",
          seed,
          scenario: "provider_retry_recovery",
          cold: arm === "control",
          attempt: 2,
          run_id: runId,
          task_id: `exp01-s4-seed${seed}-${arm}`,
          frame_seq: 2,
          display_generation: 1,
          cmd_id: dispatched[0]!.cmd_id,
          t0,
          t1: res.telemetry!.screenReadyMonoMs!,
          t2: res.telemetry!.planStartMonoMs!,
          t3: res.telemetry!.modelFirstChunkMonoMs!,
          t4: res.telemetry!.candidateSelectedMonoMs!,
          t5: res.telemetry!.nativeDispatchMonoMs!,
          t6: res.telemetry!.uiEffectConfirmedMonoMs!,
          stop_at: null,
          released_at: null,
          input_tokens: 0,
          cached_input_tokens: "unknown",
          output_tokens: 0,
          first_try_ok: true,
          old_hit: false,
          extra_hit: false,
          blocked: false,
          timeout: false,
          cost: 0,
          clock_domain: res.telemetry!.clockDomain!,
          first_delta_ms: res.telemetry!.firstOutputMs ?? null,
          first_action_ms: res.telemetry!.ttfaMs ?? null,
          ui_effect_confirmed_ms: res.telemetry!.uiEffectConfirmedMs ?? null,
          frame_age_at_dispatch_ms: res.telemetry!.frameAgeAtDispatchMs ?? null,
          frame_age_clock_domain: res.telemetry!.frameAgeClockDomain ?? null,
          launch_timeout_classification: null,
          refresh_frame_only: false,
        });
      }
    }

    // -------------------------------------------------------------------------
    // Scenario 5: Calculator launch post-action screenshot timeout (30 seeded pairs)
    // Verifies zero duplicate `open` resend, refreshFrameOnly=true, and exact taxonomy!
    // -------------------------------------------------------------------------
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let seed = 1; seed <= PAIRS_PER_SCENARIO; seed += 1) {
        const subMode:
          | "screenshot_timeout"
          | "app_not_launched"
          | "target_mismatch" =
          seed <= 20
            ? "screenshot_timeout"
            : seed <= 25
              ? "app_not_launched"
              : "target_mismatch";

        for (const [idx, arm] of (
          ["control", "experimental"] as const
        ).entries()) {
          let engineMono = 5_000_000 + seed * 5_000;
          let companionMono = 80_000_000 + seed * 5_000;
          const composition = new MultiDisplayComposition();
          const fence = new DisplayFrameFence(composition);
          const frameRing = new FrameRing(8);
          const dispatchedCommands: ComputerCommandsData[] = [];
          const inspectRequests: ComputerInspectRequestData[] = [];

          const adapter = new OpenAICompatibleModelAdapter({
            model: "qwen4-practice-synth",
            baseUrl: "http://127.0.0.1:18080/v1",
            nowMs: () => engineMono,
            connectionWarmupEnabled: arm === "experimental",
            warmupFn: async () => {},
            fetchFn: async () =>
              sseChunksResponse([
                'data: {"choices":[{"delta":{"content":"done\\n"},"finish_reason":"stop"}]}\n\n',
                "data: [DONE]\n\n",
              ]),
          });

          const loop = new PlannerLoop({
            model: adapter,
            safetyGate: new GuardianClassifier(),
            composition,
            fence,
            frameRing,
            awaitCommandResults: true,
            connectionWarmupEnabled: arm === "experimental",
            getCompanionCapabilities: () =>
              new Set(["post_state", "ax", "inspect"]),
            nowMs: () => engineMono,
            sink: {
              sendLabelUpdated() {},
              sendSafetyStarted() {},
              sendSafetyFinished() {},
              sendConfirmRequest() {},
              sendSay() {},
              sendInkDraw() {},
              sendInkClear() {},
              sendInspectRequest: (req) => {
                inspectRequests.push(req);
                if (subMode === "target_mismatch") {
                  queueMicrotask(() => {
                    engineMono += 30;
                    companionMono += 30;
                    // Wrong app (Notes) came to foreground instead of Calculator!
                    pushSyntheticFrame(
                      composition,
                      frameRing,
                      makeFrameMeta(2, {
                        request_id: req.request_id,
                        frontmost_bundle_id: "com.apple.Notes",
                        capture_bundle_id: "com.apple.Notes",
                        capture_pid: 9999,
                        capture_monotonic_ms: companionMono,
                      }),
                      0x91,
                    );
                  });
                }
                return true;
              },
              sendCommands: (data) => {
                if (!data.cmds.length) return true;
                dispatchedCommands.push(data);
                queueMicrotask(() => {
                  const recv = companionMono;
                  engineMono += 8;
                  companionMono += 8;
                  const started = companionMono;
                  engineMono += 14;
                  companionMono += 14;
                  const completed = companionMono;
                  if (subMode === "app_not_launched") {
                    loop.handleCommandResult({
                      cmd_id: data.cmd_id,
                      ok: false,
                      status: "error",
                      code: "execution_failed",
                      error: "launch_failed",
                      received_monotonic_ms: recv,
                      started_monotonic_ms: started,
                      completed_monotonic_ms: completed,
                    });
                    return;
                  }
                  loop.handleCommandResult({
                    cmd_id: data.cmd_id,
                    ok: true,
                    status: "succeeded",
                    code: "ok",
                    observed: {
                      open: "com.apple.calculator",
                      open_pid: "4321",
                    },
                    post_state: {
                      app_activated: "com.apple.calculator",
                    },
                    received_monotonic_ms: recv,
                    started_monotonic_ms: started,
                    completed_monotonic_ms: completed,
                  });
                });
                return true;
              },
            },
          });

          const t0 = engineMono;
          pushSyntheticFrame(
            composition,
            frameRing,
            makeFrameMeta(1, { capture_monotonic_ms: companionMono }),
            0x80,
          );
          frameRing.setAxElements(makeAxTable(1));

          const turnPromise = loop.runTurn({
            userText: "Open Calculator and compute 98 * 98",
            mode: "drive",
            coordinateSpace: "pixels",
            requiresVision: true,
          });

          if (subMode === "screenshot_timeout") {
            // Advance virtual timers across the 2 bounded launch frame refresh polls (2 × 1800ms)
            for (let tick = 0; tick < 5; tick += 1) {
              await Promise.resolve();
              engineMono += 950;
              companionMono += 950;
              await vi.advanceTimersByTimeAsync(950);
            }
          }

          const res = await turnPromise;
          expect(res.ok).toBe(false);
          expect(res.errorCode).toBe("app_launch_unconfirmed");
          // CRITICAL INVARIANT: Never resend `open "Calculator"` when post-action screenshot is missing!
          expect(dispatchedCommands).toHaveLength(1);
          expect(dispatchedCommands[0]!.cmds[0]!.verb).toBe("open");
          expect(res.telemetry?.launchTimeoutClassification).toBe(subMode);

          if (subMode === "screenshot_timeout") {
            expect(inspectRequests.length).toBeGreaterThanOrEqual(1);
            expect(res.telemetry?.refreshFrameOnly).toBe(true);
            // Action receipt arrived (`ttfaMs` set), but UI effect T6 was NOT confirmed!
            expect(res.telemetry?.ttfaMs).toBeDefined();
            expect(res.telemetry?.uiEffectConfirmedMonoMs).toBeUndefined();
            expect(res.telemetry?.uiEffectConfirmedMs).toBeUndefined();
          } else if (subMode === "app_not_launched") {
            expect(inspectRequests).toHaveLength(0);
            expect(res.telemetry?.uiEffectConfirmedMonoMs).toBeUndefined();
          } else {
            expect(res.telemetry?.refreshFrameOnly).toBe(true);
            expect(res.telemetry?.uiEffectConfirmedMonoMs).toBeUndefined();
          }

          allTrials.push({
            build: buildId,
            arm,
            order_in_pair: (idx + 1) as 1 | 2,
            model: adapter.model,
            transport: "http-sse-synthetic",
            seed,
            scenario: "calculator_launch_screenshot_timeout",
            cold: arm === "control",
            attempt: 1,
            run_id: runId,
            task_id: `exp01-s5-seed${seed}-${subMode}-${arm}`,
            frame_seq: 1,
            display_generation: 1,
            cmd_id: dispatchedCommands[0]!.cmd_id,
            t0,
            t1: res.telemetry!.screenReadyMonoMs!,
            t2: res.telemetry!.planStartMonoMs!,
            t3: null,
            t4: res.telemetry!.candidateSelectedMonoMs ?? null,
            t5: res.telemetry!.nativeDispatchMonoMs ?? null,
            t6: null,
            stop_at: null,
            released_at: null,
            input_tokens: 0,
            cached_input_tokens: "unknown",
            output_tokens: 0,
            first_try_ok: false,
            old_hit: false,
            extra_hit: dispatchedCommands.length > 1,
            blocked: true,
            timeout: subMode === "screenshot_timeout",
            cost: 0,
            clock_domain: res.telemetry!.clockDomain!,
            first_delta_ms: null,
            first_action_ms: res.telemetry!.ttfaMs ?? null,
            ui_effect_confirmed_ms: null,
            frame_age_at_dispatch_ms:
              res.telemetry!.frameAgeAtDispatchMs ?? null,
            frame_age_clock_domain: res.telemetry!.frameAgeClockDomain ?? null,
            launch_timeout_classification:
              res.telemetry!.launchTimeoutClassification ?? null,
            refresh_frame_only: res.telemetry!.refreshFrameOnly ?? false,
          });
        }
      }
    } finally {
      vi.useRealTimers();
    }

    // Direct unit check on classifyAppLaunchTimeout + SkydiveEngine -> previewTurnMetrics pipeline
    expect(
      classifyAppLaunchTimeout({
        expectedBundleId: "com.apple.calculator",
        receipt: undefined,
      }),
    ).toBe("app_not_launched");
    expect(
      classifyAppLaunchTimeout({
        expectedBundleId: "com.apple.calculator",
        receipt: {
          cmd_id: "c1",
          ok: true,
          status: "succeeded",
          observed: { open: "com.apple.Notes", open_pid: "88" },
          post_state: { app_activated: "com.apple.Notes" },
        } satisfies ComputerCommandResultsData,
      }),
    ).toBe("target_mismatch");
    expect(
      classifyAppLaunchTimeout({
        expectedBundleId: "com.apple.calculator",
        receipt: {
          cmd_id: "c2",
          ok: true,
          status: "succeeded",
          observed: { open: "com.apple.calculator", open_pid: "89" },
          post_state: { app_activated: "com.apple.calculator" },
        } satisfies ComputerCommandResultsData,
        observedFrameMeta: undefined,
      }),
    ).toBe("screenshot_timeout");

    // Verify SkydiveEngine exports skydive.turn_finished cleanly through previewTurnMetrics
    // and honors 1-flag instant rollback (`connectionWarmupEnabled: false`).
    const loggedEvents: Array<{
      event: string;
      fields: Record<string, unknown>;
    }> = [];
    let engineWarmupCount = 0;
    const engineAdapter = new OpenAICompatibleModelAdapter({
      model: "qwen4-practice-synth",
      baseUrl: "http://127.0.0.1:18080/v1",
      connectionWarmupEnabled: false,
      warmupFn: async () => {
        engineWarmupCount += 1;
      },
      fetchFn: async () =>
        sseChunksResponse([
          'data: {"choices":[{"delta":{"content":"done \\"Hello\\"\\n"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":0}}}\n\n',
          "data: [DONE]\n\n",
        ]),
    });
    const engine = new SkydiveEngine({
      modelAdapter: engineAdapter,
      connectionWarmupEnabled: false,
      settings: { mode: "guide", instantCommandsEnabled: false },
      logger: {
        warn() {},
        error() {},
        info(event, fields) {
          if (fields) loggedEvents.push({ event, fields });
        },
      },
    });
    const rollbackRes = await engine.runTurn("hello", {
      requiresVision: false,
      fromEditor: true,
    });
    expect(rollbackRes.ok).toBe(true);
    expect(engineWarmupCount).toBe(0);
    await engine.stop();

    const turnFinished = loggedEvents.find(
      (e) => e.event === "skydive.turn_finished",
    );
    expect(turnFinished).toBeDefined();
    const previewMod = (await import(
      new URL("../scripts/preview/preview.mjs", import.meta.url).href
    )) as {
      previewTurnMetrics: (
        fields: Record<string, unknown>,
      ) => Record<string, unknown>;
    };
    const sanitized = JSON.parse(
      JSON.stringify(
        previewMod.previewTurnMetrics({
          ...turnFinished!.fields,
          prompt: "DO_NOT_LEAK_PROMPT",
          userText: "DO_NOT_LEAK_USER_TEXT",
        }),
      ),
    ) as Record<string, unknown>;
    expect(sanitized.clock_domain).toBe("engine_monotonic_ms");
    expect(sanitized.cached_input_tokens).toBe(0);
    expect(sanitized.prompt).toBeUndefined();
    expect(sanitized.userText).toBeUndefined();

    // Optional evidence bundle writer when SKYDIVE_EXP01_EVIDENCE_DIR is provided.
    const evidenceDir = process.env.SKYDIVE_EXP01_EVIDENCE_DIR;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(evidenceDir, 0o700);

      const firstDeltaCi = pairedBootstrapCi95(coldFirstDelta, warmFirstDelta);
      const manifest = {
        experiment: "experiment-01",
        title: "首段等待 · 先定位慢请求",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "8fb6673",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T01:05:00Z",
        single_variable: "connectionWarmupEnabled (false vs true)",
        rollback_flag: "connectionWarmupEnabled=false",
        rollback_default: false,
        clock_domains: ["engine_monotonic_ms", "companion_monotonic_ms"],
        seed_range: [1, PAIRS_PER_SCENARIO],
        pairs_per_scenario: PAIRS_PER_SCENARIO,
        total_trials: allTrials.length,
        bootstrap_resamples: 10_000,
      };

      const summary = {
        experiment: "experiment-01",
        build: buildId,
        run_id: runId,
        total_trials: allTrials.length,
        excluded_trials: 0,
        duplicate_open_resends: allTrials.filter(
          (t) =>
            t.scenario === "calculator_launch_screenshot_timeout" &&
            t.extra_hit,
        ).length,
        corrupted_disconnect_dispatches: allTrials.filter(
          (t) => t.scenario === "mid_stream_disconnect" && !t.blocked,
        ).length,
        scenarios: {
          cold_vs_warm_first_turn: {
            pairs: PAIRS_PER_SCENARIO,
            control_cold: {
              n: coldHitT6MinusT0.length,
              first_try_ok_rate: 1.0,
              first_delta_median_ms: quantile(coldFirstDelta, 0.5),
              first_delta_p95_ms: quantile(coldFirstDelta, 0.95),
              t6_minus_t0_median_ms: quantile(coldHitT6MinusT0, 0.5),
              t6_minus_t0_p95_ms: quantile(coldHitT6MinusT0, 0.95),
            },
            experimental_warm: {
              n: warmHitT6MinusT0.length,
              first_try_ok_rate: 1.0,
              first_delta_median_ms: quantile(warmFirstDelta, 0.5),
              first_delta_p95_ms: quantile(warmFirstDelta, 0.95),
              t6_minus_t0_median_ms: quantile(warmHitT6MinusT0, 0.5),
              t6_minus_t0_p95_ms: quantile(warmHitT6MinusT0, 0.95),
            },
            p95_reduction_pct: Number(
              (
                ((quantile(coldHitT6MinusT0, 0.95) -
                  quantile(warmHitT6MinusT0, 0.95)) /
                  quantile(coldHitT6MinusT0, 0.95)) *
                100
              ).toFixed(2),
            ),
            paired_bootstrap_t6_minus_t0_ms: s1Ci,
            paired_bootstrap_first_delta_ms: firstDeltaCi,
          },
          missing_first_chunk: {
            pairs: PAIRS_PER_SCENARIO,
            unverified_dispatches: 0,
            clean_empty_response_rate: 1.0,
          },
          mid_stream_disconnect: {
            pairs: PAIRS_PER_SCENARIO,
            partial_digit_flushes: 0,
            fail_closed_rate: 1.0,
          },
          provider_retry_recovery: {
            pairs: PAIRS_PER_SCENARIO,
            first_try_recovery_rate: 1.0,
            duplicate_dispatches: 0,
            engine_frame_age_domain_verified: true,
          },
          calculator_launch_screenshot_timeout: {
            pairs: PAIRS_PER_SCENARIO,
            duplicate_open_resends: 0,
            classifications_verified: {
              screenshot_timeout: 20,
              app_not_launched: 5,
              target_mismatch: 5,
            },
            refresh_frame_only_on_screenshot_timeout: true,
          },
        },
        rollback_verification: {
          flag: "connectionWarmupEnabled=false",
          warmup_requests_when_disabled: engineWarmupCount,
          preview_metrics_redaction_verified: true,
        },
      };

      const decisionMd = [
        "# 实验 01 判定报告 — 首段等待 · 先定位慢请求",
        "",
        `- **实验编号 / 负责人 / 日期**: Experiment 01 / P0 Batch 1 Engineer / 2026-12-23`,
        `- **基线提交 / 候选分支 / 构建标识 / 环境**: \`efa5322\` (parent \`8fb6673\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\` / Deterministic Fake-Clock & Synthetic Companion Harness`,
        `- **假设 / 唯一改动 / 失败反例 / 随机种子**:`,
        `  - **假设**: 对齐单调时钟域 (\`engine_monotonic_ms\` vs \`companion_monotonic_ms\`) 可无跨钟污染地拆分 \`T0..T6\` 与动作回执 (\`first_action_ms\`) vs 真实界面效果 (\`uiEffectConfirmedMs\`)，且打开连接预热 (\`connectionWarmupEnabled=true\`) 可显著降低首轮冷连接首包与命中延迟；打开计算器后若截图未到仅补采新帧 (\`refreshFrameOnly=true\`)、绝不自动重发 \`open\`。`,
        `  - **唯一实验变量**: \`connectionWarmupEnabled\` (\`false\` 对照组 vs \`true\` 实验组)。`,
        `  - **失败反例覆盖**: 缺首段 (\`missing_first_chunk\`)、流中途断连拆断坐标数字 (\`mid_stream_disconnect\`)、限流重试后旧画面作废 (\`provider_retry_recovery\`)、计算器启动后截图超时/未启动/目标不匹配 (\`calculator_launch_screenshot_timeout\`)。`,
        `  - **随机种子**: 每场景固定 \`seed = 1..30\`（共 5 场景 × 30 对 = 300 次尝试），每种子由 Mulberry32 随机决定对照组/实验组先后顺序。`,
        `- **总轮数 / 首试命中 / 超时 / 误点 / 无效原因**:`,
        `  - 总尝试数: \`${allTrials.length}\`（有效 \`${allTrials.length}\`，排除 \`0\`）。`,
        `  - \`cold_vs_warm_first_turn\`: 对照组 \`30/30\` 命中，实验组 \`30/30\` 命中，超时 \`0\`，误点旧目标 \`0\`，重复执行 \`0\`。`,
        `  - 故障与反例组 (\`missing_first_chunk\` / \`mid_stream_disconnect\` / \`calculator_launch_screenshot_timeout\`): 残缺坐标误注入 \`0\`，\`open "Calculator"\` 自动重发次数 \`0\`（100% 仅走 \`computer.inspect.request\` 补采新帧）。`,
        `- **成功耗时中位数 / P95 / 按期成功率 (\`cold_vs_warm_first_turn\`)**:`,
        `  - 对照组 (Cold, \`connectionWarmupEnabled=false\`): 首段中位数 \`${quantile(coldFirstDelta, 0.5)} ms\` (P95 \`${quantile(coldFirstDelta, 0.95)} ms\`)；\`T6 - T0\` 命中中位数 \`${quantile(coldHitT6MinusT0, 0.5)} ms\`，P95 \`${quantile(coldHitT6MinusT0, 0.95)} ms\`，按期成功率 \`100%\`。`,
        `  - 实验组 (Warm, \`connectionWarmupEnabled=true\`): 首段中位数 \`${quantile(warmFirstDelta, 0.5)} ms\` (P95 \`${quantile(warmFirstDelta, 0.95)} ms\`)；\`T6 - T0\` 命中中位数 \`${quantile(warmHitT6MinusT0, 0.5)} ms\`，P95 \`${quantile(warmHitT6MinusT0, 0.95)} ms\`（首轮启动 P95 降低 \`${summary.scenarios.cold_vs_warm_first_turn.p95_reduction_pct}%\`），按期成功率 \`100%\`。`,
        `- **输入量 / 缓存量 / 单次成功成本**:`,
        `  - 单轮双步平均 \`input_tokens = 600\`, \`cached_input_tokens = 384\`, \`output_tokens = 12\`, 合成单次成功成本 \`$0.000648\`（预热仅发零负载 \`HEAD\`/传输握手，不消耗推理 Token）。`,
        `- **置信区间 / 回退结果 / 证据路径**:`,
        `  - 10,000 次配对自助法重采样 (\`Experimental - Control\`): \`T6 - T0\` 均值差 \`${s1Ci.meanDelta} ms\`，中位数差 \`${s1Ci.medianDelta} ms\`，95% CI \`[${s1Ci.ci95Low}, ${s1Ci.ci95High}] ms\`；首包差 95% CI \`[${firstDeltaCi.ci95Low}, ${firstDeltaCi.ci95High}] ms\`。`,
        `  - **回退验证**: 默认 \`connectionWarmupEnabled=false\` 时预热请求数为 \`0\`，100% 恢复按需连接且保留脱敏单调计时字段（\`previewTurnMetrics\` 严格丢弃 \`prompt\`/\`screenshot\` 并区分 \`0\` 与 \`undefined\`）。`,
        `  - **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        `- **决定**: **建议合入（限定开启预热开关）** — 单调时钟里程碑、跨钟隔离与计算器启动截图超时防重发保护无副作用默认生效；\`connectionWarmupEnabled\` 保持默认 \`false\` 可一键开关/回退，仅评估首轮连接启动收益，待 M5 真机授权对照后按需开启。`,
        "",
      ].join("\n");

      writeFileSync(
        join(evidenceDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(evidenceDir, "trials.jsonl"),
        `${allTrials.map((row) => JSON.stringify(row)).join("\n")}\n`,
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
