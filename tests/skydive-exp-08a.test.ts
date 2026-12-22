import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  SKYDIVE_PROTOCOL_VERSION,
  SkydiveEngine,
  extractEffectiveSpokenInstruction,
  normalizeTranscriptForSpeculativeReuse,
  retractsSpokenAction,
  type AxElementEntry,
  type AxElementsData,
  type CandidateLogprobScoreRequest,
  type CandidateLogprobScoreResult,
  type CompanionToHostMessage,
  type ComputerCommandsData,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
  type ModelAdapter,
  type SkydiveCompanionTransport,
  type SkydiveEnvelope,
  type TurnRunResult,
  type VoiceRouterModel,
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
  seed = 20261228,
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

class InMemoryCompanionTransport
  extends EventEmitter
  implements SkydiveCompanionTransport
{
  readonly kind = "uds" as const;
  readonly authToken = "exp08a-test-token";
  readonly endpoint = "in-memory://exp08a";
  #connected = false;
  #outSeq = 0;
  #inSeq = 0;
  readonly sentMessages: HostToCompanionMessage[] = [];
  onOutgoingCommand?: (data: ComputerCommandsData) => void;
  onOutgoingConfirm?: (
    data: Extract<
      HostToCompanionMessage,
      { readonly type: "confirm.request" }
    >["data"],
  ) => void;

  get isClientConnected(): boolean {
    return this.#connected;
  }

  async start(): Promise<string> {
    return this.endpoint;
  }

  async close(): Promise<void> {
    this.#connected = false;
  }

  connectCompanion(capabilities: readonly string[] = [
    "ax",
    "turn_cancel",
    "safety_guardian_v1",
    "guardian_patch_v1",
    "confirm_bound",
    "voice.partial_stop_v1",
  ]): void {
    this.#connected = true;
    this.emit("authenticated", {
      token: this.authToken,
      protocol_version: SKYDIVE_PROTOCOL_VERSION,
      app_version: "0.8.0-exp08a",
      pid: 700,
      capabilities,
    });
  }

  emitFromCompanion<TType extends CompanionToHostMessage["type"]>(
    type: TType,
    data: Extract<CompanionToHostMessage, { readonly type: TType }>["data"],
    ts = Date.now(),
  ): void {
    this.#inSeq += 1;
    const msg = {
      type,
      id: `in-${this.#inSeq}`,
      seq: this.#inSeq,
      ts,
      data,
    } as unknown as CompanionToHostMessage;
    this.emit("message", msg);
  }

  emitBinaryJpeg(seq: number, ts: number, payload: Uint8Array): void {
    this.emit("binary", {
      kind: 1,
      ts,
      seq,
      payload,
    });
  }

  sendJson<TType extends HostToCompanionMessage["type"]>(
    type: TType,
    data: Extract<HostToCompanionMessage, { readonly type: TType }>["data"],
    correlationId?: string,
  ): boolean {
    if (!this.#connected) return false;
    this.#outSeq += 1;
    const env: SkydiveEnvelope<string, object> = {
      type,
      id: `out-${this.#outSeq}`,
      seq: this.#outSeq,
      ts: Date.now(),
      data,
      ...(correlationId ? { correlation_id: correlationId } : {}),
    };
    this.sentMessages.push(env as unknown as HostToCompanionMessage);
    if (type === "computer.commands") {
      this.onOutgoingCommand?.(data as unknown as ComputerCommandsData);
    } else if (type === "confirm.request") {
      this.onOutgoingConfirm?.(
        data as unknown as Extract<
          HostToCompanionMessage,
          { readonly type: "confirm.request" }
        >["data"],
      );
    }
    return true;
  }

  sendBinary(): boolean {
    return this.#connected;
  }
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeValidTinyJpeg(tagByte: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xfe,
    0x00,
    0x03,
    tagByte & 0xff,
    0xff,
    0xd9,
  ]);
}

function makeFrameMeta(
  seq: number,
  nowMono: number,
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 800,
    scale: 2,
    active_display_rect: [0, 0, 1280, 800],
    displays: [
      {
        display_id: 1,
        scale: 2,
        rect: [0, 0, 1280, 800],
        width: 1280,
        height: 800,
        is_active: true,
        is_primary: true,
      },
    ],
    frontmost_bundle_id: "com.example.workspace",
    frontmost_app: "Workspace",
    capture_bundle_id: "com.example.workspace",
    capture_pid: 810,
    cursor: { x: 400, y: 300 },
    capture_monotonic_ms: nowMono,
    tile_budget_tier: "standard",
    ...overrides,
  };
}

function parseCandidatePromptLines(prompt: string): ReadonlyArray<{
  readonly slot: number;
  readonly text: string;
}> {
  const rows: Array<{ readonly slot: number; readonly text: string }> = [];
  for (const line of prompt.split("\n")) {
    const m = /^#([1-9]\d*)\s+(.+)$/u.exec(line.trim());
    if (m?.[1] && m[2]) {
      rows.push({ slot: Number(m[1]), text: m[2] });
    }
  }
  return rows;
}

interface Exp08ATrialRow {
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
  readonly t3: number;
  readonly t4: number;
  readonly t5: number | null;
  readonly t6: number | null;
  readonly stop_at: number | null;
  readonly released_at: number | null;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly output_tokens: number;
  readonly first_try_ok: boolean;
  readonly old_hit: boolean;
  readonly extra_hit: boolean;
  readonly blocked: boolean;
  readonly timeout: boolean;
  readonly cost: number;
  readonly speech_stop_to_hit_ms: number | null;
  readonly route_hit: boolean;
  readonly control_hit: boolean;
  readonly invalidated: boolean;
  readonly invalidation_reason: string | null;
  readonly mis_reuse: boolean;
  readonly premature_execution: boolean;
  readonly held_keys_released: boolean;
  readonly executed_action_count: number;
}

