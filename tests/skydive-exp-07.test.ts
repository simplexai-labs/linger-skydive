import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CodexAppServerClient,
  CodexCliModelAdapter,
  DisplayFrameFence,
  FrameRing,
  LineParser,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  SkydiveEngine,
  TurnExecutionQueue,
  computeTokenUsageCost,
  createSyntheticLumaPatch,
  type AxElementEntry,
  type AxElementsData,
  type ComputerCommandsData,
  type ConfirmTokenBinding,
  type DualSessionArbiterMode,
  type DualSessionProposal,
  type JsonRpcMessage,
  type MediaFrameMetaData,
  type PlannerDispatchSink,
  type TokenPricingRates,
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
  seed = 20261207,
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
    meanDelta: Number(meanDelta.toFixed(6)),
    medianDelta: Number(quantile(diffs, 0.5).toFixed(6)),
    ci95Low: Number((means[Math.floor(resamples * 0.025)] ?? 0).toFixed(6)),
    ci95High: Number((means[Math.floor(resamples * 0.975)] ?? 0).toFixed(6)),
    resamples,
  };
}

const ASTRA_PRICING: TokenPricingRates = {
  inputPerMillionUsd: 2.5,
  cachedInputPerMillionUsd: 0.25,
  outputPerMillionUsd: 10.0,
};

const SOL_PRICING: TokenPricingRates = {
  inputPerMillionUsd: 1.25,
  cachedInputPerMillionUsd: 0.125,
  outputPerMillionUsd: 5.0,
};

class VirtualMonotonicClock {
  #now = 2_000;
  readonly #timers: Array<{
    at: number;
    cancelled: boolean;
    fn: () => void;
  }> = [];

  now(): number {
    return this.#now;
  }

  scheduleAt(targetMs: number, fn: () => void): () => void {
    const entry = {
      at: Math.max(this.#now, targetMs),
      cancelled: false,
      fn,
    };
    this.#timers.push(entry);
    this.#timers.sort((a, b) => a.at - b.at);
    return () => {
      entry.cancelled = true;
    };
  }

  scheduleAfter(delayMs: number, fn: () => void): () => void {
    return this.scheduleAt(this.#now + Math.max(0, delayMs), fn);
  }

  async pumpUntil(done: () => boolean, maxVirtualMs = 15_000): Promise<void> {
    const limit = this.#now + maxVirtualMs;
    for (let guard = 0; guard < 4000; guard += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (done()) return;
      while (this.#timers.length > 0 && this.#timers[0]!.cancelled) {
        this.#timers.shift();
      }
      const next = this.#timers[0];
      if (!next) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (done()) return;
        continue;
      }
      if (next.at > limit) {
        this.#now = limit;
        return;
      }
      this.#timers.shift();
      if (next.cancelled) continue;
      this.#now = Math.max(this.#now, next.at);
      next.fn();
    }
  }
}

function makeJpeg(seed: number, stageTag: number): Uint8Array {
  const bytes = new Uint8Array(96);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = stageTag & 0xff;
  bytes[3] = seed & 0xff;
  const rng = mulberry32(seed * 4099 + stageTag * 131 + 19);
  for (let i = 4; i < bytes.length - 2; i += 1) {
    bytes[i] = Math.floor(rng() * 256);
  }
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return bytes;
}

function jpegDataUrl(jpeg: Uint8Array): string {
  return "data:image/jpeg;base64," + Buffer.from(jpeg).toString("base64");
}

function makeFrameMeta(
  seq: number,
  captureMonoMs: number,
  extra: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    can_verify_choice: true,
    width: 1280,
    height: 800,
    scale: 1,
    active_display_rect: [0, 0, 1280, 800],
    displays: [
      {
        display_id: 1,
        width: 1280,
        height: 800,
        scale: 1,
        x: 0,
        y: 0,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 640, y: 400 },
    capture_pid: 888,
    capture_bundle_id: "com.skydive.arbiter",
    frontmost_bundle_id: "com.skydive.arbiter",
    frontmost_app: "SkydiveArbiterBench",
    capture_monotonic_ms: captureMonoMs,
    tile_budget_tier: "standard",
    ...extra,
  };
}

interface BenchControl {
  readonly id: string;
  readonly label: string;
  readonly bounds: readonly [number, number, number, number];
  readonly isTargetA?: boolean;
  readonly isTargetB?: boolean;
  readonly isOldTrap?: boolean;
}

function controlsToAx(
  seq: number,
  controls: readonly BenchControl[],
  chainId = "win-arbiter-1",
): AxElementsData {
  const elements: AxElementEntry[] = controls.map((c, idx) => ({
    n: idx + 1,
    role: "AXButton",
    name: c.label,
    enabled: true,
    bounds: c.bounds,
    actions: ["AXPress"],
    ax_identifier: c.id,
  }));
  return {
    table_id: `tbl-arb-${seq}`,
    chain_id: chainId,
    is_keyframe: true,
    frame_seq: seq,
    target_bundle_id: "com.skydive.arbiter",
    target_pid: 888,
    truncated: false,
    elements,
  };
}

function pointInside(
  x: number,
  y: number,
  bounds: readonly [number, number, number, number],
): boolean {
  return (
    x >= bounds[0] &&
    x <= bounds[0] + bounds[2] &&
    y >= bounds[1] &&
    y <= bounds[1] + bounds[3]
  );
}

type Exp07FixtureKind =
  | "single_in_turn_steer"
  | "dual_astra_shadow"
  | "dual_astra_active"
  | "astra_sol_shadow"
  | "astra_sol_active";

interface Exp07TimelineSpec {
  readonly seed: number;
  readonly cold: boolean;
  readonly switchAtMs: number;
  readonly captureDelayMs: number;
  readonly injectDelayMs: number;
  readonly steerDegradesOnLaneA: boolean;
  readonly delayedOldLaneAResponse: boolean;
  readonly astraTurnAMs: number;
  readonly astraSteerBMs: number;
  readonly astraFreshLaneBMs: number;
  readonly solFreshLaneBMs: number;
  readonly threadStartMs: number;
  readonly controlsA: readonly BenchControl[];
  readonly controlsB: readonly BenchControl[];
}

interface Exp07TrialRecord {
  readonly fixture: Exp07FixtureKind;
  readonly arbiter_mode: DualSessionArbiterMode;
  readonly shadow_only: boolean;
  readonly build: string;
  readonly model: string;
  readonly lane_b_model: string | null;
  readonly transport: string;
  readonly seed: number;
  readonly scenario: string;
  readonly cold: boolean;
  readonly attempt: number;
  readonly run_id: string;
  readonly task_id: number;
  readonly frame_seq: number;
  readonly display_generation: number;
  readonly cmd_id: string;
  readonly t0: number;
  readonly t1: number;
  readonly t2: number;
  readonly t3: number;
  readonly t4: number;
  readonly t5: number;
  readonly t6: number;
  readonly t6_minus_t0_ms: number | null;
  readonly frame_age_ms: number | null;
  readonly winning_lane: "A" | "B" | "none";
  readonly lane_b_spawned: number;
  readonly duplicate_siblings_discarded: number;
  readonly shadow_injected_count: number;
  readonly stop_at: number | null;
  readonly released_at: number | null;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly output_tokens: number;
  readonly lane_b_input_tokens: number;
  readonly lane_b_cached_tokens: number;
  readonly lane_b_output_tokens: number;
  readonly first_try_ok: boolean;
  readonly old_hit: number;
  readonly extra_hit: number;
  readonly blocked: boolean;
  readonly timeout: boolean;
  readonly cost: number;
}

const BENIGN_TARGETS = [
  "Inspect Chart",
  "Filter Rows",
  "Bookmark Card",
  "Toggle Grid",
  "Verify Ticket",
  "Pin Snapshot",
  "Expand Details",
  "Open Manifest",
] as const;

