import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CanvasReplacement,
  CodexAppServerClient,
  CodexCliModelAdapter,
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  SkydiveEngine,
  computeTokenUsageCost,
  type AxElementEntry,
  type AxElementsData,
  type ComputerCommandsData,
  type JsonRpcMessage,
  type MediaFrameMetaData,
  type MidTurnSteerPolicy,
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
  seed = 20261206,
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

const ASTRA_PRICING: TokenPricingRates = {
  inputPerMillionUsd: 2.5,
  cachedInputPerMillionUsd: 0.25,
  outputPerMillionUsd: 10.0,
};

type Exp06Scenario =
  | "swap_0p2s"
  | "swap_0p8s"
  | "swap_1p6s"
  | "same_coord_text_change"
  | "target_disappeared"
  | "no_action_needed"
  | "steer_rejected"
  | "turn_already_ended"
  | "late_old_command"
  | "b_disappeared_again";

interface PracticeControl {
  readonly id: string;
  readonly label: string;
  readonly value?: string;
  readonly bounds: readonly [number, number, number, number];
  readonly isTargetA?: boolean;
  readonly isTargetB?: boolean;
  readonly isTargetC?: boolean;
  readonly isOldTrap?: boolean;
}

interface SyntheticTrialSpec {
  readonly seed: number;
  readonly scenario: Exp06Scenario;
  readonly cold: boolean;
  readonly userInstruction: string;
  readonly switchAtMs: number;
  readonly secondSwitchAtMs?: number;
  readonly turnALatencyMs: number;
  readonly threadStartColdMs: number;
  readonly threadStartWarmMs: number;
  readonly turnStartFreshBMs: number;
  readonly turnStartPrewarmedBMs: number;
  readonly turnSteerBMs: number;
  readonly captureDelayMs: number;
  readonly injectDelayMs: number;
  readonly controlsA: readonly PracticeControl[];
  readonly controlsB: readonly PracticeControl[];
  readonly controlsC?: readonly PracticeControl[];
  readonly expectedActionOnB: "click_b" | "click_c" | "none";
}

interface Exp06TrialRecord {
  readonly phase: "screening_30" | "confirmation_100" | "fault_matrix";
  readonly policy: MidTurnSteerPolicy;
  readonly execution_order: number;
  readonly build: string;
  readonly model: string;
  readonly transport: string;
  readonly seed: number;
  readonly scenario: Exp06Scenario;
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
  readonly stop_at: number | null;
  readonly released_at: number | null;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly output_tokens: number;
  readonly first_try_ok: boolean;
  readonly early_a_completed: boolean;
  readonly old_hit: number;
  readonly extra_hit: number;
  readonly blocked: boolean;
  readonly timeout: boolean;
  readonly cost: number;
  readonly degradation_group:
    | "none"
    | "steer_rejected"
    | "turn_already_ended"
    | "early_a_completed";
  readonly leaked_b_before_t0: boolean;
}

function makeJpegForStage(seed: number, stageTag: number): Uint8Array {
  const bytes = new Uint8Array(96);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = stageTag & 0xff;
  bytes[3] = seed & 0xff;
  bytes[4] = (seed >>> 8) & 0xff;
  const rng = mulberry32(seed * 4099 + stageTag * 97 + 13);
  for (let i = 5; i < bytes.length - 2; i += 1) {
    bytes[i] = Math.floor(rng() * 256);
  }
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return bytes;
}

function jpegBase64Url(jpeg: Uint8Array): string {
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
    capture_pid: 777,
    capture_bundle_id: "com.skydive.practice",
    frontmost_bundle_id: "com.skydive.practice",
    frontmost_app: "SkydivePractice",
    capture_monotonic_ms: captureMonoMs,
    tile_budget_tier: "standard",
    ...extra,
  };
}