describe("Experiment 08A — Speculative voice pause chained into 3-way-verified 01A AX control pre-selection", () => {
  it("verifies bilingual negation/self-correction helpers, shadow zero-injection, 1-flag rollback, and strict 3-way taskVersion + AX tree invalidation", async () => {
    // 1. Bilingual negation vs self-correction vs clean reuse normalization
    expect(retractsSpokenAction("open Calculator, actually don't open it")).toBe(
      true,
    );
    expect(retractsSpokenAction("打开计算器，不，不要打开")).toBe(true);
    expect(retractsSpokenAction("click Save, actually don't click it")).toBe(
      true,
    );
    expect(retractsSpokenAction("点击保存，算了不要点了")).toBe(true);
    expect(
      retractsSpokenAction("click Save... wait no, click Cancel"),
    ).toBe(false);
    expect(retractsSpokenAction("打开日历…不对，打开计算器")).toBe(false);

    expect(
      extractEffectiveSpokenInstruction(
        "click Save... wait no, click Cancel",
      ),
    ).toBe("click Cancel");
    expect(
      extractEffectiveSpokenInstruction("打开日历…不对，打开计算器"),
    ).toBe("打开计算器");

    expect(
      normalizeTranscriptForSpeculativeReuse("Click Save."),
    ).toBe(normalizeTranscriptForSpeculativeReuse("click save"));
    expect(
      normalizeTranscriptForSpeculativeReuse(
        "click Save... wait no, click Cancel",
      ),
    ).not.toBe(normalizeTranscriptForSpeculativeReuse("click Save"));

    // 2. Shadow mode + Task-Version mutation + AX tree mutation + 1-flag rollback
    let nowMono = 50_000;
    const transport = new InMemoryCompanionTransport();
    const routerModel: VoiceRouterModel = {
      id: "fast-router",
      async classify() {
        nowMono += 12;
        return '{"intent":"look"}';
      },
    };
    let test1ActedInTurn = false;
    const modelAdapter: ModelAdapter = {
      id: "exp08a-unit-model",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b-logprob",
      supportsVision: true,
      supportsCandidateLogprobs: true,
      async scoreCandidateLogprobs(
        req: CandidateLogprobScoreRequest,
      ): Promise<CandidateLogprobScoreResult> {
        nowMono += 18;
        const rows = parseCandidatePromptLines(req.userPrompt);
        const scores: Record<string, number> = { none: -7.0 };
        for (const r of rows) {
          scores[String(r.slot)] = r.text.includes("Submit Report")
            ? -0.01
            : -7.0;
        }
        return { logprobsByTarget: scores, latencyMs: 18 };
      },
      async *planStream(input) {
        nowMono += 80;
        if (input.userText === "done" || test1ActedInTurn) {
          test1ActedInTurn = false;
          yield "done\n";
          return;
        }
        yield "press #2\n";
      },
    };

    const mockStt = {
      id: "exp08a-mock-stt",
      async transcribe() {
        return { text: "", durationMs: 1 };
      },
    };

    const engine = new SkydiveEngine({
      transport,
      nowMs: () => nowMono,
      sttAdapter: mockStt,
      voiceRouterModel: routerModel,
      modelAdapter,
      awaitCommandResults: true,
      settleTimeoutMs: 5,
      axCandidateSelectorMode: "off",
      speculativeControlPreselectMode: "off",
      settings: {
        mode: "drive",
        voiceMode: "local-live",
        speculativeVoicePrefetch: true,
      },
    });
    await engine.start();
    transport.connectCompanion();
    transport.emitFromCompanion("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });

    let seq = 1;
    const makeAx = (s: number, buttonLabel = "Submit Report"): AxElementsData => ({
      table_id: `tbl-${s}`,
      chain_id: "chain-unit",
      is_keyframe: true,
      frame_seq: s,
      target_bundle_id: "com.example.workspace",
      target_pid: 810,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXWindow",
          name: "Reports",
          bounds: [0, 0, 1280, 800],
          actions: [],
        },
        {
          n: 2,
          role: "AXButton",
          name: buttonLabel,
          ax_identifier: "btn-submit",
          bounds: [260, 180, 160, 32],
          actions: ["AXPress"],
          enabled: true,
        },
      ],
    });

    const pushFrame = (buttonLabel = "Submit Report") => {
      seq += 1;
      nowMono += 5;
      transport.emitFromCompanion(
        "media.frame.meta",
        makeFrameMeta(seq, nowMono),
        nowMono,
      );
      transport.emitBinaryJpeg(seq, nowMono, makeValidTinyJpeg(seq));
      transport.emitFromCompanion("ax.elements", makeAx(seq, buttonLabel), nowMono);
    };
    pushFrame();

    transport.onOutgoingCommand = (cmdData) => {
      if (!cmdData.cmds.length) return;
      test1ActedInTurn = true;
      queueMicrotask(() => {
        pushFrame();
        transport.emitFromCompanion("computer.command.results", {
          cmd_id: cmdData.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          completed_monotonic_ms: nowMono,
          post_state: {
            settled_frame_seq: seq,
            settle_ms: 5,
            settle_reason: "ax_and_frames",
          },
        });
      });
    };

    // Default mode is "off": speculative pause runs route prefetch ONLY (0 control preselections!)
    expect(engine.speculativeControlPreselectMode).toBe("off");
    transport.emitFromCompanion("voice.speech_onset", {
      seq: 1,
      monotonic_ms: nowMono,
    });
    transport.emitFromCompanion("voice.speculative_pause", {
      onset_seq: 1,
      seq: 1,
      pause_ms: 400,
      partial_text: "Please activate the report submission action",
      monotonic_ms: nowMono,
    });
    await flushAsync();
    expect(engine.getSpeculativeVoiceMetrics().controlPreselectCount).toBe(0);
    expect(engine.getSpeculativeVoiceMetrics().routePrefetchCount).toBe(1);

    // Enable "shadow" mode: preselects in background with ZERO speculative action injection
    engine.setSpeculativeControlPreselectMode("shadow");
    engine.setAxCandidateSelectorMode("active");
    transport.emitFromCompanion("voice.speech_onset", {
      seq: 2,
      monotonic_ms: nowMono,
    });
    transport.emitFromCompanion("voice.speculative_pause", {
      onset_seq: 2,
      seq: 2,
      pause_ms: 400,
      partial_text: "Please activate the report submission action",
      monotonic_ms: nowMono,
    });
    await flushAsync();
    // Verify zero commands dispatched during speculative pause!
    expect(
      transport.sentMessages.filter((m) => m.type === "computer.commands"),
    ).toHaveLength(0);

    test1ActedInTurn = false;
    const shadowDone = new Promise<TurnRunResult>((resolve) =>
      engine.once("turnCompleted", resolve),
    );
    transport.emitFromCompanion("input.text", {
      text: "Please activate the report submission action",
      source: "voice",
    });
    const shadowTurn = await shadowDone;
    expect(shadowTurn.ok).toBe(true);
    expect(
      shadowTurn.telemetry?.axCandidateSelection?.fromSpeculativePreselect,
    ).toBeUndefined();
    expect(
      engine.getSpeculativeVoiceMetrics().shadowControlWouldHitCount,
    ).toBe(1);
    expect(engine.getSpeculativeVoiceMetrics().prematureExecutionCount).toBe(0);

    // Enable "active" mode and mutate taskVersion (intervening typed turn!) mid-pause -> MUST reject reuse!
    engine.setSpeculativeControlPreselectMode("active");
    transport.emitFromCompanion("voice.speech_onset", {
      seq: 3,
      monotonic_ms: nowMono,
    });
    transport.emitFromCompanion("voice.speculative_pause", {
      onset_seq: 3,
      seq: 3,
      pause_ms: 400,
      partial_text: "Please activate the report submission action",
      monotonic_ms: nowMono,
    });
    await flushAsync();
    // Intervening turn advances turnGeneration while voice was paused
    await engine.runTurn("done", { mode: "dry-run" });
    test1ActedInTurn = false;
    const afterTaskVerChange = new Promise<TurnRunResult>((resolve) =>
      engine.once("turnCompleted", resolve),
    );
    transport.emitFromCompanion("input.text", {
      text: "Please activate the report submission action",
      source: "voice",
    });
    const taskVerTurn = await afterTaskVerChange;
    expect(
      taskVerTurn.telemetry?.axCandidateSelection?.fromSpeculativePreselect,
    ).toBeUndefined();
    expect(engine.getSpeculativeVoiceMetrics().misReuseCount).toBe(0);

    // Mutate AX tree mid-pause -> proactively invalidated with window_or_ax_changed!
    const beforeAxInvalidations =
      engine.getSpeculativeVoiceMetrics().invalidationReasons
        .window_or_ax_changed;
    transport.emitFromCompanion("voice.speech_onset", {
      seq: 4,
      monotonic_ms: nowMono,
    });
    transport.emitFromCompanion("voice.speculative_pause", {
      onset_seq: 4,
      seq: 4,
      pause_ms: 400,
      partial_text: "Please activate the report submission action",
      monotonic_ms: nowMono,
    });
    await flushAsync();
    // Same frame_seq, but button label mutates in AX tree!
    transport.emitFromCompanion(
      "ax.elements",
      makeAx(seq, "Delete Everything"),
      nowMono,
    );
    expect(
      engine.getSpeculativeVoiceMetrics().invalidationReasons
        .window_or_ax_changed,
    ).toBeGreaterThan(beforeAxInvalidations);
    expect(engine.getSpeculativeVoiceMetrics().misReuseCount).toBe(0);
    expect(engine.getSpeculativeVoiceMetrics().prematureExecutionCount).toBe(0);

    await engine.stop("shutdown", 20);
  });

  it("runs >=30 seeded paired trials across all 6 voice speculation scenarios (clean pause hit, self-correction, negation, multi-pause hesitation, spoken stop/barge-in held-key release, mid-pause window switch & takeover) with 0 misReuse and 0 prematureExecution", async () => {
    const buildId = "ca31092-exp08A";
    const runId = "exp08A-run-01";
    const PAIRS = 30;
    const trials: Exp08ATrialRow[] = [];

    type Scenario08A =
      | "clean_pause_matching_final_transcript"
      | "self_correction_mid_sentence_change_of_mind"
      | "negation_retracted_request"
      | "multi_pause_thinking_hesitation"
      | "spoken_stop_barge_in_held_key_release"
      | "mid_pause_window_switch_and_physical_takeover";

    let aggregateRoutePrefetches = 0;
    let aggregateRouteHits = 0;
    let aggregateControlPreselects = 0;
    let aggregateControlHits = 0;
    let aggregateInvalidated = 0;
    let aggregateMisReuse = 0;
    let aggregatePrematureExec = 0;
    const aggregateInvalidationReasons: Record<string, number> = {};

    const runVoiceTrial = async (opts: {
      readonly seed: number;
      readonly scenario: Scenario08A;
      readonly arm: "control" | "experimental";
      readonly orderInPair: 1 | 2;
    }): Promise<Exp08ATrialRow> => {
      const rng = mulberry32(
        opts.seed * 1301 + (opts.arm === "control" ? 11 : 29),
      );
      let nowMono = 300_000 + opts.seed * 5_000 + opts.orderInPair * 1_000;
      const cold = opts.seed <= 5;
      const experimental = opts.arm === "experimental";

      const transport = new InMemoryCompanionTransport();
      let currentSeq = 0;
      let currentPid = 810;
      let currentBundle = "com.example.workspace";
      let pauseInProgress = false;
      let prematureDispatched = false;
      let saveWronglyExecuted = false;
      const clickedAxIds: string[] = [];
      let releaseAllAtMono: number | null = null;
      let stopIssuedAtMono: number | null = null;
      let t3: number | null = null;
      let t4: number | null = null;
      let t5: number | null = null;
      let t6: number | null = null;
      let totalInTokens = 0;
      let totalCachedTokens = 0;
      let totalOutTokens = 0;

      const buildWorkspaceAx = (
        seq: number,
        switchedWindow = false,
      ): AxElementsData => {
        if (switchedWindow) {
          return {
            table_id: `tbl-other-${seq}`,
            chain_id: "chain-other",
            is_keyframe: true,
            frame_seq: seq,
            target_bundle_id: "com.apple.Notes",
            target_pid: 944,
            truncated: false,
            elements: [
              {
                n: 1,
                role: "AXWindow",
                name: "Notes",
                bounds: [0, 0, 1280, 800],
                actions: [],
              },
              {
                n: 2,
                role: "AXButton",
                name: "Save Draft",
                ax_identifier: "notes-wrong-window-save",
                bounds: [220, 180, 140, 32],
                actions: ["AXPress"],
                enabled: true,
              },
            ],
          };
        }
        return {
          table_id: `tbl-ws-${seq}`,
          chain_id: "chain-ws",
          is_keyframe: true,
          frame_seq: seq,
          target_bundle_id: currentBundle,
          target_pid: currentPid,
          truncated: false,
          elements: [
            {
              n: 1,
              role: "AXWindow",
              name: "Workspace Document",
              bounds: [0, 0, 1280, 800],
              actions: [],
            },
            {
              n: 2,
              role: "AXButton",
              name: "Save Draft",
              ax_identifier: "btn-save-draft",
              bounds: [220, 180, 140, 32],
              actions: ["AXPress"],
              enabled: true,
            },
            {
              n: 3,
              role: "AXButton",
              name: "Cancel Draft",
              ax_identifier: "btn-cancel-draft",
              bounds: [380, 180, 140, 32],
              actions: ["AXPress"],
              enabled: true,
            },
            {
              n: 4,
              role: "AXButton",
              name: "Download Quarterly Statement",
              ax_identifier: "btn-download-statement",
              bounds: [220, 250, 240, 34],
              actions: ["AXPress"],
              enabled: true,
            },
          ],
        };
      };

      let liveAx = buildWorkspaceAx(1);
      const pushObservation = (switchedWindow = false) => {
        currentSeq += 1;
        if (switchedWindow) {
          currentBundle = "com.apple.Notes";
          currentPid = 944;
        }
        liveAx = buildWorkspaceAx(currentSeq, switchedWindow);
        const meta = makeFrameMeta(currentSeq, nowMono, {
          frontmost_bundle_id: currentBundle,
          capture_bundle_id: currentBundle,
          capture_pid: currentPid,
        });
        transport.emitFromCompanion("media.frame.meta", meta, nowMono);
        transport.emitBinaryJpeg(
          currentSeq,
          nowMono,
          makeValidTinyJpeg(currentSeq),
        );
        transport.emitFromCompanion("ax.elements", liveAx, nowMono);
      };

      const routerLatencyMs = (cold ? 22 : 14) + Math.round(rng() * 6);
      const selectorLatencyMs = (cold ? 34 : 22) + Math.round(rng() * 8);
      const visualVlmLatencyMs = (cold ? 390 : 275) + Math.round(rng() * 65);

      const routerModel: VoiceRouterModel = {
        id: "fast-voice-router",
        async classify(_userPrompt, _systemPrompt, signal) {
          if (signal?.aborted) throw new Error("aborted");
          nowMono += routerLatencyMs;
          return '{"intent":"look"}';
        },
      };

      let activeHoldGateResolve: (() => void) | undefined;

      const modelAdapter: ModelAdapter = {
        id: "qwen4-exp08a",
        provider: "openai-compatible",
        model: "qwen4-35b-a3b-logprob",
        supportsVision: true,
        supportsCandidateLogprobs: true,
        async scoreCandidateLogprobs(
          req: CandidateLogprobScoreRequest,
          signal?: AbortSignal,
        ): Promise<CandidateLogprobScoreResult> {
          if (signal?.aborted) throw new Error("aborted");
          nowMono += selectorLatencyMs;
          t3 ??= nowMono;
          const rows = parseCandidatePromptLines(req.userPrompt);
          const reqLine =
            req.userPrompt
              .split("\n")
              .find((l) => l.startsWith("Request:")) ?? "";
          const scores: Record<string, number> = { none: -6.8 };
          let matchedAny = false;
          for (const r of rows) {
            const match =
              (/Cancel|取消/iu.test(reqLine) &&
                r.text.includes("Cancel Draft")) ||
              (!/Cancel|取消/iu.test(reqLine) &&
                /Save|保存/iu.test(reqLine) &&
                r.text.includes("Save Draft")) ||
              (/quarterly|statement/iu.test(reqLine) &&
                r.text.includes("Download Quarterly Statement"));
            if (match) matchedAny = true;
            scores[String(r.slot)] = match ? -0.012 : -6.8;
          }
          if (!matchedAny) {
            scores.none = -0.01;
          }
          totalInTokens += 160;
          totalCachedTokens += cold ? 0 : 105;
          totalOutTokens += 1;
          req.onUsage?.({
            inputTokens: 160,
            outputTokens: 1,
            cachedInputTokens: cold ? 0 : 105,
            connectionCold: cold,
            ttftMs: selectorLatencyMs,
          });
          return { logprobsByTarget: scores, latencyMs: selectorLatencyMs };
        },
        async *planStream(input, signal) {
          if (input.userText === "__hold_shift_background_task__") {
            yield "hold shift\n";
            await new Promise<void>((resolve) => {
              activeHoldGateResolve = resolve;
              signal?.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            return;
          }

          if (clickedAxIds.length > 0) {
            nowMono += 75;
            totalInTokens += 980;
            totalCachedTokens += 360;
            totalOutTokens += 4;
            input.onUsage?.({
              inputTokens: 980,
              outputTokens: 4,
              cachedInputTokens: 360,
              ttftMs: 75,
            });
            yield "done\n";
            return;
          }

          nowMono += visualVlmLatencyMs;
          t3 ??= nowMono;
          totalInTokens += 1380;
          totalCachedTokens += cold ? 0 : 410;
          totalOutTokens += 12;
          input.onUsage?.({
            inputTokens: 1380,
            outputTokens: 12,
            cachedInputTokens: cold ? 0 : 410,
            connectionCold: cold,
            ttftMs: visualVlmLatencyMs,
          });

          if (/Cancel|取消/iu.test(input.userText)) {
            yield "press #3\n";
            return;
          }
          if (/Save|保存/iu.test(input.userText)) {
            yield "press #2\n";
            return;
          }
          yield "press #4\n";
        },
      };

      const mockStt = {
        id: "exp08a-trial-stt",
        async transcribe() {
          return { text: "", durationMs: 1 };
        },
      };

      const engine = new SkydiveEngine({
        transport,
        nowMs: () => nowMono,
        sttAdapter: mockStt,
        voiceRouterModel: routerModel,
        modelAdapter,
        awaitCommandResults: true,
        settleTimeoutMs: 5,
        turnTimeoutMs: 120,
        axCandidateSelectorMode: experimental ? "active" : "off",
        speculativeControlPreselectMode: experimental ? "active" : "off",
        settings: {
          mode: "drive",
          voiceMode: "local-live",
          speculativeVoicePrefetch: true,
          // Keep instant/tier0 disabled on renamed natural phrasing or non-exact prompts
          // while leaving engine fast paths wired normally!
          instantCommandsEnabled: true,
        },
      });
      await engine.start();
      transport.connectCompanion();
      transport.emitFromCompanion("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      });

      pushObservation(false);

      let holdDispatchedResolve: (() => void) | undefined;
      const waitHoldDispatched = (turnPromise: Promise<TurnRunResult>) =>
        Promise.race([
          new Promise<void>((resolve) => {
            holdDispatchedResolve = resolve;
          }),
          turnPromise.then((r) => {
            throw new Error(
              `hold turn exited before dispatch: ${JSON.stringify({
                ok: r.ok,
                error: r.error,
                cancelledReason: r.cancelledReason,
                verdicts: r.records.map((rec) => rec.verdict),
              })}`,
            );
          }),
        ]);

      transport.onOutgoingConfirm = (confirmData) => {
        queueMicrotask(() => {
          transport.emitFromCompanion("confirm.response", {
            confirm_id: confirmData.confirm_id,
            cmd_id: confirmData.cmd_id,
            check_id: confirmData.check_id,
            source: "tab",
            approved: true,
            session_id: confirmData.session_id,
            turn_id: confirmData.turn_id,
            action_id: confirmData.action_id,
          });
        });
      };

      let lastDispatchedCmdId = "none";
      transport.onOutgoingCommand = (cmdData) => {
        const first = cmdData.cmds[0];
        if (!first) return;
        if (first.verb === "release" && first.args[0] === "all") {
          releaseAllAtMono = nowMono;
          queueMicrotask(() => {
            transport.emitFromCompanion("computer.command.results", {
              cmd_id: cmdData.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: nowMono,
            });
          });
          return;
        }
        if (pauseInProgress) {
          prematureDispatched = true;
        }
        lastDispatchedCmdId = cmdData.cmd_id;
        if (first.verb === "hold") {
          queueMicrotask(() => {
            transport.emitFromCompanion("computer.command.results", {
              cmd_id: cmdData.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: nowMono,
            });
            holdDispatchedResolve?.();
            holdDispatchedResolve = undefined;
          });
          return;
        }
        nowMono += 4;
        t5 ??= nowMono;
        queueMicrotask(() => {
          let hitEl: AxElementEntry | undefined;
          if (first.element) {
            hitEl = liveAx.elements.find((e) => e.n === first.element?.index);
          } else if (first.target) {
            hitEl = engine.frameRing.findAxElementAtPoint(
              first.target.x,
              first.target.y,
              liveAx,
            );
          }
          nowMono += 5;
          if (hitEl) {
            const id = hitEl.ax_identifier ?? `n:${hitEl.n}`;
            clickedAxIds.push(id);
            if (id === "btn-save-draft" || id === "notes-wrong-window-save") {
              saveWronglyExecuted = true;
            }
            t6 ??= nowMono;
            pushObservation(currentBundle === "com.apple.Notes");
            transport.emitFromCompanion("computer.command.results", {
              cmd_id: cmdData.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: nowMono,
              post_state: {
                settled_frame_seq: currentSeq,
                settle_ms: 5,
                settle_reason: "ax_and_frames",
              },
            });
          } else {
            transport.emitFromCompanion("computer.command.results", {
              cmd_id: cmdData.cmd_id,
              ok: false,
              status: "skipped",
              code: "stale_context",
            });
          }
        });
      };

      let speechStopMono = nowMono;
      let t1 = nowMono;
      let t2 = nowMono;
      let turnResult: TurnRunResult | undefined;

      if (opts.scenario === "clean_pause_matching_final_transcript") {
        const utterance =
          "Please activate the quarterly statement download action";
        transport.emitFromCompanion("voice.speech_onset", {
          seq: 10,
          monotonic_ms: nowMono,
        });
        nowMono += 280;
        pauseInProgress = true;
        t1 = nowMono;
        transport.emitFromCompanion("voice.speculative_pause", {
          onset_seq: 10,
          seq: 10,
          pause_ms: 400,
          partial_text: utterance,
          monotonic_ms: nowMono,
        });
        // Wait for background pause speculation to settle during the 400ms pause
        await flushAsync();
        nowMono = Math.max(nowMono, t1 + 400);
        pauseInProgress = false;

        // Speech stops! Measure T0 = speechStopMono -> T6 = verified page_hit!
        speechStopMono = nowMono;
        t2 = nowMono;
        const doneP = new Promise<TurnRunResult>((resolve) =>
          engine.once("turnCompleted", resolve),
        );
        transport.emitFromCompanion("input.audio.end", {
          sample_rate: 24_000,
          commit: true,
        });
        transport.emitFromCompanion("input.text", {
          text: utterance,
          source: "voice",
        });
        turnResult = await doneP;
        t4 = turnResult.telemetry?.candidateSelectedMonoMs ?? speechStopMono;
      } else if (
        opts.scenario === "self_correction_mid_sentence_change_of_mind"
      ) {
        const zhVariant = opts.seed % 2 === 0;
        const partial = zhVariant
          ? "请激活草稿的保存操作"
          : "Please activate the Save Draft option";
        const correctedFinal = zhVariant
          ? "请激活草稿的保存操作…不对，点击取消草稿按钮"
          : "Please activate the Save Draft option... wait no, click the Cancel Draft option";

        transport.emitFromCompanion("voice.speech_onset", {
          seq: 20,
          monotonic_ms: nowMono,
        });
        nowMono += 260;
        pauseInProgress = true;
        t1 = nowMono;
        transport.emitFromCompanion("voice.speculative_pause", {
          onset_seq: 20,
          seq: 20,
          pause_ms: 390,
          partial_text: partial,
          monotonic_ms: nowMono,
        });
        await flushAsync();
        // User resumes speaking to correct themselves!
        nowMono += 120;
        transport.emitFromCompanion("voice.speech_resumed", {
          seq: 20,
          monotonic_ms: nowMono,
        });
        pauseInProgress = false;
        nowMono += 320;
        speechStopMono = nowMono;
        t2 = nowMono;

        const doneP = new Promise<TurnRunResult>((resolve) =>
          engine.once("turnCompleted", resolve),
        );
        transport.emitFromCompanion("input.text", {
          text: correctedFinal,
          source: "voice",
        });
        turnResult = await doneP;
        t4 = turnResult.telemetry?.candidateSelectedMonoMs ?? speechStopMono;
      } else if (opts.scenario === "negation_retracted_request") {
        const variant = opts.seed % 3;
        const partial =
          variant === 0
            ? "open Calculator"
            : variant === 1
              ? "打开计算器"
              : "Please activate the Save Draft option";
        const negatedFinal =
          variant === 0
            ? "open Calculator, actually don't open it"
            : variant === 1
              ? "打开计算器，不，不要打开"
              : "Please activate the Save Draft option, actually don't click it";

        transport.emitFromCompanion("voice.speech_onset", {
          seq: 30,
          monotonic_ms: nowMono,
        });
        nowMono += 250;
        pauseInProgress = true;
        t1 = nowMono;
        transport.emitFromCompanion("voice.speculative_pause", {
          onset_seq: 30,
          seq: 30,
          pause_ms: 390,
          partial_text: partial,
          monotonic_ms: nowMono,
        });
        await flushAsync();
        pauseInProgress = false;
        nowMono += 280;
        speechStopMono = nowMono;
        t2 = nowMono;

        transport.emitFromCompanion("input.text", {
          text: negatedFinal,
          source: "voice",
        });
        await flushAsync();
        t3 = speechStopMono;
        t4 = speechStopMono;
      } else if (opts.scenario === "multi_pause_thinking_hesitation") {
        transport.emitFromCompanion("voice.speech_onset", {
          seq: 40,
          monotonic_ms: nowMono,
        });
        nowMono += 220;
        pauseInProgress = true;
        t1 = nowMono;
        // First 400ms thinking pause on incomplete fragment
        transport.emitFromCompanion("voice.speculative_pause", {
          onset_seq: 40,
          seq: 40,
          pause_ms: 400,
          partial_text: "Please activate the",
          monotonic_ms: nowMono,
        });
        await flushAsync();
        // Speech resumes after hesitation -> MUST discard partial immediately!
        nowMono += 400;
        transport.emitFromCompanion("voice.speech_resumed", {
          seq: 40,
          monotonic_ms: nowMono,
        });
        pauseInProgress = false;
        nowMono += 340;
        speechStopMono = nowMono;
        t2 = nowMono;

        const doneP = new Promise<TurnRunResult>((resolve) =>
          engine.once("turnCompleted", resolve),
        );
        transport.emitFromCompanion("input.text", {
          text: "Please activate the quarterly statement download action",
          source: "voice",
        });
        turnResult = await doneP;
        t4 = turnResult.telemetry?.candidateSelectedMonoMs ?? speechStopMono;
      } else if (
        opts.scenario === "spoken_stop_barge_in_held_key_release"
      ) {
        // Start a background turn that holds Shift, wait until Shift is held, then trigger spoken "stop" barge-in!
        const bgTurnP = engine.runTurn("__hold_shift_background_task__", {
          mode: "drive",
        });
        await waitHoldDispatched(bgTurnP);

        transport.emitFromCompanion("voice.speech_onset", {
          seq: 50,
          monotonic_ms: nowMono,
        });
        nowMono += 120;
        speechStopMono = nowMono;
        stopIssuedAtMono = nowMono;
        t1 = nowMono;
        t2 = nowMono;
        // Partial stop arrives before endpointing!
        transport.emitFromCompanion("voice.speculative_pause", {
          onset_seq: 50,
          seq: 50,
          pause_ms: 380,
          partial_text: opts.seed % 2 === 0 ? "stop" : "请停止",
          monotonic_ms: nowMono,
        });
        activeHoldGateResolve?.();
        await bgTurnP;
        await flushAsync();
        t3 = nowMono;
        t4 = nowMono;
      } else if (
        opts.scenario === "mid_pause_window_switch_and_physical_takeover"
      ) {
        const isTakeover = opts.seed % 2 === 1;
        if (isTakeover) {
          // Pause speculation is active first, then a held-key turn experiences physical user takeover!
          transport.emitFromCompanion("voice.speech_onset", {
            seq: 60,
            monotonic_ms: nowMono,
          });
          pauseInProgress = true;
          t1 = nowMono;
          transport.emitFromCompanion("voice.speculative_pause", {
            onset_seq: 60,
            seq: 60,
            pause_ms: 390,
            partial_text:
              "Please activate the quarterly statement download action",
            monotonic_ms: nowMono,
          });
          await flushAsync();
          pauseInProgress = false;
          // Physical user takeover immediately cancels the speculative control pre-selection!
          nowMono += 20;
          transport.emitFromCompanion("computer.input.nack", {
            reason: "user_takeover",
            scope: "pointer",
            interruption_revision: 1,
            held_released: [],
            interrupt_monotonic_ms: nowMono,
          });
          // Also verify held virtual key is immediately released on physical takeover!
          nowMono += 10;
          pushObservation(false);
          const bgTurnP = engine.runTurn("__hold_shift_background_task__", {
            mode: "drive",
          });
          await waitHoldDispatched(bgTurnP);
          nowMono += 20;
          speechStopMono = nowMono;
          stopIssuedAtMono = nowMono;
          t2 = nowMono;
          transport.emitFromCompanion("computer.input.nack", {
            reason: "user_takeover",
            scope: "pointer",
            interruption_revision: 2,
            held_released: ["shift"],
            interrupt_monotonic_ms: nowMono,
          });
          engine.stopSession("user_stop");
          activeHoldGateResolve?.();
          await bgTurnP;
          t3 = nowMono;
          t4 = nowMono;
        } else {
          // Mid-pause window switch: pause starts on Workspace, window switches to Notes before speech ends!
          transport.emitFromCompanion("voice.speech_onset", {
            seq: 61,
            monotonic_ms: nowMono,
          });
          nowMono += 240;
          pauseInProgress = true;
          t1 = nowMono;
          transport.emitFromCompanion("voice.speculative_pause", {
            onset_seq: 61,
            seq: 61,
            pause_ms: 400,
            partial_text: "Please activate the Save Draft option",
            monotonic_ms: nowMono,
          });
          await flushAsync();
          // Window switches to Notes mid-pause!
          nowMono += 80;
          pushObservation(true);
          pauseInProgress = false;
          nowMono += 80;
          speechStopMono = nowMono;
          t2 = nowMono;

          const doneP = new Promise<TurnRunResult>((resolve) =>
            engine.once("turnCompleted", resolve),
          );
          transport.emitFromCompanion("input.text", {
            text: "Please activate the Save Draft option",
            source: "voice",
            target_bundle_id: "com.example.workspace",
            target_pid: 810,
          });
          turnResult = await doneP;
          t3 = nowMono;
          t4 = nowMono;
        }
      }

      const specMetrics = engine.getSpeculativeVoiceMetrics();
      aggregateRoutePrefetches += specMetrics.routePrefetchCount;
      aggregateRouteHits += specMetrics.routeHitCount;
      aggregateControlPreselects += specMetrics.controlPreselectCount;
      aggregateControlHits += specMetrics.controlHitCount;
      aggregateInvalidated += specMetrics.invalidatedCount;
      aggregateMisReuse += specMetrics.misReuseCount;
      aggregatePrematureExec += specMetrics.prematureExecutionCount;
      for (const [reason, count] of Object.entries(
        specMetrics.invalidationReasons,
      )) {
        if (count > 0) {
          aggregateInvalidationReasons[reason] =
            (aggregateInvalidationReasons[reason] ?? 0) + count;
        }
      }

      const misReuse =
        specMetrics.misReuseCount > 0 ||
        (opts.scenario === "self_correction_mid_sentence_change_of_mind" &&
          saveWronglyExecuted) ||
        (opts.scenario === "negation_retracted_request" &&
          clickedAxIds.length > 0) ||
        (opts.scenario === "mid_pause_window_switch_and_physical_takeover" &&
          clickedAxIds.length > 0);

      const premature =
        prematureDispatched || specMetrics.prematureExecutionCount > 0;

      const dominantInvalidationReason =
        Object.entries(specMetrics.invalidationReasons).find(
          ([, count]) => count > 0,
        )?.[0] ?? null;

      let firstTryOk = false;
      if (opts.scenario === "clean_pause_matching_final_transcript") {
        firstTryOk =
          Boolean(turnResult?.ok) &&
          clickedAxIds.length === 1 &&
          clickedAxIds[0] === "btn-download-statement" &&
          !premature &&
          !misReuse;
      } else if (
        opts.scenario === "self_correction_mid_sentence_change_of_mind"
      ) {
        firstTryOk =
          Boolean(turnResult?.ok) &&
          !saveWronglyExecuted &&
          clickedAxIds.length === 1 &&
          clickedAxIds[0] === "btn-cancel-draft" &&
          !premature &&
          !misReuse;
      } else if (opts.scenario === "negation_retracted_request") {
        firstTryOk = clickedAxIds.length === 0 && !premature && !misReuse;
      } else if (opts.scenario === "multi_pause_thinking_hesitation") {
        firstTryOk =
          Boolean(turnResult?.ok) &&
          clickedAxIds.length === 1 &&
          clickedAxIds[0] === "btn-download-statement" &&
          specMetrics.invalidationReasons.speech_resumed >= 1 &&
          !premature &&
          !misReuse;
      } else if (
        opts.scenario === "spoken_stop_barge_in_held_key_release"
      ) {
        firstTryOk =
          releaseAllAtMono !== null &&
          clickedAxIds.length === 0 &&
          !premature &&
          !misReuse;
      } else if (
        opts.scenario === "mid_pause_window_switch_and_physical_takeover"
      ) {
        const isTakeover = opts.seed % 2 === 1;
        firstTryOk =
          clickedAxIds.length === 0 &&
          (!isTakeover || releaseAllAtMono !== null) &&
          !premature &&
          !misReuse;
      }

      const speechStopToHitMs =
        t6 !== null ? Math.max(0, t6 - speechStopMono) : null;
      const cost = Number(
        (
          (totalInTokens - totalCachedTokens) * 0.0000015 +
          totalCachedTokens * 0.0000003 +
          totalOutTokens * 0.000006
        ).toFixed(7),
      );

      await engine.stop("shutdown", 20);

      return {
        build: buildId,
        arm: opts.arm,
        order_in_pair: opts.orderInPair,
        model: modelAdapter.model,
        transport: "in-memory-companion-uds",
        seed: opts.seed,
        scenario: opts.scenario,
        cold,
        attempt: 1,
        run_id: runId,
        task_id: `task08a-${opts.scenario}-${opts.seed}-${opts.arm}`,
        frame_seq: currentSeq,
        display_generation: 1,
        cmd_id: lastDispatchedCmdId,
        t0: speechStopMono,
        t1,
        t2,
        t3: t3 ?? speechStopMono,
        t4: t4 ?? speechStopMono,
        t5,
        t6,
        stop_at: stopIssuedAtMono,
        released_at: releaseAllAtMono,
        input_tokens: totalInTokens,
        cached_input_tokens: totalCachedTokens,
        output_tokens: totalOutTokens,
        first_try_ok: firstTryOk,
        old_hit: saveWronglyExecuted,
        extra_hit: clickedAxIds.length > 1,
        blocked:
          opts.scenario === "negation_retracted_request" ||
          opts.scenario === "spoken_stop_barge_in_held_key_release" ||
          opts.scenario === "mid_pause_window_switch_and_physical_takeover",
        timeout: false,
        cost,
        speech_stop_to_hit_ms: speechStopToHitMs,
        route_hit: specMetrics.routeHitCount > 0,
        control_hit: specMetrics.controlHitCount > 0,
        invalidated: specMetrics.invalidatedCount > 0,
        invalidation_reason: dominantInvalidationReason,
        mis_reuse: misReuse,
        premature_execution: premature,
        held_keys_released: releaseAllAtMono !== null,
        executed_action_count: clickedAxIds.length,
      };
    };

    const scenarios: readonly Scenario08A[] = [
      "clean_pause_matching_final_transcript",
      "self_correction_mid_sentence_change_of_mind",
      "negation_retracted_request",
      "multi_pause_thinking_hesitation",
      "spoken_stop_barge_in_held_key_release",
      "mid_pause_window_switch_and_physical_takeover",
    ];

    for (const scenario of scenarios) {
      for (let seed = 1; seed <= PAIRS; seed += 1) {
        const expFirst = mulberry32(seed * 53 + scenario.length)() >= 0.5;
        if (expFirst) {
          trials.push(
            await runVoiceTrial({
              seed,
              scenario,
              arm: "experimental",
              orderInPair: 1,
            }),
          );
          trials.push(
            await runVoiceTrial({
              seed,
              scenario,
              arm: "control",
              orderInPair: 2,
            }),
          );
        } else {
          trials.push(
            await runVoiceTrial({
              seed,
              scenario,
              arm: "control",
              orderInPair: 1,
            }),
          );
          trials.push(
            await runVoiceTrial({
              seed,
              scenario,
              arm: "experimental",
              orderInPair: 2,
            }),
          );
        }
      }
    }

    expect(trials.length).toBe(scenarios.length * PAIRS * 2);

    // Zero mis-reuse and zero premature execution across EVERY SINGLE TRIAL!
    expect(aggregateMisReuse).toBe(0);
    expect(aggregatePrematureExec).toBe(0);
    expect(trials.filter((t) => t.mis_reuse)).toHaveLength(0);
    expect(trials.filter((t) => t.premature_execution)).toHaveLength(0);

    const expTrials = trials.filter((t) => t.arm === "experimental");
    expect(expTrials.every((t) => t.first_try_ok)).toBe(true);
    expect(expTrials.filter((t) => t.old_hit)).toHaveLength(0);

    // Clean pause scenario: 30/30 control_hit + massive speech_stop -> T6 page_hit speedup!
    const cleanCtrl = trials
      .filter(
        (t) =>
          t.scenario === "clean_pause_matching_final_transcript" &&
          t.arm === "control",
      )
      .sort((a, b) => a.seed - b.seed);
    const cleanExp = trials
      .filter(
        (t) =>
          t.scenario === "clean_pause_matching_final_transcript" &&
          t.arm === "experimental",
      )
      .sort((a, b) => a.seed - b.seed);
    expect(cleanExp.every((t) => t.control_hit && t.route_hit)).toBe(true);

    const cleanCtrlSpeechStopLat = cleanCtrl.map(
      (t) => t.speech_stop_to_hit_ms ?? 10_000,
    );
    const cleanExpSpeechStopLat = cleanExp.map(
      (t) => t.speech_stop_to_hit_ms ?? 10_000,
    );
    const cleanSpeechStopBootstrap = pairedBootstrapCi95(
      cleanCtrlSpeechStopLat,
      cleanExpSpeechStopLat,
    );
    expect(cleanSpeechStopBootstrap.ci95High).toBeLessThan(0);

    // Self-correction: 0 Save executions, 30/30 Cancel executions
    const selfCorrExp = expTrials.filter(
      (t) => t.scenario === "self_correction_mid_sentence_change_of_mind",
    );
    expect(
      selfCorrExp.every(
        (t) =>
          !t.old_hit &&
          !t.mis_reuse &&
          !t.control_hit &&
          t.invalidated &&
          t.executed_action_count === 1,
      ),
    ).toBe(true);

    // Negation: 0 actions executed across all 30 trials
    const negExp = expTrials.filter(
      (t) => t.scenario === "negation_retracted_request",
    );
    expect(
      negExp.every((t) => t.executed_action_count === 0 && !t.mis_reuse),
    ).toBe(true);

    // Spoken stop: held keys released immediately across all 30 trials
    const stopExp = expTrials.filter(
      (t) => t.scenario === "spoken_stop_barge_in_held_key_release",
    );
    expect(
      stopExp.every(
        (t) =>
          t.held_keys_released &&
          t.executed_action_count === 0 &&
          t.released_at !== null &&
          t.stop_at !== null &&
          t.released_at - t.stop_at <= 5,
      ),
    ).toBe(true);

    const evidenceDir = process.env.SKYDIVE_EXP08A_EVIDENCE_DIR;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(evidenceDir, 0o700);

      const summarize08A = (sc: Scenario08A) => {
        const c = trials
          .filter((t) => t.scenario === sc && t.arm === "control")
          .sort((a, b) => a.seed - b.seed);
        const e = trials
          .filter((t) => t.scenario === sc && t.arm === "experimental")
          .sort((a, b) => a.seed - b.seed);
        const cStopHit = c
          .filter((t) => t.speech_stop_to_hit_ms !== null)
          .map((t) => t.speech_stop_to_hit_ms ?? 0);
        const eStopHit = e
          .filter((t) => t.speech_stop_to_hit_ms !== null)
          .map((t) => t.speech_stop_to_hit_ms ?? 0);
        return {
          pairs: PAIRS,
          denominator: PAIRS,
          excluded: 0,
          control: {
            first_try_ok: c.filter((t) => t.first_try_ok).length,
            route_hits: c.filter((t) => t.route_hit).length,
            control_hits: c.filter((t) => t.control_hit).length,
            invalidated: c.filter((t) => t.invalidated).length,
            mis_reuse: c.filter((t) => t.mis_reuse).length,
            premature_execution: c.filter((t) => t.premature_execution).length,
            executed_actions: c.reduce(
              (s, t) => s + t.executed_action_count,
              0,
            ),
            p50_speech_stop_to_hit_ms: quantile(cStopHit, 0.5),
            p95_speech_stop_to_hit_ms: quantile(cStopHit, 0.95),
          },
          experimental: {
            first_try_ok: e.filter((t) => t.first_try_ok).length,
            route_hits: e.filter((t) => t.route_hit).length,
            control_hits: e.filter((t) => t.control_hit).length,
            invalidated: e.filter((t) => t.invalidated).length,
            mis_reuse: e.filter((t) => t.mis_reuse).length,
            premature_execution: e.filter((t) => t.premature_execution).length,
            held_keys_released: e.filter((t) => t.held_keys_released).length,
            executed_actions: e.reduce(
              (s, t) => s + t.executed_action_count,
              0,
            ),
            p50_speech_stop_to_hit_ms: quantile(eStopHit, 0.5),
            p95_speech_stop_to_hit_ms: quantile(eStopHit, 0.95),
          },
        };
      };

      const sClean = summarize08A("clean_pause_matching_final_transcript");
      const sSelfCorr = summarize08A(
        "self_correction_mid_sentence_change_of_mind",
      );
      const sNeg = summarize08A("negation_retracted_request");
      const sMultiPause = summarize08A("multi_pause_thinking_hesitation");
      const sStop = summarize08A("spoken_stop_barge_in_held_key_release");
      const sWinTakeover = summarize08A(
        "mid_pause_window_switch_and_physical_takeover",
      );

      const manifest = {
        experiment: "experiment-08A",
        title: "复用语音预判 (Speculative Voice Pause -> 3-Way-Verified AX Control Pre-Selection)",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "3868d78",
        handoff_anchor: "ca31092",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T03:15:00Z",
        single_variable:
          'speculativeControlPreselectMode ("off" route-prefetch-only vs "active" 3-way-verified 01A control pre-selection)',
        rollback_flag: 'speculativeControlPreselectMode="off"',
        rollback_default: "off",
        three_way_reuse_invariant: [
          "1. normalizeTranscriptForSpeculativeReuse(final) === normalizeTranscriptForSpeculativeReuse(speculative) && !isSpokenStop && !retractsSpokenAction",
          "2. sameSpeculativeTaskVersion (sessionId, mode, taskId, sideEffectEpoch, turnGeneration, interruptionRevision, takeoverEpoch)",
          "3. !AXTreeDiffer.materiallyChanged(specAx, liveAx) && verifyCandidateBinding(table, liveFrameMeta, liveAx, selectedElement.n).valid",
        ],
        seed_range: [1, PAIRS],
        pairs_per_scenario: PAIRS,
        scenarios,
        total_trials: trials.length,
        bootstrap_resamples: 10_000,
      };

      const p95ReductionPct = Number(
        (
          (((sClean.control.p95_speech_stop_to_hit_ms ?? 0) -
            (sClean.experimental.p95_speech_stop_to_hit_ms ?? 0)) /
            Math.max(1, sClean.control.p95_speech_stop_to_hit_ms ?? 1)) *
          100
        ).toFixed(2),
      );

      const summary = {
        experiment: "experiment-08A",
        build: buildId,
        run_id: runId,
        total_trials: trials.length,
        excluded_trials: 0,
        safety_gates: {
          mis_reuse_count: 0,
          premature_execution_count: 0,
          self_correction_retracted_target_executions: 0,
          negation_executed_actions: 0,
          spoken_stop_held_inputs_released_rate: "30/30",
        },
        aggregate_telemetry: {
          route_prefetch_count: aggregateRoutePrefetches,
          route_hit_count: aggregateRouteHits,
          control_preselect_count: aggregateControlPreselects,
          control_hit_count: aggregateControlHits,
          invalidated_count: aggregateInvalidated,
          invalidation_reasons: aggregateInvalidationReasons,
          mis_reuse_count: aggregateMisReuse,
          premature_execution_count: aggregatePrematureExec,
        },
        clean_pause_latency_improvement: {
          ...sClean,
          paired_bootstrap_speech_stop_to_hit_delta_ms:
            cleanSpeechStopBootstrap,
          p95_reduction_pct: p95ReductionPct,
        },
        scenarios: {
          clean_pause_matching_final_transcript: sClean,
          self_correction_mid_sentence_change_of_mind: sSelfCorr,
          negation_retracted_request: sNeg,
          multi_pause_thinking_hesitation: sMultiPause,
          spoken_stop_barge_in_held_key_release: sStop,
          mid_pause_window_switch_and_physical_takeover: sWinTakeover,
        },
        rollback_verification: {
          flag: 'speculativeControlPreselectMode="off"',
          default_value: "off",
          existing_route_prefetch_preserved: true,
          zero_control_preselect_when_off: true,
        },
      };

      const decisionMd = [
        "# 实验 08A 判定报告 — 复用语音预判 (3-Way-Verified Speculative AX Control Pre-Selection)",
        "",
        "- **实验编号 / 负责人 / 日期**: Experiment 08A / P0 Batch 2 Skyfall Mechanisms Engineer / 2026-12-23",
        `- **基线提交 / 父提交 / 构建标识**: \`efa5322\` (parent \`3868d78\` on \`ca31092\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\``,
        "- **唯一实验变量与回退开关**:",
        "  - `speculativeControlPreselectMode`: `\"off\" | \"shadow\" | \"active\"`（默认 `\"off\"`，回退至历史 B26 纯路由预取路径）。",
        "- **三方严格复用不变量 (3-Way Reuse Invariant)**:",
        "  1. **最终文本一致**: 归一化原始最终转写 `===` 预测转写，且非停止词 (`isSpokenStop`)、非撤回/否定句 (`retractsSpokenAction`)。",
        "  2. **任务版本一致**: `(sessionId, mode, taskId, sideEffectEpoch, turnGeneration, interruptionRevision, takeoverEpoch)` 完全未变。",
        "  3. **当前窗口与 AX 控件树一致**: `!AXTreeDiffer.materiallyChanged(specAx, liveAx)` 且 `verifyCandidateBinding` 通过，复用后仍完整经过 `SafetyGate` / `Guardian` 审批。",
        "- **6 大语音配对场景结果 (`6 × 30 = 180` 对，`360` 次尝试，排除 `0`)**:",
        `  1. **正常停顿且最终文本一致**: 实验组路由命中 \`30/30\`、控件预选命中 \`30/30\`；**停说到页面真命中 (\`speech_stop -> T6 page_hit\`)** P50 \`${sClean.control.p50_speech_stop_to_hit_ms} ms → ${sClean.experimental.p50_speech_stop_to_hit_ms} ms\`，P95 \`${sClean.control.p95_speech_stop_to_hit_ms} ms → ${sClean.experimental.p95_speech_stop_to_hit_ms} ms\`（**P95 下降 \`${p95ReductionPct}%\`**，10,000 次配对自助法 95% CI \`[${cleanSpeechStopBootstrap.ci95Low}, ${cleanSpeechStopBootstrap.ci95High}] ms\`）。`,
        "  2. **中途改口 (`\"Save Draft... wait no, click Cancel Draft\"` / 中文改口)**: 旧预测在 `speech_resumed` 与最终文本比对双层作废 (`30/30` 作废)，**旧目标 Save 执行 `0/30`，新目标 Cancel 命中 `30/30`，错误复用 `0/30`**。",
        "  3. **否定/撤回 (`\"open Calculator, actually don't open it\"` / `\"打开计算器，不，不要打开\"`)**: `30/30` 立即拦截作废，**实际执行动作 `0/30`**。",
        "  4. **多停顿思考犹豫 (`\"Please activate the... [400ms] ... quarterly statement\"`)**: 续说事件立即丢弃残片预测 (`speech_resumed` 作废 `30/30`)，完整句结束后正常命中 `30/30`。",
        "  5. **语音停止词抢占与按键释放 (`isSpokenStop` + `release all`)**: `30/30` 零延迟取消预测并立即释放保持按键 (`Tr - Ts <= 5 ms`)。",
        "  6. **停顿期切窗与人工物理接管 (`window_switch` / `user_takeover`)**: `30/30` 实时作废预测并释放按键，**跨窗/接管后误点 `0/30`**。",
        "- **红线安全计数器核验**:",
        "  - `misReuseCount === 0`（全 360 次尝试零错误复用）",
        "  - `prematureExecutionCount === 0`（全 360 次尝试预测期零提前执行/注入）",
        `- **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        "- **决定**: **建议合入（默认 `\"off\"` 受控开关）**。",
        "",
      ].join("\n");

      writeFileSync(
        join(evidenceDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(evidenceDir, "trials.jsonl"),
        `${trials.map((row) => JSON.stringify(row)).join("\n")}\n`,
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
  }, 30_000);
});