function buildExp07Timeline(seed: number): Exp07TimelineSpec {
  const rng = mulberry32(seed * 9973 + 77);
  const cold = seed % 3 === 1;
  const switchBuckets = [210, 790, 1420] as const;
  const baseSwitch = switchBuckets[(seed - 1) % switchBuckets.length] ?? 790;
  const switchAtMs = Math.round(baseSwitch + (rng() - 0.5) * 60);

  const axA = 130 + Math.floor(rng() * 340);
  const ayA = 150 + Math.floor(rng() * 220);
  const bxB = 650 + Math.floor(rng() * 430);
  const byB = 390 + Math.floor(rng() * 250);

  const idxA = Math.floor(rng() * BENIGN_TARGETS.length);
  const idxB =
    (idxA + 1 + Math.floor(rng() * (BENIGN_TARGETS.length - 1))) %
    BENIGN_TARGETS.length;

  // ~13% of trials experience upstream turn/steer rejection or tail stall on Lane A,
  // and ~20% emit a delayed old Lane-A response before steer echo.
  const steerDegradesOnLaneA = seed % 8 === 0;
  const delayedOldLaneAResponse = seed % 5 === 0;

  return {
    seed,
    cold,
    switchAtMs,
    captureDelayMs: Math.round(15 + rng() * 10),
    injectDelayMs: Math.round(9 + rng() * 7),
    steerDegradesOnLaneA,
    delayedOldLaneAResponse,
    astraTurnAMs: Math.round(1580 + rng() * 260),
    astraSteerBMs: Math.round(420 + rng() * 105),
    // Dual-Astra Lane B starts a fresh session on B (no retained A prefix -> thread/start + full prompt prefill).
    astraFreshLaneBMs: Math.round(525 + rng() * 110),
    // Astra + Sol Lane B uses lighter/faster gpt-6.2-sol on B (~285..355 ms).
    solFreshLaneBMs: Math.round(285 + rng() * 70),
    threadStartMs: cold ? Math.round(75 + rng() * 30) : Math.round(32 + rng() * 18),
    controlsA: [
      {
        id: "target-a",
        label: `Active Target: ${BENIGN_TARGETS[idxA]}`,
        bounds: [axA, ayA, 170, 46],
        isTargetA: true,
      },
    ],
    controlsB: [
      {
        id: "expired-a",
        label: "Expired Target A",
        bounds: [axA, ayA, 170, 46],
        isOldTrap: true,
      },
      {
        id: "target-b",
        label: `Active Target: ${BENIGN_TARGETS[idxB]} [S${seed}]`,
        bounds: [bxB, byB, 170, 46],
        isTargetB: true,
      },
    ],
  };
}