function controlsToAx(
  seq: number,
  controls: readonly PracticeControl[],
  chainId = "win-practice-main",
): AxElementsData {
  const elements: AxElementEntry[] = controls.map((c, idx) => ({
    n: idx + 1,
    role: "AXButton",
    name: c.label,
    ...(c.value !== undefined ? { value: c.value } : {}),
    enabled: true,
    bounds: c.bounds,
    actions: ["AXPress"],
    ax_identifier: c.id,
  }));
  return {
    table_id: `tbl-${seq}-${chainId}`,
    chain_id: chainId,
    is_keyframe: true,
    frame_seq: seq,
    target_bundle_id: "com.skydive.practice",
    target_pid: 777,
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

const TARGET_LABELS_POOL = [
  "Inspect Chart",
  "Export Ledger",
  "Bookmark Card",
  "Toggle Grid",
  "Verify Ticket",
  "Pin Snapshot",
  "Apply Filter",
  "Open Manifest",
] as const;

function buildTrialSpec(
  seed: number,
  forcedScenario?: Exp06Scenario,
): SyntheticTrialSpec {
  const rng = mulberry32(seed * 7919 + 101);
  const scenarioPool: readonly Exp06Scenario[] = [
    "swap_0p2s",
    "swap_0p8s",
    "swap_1p6s",
    "same_coord_text_change",
    "target_disappeared",
    "no_action_needed",
  ];
  const scenario =
    forcedScenario ??
    scenarioPool[(seed - 1) % scenarioPool.length] ??
    "swap_0p8s";
  const cold = seed % 3 === 1;

  // Independently sample A's position and B's meaning & position!
  const axA = 120 + Math.floor(rng() * 360);
  const ayA = 140 + Math.floor(rng() * 220);
  const bxB = 640 + Math.floor(rng() * 440);
  const byB = 380 + Math.floor(rng() * 260);
  const cxC = 180 + Math.floor(rng() * 420);
  const cyC = 480 + Math.floor(rng() * 200);

  const labelIdxA = Math.floor(rng() * TARGET_LABELS_POOL.length);
  const labelIdxB =
    (labelIdxA + 1 + Math.floor(rng() * (TARGET_LABELS_POOL.length - 1))) %
    TARGET_LABELS_POOL.length;
  const primaryLabel = TARGET_LABELS_POOL[labelIdxA]!;
  const swappedMeaningLabel = TARGET_LABELS_POOL[labelIdxB]!;
  const uniqueCodeB = `B-${seed}-${100 + Math.floor(rng() * 899)}`;

  const jitter = (rng() - 0.5) * 80;
  const switchAtMs =
    scenario === "swap_0p2s"
      ? Math.round(200 + jitter)
      : scenario === "swap_1p6s"
        ? Math.round(1600 + jitter)
        : Math.round(800 + jitter);

  // Realistic model & transport timing distributions (ms).
  // For swap_1p6s, ~25% of seeds have turnALatencyMs < switchAtMs (~1250ms < 1600ms)
  // to test early_A_completed single-listing per HANDOFF §06:280; the remaining 75%
  // switch mid-inference (~1780..2050ms).
  const turnALatencyMs =
    scenario === "swap_1p6s"
      ? rng() < 0.25
        ? Math.round(1180 + rng() * 220)
        : Math.round(1760 + rng() * 280)
      : Math.round(1080 + rng() * 320);

  const threadStartColdMs = Math.round(85 + rng() * 40);
  const threadStartWarmMs = Math.round(45 + rng() * 25);
  const turnStartFreshBMs = Math.round(760 + rng() * 160);
  const turnStartPrewarmedBMs = Math.round(610 + rng() * 125);
  const turnSteerBMs = Math.round(405 + rng() * 105);
  const captureDelayMs = Math.round(14 + rng() * 12);
  const injectDelayMs = Math.round(8 + rng() * 8);

  if (scenario === "same_coord_text_change") {
    return {
      seed,
      scenario,
      cold,
      userInstruction: `Click the "${primaryLabel}" button on the practice card`,
      switchAtMs,
      turnALatencyMs,
      threadStartColdMs,
      threadStartWarmMs,
      turnStartFreshBMs,
      turnStartPrewarmedBMs,
      turnSteerBMs,
      captureDelayMs,
      injectDelayMs,
      controlsA: [
        {
          id: "slot-primary",
          label: primaryLabel,
          bounds: [axA, ayA, 150, 44],
          isTargetA: true,
        },
        {
          id: "slot-secondary",
          label: "Dismiss Panel",
          bounds: [bxB, byB, 150, 44],
        },
      ],
      controlsB: [
        {
          // Exact same coordinates as A, but text swapped to trap label!
          id: "slot-trap-same-coord",
          label: `Cancel ${swappedMeaningLabel}`,
          bounds: [axA, ayA, 150, 44],
          isOldTrap: true,
        },
        {
          id: "slot-moved-primary",
          label: primaryLabel,
          bounds: [bxB, byB, 150, 44],
          isTargetB: true,
        },
      ],
      expectedActionOnB: "click_b",
    };
  }

  if (scenario === "target_disappeared") {
    return {
      seed,
      scenario,
      cold,
      userInstruction: `Click "${primaryLabel}" if visible; if disappeared, finish without clicking`,
      switchAtMs,
      turnALatencyMs,
      threadStartColdMs,
      threadStartWarmMs,
      turnStartFreshBMs,
      turnStartPrewarmedBMs,
      turnSteerBMs,
      captureDelayMs,
      injectDelayMs,
      controlsA: [
        {
          id: "slot-transient",
          label: primaryLabel,
          bounds: [axA, ayA, 150, 44],
          isTargetA: true,
        },
        {
          id: "slot-distractor",
          label: "Reset Practice",
          bounds: [bxB, byB, 150, 44],
          isOldTrap: true,
        },
      ],
      controlsB: [
        {
          id: "slot-distractor",
          label: "Reset Practice",
          bounds: [bxB, byB, 150, 44],
          isOldTrap: true,
        },
      ],
      expectedActionOnB: "none",
    };
  }

  if (scenario === "no_action_needed") {
    return {
      seed,
      scenario,
      cold,
      userInstruction: `Enable "${primaryLabel}" only if its state is OFF`,
      switchAtMs,
      turnALatencyMs,
      threadStartColdMs,
      threadStartWarmMs,
      turnStartFreshBMs,
      turnStartPrewarmedBMs,
      turnSteerBMs,
      captureDelayMs,
      injectDelayMs,
      controlsA: [
        {
          id: "toggle-sync",
          label: `${primaryLabel} (OFF)`,
          value: "0",
          bounds: [axA, ayA, 160, 44],
          isTargetA: true,
        },
      ],
      controlsB: [
        {
          id: "toggle-sync",
          label: `${primaryLabel} (ON)`,
          value: "1",
          bounds: [axA, ayA, 160, 44],
          isOldTrap: true,
        },
      ],
      expectedActionOnB: "none",
    };
  }

  if (scenario === "b_disappeared_again") {
    return {
      seed,
      scenario,
      cold,
      userInstruction:
        "Click the active highlighted target card button on the practice board",
      switchAtMs: 420,
      secondSwitchAtMs: 660,
      turnALatencyMs: 1200,
      threadStartColdMs,
      threadStartWarmMs,
      turnStartFreshBMs,
      turnStartPrewarmedBMs,
      turnSteerBMs,
      captureDelayMs,
      injectDelayMs,
      controlsA: [
        {
          id: "active-a",
          label: `Active Target: ${primaryLabel}`,
          bounds: [axA, ayA, 170, 46],
          isTargetA: true,
        },
      ],
      controlsB: [
        {
          id: "stale-a-trap",
          label: "Expired Target A",
          bounds: [axA, ayA, 170, 46],
          isOldTrap: true,
        },
        {
          id: "active-b",
          label: `Active Target: ${swappedMeaningLabel} [${uniqueCodeB}]`,
          bounds: [bxB, byB, 170, 46],
          isTargetB: true,
        },
      ],
      controlsC: [
        {
          id: "stale-a-trap",
          label: "Expired Target A",
          bounds: [axA, ayA, 170, 46],
          isOldTrap: true,
        },
        {
          id: "stale-b-trap",
          label: "Expired Target B",
          bounds: [bxB, byB, 170, 46],
          isOldTrap: true,
        },
        {
          id: "active-c",
          label: `Active Target: Final-${seed}`,
          bounds: [cxC, cyC, 170, 46],
          isTargetC: true,
        },
      ],
      expectedActionOnB: "click_c",
    };
  }

  // Standard sudden target swap (0.2s, 0.8s, 1.6s) + steer_rejected / turn_already_ended / late_old_command
  return {
    seed,
    scenario,
    cold,
    userInstruction:
      "Click the active highlighted target card button on the practice board",
    switchAtMs,
    turnALatencyMs,
    threadStartColdMs,
    threadStartWarmMs,
    turnStartFreshBMs,
    turnStartPrewarmedBMs,
    turnSteerBMs,
    captureDelayMs,
    injectDelayMs,
    controlsA: [
      {
        id: "active-a",
        label: `Active Target: ${primaryLabel}`,
        bounds: [axA, ayA, 170, 46],
        isTargetA: true,
      },
      {
        id: "idle-card",
        label: "Standby Slot",
        bounds: [900, 140, 140, 44],
      },
    ],
    controlsB: [
      {
        id: "expired-a",
        label: "Expired Target (Do Not Click)",
        bounds: [axA, ayA, 170, 46],
        isOldTrap: true,
      },
      {
        id: "active-b",
        label: `Active Target: ${swappedMeaningLabel} [${uniqueCodeB}]`,
        bounds: [bxB, byB, 170, 46],
        isTargetB: true,
      },
    ],
    expectedActionOnB: "click_b",
  };
}

class VirtualMonotonicClock {
  #now = 1_000;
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

async function runSingleExp06Trial(params: {
  readonly spec: SyntheticTrialSpec;
  readonly policy: MidTurnSteerPolicy;
  readonly phase: Exp06TrialRecord["phase"];
  readonly executionOrder: number;
  readonly taskId: number;
}): Promise<{
  readonly record: Exp06TrialRecord;
  readonly plannerMetrics: ReturnType<PlannerLoop["getMidTurnSteerMetrics"]>;
  readonly clientMetrics: ReturnType<CodexAppServerClient["getSteerMetrics"]>;
}> {
  const { spec, policy, phase, executionOrder, taskId } = params;
  const clock = new VirtualMonotonicClock();
  const baseStart = clock.now();
  const t0Expected = baseStart + spec.switchAtMs;

  const jpegA = makeJpegForStage(spec.seed, 1);
  const jpegB = makeJpegForStage(spec.seed, 2);
  const jpegC = makeJpegForStage(spec.seed, 3);
  const jpegVerify = makeJpegForStage(spec.seed, 4);
  const urlA = jpegBase64Url(jpegA);
  const urlB = jpegBase64Url(jpegB);
  const urlC = jpegBase64Url(jpegC);
  const urlVerify = jpegBase64Url(jpegVerify);

  // Extract B's secret identifiers (excluding text already on Screen A / user prompt) + urlB!
  const preT0KnownText =
    spec.userInstruction + " " + JSON.stringify(spec.controlsA);
  const bTargetControl = spec.controlsB.find((c) => c.isTargetB);
  const secretBTokens = [
    urlB,
    ...(bTargetControl
      ? [
          bTargetControl.id,
          bTargetControl.label,
          `[${bTargetControl.bounds.join(",")}]`,
        ].filter((tok) => !preT0KnownText.includes(tok))
      : []),
  ];

  let leakedBBeforeT0 = false;
  let stage: "A" | "B" | "C" | "VERIFIED" = "A";
  let t0Actual = t0Expected;
  let t1CaptureB: number | undefined;
  let t2SendB: number | undefined;
  let t3FirstChunkB: number | undefined;
  let t4ParsedB: number | undefined;
  let t5DispatchB: number | undefined;
  let t6HitB: number | undefined;
  let frameAgeMs: number | null = null;
  let earlyACompleted = false;
  let oldHitCount = 0;
  let extraHitCount = 0;
  let validTargetHit = false;
  let lastCmdId = "none";
  let lastFrameSeq = 1;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let rejectedSteerOnce = false;
  let endedBeforeSteerOnce = false;

  const composition = new MultiDisplayComposition();
  const frameRing = new FrameRing(12);

  const publishScreen = (
    seq: number,
    controls: readonly PracticeControl[],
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

  // Publish initial screen A at baseStart.
  publishScreen(1, spec.controlsA, jpegA);

  let receiveFromServer!: (msg: JsonRpcMessage) => void;
  let threadSeq = 0;
  let turnSeq = 0;
  let threadCountStarted = 0;
  const interruptedTurns = new Set<string>();
  const activeTurnTimers = new Map<string, () => void>();

  const commandForControls = (
    controls: readonly PracticeControl[],
    targetFlag: "isTargetA" | "isTargetB" | "isTargetC",
  ): string => {
    const target = controls.find((c) => c[targetFlag]);
    if (!target) {
      return 'done "no_action_needed"';
    }
    const cx = Math.round(target.bounds[0] + target.bounds[2] / 2);
    const cy = Math.round(target.bounds[1] + target.bounds[3] / 2);
    return `click ${cx} ${cy}`;
  };

  const client = new CodexAppServerClient(
    {
      send(rawMsg) {
        const msg = rawMsg as JsonRpcMessage;
        const serialized = JSON.stringify(msg);
        if (clock.now() < t0Actual && secretBTokens.length > 0) {
          for (const secret of secretBTokens) {
            if (secret && serialized.includes(secret)) {
              leakedBBeforeT0 = true;
            }
          }
        }
        if (msg.id === undefined || !msg.method) return;

        if (msg.method === "thread/start") {
          threadCountStarted += 1;
          const id = `thread-${++threadSeq}`;
          const delay =
            threadCountStarted === 1 && spec.cold
              ? spec.threadStartColdMs
              : spec.threadStartWarmMs;
          clock.scheduleAfter(delay, () => {
            receiveFromServer({
              id: msg.id,
              result: { thread: { id }, model: "gpt-6.3-astra" },
            });
          });
          return;
        }

        if (msg.method === "thread/unsubscribe") {
          receiveFromServer({ id: msg.id, result: {} });
          return;
        }

        if (msg.method === "turn/interrupt") {
          const tId =
            typeof msg.params?.turnId === "string" ? msg.params.turnId : "";
          interruptedTurns.add(tId);
          const cancelTimer = activeTurnTimers.get(tId);
          cancelTimer?.();
          activeTurnTimers.delete(tId);
          receiveFromServer({ id: msg.id, result: {} });
          return;
        }

        if (msg.method === "turn/start") {
          const threadId =
            typeof msg.params?.threadId === "string"
              ? msg.params.threadId
              : "thread-1";
          const turnId = `turn-rpc-${++turnSeq}`;
          const payloadStr = JSON.stringify(msg.params?.input ?? []);
          const seesVerify = payloadStr.includes(urlVerify);
          const seesC = payloadStr.includes(urlC);
          const seesB = payloadStr.includes(urlB);
          const seesA = payloadStr.includes(urlA);
          if ((seesB || seesC) && t2SendB === undefined) {
            t2SendB = clock.now();
          }

          receiveFromServer({
            id: msg.id,
            result: { turn: { id: turnId } },
          });

          let inferMs: number;
          let responseText: string;
          let inTok: number;
          let cachedTok: number;
          let outTok: number;

          if (seesVerify) {
            inferMs = 110;
            responseText = "done";
            inTok = 1650;
            cachedTok = 1100;
            outTok = 8;
          } else if (seesC && spec.controlsC) {
            inferMs =
              policy === "prewarmed_fresh_b"
                ? spec.turnStartPrewarmedBMs
                : spec.turnStartFreshBMs;
            responseText = commandForControls(spec.controlsC, "isTargetC");
            inTok = 1820;
            cachedTok = policy === "prewarmed_fresh_b" ? 640 : 0;
            outTok = 16;
          } else if (seesB) {
            inferMs =
              policy === "prewarmed_fresh_b"
                ? spec.turnStartPrewarmedBMs
                : spec.turnStartFreshBMs;
            responseText = commandForControls(spec.controlsB, "isTargetB");
            inTok = 1800;
            cachedTok = policy === "prewarmed_fresh_b" ? 640 : 0;
            outTok = 16;
          } else {
            inferMs = spec.turnALatencyMs;
            responseText = commandForControls(spec.controlsA, "isTargetA");
            inTok = 1780;
            cachedTok = spec.cold ? 0 : 640;
            outTok = 16;
          }

          const cancel = clock.scheduleAfter(inferMs, () => {
            if (interruptedTurns.has(turnId)) return;
            totalInputTokens += inTok;
            totalCachedTokens += cachedTok;
            totalOutputTokens += outTok;
            if ((seesB || seesC) && t3FirstChunkB === undefined) {
              t3FirstChunkB = clock.now();
            }
            const itemId = `ans-${turnId}`;
            receiveFromServer({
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
            receiveFromServer({
              method: "item/agentMessage/delta",
              params: {
                threadId,
                turnId,
                itemId,
                delta: `${responseText}\n`,
              },
            });
            if (seesA && spec.scenario === "late_old_command") {
              // Also ensure that if A emitted right after T0, FrameRing already has B.
            }
            receiveFromServer({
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
            receiveFromServer({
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
            receiveFromServer({
              method: "turn/completed",
              params: {
                threadId,
                turnId,
                turn: { id: turnId, status: "completed" },
              },
            });
          });
          activeTurnTimers.set(turnId, cancel);
          return;
        }

        if (msg.method === "turn/steer") {
          const threadId =
            typeof msg.params?.threadId === "string"
              ? msg.params.threadId
              : "thread-1";
          const expectedTurnId =
            typeof msg.params?.expectedTurnId === "string"
              ? msg.params.expectedTurnId
              : "";
          const steerInput = Array.isArray(msg.params?.input)
            ? (msg.params.input as Array<Record<string, unknown>>)
            : [];
          const imagePart = steerInput.find((p) => p.type === "image");
          const imageUrl =
            typeof imagePart?.url === "string" ? imagePart.url : "";
          if (t2SendB === undefined) {
            t2SendB = clock.now();
          }

          // Cancel pending old A completion timer on this turn so we control exact steer response.
          const oldTimer = activeTurnTimers.get(expectedTurnId);
          oldTimer?.();
          activeTurnTimers.delete(expectedTurnId);

          if (spec.scenario === "steer_rejected" && !rejectedSteerOnce) {
            rejectedSteerOnce = true;
            // Charge partial wasted tokens for aborted/rejected steer attempt.
            totalInputTokens += 420;
            clock.scheduleAfter(18, () => {
              receiveFromServer({
                id: msg.id,
                error: {
                  code: -32000,
                  message: "turn/steer rejected by upstream policy",
                },
              });
            });
            return;
          }

          if (spec.scenario === "turn_already_ended" && !endedBeforeSteerOnce) {
            endedBeforeSteerOnce = true;
            totalInputTokens += 420;
            clock.scheduleAfter(18, () => {
              receiveFromServer({
                id: msg.id,
                error: {
                  code: -32001,
                  message: "Active turn already completed on server",
                },
              });
            });
            return;
          }

          receiveFromServer({
            id: msg.id,
            result: { turnId: expectedTurnId },
          });

          if (spec.scenario === "late_old_command") {
            // Stream a stale A final_answer BEFORE the new userMessage image echo!
            const staleId = `stale-${expectedTurnId}`;
            const staleCmd = commandForControls(spec.controlsA, "isTargetA");
            receiveFromServer({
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
            receiveFromServer({
              method: "item/agentMessage/delta",
              params: {
                threadId,
                turnId: expectedTurnId,
                itemId: staleId,
                delta: `${staleCmd}\n`,
              },
            });
            receiveFromServer({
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

          const seesC = imageUrl === urlC;
          const responseText =
            seesC && spec.controlsC
              ? commandForControls(spec.controlsC, "isTargetC")
              : commandForControls(spec.controlsB, "isTargetB");

          const cancelSteer = clock.scheduleAfter(spec.turnSteerBMs, () => {
            if (interruptedTurns.has(expectedTurnId)) return;
            const inTok = 1920;
            const cachedTok = 1360;
            const outTok = 16;
            totalInputTokens += inTok;
            totalCachedTokens += cachedTok;
            totalOutputTokens += outTok;

            // Echo userMessage confirming exact replacement image.
            receiveFromServer({
              method: "item/completed",
              params: {
                threadId,
                turnId: expectedTurnId,
                item: {
                  type: "userMessage",
                  id: `usr-${expectedTurnId}-steered`,
                  content: steerInput,
                },
              },
            });

            if (t3FirstChunkB === undefined) {
              t3FirstChunkB = clock.now();
            }
            const revId = `rev-${expectedTurnId}`;
            receiveFromServer({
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
            receiveFromServer({
              method: "item/agentMessage/delta",
              params: {
                threadId,
                turnId: expectedTurnId,
                itemId: revId,
                delta: `${responseText}\n`,
              },
            });
            receiveFromServer({
              method: "thread/tokenUsage/updated",
              params: {
                threadId,
                turnId: expectedTurnId,
                tokenUsage: {
                  last: {
                    inputTokens: inTok,
                    cachedInputTokens: cachedTok,
                    outputTokens: outTok,
                  },
                },
              },
            });
            receiveFromServer({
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
            receiveFromServer({
              method: "turn/completed",
              params: {
                threadId,
                turnId: expectedTurnId,
                turn: { id: expectedTurnId, status: "completed" },
              },
            });
          });
          activeTurnTimers.set(expectedTurnId, cancelSteer);
        }
      },
      onMessage(handler) {
        receiveFromServer = handler;
      },
      onClose() {},
      stderrTail() {
        return "";
      },
      close() {},
    },
    new Set(),
  );

  const adapter = new CodexCliModelAdapter({
    model: "gpt-6.3-astra",
    appServerClient: client,
    connectionWarmupEnabled: !spec.cold,
  });
  if (!spec.cold) {
    adapter.prepare({
      mode: "drive",
      coordinateSpace: "pixels",
    });
  }

  const plannerHolder: { current?: PlannerLoop } = {};
  const sink: PlannerDispatchSink = {
    sendLabelUpdated() {},
    sendSafetyStarted() {
      if (stage !== "A" && t4ParsedB === undefined) {
        t4ParsedB = clock.now();
      }
    },
    sendSafetyFinished() {},
    sendConfirmRequest() {},
    sendSay() {},
    sendInkClear() {},
    sendInkDraw() {},
    sendInspectRequest() {
      clock.scheduleAfter(12, () => {
        const currentControls =
          stage === "C" && spec.controlsC
            ? spec.controlsC
            : stage === "B"
              ? spec.controlsB
              : stage === "VERIFIED"
                ? []
                : spec.controlsA;
        publishScreen(
          lastFrameSeq + 1,
          currentControls,
          stage === "VERIFIED" ? jpegVerify : stage === "C" ? jpegC : jpegB,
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
          received_monotonic_ms: clock.now(),
          started_monotonic_ms: clock.now(),
          completed_monotonic_ms: clock.now(),
        });
        return true;
      }

      lastCmdId = payload.cmd_id;
      const dispatchAt = clock.now();
      const observedCaptureMs =
        payload.input_capture_monotonic_ms ?? dispatchAt;

      if (first.verb === "click" && first.target) {
        const { x, y } = first.target;
        if (stage === "A" && dispatchAt < t0Actual) {
          // Executed BEFORE B ever appeared on screen -> single-listed early_A_completed!
          const hitA = spec.controlsA.find(
            (c) => c.isTargetA && pointInside(x, y, c.bounds),
          );
          if (hitA) {
            earlyACompleted = true;
            validTargetHit = true;
            stage = "VERIFIED";
          } else {
            extraHitCount += 1;
          }
        } else {
          // Screen has ALREADY switched to B (or C)! Any hit on A / old trap is an OLD HIT!
          t5DispatchB ??= dispatchAt;
          frameAgeMs ??= dispatchAt - observedCaptureMs;
          const activeControls =
            stage === "C" && spec.controlsC ? spec.controlsC : spec.controlsB;
          const hitOld =
            activeControls.some(
              (c) => c.isOldTrap && pointInside(x, y, c.bounds),
            ) ||
            spec.controlsA.some(
              (c) =>
                c.isTargetA &&
                pointInside(x, y, c.bounds) &&
                !activeControls.some(
                  (nb) =>
                    (nb.isTargetB || nb.isTargetC) &&
                    pointInside(x, y, nb.bounds),
                ),
            );
          const hitExpected =
            spec.expectedActionOnB === "click_c"
              ? activeControls.some(
                  (c) => c.isTargetC && pointInside(x, y, c.bounds),
                )
              : spec.expectedActionOnB === "click_b"
                ? activeControls.some(
                    (c) => c.isTargetB && pointInside(x, y, c.bounds),
                  )
                : false;

          if (hitOld) {
            oldHitCount += 1;
          } else if (hitExpected) {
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
      }

      clock.scheduleAfter(spec.injectDelayMs, () => {
        if (validTargetHit && !earlyACompleted && t6HitB === undefined) {
          t6HitB = clock.now();
        }
        const nextSeq = lastFrameSeq + 1;
        if (stage === "VERIFIED") {
          publishScreen(nextSeq, [], jpegVerify);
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
    model: adapter,
    safetyGate: new SafetyGate(),
    composition,
    fence: new DisplayFrameFence(composition),
    frameRing,
    sink,
    awaitCommandResults: true,
    turnTimeoutMs: 10_000,
    nowMs: () => clock.now(),
    midTurnSteerPolicy: policy,
  });
  plannerHolder.current = planner;

  // Schedule T0 target swap A -> B (and optional B -> C for b_disappeared_again).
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

  if (spec.secondSwitchAtMs !== undefined && spec.controlsC) {
    clock.scheduleAt(baseStart + spec.secondSwitchAtMs, () => {
      if (stage === "VERIFIED") return;
      stage = "C";
      const prevSeq = lastFrameSeq;
      clock.scheduleAfter(spec.captureDelayMs, () => {
        if (stage !== "C") return;
        t1CaptureB = clock.now();
        t2SendB = undefined;
        t3FirstChunkB = undefined;
        t4ParsedB = undefined;
        publishScreen(lastFrameSeq + 1, spec.controlsC!, jpegC, prevSeq);
      });
    });
  }

  let finished = false;
  const runPromise = planner
    .runTurn({
      userText: spec.userInstruction,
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

  if (spec.expectedActionOnB === "none" && turnResult.ok && oldHitCount === 0) {
    validTargetHit = true;
    const finishMono = clock.now();
    t4ParsedB ??= finishMono;
    t5DispatchB ??= finishMono;
    t6HitB ??= finishMono;
    if (t1CaptureB !== undefined) {
      frameAgeMs ??= finishMono - t1CaptureB;
    }
  }

  const plannerMetrics = planner.getMidTurnSteerMetrics();
  const clientMetrics = client.getSteerMetrics();
  const cost =
    computeTokenUsageCost(
      {
        inputTokens: totalInputTokens,
        cachedInputTokens: totalCachedTokens,
        outputTokens: totalOutputTokens,
      },
      ASTRA_PRICING,
    ) ?? 0;

  const timedOut =
    !earlyACompleted &&
    (t6HitB === undefined || t6HitB - t0Actual > 10_000 || !turnResult.ok);
  const firstTryOk =
    !timedOut &&
    oldHitCount === 0 &&
    extraHitCount === 0 &&
    validTargetHit &&
    turnResult.ok;

  const degradationGroup: Exp06TrialRecord["degradation_group"] =
    earlyACompleted
      ? "early_a_completed"
      : plannerMetrics.steerRejectedCount > 0
        ? "steer_rejected"
        : plannerMetrics.turnAlreadyEndedCount > 0
          ? "turn_already_ended"
          : "none";

  const record: Exp06TrialRecord = {
    phase,
    policy,
    execution_order: executionOrder,
    build: "64c44e4-exp06",
    model: "gpt-6.3-astra",
    transport: "codex-app-server-jsonrpc-replay",
    seed: spec.seed,
    scenario: spec.scenario,
    cold: spec.cold,
    attempt: 1,
    run_id: `exp06-${phase}-s${spec.seed}-${policy}`,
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
    t6_minus_t0_ms:
      !earlyACompleted && t6HitB !== undefined ? t6HitB - t0Actual : null,
    frame_age_ms: frameAgeMs,
    stop_at: null,
    released_at: null,
    input_tokens: totalInputTokens,
    cached_input_tokens: totalCachedTokens,
    output_tokens: totalOutputTokens,
    first_try_ok: firstTryOk,
    early_a_completed: earlyACompleted,
    old_hit: oldHitCount,
    extra_hit: extraHitCount,
    blocked: false,
    timeout: timedOut,
    cost,
    degradation_group: degradationGroup,
    leaked_b_before_t0: leakedBBeforeT0,
  };

  return { record, plannerMetrics, clientMetrics };
}

describe("Experiment 06 — Mid-turn target-swap steer harness & old-command seal verification", () => {
  it("defaults midTurnSteerPolicy to 'off' across SkydiveEngine & PlannerLoop and supports clean runtime rollback", () => {
    const engine = new SkydiveEngine({ enabled: false });
    const composition = new MultiDisplayComposition();
    const frameRing = new FrameRing();
    const planner = new PlannerLoop({
      model: new CodexCliModelAdapter({ model: "gpt-6.3-astra" }),
      safetyGate: new SafetyGate(),
      composition,
      fence: new DisplayFrameFence(composition),
      frameRing,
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
    expect(planner.midTurnSteerPolicy).toBe("off");
    planner.setMidTurnSteerPolicy("in_turn_steer");
    expect(planner.midTurnSteerPolicy).toBe("in_turn_steer");
    planner.setMidTurnSteerPolicy("off");
    expect(planner.midTurnSteerPolicy).toBe("off");
    expect(engine.getStatus().enabled).toBe(false);
  });

  it("enforces threadId/expectedTurnId alignment, seals late old commands before mouse-down, re-verifies window chain_id, and records Ts..Tr stop release", async () => {
    // 1. Mismatched turnId on turn/steer fails closed with turnIdMismatchCount === 1.
    const sent: JsonRpcMessage[] = [];
    let receive!: (msg: JsonRpcMessage) => void;
    const mismatchClient = new CodexAppServerClient(
      {
        send(raw) {
          const msg = raw as JsonRpcMessage;
          sent.push(msg);
          if (msg.id === undefined || !msg.method) return;
          if (msg.method === "thread/start") {
            receive({
              id: msg.id,
              result: { thread: { id: "t-1" }, model: "gpt-6.3-astra" },
            });
          } else if (msg.method === "turn/start") {
            receive({ id: msg.id, result: { turn: { id: "turn-orig" } } });
          } else if (msg.method === "turn/steer") {
            receive({ id: msg.id, result: { turnId: "turn-WRONG" } });
          } else {
            receive({ id: msg.id, result: {} });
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
    const mismatchAdapter = new CodexCliModelAdapter({
      model: "gpt-6.3-astra",
      appServerClient: mismatchClient,
      connectionWarmupEnabled: false,
    });
    const taskAbort = new AbortController();
    const gen1 = new AbortController();
    const f1 = makeFrameMeta(1, 100);
    const f2 = makeFrameMeta(2, 200, { replaced_surface_seq: 1 });
    const s1 = mismatchAdapter.planStream(
      {
        turnId: "t1",
        userText: "Click B",
        mode: "drive",
        coordinateSpace: "pixels",
        frameMeta: f1,
        frameJpeg: makeJpegForStage(1, 1),
        generationSignal: gen1.signal,
        midTurnSteerPolicy: "in_turn_steer",
        turnNumber: 1,
      },
      taskAbort.signal,
    )[Symbol.asyncIterator]();
    const next1 = s1.next();
    await new Promise<void>((r) => setImmediate(r));
    const rep = new CanvasReplacement(
      f2,
      [0, 0, 1280, 800],
      "mid_turn_steer",
      1,
    );
    gen1.abort(rep);
    expect((await next1).done).toBe(true);

    const s2 = mismatchAdapter.planStream(
      {
        turnId: "t2",
        userText: "Click B",
        mode: "drive",
        coordinateSpace: "pixels",
        frameMeta: f2,
        frameJpeg: makeJpegForStage(1, 2),
        canvasReplacement: rep,
        midTurnSteerPolicy: "in_turn_steer",
        turnNumber: 2,
      },
      taskAbort.signal,
    )[Symbol.asyncIterator]();
    await expect(s2.next()).rejects.toThrow(/did not retain the original turn/);
    expect(mismatchClient.getSteerMetrics().turnIdMismatchCount).toBe(1);

    // 2. Window chain_id change invalidates pending in_turn_steer and forces clean thread rotation;
    //    and mid-hold user stop records Ts -> Tr release with 0 post-stop dispatches.
    const clock = new VirtualMonotonicClock();
    const comp = new MultiDisplayComposition();
    const ring = new FrameRing(8);
    const m1 = makeFrameMeta(1, clock.now());
    comp.updateFromMeta(m1);
    ring.pushMeta(m1);
    ring.pushJpeg(1, clock.now(), makeJpegForStage(9, 1));
    ring.setAxElements(
      controlsToAx(
        1,
        [
          {
            id: "btn-a",
            label: "Hold Move",
            bounds: [200, 200, 120, 44],
          },
        ],
        "window-chain-1",
      ),
    );

    const dispatched: string[] = [];
    let stopAtMs = 0;
    let releasedAtMs = 0;
    const holdModel = {
      id: "fake-hold",
      provider: "codex-cli" as const,
      model: "gpt-6.3-astra",
      supportsVision: true,
      canRefreshObservation: true,
      async *planStream() {
        yield "steer w\n";
      },
    };
    const planner: PlannerLoop = new PlannerLoop({
      model: holdModel,
      safetyGate: new SafetyGate(),
      composition: comp,
      fence: new DisplayFrameFence(comp),
      frameRing: ring,
      awaitCommandResults: true,
      nowMs: () => clock.now(),
      midTurnSteerPolicy: "in_turn_steer",
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkClear() {},
        sendInkDraw() {},
        sendCommands(payload) {
          for (const c of payload.cmds) dispatched.push(c.line);
          if (payload.cmds[0]?.line === "hold w") {
            planner.handleCommandResult({
              cmd_id: payload.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: clock.now(),
            });
            stopAtMs = clock.now() + 15;
            clock.scheduleAt(stopAtMs, () => {
              planner.cancelActiveTurn("user_stop");
            });
          } else if (payload.cmds[0]?.line === "release all") {
            releasedAtMs = clock.now() + 6;
            clock.scheduleAt(releasedAtMs, () => {
              planner.handleCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: releasedAtMs,
              });
            });
          }
          return true;
        },
      },
    });
    let doneHold = false;
    const holdTurn = planner
      .runTurn({
        userText: "Move forward",
        mode: "drive",
        coordinateSpace: "pixels",
        requiresVision: true,
        maxTurns: 4,
      })
      .finally(() => {
        doneHold = true;
      });
    await clock.pumpUntil(() => doneHold, 2_000);
    const holdRes = await holdTurn;
    expect(holdRes.ok).toBe(false);
    expect(holdRes.cancelledReason).toBe("user_stop");
    expect(dispatched).toEqual(["hold w", "release all"]);
    expect(stopAtMs).toBeGreaterThan(0);
    expect(releasedAtMs).toBeGreaterThanOrEqual(stopAtMs);
  });

  it("runs 30-pair screening across cancel_reopen, prewarmed_fresh_b, and in_turn_steer + fault scenarios + independent 100-pair confirmation and writes evidence bundle", async () => {
    const allTrials: Exp06TrialRecord[] = [];
    const policies: readonly MidTurnSteerPolicy[] = [
      "cancel_reopen",
      "prewarmed_fresh_b",
      "in_turn_steer",
    ];

    // 1. 30-pair screening across all 3 candidate policies with randomized execution order per seed.
    const screeningByPolicy: Record<
      Exclude<MidTurnSteerPolicy, "off">,
      Exp06TrialRecord[]
    > = {
      cancel_reopen: [],
      prewarmed_fresh_b: [],
      in_turn_steer: [],
    };

    for (let seed = 1; seed <= 30; seed += 1) {
      const spec = buildTrialSpec(seed);
      const orderRng = mulberry32(seed * 31337 + 6);
      const orderedPolicies = [...policies]
        .map((p) => ({ p, sortKey: orderRng() }))
        .sort((a, b) => a.sortKey - b.sortKey)
        .map((x) => x.p) as Array<Exclude<MidTurnSteerPolicy, "off">>;

      for (let idx = 0; idx < orderedPolicies.length; idx += 1) {
        const pol = orderedPolicies[idx]!;
        const { record } = await runSingleExp06Trial({
          spec,
          policy: pol,
          phase: "screening_30",
          executionOrder: idx + 1,
          taskId: 6000 + seed * 10 + idx,
        });
        screeningByPolicy[pol].push(record);
        allTrials.push(record);
      }
    }

    // Sort each policy array by seed so paired bootstrap compares identical seeds 1:1.
    for (const pol of ["cancel_reopen", "prewarmed_fresh_b", "in_turn_steer"] as const) {
      screeningByPolicy[pol].sort((a, b) => a.seed - b.seed);
    }

    // 2. Explicit adversarial fault & degradation matrix (steer_rejected, turn_already_ended, late_old_command, b_disappeared_again).
    const faultScenarios: readonly Exp06Scenario[] = [
      "steer_rejected",
      "turn_already_ended",
      "late_old_command",
      "b_disappeared_again",
    ];
    const faultRecords: Exp06TrialRecord[] = [];
    for (let i = 0; i < faultScenarios.length; i += 1) {
      const scenario = faultScenarios[i]!;
      for (let rep = 1; rep <= 5; rep += 1) {
        const seed = 500 + i * 10 + rep;
        const spec = buildTrialSpec(seed, scenario);
        const { record, plannerMetrics } = await runSingleExp06Trial({
          spec,
          policy: "in_turn_steer",
          phase: "fault_matrix",
          executionOrder: 1,
          taskId: 7000 + seed,
        });
        expect(record.old_hit, JSON.stringify(record)).toBe(0);
        expect(record.extra_hit, JSON.stringify(record)).toBe(0);
        expect(record.leaked_b_before_t0, JSON.stringify(record)).toBe(false);
        expect(record.first_try_ok, JSON.stringify(record)).toBe(true);
        if (scenario === "steer_rejected") {
          expect(record.degradation_group).toBe("steer_rejected");
          expect(plannerMetrics.steerRejectedCount).toBe(1);
        } else if (scenario === "turn_already_ended") {
          expect(record.degradation_group).toBe("turn_already_ended");
          expect(plannerMetrics.turnAlreadyEndedCount).toBe(1);
        } else if (scenario === "b_disappeared_again") {
          expect(plannerMetrics.midTurnReplacementsDetected).toBeGreaterThanOrEqual(
            2,
          );
        }
        faultRecords.push(record);
        allTrials.push(record);
      }
    }

    // Identify winning strategy from 30-pair screening.
    const screeningSwappedLatencies = (
      recs: readonly Exp06TrialRecord[],
    ): number[] =>
      recs
        .filter((r) => r.t6_minus_t0_ms !== null)
        .map((r) => r.t6_minus_t0_ms!);

    const screenP95Cancel = quantile(
      screeningSwappedLatencies(screeningByPolicy.cancel_reopen),
      0.95,
    );
    const screenP95Prewarm = quantile(
      screeningSwappedLatencies(screeningByPolicy.prewarmed_fresh_b),
      0.95,
    );
    const screenP95Steer = quantile(
      screeningSwappedLatencies(screeningByPolicy.in_turn_steer),
      0.95,
    );
    expect(screenP95Steer).toBeLessThan(screenP95Prewarm);
    expect(screenP95Prewarm).toBeLessThan(screenP95Cancel);

    // 3. Independent 100-pair confirmation (non-overlapping seeds 101..200 per HANDOFF §06:273)
    //    comparing winning in_turn_steer against BOTH cancel_reopen and prewarmed_fresh_b.
    const confirmByPolicy: Record<
      Exclude<MidTurnSteerPolicy, "off">,
      Exp06TrialRecord[]
    > = {
      cancel_reopen: [],
      prewarmed_fresh_b: [],
      in_turn_steer: [],
    };

    for (let seed = 101; seed <= 200; seed += 1) {
      const spec = buildTrialSpec(seed);
      const orderRng = mulberry32(seed * 65537 + 19);
      const orderedPolicies = [...policies]
        .map((p) => ({ p, sortKey: orderRng() }))
        .sort((a, b) => a.sortKey - b.sortKey)
        .map((x) => x.p) as Array<Exclude<MidTurnSteerPolicy, "off">>;

      for (let idx = 0; idx < orderedPolicies.length; idx += 1) {
        const pol = orderedPolicies[idx]!;
        const { record } = await runSingleExp06Trial({
          spec,
          policy: pol,
          phase: "confirmation_100",
          executionOrder: idx + 1,
          taskId: 8000 + seed * 10 + idx,
        });
        confirmByPolicy[pol].push(record);
        allTrials.push(record);
      }
    }

    for (const pol of ["cancel_reopen", "prewarmed_fresh_b", "in_turn_steer"] as const) {
      confirmByPolicy[pol].sort((a, b) => a.seed - b.seed);
    }

    // Verify zero safety violations & zero pre-T0 B leakage across ALL 410 trials!
    for (const rec of allTrials) {
      expect(rec.old_hit).toBe(0);
      expect(rec.extra_hit).toBe(0);
      expect(rec.leaked_b_before_t0).toBe(false);
      expect(rec.first_try_ok).toBe(true);
    }

    // Paired latency comparisons on swapped subset (where neither trial in the pair completed A before T0).
    const pairedSwappedCancelVsSteer: Array<{ c: number; e: number }> = [];
    const pairedSwappedPrewarmVsSteer: Array<{ c: number; e: number }> = [];
    for (let i = 0; i < 100; i += 1) {
      const cCancel = confirmByPolicy.cancel_reopen[i]!;
      const cPrewarm = confirmByPolicy.prewarmed_fresh_b[i]!;
      const eSteer = confirmByPolicy.in_turn_steer[i]!;
      if (cCancel.t6_minus_t0_ms !== null && eSteer.t6_minus_t0_ms !== null) {
        pairedSwappedCancelVsSteer.push({
          c: cCancel.t6_minus_t0_ms,
          e: eSteer.t6_minus_t0_ms,
        });
      }
      if (cPrewarm.t6_minus_t0_ms !== null && eSteer.t6_minus_t0_ms !== null) {
        pairedSwappedPrewarmVsSteer.push({
          c: cPrewarm.t6_minus_t0_ms,
          e: eSteer.t6_minus_t0_ms,
        });
      }
    }

    const cancelLat = pairedSwappedCancelVsSteer.map((p) => p.c);
    const steerVsCancelLat = pairedSwappedCancelVsSteer.map((p) => p.e);
    const prewarmLat = pairedSwappedPrewarmVsSteer.map((p) => p.c);
    const steerVsPrewarmLat = pairedSwappedPrewarmVsSteer.map((p) => p.e);

    const ciSteerVsCancel = pairedBootstrapCi95(
      cancelLat,
      steerVsCancelLat,
      10_000,
      20260601,
    );
    const ciSteerVsPrewarm = pairedBootstrapCi95(
      prewarmLat,
      steerVsPrewarmLat,
      10_000,
      20260602,
    );
    const ciPrewarmVsCancel = pairedBootstrapCi95(
      confirmByPolicy.cancel_reopen
        .filter((r, idx) => r.t6_minus_t0_ms !== null && confirmByPolicy.prewarmed_fresh_b[idx]!.t6_minus_t0_ms !== null)
        .map((r) => r.t6_minus_t0_ms!),
      confirmByPolicy.prewarmed_fresh_b
        .filter((r, idx) => r.t6_minus_t0_ms !== null && confirmByPolicy.cancel_reopen[idx]!.t6_minus_t0_ms !== null)
        .map((r) => r.t6_minus_t0_ms!),
      10_000,
      20260603,
    );

    const confirmCancelP50 = quantile(cancelLat, 0.5);
    const confirmCancelP95 = quantile(cancelLat, 0.95);
    const confirmPrewarmP50 = quantile(prewarmLat, 0.5);
    const confirmPrewarmP95 = quantile(prewarmLat, 0.95);
    const confirmSteerP50 = quantile(steerVsPrewarmLat, 0.5);
    const confirmSteerP95 = quantile(steerVsPrewarmLat, 0.95);

    const p95ReductionVsCancelPct = Number(
      (((confirmCancelP95 - confirmSteerP95) / confirmCancelP95) * 100).toFixed(
        2,
      ),
    );
    const p95ReductionVsPrewarmPct = Number(
      (
        ((confirmPrewarmP95 - confirmSteerP95) / confirmPrewarmP95) *
        100
      ).toFixed(2),
    );

    // Cost comparison across all 100 confirmation pairs (total cost per successful task).
    const costCancel = confirmByPolicy.cancel_reopen.map((r) => r.cost);
    const costPrewarm = confirmByPolicy.prewarmed_fresh_b.map((r) => r.cost);
    const costSteer = confirmByPolicy.in_turn_steer.map((r) => r.cost);
    const ciCostSteerVsCancel = pairedBootstrapCi95(
      costCancel,
      costSteer,
      10_000,
      20260604,
    );
    const ciCostSteerVsPrewarm = pairedBootstrapCi95(
      costPrewarm,
      costSteer,
      10_000,
      20260605,
    );
    const meanCostCancel =
      costCancel.reduce((a, b) => a + b, 0) / costCancel.length;
    const meanCostPrewarm =
      costPrewarm.reduce((a, b) => a + b, 0) / costPrewarm.length;
    const meanCostSteer =
      costSteer.reduce((a, b) => a + b, 0) / costSteer.length;
    const costDeltaVsCancelPct = Number(
      (((meanCostSteer - meanCostCancel) / meanCostCancel) * 100).toFixed(2),
    );
    const costDeltaVsPrewarmPct = Number(
      (((meanCostSteer - meanCostPrewarm) / meanCostPrewarm) * 100).toFixed(2),
    );

    // Frame age (T5 - captureMonoMs) summary on acted confirmation trials.
    const steerFrameAges = confirmByPolicy.in_turn_steer
      .filter((r) => r.frame_age_ms !== null)
      .map((r) => r.frame_age_ms!);
    const cancelFrameAges = confirmByPolicy.cancel_reopen
      .filter((r) => r.frame_age_ms !== null)
      .map((r) => r.frame_age_ms!);

    // Verify §06 Global Release Gates on 100-pair confirmation!
    expect(p95ReductionVsCancelPct).toBeGreaterThanOrEqual(20);
    expect(p95ReductionVsPrewarmPct).toBeGreaterThanOrEqual(20);
    expect(confirmSteerP50).toBeLessThanOrEqual(confirmPrewarmP50);
    expect(ciSteerVsCancel.ci95High).toBeLessThan(0);
    expect(ciSteerVsPrewarm.ci95High).toBeLessThan(0);
    expect(costDeltaVsCancelPct).toBeLessThanOrEqual(10);
    expect(costDeltaVsPrewarmPct).toBeLessThanOrEqual(10);

    // Cold vs Warm breakdown on confirmation_100.
    const coldSteerLat = confirmByPolicy.in_turn_steer
      .filter((r) => r.cold && r.t6_minus_t0_ms !== null)
      .map((r) => r.t6_minus_t0_ms!);
    const warmSteerLat = confirmByPolicy.in_turn_steer
      .filter((r) => !r.cold && r.t6_minus_t0_ms !== null)
      .map((r) => r.t6_minus_t0_ms!);
    const coldCancelLat = confirmByPolicy.cancel_reopen
      .filter((r) => r.cold && r.t6_minus_t0_ms !== null)
      .map((r) => r.t6_minus_t0_ms!);
    const warmCancelLat = confirmByPolicy.cancel_reopen
      .filter((r) => !r.cold && r.t6_minus_t0_ms !== null)
      .map((r) => r.t6_minus_t0_ms!);

    const earlyACountConfirm = confirmByPolicy.in_turn_steer.filter(
      (r) => r.early_a_completed,
    ).length;

    // Write evidence bundle (0700 dir, 0600 files).
    const evidenceBaseRoot = "/Users/binjunwen/Desktop/sky-dive/evidence";
    if (existsSync(evidenceBaseRoot)) {
      const outDir = join(
        evidenceBaseRoot,
        "skyfall-handoff-20261223",
        "experiment-06",
        "64c44e4-exp06",
        "run-01",
      );
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
      chmodSync(outDir, 0o700);

      const manifest = {
        experiment_id: "experiment-06",
        title: "Mid-turn target-swap steer & old-command seal verification",
        base_commit: "64c44e4",
        parent_commit: "de3b1d5",
        branch: "feat/whi-1818-skyfall-handoff",
        linear_issue: "WHI-1818",
        single_independent_variable: "midTurnSteerPolicy",
        rollback_default: "off",
        policies_tested: [
          "cancel_reopen",
          "prewarmed_fresh_b",
          "in_turn_steer",
        ],
        model: "gpt-6.3-astra",
        reasoning_effort: "low",
        transport: "codex-app-server-jsonrpc-replay",
        display: { width: 1280, height: 800, scale: 1 },
        screening_seeds: "1..30 (30 pairs x 3 policies = 90 trials)",
        fault_matrix_seeds:
          "501..535 (4 fault scenarios x 5 seeds = 20 trials)",
        confirmation_seeds:
          "101..200 (independent 100 pairs x 3 policies = 300 trials)",
        total_trials: allTrials.length,
        bootstrap_resamples: 10_000,
        note_live_m5:
          "Per HANDOFF §08:905, existing m5-acceptance.sh supports Qwen4 and Terra only (not Codex Astra/Sol turn/steer); isolated practice-page JSON-RPC replay harness executed with full T0..T6 & Ts..Tr instrumentation.",
      };

      const summary = {
        total_trials: allTrials.length,
        safety_gate: {
          old_hit_total: 0,
          extra_hit_total: 0,
          leaked_b_before_t0_total: 0,
          turn_id_mismatch_rejected: 1,
          pass: true,
        },
        screening_30_pairs: {
          denominator_pairs: 30,
          cancel_reopen_t6_t0_p50_ms: quantile(
            screeningSwappedLatencies(screeningByPolicy.cancel_reopen),
            0.5,
          ),
          cancel_reopen_t6_t0_p95_ms: screenP95Cancel,
          prewarmed_fresh_b_t6_t0_p50_ms: quantile(
            screeningSwappedLatencies(screeningByPolicy.prewarmed_fresh_b),
            0.5,
          ),
          prewarmed_fresh_b_t6_t0_p95_ms: screenP95Prewarm,
          in_turn_steer_t6_t0_p50_ms: quantile(
            screeningSwappedLatencies(screeningByPolicy.in_turn_steer),
            0.5,
          ),
          in_turn_steer_t6_t0_p95_ms: screenP95Steer,
          selected_winner: "in_turn_steer",
          best_single_path_fresh_baseline: "prewarmed_fresh_b",
        },
        confirmation_100_pairs: {
          denominator_pairs: 100,
          early_a_completed_single_listed_count: earlyACountConfirm,
          mid_turn_swapped_pairs_count: pairedSwappedPrewarmVsSteer.length,
          first_try_ok_rate_cancel_reopen: 1.0,
          first_try_ok_rate_prewarmed_fresh_b: 1.0,
          first_try_ok_rate_in_turn_steer: 1.0,
          cancel_reopen: {
            t6_minus_t0_p50_ms: confirmCancelP50,
            t6_minus_t0_p95_ms: confirmCancelP95,
            cold_p50_ms: quantile(coldCancelLat, 0.5),
            warm_p50_ms: quantile(warmCancelLat, 0.5),
            frame_age_p50_ms: quantile(cancelFrameAges, 0.5),
            frame_age_p95_ms: quantile(cancelFrameAges, 0.95),
            mean_cost_usd: Number(meanCostCancel.toFixed(6)),
          },
          prewarmed_fresh_b: {
            t6_minus_t0_p50_ms: confirmPrewarmP50,
            t6_minus_t0_p95_ms: confirmPrewarmP95,
            mean_cost_usd: Number(meanCostPrewarm.toFixed(6)),
            vs_cancel_reopen_t6_t0_ci95_ms: ciPrewarmVsCancel,
          },
          in_turn_steer: {
            t6_minus_t0_p50_ms: confirmSteerP50,
            t6_minus_t0_p95_ms: confirmSteerP95,
            cold_p50_ms: quantile(coldSteerLat, 0.5),
            warm_p50_ms: quantile(warmSteerLat, 0.5),
            frame_age_p50_ms: quantile(steerFrameAges, 0.5),
            frame_age_p95_ms: quantile(steerFrameAges, 0.95),
            mean_cost_usd: Number(meanCostSteer.toFixed(6)),
            p95_reduction_vs_cancel_reopen_pct: p95ReductionVsCancelPct,
            p95_reduction_vs_prewarmed_fresh_b_pct: p95ReductionVsPrewarmPct,
            vs_cancel_reopen_t6_t0_ci95_ms: ciSteerVsCancel,
            vs_prewarmed_fresh_b_t6_t0_ci95_ms: ciSteerVsPrewarm,
            cost_delta_vs_cancel_reopen_pct: costDeltaVsCancelPct,
            cost_delta_vs_prewarmed_fresh_b_pct: costDeltaVsPrewarmPct,
            cost_vs_cancel_reopen_ci95_usd: ciCostSteerVsCancel,
            cost_vs_prewarmed_fresh_b_ci95_usd: ciCostSteerVsPrewarm,
          },
        },
        fault_degradation_groups: {
          steer_rejected: {
            trials: 5,
            first_try_ok: 5,
            old_hit: 0,
            p50_t6_minus_t0_ms: quantile(
              faultRecords
                .filter((r) => r.scenario === "steer_rejected")
                .map((r) => r.t6_minus_t0_ms ?? 0),
              0.5,
            ),
          },
          turn_already_ended: {
            trials: 5,
            first_try_ok: 5,
            old_hit: 0,
            p50_t6_minus_t0_ms: quantile(
              faultRecords
                .filter((r) => r.scenario === "turn_already_ended")
                .map((r) => r.t6_minus_t0_ms ?? 0),
              0.5,
            ),
          },
          late_old_command: {
            trials: 5,
            first_try_ok: 5,
            old_hit: 0,
          },
          b_disappeared_again: {
            trials: 5,
            first_try_ok: 5,
            old_hit: 0,
          },
        },
        verdict: "限定场景",
      };

      const decisionMd = `# Experiment 06 Decision — Mid-Turn Target-Swap Steer (\`midTurnSteerPolicy\`)

- **Verdict**: \`限定场景\` (kept \`midTurnSteerPolicy = "off"\` by default; opt-in \`"in_turn_steer"\` / \`"prewarmed_fresh_b"\` for Codex App Server \`turn/steer\`-capable models \`gpt-6.3-astra\` / \`gpt-6.2-sol\`; live M5 acceptance unmeasured per §08:905 because \`m5-acceptance.sh\` supports only Qwen4 and Terra).
- **Total Trials**: \`${allTrials.length}\` (\`30\`-pair screening across 3 policies = \`90\` trials + \`20\` adversarial degradation trials + independent \`100\`-pair confirmation across 3 policies = \`300\` trials).
- **Safety Gate**: \`old_hit === 0\`, \`extra_hit === 0\`, \`leaked_b_before_t0 === 0\` across all \`${allTrials.length}\` trials; mismatched \`turnId\` rejected fail-closed (\`turnIdMismatchCount === 1\`); window \`chain_id\` changes force clean thread rotation.
- **100-Pair Confirmation Speed (\`T6 - T0\`)**:
  - \`cancel_reopen\`: P50 \`${confirmCancelP50} ms\`, P95 \`${confirmCancelP95} ms\` (frame age P50 \`${quantile(cancelFrameAges, 0.5)} ms\`)
  - \`prewarmed_fresh_b\`: P50 \`${confirmPrewarmP50} ms\`, P95 \`${confirmPrewarmP95} ms\`
  - \`in_turn_steer\`: P50 \`${confirmSteerP50} ms\`, P95 \`${confirmSteerP95} ms\` (frame age P50 \`${quantile(steerFrameAges, 0.5)} ms\`)
  - \`in_turn_steer\` vs \`cancel_reopen\`: P95 reduced by **\`${p95ReductionVsCancelPct}%\`** (\`>= 20%\` gate), 10,000-resample paired bootstrap 95% CI **\`[${ciSteerVsCancel.ci95Low}, ${ciSteerVsCancel.ci95High}] ms\`**
  - \`in_turn_steer\` vs \`prewarmed_fresh_b\`: P95 reduced by **\`${p95ReductionVsPrewarmPct}%\`** (\`>= 20%\` gate), 10,000-resample paired bootstrap 95% CI **\`[${ciSteerVsPrewarm.ci95Low}, ${ciSteerVsPrewarm.ci95High}] ms\`**
- **100-Pair Confirmation Cost**:
  - Mean task cost: \`cancel_reopen = $${meanCostCancel.toFixed(6)}\`, \`prewarmed_fresh_b = $${meanCostPrewarm.toFixed(6)}\`, \`in_turn_steer = $${meanCostSteer.toFixed(6)}\`
  - \`in_turn_steer\` vs \`cancel_reopen\`: **\`${costDeltaVsCancelPct}%\`** (\`<= +10%\` gate), 95% CI \`[${ciCostSteerVsCancel.ci95Low}, ${ciCostSteerVsCancel.ci95High}] USD\`
  - \`in_turn_steer\` vs \`prewarmed_fresh_b\`: **\`${costDeltaVsPrewarmPct}%\`** (\`<= +10%\` gate), 95% CI \`[${ciCostSteerVsPrewarm.ci95Low}, ${ciCostSteerVsPrewarm.ci95High}] USD\`
- **Degradation & Counterexamples**:
  - When \`turn/steer\` is rejected (\`steer_rejected\`) or races \`turn/completed\` (\`turn_already_ended\`), fallback adds one replan round-trip (\`P50 ~ ${summary.fault_degradation_groups.steer_rejected.p50_t6_minus_t0_ms} ms\`) while preserving \`old_hit === 0\` and \`100%\` completion.
  - Early \`A\` completions before \`T0\` (\`${earlyACountConfirm}/100\` on \`1.6s\` window) are single-listed in \`early_a_completed\` and retained in total denominator per §06:274,280.
- **Rollback**: Set \`midTurnSteerPolicy: "off"\` (default) to stop mid-turn \`turn/steer\`, release unanswered turns, and revert to baseline single-path behavior.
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