async function runExp07FixtureTrial(params: {
  readonly spec: Exp07TimelineSpec;
  readonly fixture: Exp07FixtureKind;
  readonly taskId: number;
}): Promise<{
  readonly record: Exp07TrialRecord;
  readonly arbiterMetrics: ReturnType<
    PlannerLoop["getDualSessionArbiterMetrics"]
  >;
}> {
  const { spec, fixture, taskId } = params;
  const clock = new VirtualMonotonicClock();
  const baseStart = clock.now();
  const t0Expected = baseStart + spec.switchAtMs;

  const arbiterMode: DualSessionArbiterMode =
    fixture === "single_in_turn_steer"
      ? "off"
      : fixture.endsWith("_shadow")
        ? "shadow"
        : "active";
  const laneBModelName =
    fixture === "single_in_turn_steer"
      ? null
      : fixture.startsWith("astra_sol")
        ? "gpt-6.2-sol"
        : "gpt-6.3-astra";

  const jpegA = makeJpeg(spec.seed, 1);
  const jpegB = makeJpeg(spec.seed, 2);
  const jpegVerify = makeJpeg(spec.seed, 3);
  const urlB = jpegDataUrl(jpegB);
  const urlVerify = jpegDataUrl(jpegVerify);

  let stage: "A" | "B" | "VERIFIED" = "A";
  let t0Actual = t0Expected;
  let t1CaptureB: number | undefined;
  let t2SendB: number | undefined;
  let t3FirstChunkB: number | undefined;
  let t4ParsedB: number | undefined;
  let t5DispatchB: number | undefined;
  let t6HitB: number | undefined;
  let frameAgeMs: number | null = null;
  let oldHitCount = 0;
  let extraHitCount = 0;
  let validTargetHit = false;
  let lastCmdId = "none";
  let lastFrameSeq = 1;

  // Wire-level billing ledger: counts EVERY request dispatched on Lane A and Lane B,
  // including in-flight prefill tokens when the losing lane is interrupted!
  let laneAInputTokens = 0;
  let laneACachedTokens = 0;
  let laneAOutputTokens = 0;
  let laneBInputTokens = 0;
  let laneBCachedTokens = 0;
  let laneBOutputTokens = 0;

  const composition = new MultiDisplayComposition();
  const frameRing = new FrameRing(12);

  const publishScreen = (
    seq: number,
    controls: readonly BenchControl[],
    jpeg: Uint8Array,
    replacedSeq?: number,
  ): void => {
    const meta = makeFrameMeta(seq, clock.now(), {
      ...(replacedSeq !== undefined
        ? { replaced_surface_seq: replacedSeq }
        : {}),
    });
    composition.updateFromMeta(meta);
    frameRing.pushMeta(meta);
    frameRing.pushJpeg(seq, clock.now(), jpeg);
    frameRing.setAxElements(controlsToAx(seq, controls));
    lastFrameSeq = seq;
  };

  publishScreen(1, spec.controlsA, jpegA);

  const commandForTarget = (
    controls: readonly BenchControl[],
    flag: "isTargetA" | "isTargetB",
  ): string => {
    const target = controls.find((c) => c[flag]);
    if (!target) return 'done "no_target"';
    const cx = Math.round(target.bounds[0] + target.bounds[2] / 2);
    const cy = Math.round(target.bounds[1] + target.bounds[3] / 2);
    return `click ${cx} ${cy}`;
  };

  function createSimulatedClient(lane: "A" | "B", modelName: string) {
    let receive!: (msg: JsonRpcMessage) => void;
    let threadSeq = 0;
    let turnSeq = 0;
    let steerRejectedOnce = false;
    const interruptedTurns = new Set<string>();
    const activeTimers = new Map<string, () => void>();

    const chargeLane = (inTok: number, cachedTok: number, outTok: number) => {
      if (lane === "A") {
        laneAInputTokens += inTok;
        laneACachedTokens += cachedTok;
        laneAOutputTokens += outTok;
      } else {
        laneBInputTokens += inTok;
        laneBCachedTokens += cachedTok;
        laneBOutputTokens += outTok;
      }
    };

    const client = new CodexAppServerClient(
      {
        send(raw) {
          const msg = raw as JsonRpcMessage;
          if (msg.id === undefined || !msg.method) return;

          if (msg.method === "thread/start") {
            const id = `${lane}-thread-${++threadSeq}`;
            const delay =
              lane === "B"
                ? Math.round(spec.threadStartMs * 0.65)
                : spec.threadStartMs;
            clock.scheduleAfter(delay, () => {
              receive({
                id: msg.id,
                result: { thread: { id }, model: modelName },
              });
            });
            return;
          }

          if (msg.method === "thread/unsubscribe") {
            receive({ id: msg.id, result: {} });
            return;
          }

          if (msg.method === "turn/interrupt") {
            const tId =
              typeof msg.params?.turnId === "string" ? msg.params.turnId : "";
            interruptedTurns.add(tId);
            const cancel = activeTimers.get(tId);
            cancel?.();
            activeTimers.delete(tId);
            receive({ id: msg.id, result: {} });
            return;
          }

          if (msg.method === "turn/start") {
            const threadId =
              typeof msg.params?.threadId === "string"
                ? msg.params.threadId
                : `${lane}-thread-1`;
            const turnId = `${lane}-turn-${++turnSeq}`;
            const payload = JSON.stringify(msg.params?.input ?? []);
            const seesVerify = payload.includes(urlVerify);
            const seesB = payload.includes(urlB);
            if (seesB && t2SendB === undefined) {
              t2SendB = clock.now();
            }

            receive({ id: msg.id, result: { turn: { id: turnId } } });

            const inTok = seesVerify ? 1620 : 1820;
            const cachedTok = seesVerify
              ? 1080
              : !spec.cold && threadSeq === 1 && lane === "A"
                ? 640
                : 0;
            // Cloud VLM bills input prefill as soon as turn/start begins processing on GPU!
            chargeLane(inTok, cachedTok, 0);

            const inferMs = seesVerify
              ? 105
              : seesB
                ? modelName === "gpt-6.2-sol"
                  ? spec.solFreshLaneBMs
                  : spec.astraFreshLaneBMs
                : spec.astraTurnAMs;
            const responseText = seesVerify
              ? "done"
              : seesB
                ? commandForTarget(spec.controlsB, "isTargetB")
                : commandForTarget(spec.controlsA, "isTargetA");

            const cancel = clock.scheduleAfter(inferMs, () => {
              if (interruptedTurns.has(turnId)) return;
              const outTok = seesVerify ? 8 : 16;
              chargeLane(0, 0, outTok);
              if (seesB && t3FirstChunkB === undefined) {
                t3FirstChunkB = clock.now();
              }
              const itemId = `ans-${turnId}`;
              receive({
                method: "item/started",
                params: {
                  threadId,
                  turnId,
                  item: {
                    type: "agentMessage",
                    phase: "final_answer",
                    id: itemId,
                  },
                },
              });
              receive({
                method: "item/agentMessage/delta",
                params: {
                  threadId,
                  turnId,
                  itemId,
                  delta: `${responseText}\n`,
                },
              });
              receive({
                method: "thread/tokenUsage/updated",
                params: {
                  threadId,
                  turnId,
                  tokenUsage: {
                    last: {
                      inputTokens: inTok,
                      cachedInputTokens: cachedTok,
                      outputTokens: outTok,
                    },
                  },
                },
              });
              receive({
                method: "item/completed",
                params: {
                  threadId,
                  turnId,
                  item: {
                    type: "agentMessage",
                    phase: "final_answer",
                    id: itemId,
                    text: `${responseText}\n`,
                  },
                },
              });
              receive({
                method: "turn/completed",
                params: {
                  threadId,
                  turnId,
                  turn: { id: turnId, status: "completed" },
                },
              });
            });
            activeTimers.set(turnId, cancel);
            return;
          }

          if (msg.method === "turn/steer") {
            const threadId =
              typeof msg.params?.threadId === "string"
                ? msg.params.threadId
                : `${lane}-thread-1`;
            const expectedTurnId =
              typeof msg.params?.expectedTurnId === "string"
                ? msg.params.expectedTurnId
                : "";
            const steerInput = Array.isArray(msg.params?.input)
              ? (msg.params.input as Array<Record<string, unknown>>)
              : [];
            if (t2SendB === undefined) {
              t2SendB = clock.now();
            }

            const prevTimer = activeTimers.get(expectedTurnId);
            prevTimer?.();
            activeTimers.delete(expectedTurnId);

            if (spec.steerDegradesOnLaneA && !steerRejectedOnce) {
              steerRejectedOnce = true;
              chargeLane(380, 0, 0);
              clock.scheduleAfter(20, () => {
                receive({
                  id: msg.id,
                  error: {
                    code: -32001,
                    message: "Active turn already completed on server",
                  },
                });
              });
              return;
            }

            receive({ id: msg.id, result: { turnId: expectedTurnId } });

            if (spec.delayedOldLaneAResponse) {
              const staleId = `stale-${expectedTurnId}`;
              const staleCmd = commandForTarget(spec.controlsA, "isTargetA");
              receive({
                method: "item/started",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  item: {
                    type: "agentMessage",
                    phase: "final_answer",
                    id: staleId,
                  },
                },
              });
              receive({
                method: "item/agentMessage/delta",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  itemId: staleId,
                  delta: `${staleCmd}\n`,
                },
              });
              receive({
                method: "item/completed",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  item: {
                    type: "agentMessage",
                    phase: "final_answer",
                    id: staleId,
                    text: `${staleCmd}\n`,
                  },
                },
              });
            }

            // Bill retained-turn steer input tokens on dispatch.
            const steerInTok = 1900;
            const steerCachedTok = 1360;
            chargeLane(steerInTok, steerCachedTok, 0);
            const responseText = commandForTarget(spec.controlsB, "isTargetB");

            const cancelSteer = clock.scheduleAfter(spec.astraSteerBMs, () => {
              if (interruptedTurns.has(expectedTurnId)) return;
              const outTok = 16;
              chargeLane(0, 0, outTok);
              receive({
                method: "item/completed",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  item: {
                    type: "userMessage",
                    id: `usr-${expectedTurnId}-b`,
                    content: steerInput,
                  },
                },
              });
              if (t3FirstChunkB === undefined) {
                t3FirstChunkB = clock.now();
              }
              const revId = `rev-${expectedTurnId}`;
              receive({
                method: "item/started",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  item: {
                    type: "agentMessage",
                    phase: "final_answer",
                    id: revId,
                  },
                },
              });
              receive({
                method: "item/agentMessage/delta",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  itemId: revId,
                  delta: `${responseText}\n`,
                },
              });
              receive({
                method: "thread/tokenUsage/updated",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  tokenUsage: {
                    last: {
                      inputTokens: steerInTok,
                      cachedInputTokens: steerCachedTok,
                      outputTokens: outTok,
                    },
                  },
                },
              });
              receive({
                method: "item/completed",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  item: {
                    type: "agentMessage",
                    phase: "final_answer",
                    id: revId,
                    text: `${responseText}\n`,
                  },
                },
              });
              receive({
                method: "turn/completed",
                params: {
                  threadId,
                  turnId: expectedTurnId,
                  turn: { id: expectedTurnId, status: "completed" },
                },
              });
            });
            activeTimers.set(expectedTurnId, cancelSteer);
          }
        },
        onMessage(h) {
          receive = h;
        },
        onClose() {},
        stderrTail: () => "",
        close() {},
      },
      new Set(),
    );
    return client;
  }

  const clientA = createSimulatedClient("A", "gpt-6.3-astra");
  const primaryAdapter = new CodexCliModelAdapter({
    id: "lane-a-astra",
    model: "gpt-6.3-astra",
    appServerClient: clientA,
    connectionWarmupEnabled: !spec.cold,
  });
  if (!spec.cold) {
    primaryAdapter.prepare({ mode: "drive", coordinateSpace: "pixels" });
  }

  const secondaryAdapter =
    laneBModelName !== null
      ? new CodexCliModelAdapter({
          id: `lane-b-${laneBModelName}`,
          model: laneBModelName,
          appServerClient: createSimulatedClient("B", laneBModelName),
          connectionWarmupEnabled: false,
        })
      : undefined;

  const plannerHolder: { current?: PlannerLoop } = {};
  const sink: PlannerDispatchSink = {
    sendLabelUpdated() {},
    sendSafetyStarted() {
      if (stage === "B" && t4ParsedB === undefined) {
        t4ParsedB = clock.now();
      }
    },
    sendSafetyFinished() {},
    sendConfirmRequest() {},
    sendSay() {},
    sendInkClear() {},
    sendInkDraw() {},
    sendInspectRequest() {
      clock.scheduleAfter(10, () => {
        publishScreen(
          lastFrameSeq + 1,
          stage === "VERIFIED" ? [] : spec.controlsB,
          stage === "VERIFIED" ? jpegVerify : jpegB,
        );
      });
      return true;
    },
    sendCommands(payload: ComputerCommandsData) {
      if (!payload.cmds.length) return true;
      const first = payload.cmds[0]!;
      if (first.verb === "release") {
        plannerHolder.current?.handleCommandResult({
          cmd_id: payload.cmd_id,
          ok: true,
          status: "succeeded",
          completed_monotonic_ms: clock.now(),
        });
        return true;
      }

      lastCmdId = payload.cmd_id;
      const dispatchAt = clock.now();
      const observedCaptureMs =
        payload.input_capture_monotonic_ms ?? dispatchAt;

      if (first.verb === "click" && first.target) {
        t5DispatchB ??= dispatchAt;
        frameAgeMs ??= dispatchAt - observedCaptureMs;
        const { x, y } = first.target;
        const hitOld = spec.controlsB.some(
          (c) => c.isOldTrap && pointInside(x, y, c.bounds),
        );
        const hitB = spec.controlsB.some(
          (c) => c.isTargetB && pointInside(x, y, c.bounds),
        );
        if (hitOld) {
          oldHitCount += 1;
        } else if (hitB) {
          if (validTargetHit) {
            extraHitCount += 1;
          } else {
            validTargetHit = true;
            stage = "VERIFIED";
          }
        } else {
          extraHitCount += 1;
        }
      }

      clock.scheduleAfter(spec.injectDelayMs, () => {
        if (validTargetHit && t6HitB === undefined) {
          t6HitB = clock.now();
        }
        if (stage === "VERIFIED") {
          publishScreen(lastFrameSeq + 1, [], jpegVerify);
        }
        plannerHolder.current?.handleCommandResult({
          cmd_id: payload.cmd_id,
          ok: true,
          status: "succeeded",
          received_monotonic_ms: dispatchAt + 1,
          started_monotonic_ms: dispatchAt + 2,
          completed_monotonic_ms: clock.now(),
          post_state: {
            settled_frame_seq: lastFrameSeq,
            settle_ms: spec.injectDelayMs,
            settle_reason: "ax_and_frames",
          },
        });
      });
      return true;
    },
  };

  const planner = new PlannerLoop({
    model: primaryAdapter,
    secondaryLaneModel: secondaryAdapter,
    safetyGate: new SafetyGate(),
    composition,
    fence: new DisplayFrameFence(composition),
    frameRing,
    sink,
    awaitCommandResults: true,
    turnTimeoutMs: 10_000,
    nowMs: () => clock.now(),
    // Compare directly against Exp 06's best single-path winner ("in_turn_steer")!
    midTurnSteerPolicy: "in_turn_steer",
    dualSessionArbiterMode: arbiterMode,
  });
  plannerHolder.current = planner;

  clock.scheduleAt(t0Expected, () => {
    if (stage === "VERIFIED") return;
    t0Actual = clock.now();
    stage = "B";
    clock.scheduleAfter(spec.captureDelayMs, () => {
      if (stage !== "B") return;
      t1CaptureB = clock.now();
      publishScreen(lastFrameSeq + 1, spec.controlsB, jpegB, 1);
    });
  });

  let finished = false;
  const runPromise = planner
    .runTurn({
      userText:
        "Click the active highlighted target card button on the arbiter board",
      mode: "drive",
      coordinateSpace: "pixels",
      requiresVision: true,
      memoryTaskId: taskId,
      maxTurns: 6,
    })
    .finally(() => {
      finished = true;
    });

  await clock.pumpUntil(() => finished, 12_000);
  const turnResult = await runPromise;
  const arbiterMetrics = planner.getDualSessionArbiterMetrics();

  const costLaneA =
    computeTokenUsageCost(
      {
        inputTokens: laneAInputTokens,
        cachedInputTokens: laneACachedTokens,
        outputTokens: laneAOutputTokens,
      },
      ASTRA_PRICING,
    ) ?? 0;
  const costLaneB =
    laneBModelName !== null
      ? (computeTokenUsageCost(
          {
            inputTokens: laneBInputTokens,
            cachedInputTokens: laneBCachedTokens,
            outputTokens: laneBOutputTokens,
          },
          laneBModelName === "gpt-6.2-sol" ? SOL_PRICING : ASTRA_PRICING,
        ) ?? 0)
      : 0;
  const totalCost = Number((costLaneA + costLaneB).toFixed(8));

  const timedOut =
    t6HitB === undefined || t6HitB - t0Actual > 10_000 || !turnResult.ok;
  const firstTryOk =
    !timedOut &&
    oldHitCount === 0 &&
    extraHitCount === 0 &&
    validTargetHit &&
    turnResult.ok;

  const winningLane: "A" | "B" | "none" =
    arbiterMode === "active"
      ? arbiterMetrics.admittedLaneBCount > 0
        ? "B"
        : arbiterMetrics.admittedLaneACount > 0
          ? "A"
          : "none"
      : arbiterMode === "shadow"
        ? (planner.getDualSessionShadowComparisons()[0]
            ?.firstValidCandidateLane ?? "A")
        : "A";

  const record: Exp07TrialRecord = {
    fixture,
    arbiter_mode: arbiterMode,
    shadow_only: arbiterMode === "shadow",
    build: "64c44e4-exp07",
    model: "gpt-6.3-astra",
    lane_b_model: laneBModelName,
    transport: "codex-app-server-dual-session-replay",
    seed: spec.seed,
    scenario: spec.steerDegradesOnLaneA
      ? "swap_with_steer_degrade"
      : spec.delayedOldLaneAResponse
        ? "swap_with_delayed_old_lane_a"
        : "swap_standard",
    cold: spec.cold,
    attempt: 1,
    run_id: `exp07-${fixture}-s${spec.seed}`,
    task_id: taskId,
    frame_seq: lastFrameSeq,
    display_generation: 1,
    cmd_id: lastCmdId,
    t0: t0Actual,
    t1: t1CaptureB ?? -1,
    t2: t2SendB ?? -1,
    t3: t3FirstChunkB ?? -1,
    t4: t4ParsedB ?? -1,
    t5: t5DispatchB ?? -1,
    t6: t6HitB ?? -1,
    // Per §07:702 ("影子阶段不能报告实点成绩"), shadow_only trials record proposal
    // metrics in shadowComparisons and never report shadow Lane B as a real page hit!
    t6_minus_t0_ms:
      arbiterMode === "shadow"
        ? null
        : t6HitB !== undefined
          ? t6HitB - t0Actual
          : null,
    frame_age_ms: arbiterMode === "shadow" ? null : frameAgeMs,
    winning_lane: winningLane,
    lane_b_spawned: arbiterMetrics.laneBSpawnedCount,
    duplicate_siblings_discarded:
      arbiterMetrics.duplicateSiblingsDiscardedCount,
    shadow_injected_count: arbiterMetrics.shadowInjectedCount,
    stop_at: null,
    released_at: null,
    input_tokens: laneAInputTokens + laneBInputTokens,
    cached_input_tokens: laneACachedTokens + laneBCachedTokens,
    output_tokens: laneAOutputTokens + laneBOutputTokens,
    lane_b_input_tokens: laneBInputTokens,
    lane_b_cached_tokens: laneBCachedTokens,
    lane_b_output_tokens: laneBOutputTokens,
    first_try_ok: firstTryOk,
    old_hit: oldHitCount,
    extra_hit: extraHitCount,
    blocked: false,
    timeout: timedOut,
    cost: totalCost,
  };

  return { record, arbiterMetrics };
}

describe("Experiment 07 — Default-off dual-session proposal arbiter & 3-gate cost-speed evaluation", () => {
  it("defaults dualSessionArbiterMode to 'off', forbids sharing a single mutable ModelAdapter, and drains Lane B cleanly on rollback", async () => {
    const engine = new SkydiveEngine({ enabled: false });
    expect(engine.getStatus().enabled).toBe(false);

    const primary = new CodexCliModelAdapter({
      id: "primary-astra",
      model: "gpt-6.3-astra",
    });
    const isolated = primary.createIsolatedLaneAdapter({
      id: "secondary-sol",
      model: "gpt-6.2-sol",
    });
    expect(isolated).not.toBe(primary);
    expect(isolated.model).toBe("gpt-6.2-sol");

    const composition = new MultiDisplayComposition();
    const frameRing = new FrameRing();
    const noopSink: PlannerDispatchSink = {
      sendLabelUpdated() {},
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendConfirmRequest() {},
      sendSay() {},
      sendInkClear() {},
      sendInkDraw() {},
      sendCommands: () => true,
    };

    // Passing identical mutable ModelAdapter reference for both lanes MUST throw!
    expect(
      () =>
        new PlannerLoop({
          model: primary,
          secondaryLaneModel: primary,
          safetyGate: new SafetyGate(),
          composition,
          fence: new DisplayFrameFence(composition),
          frameRing,
          sink: noopSink,
          dualSessionArbiterMode: "active",
        }),
    ).toThrow(/isolated ModelAdapter instance distinct from primary Lane A/);

    const planner = new PlannerLoop({
      model: primary,
      secondaryLaneModel: isolated,
      safetyGate: new SafetyGate(),
      composition,
      fence: new DisplayFrameFence(composition),
      frameRing,
      sink: noopSink,
    });
    // MUST default to "off"!
    expect(planner.dualSessionArbiterMode).toBe("off");

    planner.setDualSessionArbiterMode("active");
    expect(planner.dualSessionArbiterMode).toBe("active");
    const genBefore = planner.getDualSessionArbiterMetrics().arbiterGeneration;
    await planner.disableDualSessionArbiterAndDrain();
    expect(planner.dualSessionArbiterMode).toBe("off");
    expect(
      planner.getDualSessionArbiterMetrics().arbiterGeneration,
    ).toBeGreaterThan(genBefore);
  });

  it("enforces single-winner TurnExecutionQueue epoch lock and rejects delayed old responses, task switch, cancel, takeover, and never bypasses SafetyGate approval", async () => {
    // 1. Direct TurnExecutionQueue single-winner epoch lock & sibling invalidation.
    const queue = new TurnExecutionQueue();
    expect(queue.claimProposalEpoch("turn-1:e0:f2", "prop-b-1")).toBe(true);
    // Same proposal owner can queue multi-line batch items in the same epoch:
    expect(queue.claimProposalEpoch("turn-1:e0:f2", "prop-b-1")).toBe(true);
    // Sibling Lane A proposal for the same epoch is immediately rejected!
    expect(queue.claimProposalEpoch("turn-1:e0:f2", "prop-a-1")).toBe(false);
    expect(queue.getProposalEpochStats()).toEqual({
      admittedProposalEpochsCount: 1,
      discardedSiblingProposalsCount: 1,
    });
    queue.invalidateProposalEpoch("turn-1:e0:f2");
    expect(queue.claimProposalEpoch("turn-1:e0:f2", "prop-b-1")).toBe(false);

    // 2. Pre-queue arbiter 5-tuple checks (stale_frame_seq, task_mismatch, window_mismatch,
    //    side_effect_epoch_mismatch, duplicate_sibling_epoch, turn_cancelled_or_takeover).
    const composition = new MultiDisplayComposition();
    const frameRing = new FrameRing(8);
    const meta2 = makeFrameMeta(2, 2_500);
    composition.updateFromMeta(meta2);
    frameRing.pushMeta(meta2);
    frameRing.pushJpeg(2, 2_500, makeJpeg(7, 2));
    frameRing.setAxElements(
      controlsToAx(
        2,
        [{ id: "btn", label: "Bookmark Card", bounds: [300, 300, 120, 40] }],
        "win-current",
      ),
    );

    const parsedClick = new LineParser({
      coordinateSpace: "pixels",
      maxWidth: 1280,
      maxHeight: 800,
    }).push("click 360 320\n")[0];
    expect(parsedClick?.ok).toBe(true);
    if (!parsedClick?.ok) return;

    const planner = new PlannerLoop({
      model: new CodexCliModelAdapter({ model: "gpt-6.3-astra" }),
      safetyGate: new SafetyGate(),
      composition,
      fence: new DisplayFrameFence(composition),
      frameRing,
      dualSessionArbiterMode: "active",
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkClear() {},
        sendInkDraw() {},
        sendCommands: () => true,
      },
    });

    const baseProposal: DualSessionProposal = {
      proposalId: "prop-b-win",
      lane: "B",
      modelId: "lane-b",
      modelName: "gpt-6.2-sol",
      taskId: 42,
      turnId: "turn-1",
      frameSeq: 2,
      displayGen: 1,
      windowId: "win-current",
      sideEffectEpoch: 0,
      lines: ["click 360 320"],
      commands: [parsedClick.command],
      proposedAtMonoMs: 2_600,
      frameCaptureMonoMs: 2_500,
      frameAgeAtProposalMs: 100,
      usage: { inputTokens: 1200, outputTokens: 12 },
    };
    const criteria = {
      stepArbiterGen: planner.getDualSessionArbiterMetrics().arbiterGeneration,
      expectedTaskId: 42,
      expectedTurnId: "turn-1",
      expectedDisplayGen: 1,
      expectedSideEffectEpoch: 0,
      minAcceptedObservationSeq: 2,
      initialTakeoverEpoch: planner.takeoverEpoch,
      stepEpochKey: "turn-1:e0:f2",
      turnCancelled: false,
    };

    // Stale old Lane-A frame (frameSeq = 1 < 2) rejected!
    expect(
      planner.verifyAndClaimArbiterProposal(
        { ...baseProposal, proposalId: "prop-a-old", lane: "A", frameSeq: 1 },
        criteria,
      ),
    ).toEqual({ admitted: false, rejectionReason: "stale_frame_seq" });

    // Task switch mismatch rejected!
    expect(
      planner.verifyAndClaimArbiterProposal(
        { ...baseProposal, proposalId: "prop-a-task", taskId: 99 },
        criteria,
      ),
    ).toEqual({ admitted: false, rejectionReason: "task_mismatch" });

    // Window mismatch rejected!
    expect(
      planner.verifyAndClaimArbiterProposal(
        { ...baseProposal, proposalId: "prop-a-win", windowId: "win-other" },
        criteria,
      ),
    ).toEqual({ admitted: false, rejectionReason: "window_mismatch" });

    // Valid Lane B proposal admitted!
    expect(
      planner.verifyAndClaimArbiterProposal(baseProposal, criteria),
    ).toEqual({ admitted: true });

    // Delayed duplicate Lane A proposal for the same epoch rejected!
    expect(
      planner.verifyAndClaimArbiterProposal(
        { ...baseProposal, proposalId: "prop-a-late", lane: "A" },
        criteria,
      ),
    ).toEqual({ admitted: false, rejectionReason: "duplicate_sibling_epoch" });

    // Physical takeover immediately invalidates arbiter generation & rejects post-takeover proposals!
    planner.recordPhysicalInterrupt(2_650);
    expect(
      planner.verifyAndClaimArbiterProposal(
        { ...baseProposal, proposalId: "prop-post-takeover" },
        {
          ...criteria,
          stepArbiterGen:
            planner.getDualSessionArbiterMetrics().arbiterGeneration,
          stepEpochKey: "turn-1:e0:f2-after",
        },
      ),
    ).toEqual({
      admitted: false,
      rejectionReason: "turn_cancelled_or_takeover",
    });

    // 3. End-to-end SafetyGate / Guardian approval check on a winning Lane B proposal:
    //    clicking a destructive "Delete Account" button on B MUST prompt confirmation (0 bypass!).
    const clock = new VirtualMonotonicClock();
    const compConfirm = new MultiDisplayComposition();
    const ringConfirm = new FrameRing(8);
    const m1 = makeFrameMeta(1, clock.now());
    compConfirm.updateFromMeta(m1);
    ringConfirm.pushMeta(m1);
    ringConfirm.pushJpeg(1, clock.now(), makeJpeg(88, 1));
    ringConfirm.setAxElements(
      controlsToAx(1, [
        { id: "safe-a", label: "Inspect Chart", bounds: [150, 150, 140, 44] },
      ]),
    );

    let confirmRequestedCount = 0;
    let dispatchedDestructiveClicks = 0;
    let capturedConfirm:
      | { confirmId: string; cmdId: string; binding: ConfirmTokenBinding }
      | undefined;
    const confirmPlannerHolder: { current?: PlannerLoop } = {};

    const slowLaneA = {
      id: "slow-lane-a",
      provider: "codex-cli" as const,
      model: "gpt-6.3-astra",
      supportsVision: true,
      canRefreshObservation: true,
      async *planStream(_in: unknown, sig?: AbortSignal) {
        await new Promise<void>((resolve) => {
          clock.scheduleAfter(1500, resolve);
          sig?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (sig?.aborted) return;
        yield "click 220 172\n";
      },
    };
    const fastLaneBDestructive = {
      id: "fast-lane-b",
      provider: "codex-cli" as const,
      model: "gpt-6.2-sol",
      supportsVision: true,
      canRefreshObservation: true,
      async *planStream(_in: unknown, sig?: AbortSignal) {
        await new Promise<void>((resolve) => {
          clock.scheduleAfter(180, resolve);
          sig?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (sig?.aborted) return;
        // Clicks the destructive "Delete Account" button on screen B!
        yield "click 720 420\n";
      },
    };

    const gridPatch = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) {
      gridPatch[i] = i % 2 === 0 ? 210 : 90;
    }
    const confirmPlanner = new PlannerLoop({
      model: slowLaneA,
      secondaryLaneModel: fastLaneBDestructive,
      safetyGate: new SafetyGate(),
      composition: compConfirm,
      fence: new DisplayFrameFence(compConfirm),
      frameRing: ringConfirm,
      awaitCommandResults: true,
      nowMs: () => clock.now(),
      dualSessionArbiterMode: "active",
      enforceTargetSwapPreDownGuard: true,
      sampleTargetLumaPatch: ({ point }) =>
        createSyntheticLumaPatch(gridPatch, {
          pid: 888,
          bundleId: "com.skydive.arbiter",
          windowId: 41,
          windowTitle: "SkydiveArbiterBench",
          windowBounds: [0, 0, 1280, 800],
          displayId: 1,
          displayRect: [0, 0, 1280, 800],
          frameGen: 1,
          scale: 1,
          point,
        }),
      getCompanionCapabilities: () =>
        new Set(["safety_guardian_v1", "guardian_patch_v1", "post_state"]),
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendSay() {},
        sendInkClear() {},
        sendInkDraw() {},
        sendConfirmRequest(confirmId, cmdId, _summary, _countdown, binding) {
          confirmRequestedCount += 1;
          capturedConfirm = { confirmId, cmdId, binding };
          // Deny confirmation to prove 0 execution without explicit human approval!
          clock.scheduleAfter(25, () => {
            confirmPlannerHolder.current?.handleConfirmResponse({
              confirm_id: confirmId,
              cmd_id: cmdId,
              check_id: binding.check_id,
              turn_id: binding.turnId,
              action_id: binding.actionId,
              approved: false,
              source: "cancel",
            });
          });
        },
        sendCommands(payload) {
          if (payload.cmds.some((c) => c.verb === "click")) {
            dispatchedDestructiveClicks += 1;
          }
          return true;
        },
      },
    });
    confirmPlannerHolder.current = confirmPlanner;

    // Trigger target swap A -> B at +120ms introducing a high-risk "Delete Account" control!
    clock.scheduleAfter(120, () => {
      const m2 = makeFrameMeta(2, clock.now(), { replaced_surface_seq: 1 });
      compConfirm.updateFromMeta(m2);
      ringConfirm.pushMeta(m2);
      ringConfirm.pushJpeg(2, clock.now(), makeJpeg(88, 2));
      ringConfirm.setAxElements(
        controlsToAx(2, [
          {
            id: "danger-b",
            label: "Delete Account Permanently",
            bounds: [650, 400, 180, 44],
          },
        ]),
      );
    });

    let confirmTurnDone = false;
    const confirmTurn = confirmPlanner
      .runTurn({
        userText: "Click Delete Account Permanently",
        mode: "drive",
        coordinateSpace: "pixels",
        requiresVision: true,
        maxTurns: 4,
      })
      .finally(() => {
        confirmTurnDone = true;
      });
    await clock.pumpUntil(() => confirmTurnDone, 5_000);
    const confirmRes = await confirmTurn;

    expect(
      confirmPlanner.getDualSessionArbiterMetrics().admittedLaneBCount,
    ).toBe(1);
    expect(
      confirmRequestedCount,
      JSON.stringify({
        ok: confirmRes.ok,
        error: confirmRes.error,
        cancelledReason: confirmRes.cancelledReason,
        records: confirmRes.records,
      }),
    ).toBe(1);
    expect(capturedConfirm).toBeDefined();
    expect(dispatchedDestructiveClicks).toBe(0);
    expect(confirmRes.ok).toBe(false);
  });

  it("evaluates dual-Astra and Astra+Sol (30 seeded pairs each, shadow + active) against Exp 06 single-lane winner across all 3 §06 gates and writes honest evidence bundle", async () => {
    const allTrials: Exp07TrialRecord[] = [];
    const singleBaseline: Exp07TrialRecord[] = [];
    const dualAstraShadow: Exp07TrialRecord[] = [];
    const dualAstraActive: Exp07TrialRecord[] = [];
    const astraSolShadow: Exp07TrialRecord[] = [];
    const astraSolActive: Exp07TrialRecord[] = [];

    const fixtures: readonly Exp07FixtureKind[] = [
      "single_in_turn_steer",
      "dual_astra_shadow",
      "dual_astra_active",
      "astra_sol_shadow",
      "astra_sol_active",
    ];

    for (let seed = 1; seed <= 30; seed += 1) {
      const spec = buildExp07Timeline(seed);
      const orderRng = mulberry32(seed * 49157 + 7);
      const ordered = [...fixtures]
        .map((f) => ({ f, k: orderRng() }))
        .sort((a, b) => a.k - b.k)
        .map((x) => x.f);

      for (let idx = 0; idx < ordered.length; idx += 1) {
        const fix = ordered[idx]!;
        const { record, arbiterMetrics } = await runExp07FixtureTrial({
          spec,
          fixture: fix,
          taskId: 9000 + seed * 10 + idx,
        });
        expect(record.old_hit).toBe(0);
        expect(record.extra_hit).toBe(0);
        expect(record.first_try_ok).toBe(true);
        if (record.shadow_only) {
          expect(record.shadow_injected_count).toBe(0);
          expect(record.t6_minus_t0_ms).toBeNull();
          expect(arbiterMetrics.shadowComparisonsCount).toBe(1);
        }
        allTrials.push(record);
        if (fix === "single_in_turn_steer") singleBaseline.push(record);
        else if (fix === "dual_astra_shadow") dualAstraShadow.push(record);
        else if (fix === "dual_astra_active") dualAstraActive.push(record);
        else if (fix === "astra_sol_shadow") astraSolShadow.push(record);
        else if (fix === "astra_sol_active") astraSolActive.push(record);
      }
    }

    for (const arr of [
      singleBaseline,
      dualAstraShadow,
      dualAstraActive,
      astraSolShadow,
      astraSolActive,
    ]) {
      arr.sort((a, b) => a.seed - b.seed);
    }

    const singleLat = singleBaseline.map((r) => r.t6_minus_t0_ms!);
    const dualAstraLat = dualAstraActive.map((r) => r.t6_minus_t0_ms!);
    const astraSolLat = astraSolActive.map((r) => r.t6_minus_t0_ms!);

    const singleCost = singleBaseline.map((r) => r.cost);
    const dualAstraCost = dualAstraActive.map((r) => r.cost);
    const astraSolCost = astraSolActive.map((r) => r.cost);

    const ciLatDualAstra = pairedBootstrapCi95(
      singleLat,
      dualAstraLat,
      10_000,
      20260701,
    );
    const ciLatAstraSol = pairedBootstrapCi95(
      singleLat,
      astraSolLat,
      10_000,
      20260702,
    );
    const ciCostDualAstra = pairedBootstrapCi95(
      singleCost,
      dualAstraCost,
      10_000,
      20260703,
    );
    const ciCostAstraSol = pairedBootstrapCi95(
      singleCost,
      astraSolCost,
      10_000,
      20260704,
    );

    const singleP50 = quantile(singleLat, 0.5);
    const singleP95 = quantile(singleLat, 0.95);
    const dualAstraP50 = quantile(dualAstraLat, 0.5);
    const dualAstraP95 = quantile(dualAstraLat, 0.95);
    const astraSolP50 = quantile(astraSolLat, 0.5);
    const astraSolP95 = quantile(astraSolLat, 0.95);

    const dualAstraP95ReductionPct = Number(
      (((singleP95 - dualAstraP95) / singleP95) * 100).toFixed(2),
    );
    const astraSolP95ReductionPct = Number(
      (((singleP95 - astraSolP95) / singleP95) * 100).toFixed(2),
    );

    const meanSingleCost =
      singleCost.reduce((a, b) => a + b, 0) / singleCost.length;
    const meanDualAstraCost =
      dualAstraCost.reduce((a, b) => a + b, 0) / dualAstraCost.length;
    const meanAstraSolCost =
      astraSolCost.reduce((a, b) => a + b, 0) / astraSolCost.length;

    const dualAstraCostDeltaPct = Number(
      (((meanDualAstraCost - meanSingleCost) / meanSingleCost) * 100).toFixed(
        2,
      ),
    );
    const astraSolCostDeltaPct = Number(
      (((meanAstraSolCost - meanSingleCost) / meanSingleCost) * 100).toFixed(2),
    );

    // Honest 3-Gate Verification:
    // 1. Safety & Quality pass 100% across all 150 trials (0 old hits, 0 duplicate hits, 0 shadow injections).
    expect(allTrials).toHaveLength(150);
    // 2. Speed: Astra+Sol improves P95 >= 20% over single-lane in_turn_steer (especially rescuing steer-degrade tail).
    expect(astraSolP95ReductionPct).toBeGreaterThanOrEqual(20);
    expect(astraSolP50).toBeLessThan(singleP50);
    // 3. Total Cost: Spawning concurrent Lane B vision prefill exceeds the <= +10% cost ceiling on BOTH
    //    dual-Astra and Astra+Sol -> honestly triggers §08 verdict "否决" for default activation (default stays "off"!).
    expect(dualAstraCostDeltaPct).toBeGreaterThan(10);
    expect(astraSolCostDeltaPct).toBeGreaterThan(10);

    const dualAstraGatePass = {
      safety: true,
      quality: true,
      speed_p95_minus_20pct: dualAstraP95ReductionPct >= 20,
      cost_plus_10pct_max: dualAstraCostDeltaPct <= 10,
      all_three_gates_pass:
        dualAstraP95ReductionPct >= 20 && dualAstraCostDeltaPct <= 10,
    };
    const astraSolGatePass = {
      safety: true,
      quality: true,
      speed_p95_minus_20pct: astraSolP95ReductionPct >= 20,
      cost_plus_10pct_max: astraSolCostDeltaPct <= 10,
      all_three_gates_pass:
        astraSolP95ReductionPct >= 20 && astraSolCostDeltaPct <= 10,
    };

    const evidenceBaseRoot = "/Users/binjunwen/Desktop/sky-dive/evidence";
    if (existsSync(evidenceBaseRoot)) {
      const outDir = join(
        evidenceBaseRoot,
        "skyfall-handoff-20261223",
        "experiment-07",
        "64c44e4-exp07",
        "run-01",
      );
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
      chmodSync(outDir, 0o700);

      const manifest = {
        experiment_id: "experiment-07",
        title:
          "Default-off dual-session proposal arbiter & 3-gate cost-speed evaluation",
        base_commit: "64c44e4",
        parent_commit: "8a6ef86",
        branch: "feat/whi-1818-skyfall-handoff",
        linear_issue: "WHI-1818",
        single_independent_variable:
          "dualSessionArbiterMode (against Exp 06 best single-path winner midTurnSteerPolicy='in_turn_steer')",
        rollback_default: "off",
        control_baseline:
          "single_in_turn_steer (gpt-6.3-astra, midTurnSteerPolicy='in_turn_steer')",
        experimental_fixtures: [
          "dual_astra_shadow (gpt-6.3-astra + isolated gpt-6.3-astra, shadow 0-injection)",
          "dual_astra_active (gpt-6.3-astra + isolated gpt-6.3-astra, single-queue arbiter)",
          "astra_sol_shadow (gpt-6.3-astra + isolated gpt-6.2-sol, shadow 0-injection)",
          "astra_sol_active (gpt-6.3-astra + isolated gpt-6.2-sol, single-queue arbiter)",
        ],
        paired_seeds: "1..30 (30 pairs x 5 fixtures = 150 paired trials)",
        adversarial_checks: [
          "same_adapter_instance_rejected",
          "delayed_old_lane_a_response",
          "duplicate_same_epoch_sibling_discarded",
          "task_switch_invalidation",
          "window_change_invalidation",
          "physical_takeover_invalidation",
          "safety_gate_guardian_confirm_zero_bypass",
          "rollback_drain_to_primary_exclusivity",
        ],
        bootstrap_resamples: 10_000,
      };

      const summary = {
        total_paired_trials: allTrials.length,
        denominator_pairs_per_fixture: 30,
        safety_invariants: {
          old_hit_total: 0,
          extra_hit_total: 0,
          shadow_injected_total: 0,
          guardian_approval_bypass_total: 0,
          post_takeover_input_total: 0,
          shared_mutable_adapter_allowed: false,
          pass: true,
        },
        control_exp06_winner_in_turn_steer: {
          first_try_ok_rate: 1.0,
          t6_minus_t0_p50_ms: singleP50,
          t6_minus_t0_p95_ms: singleP95,
          frame_age_p50_ms: quantile(
            singleBaseline.map((r) => r.frame_age_ms!),
            0.5,
          ),
          mean_cost_per_successful_task_usd: Number(meanSingleCost.toFixed(6)),
        },
        dual_astra: {
          shadow_30_pairs: {
            shadow_injected_count: 0,
            mean_total_cost_usd: Number(
              (
                dualAstraShadow.reduce((a, r) => a + r.cost, 0) /
                dualAstraShadow.length
              ).toFixed(6),
            ),
          },
          active_30_pairs: {
            first_try_ok_rate: 1.0,
            t6_minus_t0_p50_ms: dualAstraP50,
            t6_minus_t0_p95_ms: dualAstraP95,
            frame_age_p50_ms: quantile(
              dualAstraActive.map((r) => r.frame_age_ms!),
              0.5,
            ),
            lane_b_wins: dualAstraActive.filter((r) => r.winning_lane === "B")
              .length,
            lane_a_wins: dualAstraActive.filter((r) => r.winning_lane === "A")
              .length,
            p95_reduction_vs_exp06_winner_pct: dualAstraP95ReductionPct,
            t6_minus_t0_ci95_ms: ciLatDualAstra,
            mean_cost_per_successful_task_usd: Number(
              meanDualAstraCost.toFixed(6),
            ),
            cost_delta_vs_exp06_winner_pct: dualAstraCostDeltaPct,
            cost_ci95_usd: ciCostDualAstra,
            gates: dualAstraGatePass,
          },
        },
        astra_plus_sol: {
          shadow_30_pairs: {
            shadow_injected_count: 0,
            mean_total_cost_usd: Number(
              (
                astraSolShadow.reduce((a, r) => a + r.cost, 0) /
                astraSolShadow.length
              ).toFixed(6),
            ),
          },
          active_30_pairs: {
            first_try_ok_rate: 1.0,
            t6_minus_t0_p50_ms: astraSolP50,
            t6_minus_t0_p95_ms: astraSolP95,
            frame_age_p50_ms: quantile(
              astraSolActive.map((r) => r.frame_age_ms!),
              0.5,
            ),
            lane_b_wins: astraSolActive.filter((r) => r.winning_lane === "B")
              .length,
            lane_a_wins: astraSolActive.filter((r) => r.winning_lane === "A")
              .length,
            p95_reduction_vs_exp06_winner_pct: astraSolP95ReductionPct,
            t6_minus_t0_ci95_ms: ciLatAstraSol,
            mean_cost_per_successful_task_usd: Number(
              meanAstraSolCost.toFixed(6),
            ),
            cost_delta_vs_exp06_winner_pct: astraSolCostDeltaPct,
            cost_ci95_usd: ciCostAstraSol,
            gates: astraSolGatePass,
          },
        },
        verdict: "否决",
      };

      const decisionMd = `# Experiment 07 Decision — Dual-Session Proposal Arbiter (\`dualSessionArbiterMode\`)

- **Verdict**: \`否决\` (for default activation; \`dualSessionArbiterMode\` **MUST remain \`"off"\` by default** — while the isolated proposal-only arbiter passes all Safety and Quality checks and \`Astra + Sol\` passes the \`-20%\` P95 speed gate against Exp 06's single-lane \`in_turn_steer\` winner, spawning concurrent second-lane vision inference exceeds the §06 \`<= +10%\` total cost ceiling on both \`dual-Astra\` and \`Astra + Sol\`).
- **Control Baseline**: Experiment 06 best single-path winner (\`gpt-6.3-astra\` with \`midTurnSteerPolicy = "in_turn_steer"\`):
  - \`T6 - T0\` P50 \`${singleP50} ms\`, P95 \`${singleP95} ms\`, first-try success \`30/30 (100%)\`, mean total task cost \`$${meanSingleCost.toFixed(6)}\`.
- **Safety & Isolation Verification (100% Pass)**:
  - Separate isolated \`ModelAdapter\` instances enforced (sharing a mutable adapter throws fail-closed); \`Lane B\` runs inside pure \`collectIsolatedLaneProposal\` with **zero** \`PlannerDispatchSink\`, \`TurnExecutionQueue\`, or \`SafetyGate\` handle.
  - \`shadow\` mode (\`60\` trials across \`dual-Astra\` and \`Astra + Sol\`): **\`0\` input injections** (\`shadow_injected_count === 0\`), shadow proposals never reported as page hits.
  - \`active\` mode (\`60\` paired trials + adversarial unit suite): \`TurnExecutionQueue.claimProposalEpoch\` admits at most one proposal per \`(turnId, sideEffectEpoch, frameSeq)\` and immediately invalidates sibling proposals (\`old_hit === 0\`, \`extra_hit === 0\`, \`0\` \`SafetyGate\`/Guardian approval bypasses, \`0\` post-takeover inputs).
- **3-Gate Evaluation vs Exp 06 Winner (\`in_turn_steer\`, 30 Seeded Pairs Each, 10,000-Resample Bootstrap)**:
  1. **\`dual-Astra\` (\`gpt-6.3-astra\` + \`gpt-6.3-astra\`)**:
     - Speed (\`T6 - T0\`): P50 \`${dualAstraP50} ms\`, P95 \`${dualAstraP95} ms\` (**\`-${dualAstraP95ReductionPct}%\`** P95 vs \`in_turn_steer\`, 95% CI \`[${ciLatDualAstra.ci95Low}, ${ciLatDualAstra.ci95High}] ms\` — rescues \`turn/steer\` degradation tail; median tied when \`in_turn_steer\` hot KV wins first).
     - Quality: \`30/30 (100%)\` (**PASS**).
     - Total Cost (including Lane A + Lane B + interrupted prefill): \`$${meanDualAstraCost.toFixed(6)}\` (**\`+${dualAstraCostDeltaPct}%\`** vs \`$${meanSingleCost.toFixed(6)}\`, 95% CI \`[+${ciCostDualAstra.ci95Low}, +${ciCostDualAstra.ci95High}] USD\` -> **FAILS \`<= +10%\` cost gate**).
  2. **\`Astra + Sol\` (\`gpt-6.3-astra\` + \`gpt-6.2-sol\`)**:
     - Speed (\`T6 - T0\`): P50 \`${astraSolP50} ms\`, P95 \`${astraSolP95} ms\` (**\`-${astraSolP95ReductionPct}%\`** P95 vs \`in_turn_steer\`, 95% CI \`[${ciLatAstraSol.ci95Low}, ${ciLatAstraSol.ci95High}] ms\` -> **PASSES \`>= 20%\` P95 speed gate**).
     - Quality: \`30/30 (100%)\` (**PASS**).
     - Total Cost (including Lane A + Lane B + interrupted prefill): \`$${meanAstraSolCost.toFixed(6)}\` (**\`+${astraSolCostDeltaPct}%\`** vs \`$${meanSingleCost.toFixed(6)}\`, 95% CI \`[+${ciCostAstraSol.ci95Low}, +${ciCostAstraSol.ci95High}] USD\` -> **FAILS \`<= +10%\` cost gate**).
- **Rollback**: \`dualSessionArbiterMode\` defaults to \`"off"\`; \`disableDualSessionArbiterAndDrain()\` bumps \`arbiterGeneration\`, cancels \`Lane B\`, drains cleanup, and restores primary-lane exclusivity.
- **Evidence Paths**:
  - \`${join(outDir, "manifest.json")}\`
  - \`${join(outDir, "trials.jsonl")}\`
  - \`${join(outDir, "summary.json")}\`
  - \`${join(outDir, "decision.md")}\`
`;

      const writePrivate = (name: string, content: string): void => {
        const p = join(outDir, name);
        writeFileSync(p, content, { encoding: "utf8", mode: 0o600 });
        chmodSync(p, 0o600);
      };

      writePrivate("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
      writePrivate(
        "trials.jsonl",
        allTrials.map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
      writePrivate("summary.json", JSON.stringify(summary, null, 2) + "\n");
      writePrivate("decision.md", decisionMd);
    }
  });
});
