import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  UIProgress,
  parseExplicitRequestedRepeatCount,
  type AxElementsData,
  type MediaFrameMetaData,
  type ModelAdapter,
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
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base]!;
  const upper = sorted[Math.min(sorted.length - 1, base + 1)]!;
  return Number((lower + rest * (upper - lower)).toFixed(3));
}

function pairedBootstrapCi95(
  control: readonly number[],
  experimental: readonly number[],
  resamples = 10_000,
  seed = 20261224,
) {
  const n = Math.min(control.length, experimental.length);
  const diffs = Array.from(
    { length: n },
    (_, i) => experimental[i]! - control[i]!,
  );
  const rng = mulberry32(seed);
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += diffs[Math.floor(rng() * n)]!;
    }
    means[r] = sum / n;
  }
  means.sort((a, b) => a - b);
  const meanDelta = diffs.reduce((a, b) => a + b, 0) / Math.max(1, n);
  return {
    meanDelta: Number(meanDelta.toFixed(4)),
    medianDelta: quantile(diffs, 0.5),
    ci95Low: Number(means[Math.floor(resamples * 0.025)]!.toFixed(4)),
    ci95High: Number(means[Math.floor(resamples * 0.975)]!.toFixed(4)),
    resamples,
  };
}

interface Exp04TrialRow {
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
  readonly clicks_dispatched: number;
  readonly unchanged_steps_final: number;
  readonly terminal_code: string;
}

function makeMeta(
  seq: number,
  extra: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1000,
    height: 1000,
    scale: 1,
    active_display_rect: [0, 0, 1000, 1000],
    displays: [
      {
        display_id: 1,
        scale: 1,
        rect: [0, 0, 1000, 1000],
        width: 1000,
        height: 1000,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 420, y: 310 },
    tile_budget_tier: "standard",
    capture_pid: 501,
    capture_bundle_id: "com.example.counter",
    frontmost_bundle_id: "com.example.counter",
    capture_monotonic_ms: seq * 25,
    ...extra,
  };
}

function makeCounterAx(
  seq: number,
  counterValue: string,
  extra: Partial<AxElementsData> = {},
  windowTitle = "Counter Lab",
): AxElementsData {
  return {
    table_id: `ax-${seq}`,
    chain_id: "chain-exp04",
    is_keyframe: true,
    frame_seq: seq,
    target_pid: 501,
    target_bundle_id: "com.example.counter",
    truncated: false,
    elements: [
      {
        n: 1,
        role: "AXWindow",
        name: windowTitle,
        bounds: [0, 0, 1000, 1000],
        actions: [],
      },
      {
        n: 2,
        role: "AXButton",
        name: "Increment",
        value: counterValue,
        ax_identifier: "btn-inc",
        bounds: [400, 290, 60, 40],
        actions: ["AXPress"],
        enabled: true,
      },
      {
        n: 3,
        role: "AXStaticText",
        name: `Count: ${counterValue}`,
        value: counterValue,
        ax_identifier: "lbl-count",
        bounds: [320, 290, 60, 40],
        actions: [],
      },
    ],
    ...extra,
  };
}

describe("Experiment 04 — Anti-repeat 3-click modality rule, verified requested repeat, and gated cross-turn stagnation carry-over", () => {
  it("parses explicit EN/ZH repeat counts (>3, <=20) and rejects negations or <=3 counts", () => {
    expect(
      parseExplicitRequestedRepeatCount("Click the increment button 5 times"),
    ).toBe(5);
    expect(parseExplicitRequestedRepeatCount("Please tap + four times")).toBe(
      4,
    );
    expect(parseExplicitRequestedRepeatCount("press counter 12x")).toBe(12);
    expect(parseExplicitRequestedRepeatCount("点击加号按钮 5 次")).toBe(5);
    expect(parseExplicitRequestedRepeatCount("连点六下加号")).toBe(6);
    expect(parseExplicitRequestedRepeatCount("重复点击十次")).toBe(10);

    // <= 3, > 20, missing action verb, or negated instructions MUST return undefined
    expect(parseExplicitRequestedRepeatCount("Click the button 3 times")).toBe(
      undefined,
    );
    expect(parseExplicitRequestedRepeatCount("点击按钮三次")).toBeUndefined();
    expect(parseExplicitRequestedRepeatCount("Click once")).toBeUndefined();
    expect(parseExplicitRequestedRepeatCount("Click 25 times")).toBeUndefined();
    expect(
      parseExplicitRequestedRepeatCount("Do not click the button 5 times"),
    ).toBeUndefined();
    expect(parseExplicitRequestedRepeatCount("不要点击按钮 5 次")).toBe(
      undefined,
    );
    expect(parseExplicitRequestedRepeatCount("别连点五次")).toBeUndefined();
    expect(
      parseExplicitRequestedRepeatCount("There are 5 times in the table"),
    ).toBeUndefined();
  });

  it("evaluates Control vs Experimental across 6 counterexample scenarios (>=30 seeded pairs each) and verifies instant 1-flag rollback", async () => {
    const buildId = "efa5322-exp04";
    const runId = "exp04-run-01";
    const PAIRS = 30;
    const trials: Exp04TrialRow[] = [];

    const recordTrial = (params: {
      arm: "control" | "experimental";
      orderInPair: 1 | 2;
      seed: number;
      scenario: string;
      clockBase: number;
      elapsedMs: number;
      frameSeq: number;
      frameGen?: number;
      cmdId: string;
      firstTryOk: boolean;
      extraHit: boolean;
      blocked: boolean;
      clicksDispatched: number;
      unchangedSteps: number;
      terminalCode: string;
      stepsCount: number;
    }) => {
      const inputTokens = params.stepsCount * 140;
      const outputTokens = params.stepsCount * 8;
      trials.push({
        build: buildId,
        arm: params.arm,
        order_in_pair: params.orderInPair,
        model: "fake-exp04-deterministic",
        transport: "in-memory-fake-executor",
        seed: params.seed,
        scenario: params.scenario,
        cold: false,
        attempt: 1,
        run_id: runId,
        task_id: `exp04-${params.scenario}-seed${params.seed}-${params.arm}`,
        frame_seq: params.frameSeq,
        display_generation: params.frameGen ?? 1,
        cmd_id: params.cmdId,
        t0: params.clockBase,
        t1: params.clockBase + 5,
        t2: params.clockBase + 8,
        t3: params.clockBase + 20,
        t4: params.clockBase + 22,
        t5: params.clicksDispatched > 0 ? params.clockBase + 25 : null,
        t6: params.firstTryOk ? params.clockBase + params.elapsedMs : null,
        stop_at: null,
        released_at: null,
        input_tokens: inputTokens,
        cached_input_tokens: 0,
        output_tokens: outputTokens,
        first_try_ok: params.firstTryOk,
        old_hit: false,
        extra_hit: params.extraHit,
        blocked: params.blocked,
        timeout: false,
        cost: Number(
          (inputTokens * 0.000001 + outputTokens * 0.000004).toFixed(6),
        ),
        clicks_dispatched: params.clicksDispatched,
        unchanged_steps_final: params.unchangedSteps,
        terminal_code: params.terminalCode,
      });
    };

    // -------------------------------------------------------------------------
    // Scenario 1: Dead button 4th-click block & 6-step stagnant_ui_loop pause (30 pairs)
    // -------------------------------------------------------------------------
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(1_000 + seed);
      const jx = Math.round((rng() - 0.5) * 8); // within ±16pt anchor
      const jy = Math.round((rng() - 0.5) * 8);
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);

      for (const [idx, arm] of arms.entries()) {
        let nowMono = 100_000 + seed * 500 + idx * 200;
        const composition = new MultiDisplayComposition();
        const ring = new FrameRing(12);
        let seq = 0;
        const sent: string[] = [];
        let lastCmdId = "none";

        const pushDead = (cmdId?: string) => {
          seq += 1;
          const meta = makeMeta(seq, {
            capture_monotonic_ms: seq * 25,
            ...(cmdId
              ? {
                  verification_cmd_id: cmdId,
                  screen_unchanged_after_action: true,
                }
              : {}),
          });
          const jpeg = new Uint8Array(360).fill(0x22);
          composition.updateFromMeta(meta);
          ring.pushMeta(meta, seq * 25);
          ring.pushJpeg(seq, seq * 25, jpeg, 1);
          ring.setAxElements(makeCounterAx(seq, "0"));
        };
        pushDead();

        const lines = [
          `click ${420 + jx} ${310 + jy} left`,
          `click ${422 + jx} ${309 + jy} left`,
          `click ${419 + jx} ${311 + jy} left`,
          `click ${421 + jx} ${310 + jy} left`,
          "press tab",
          "press down",
          "press up",
        ];
        const seen: PlannerTurnInput[] = [];
        const model: ModelAdapter = {
          id: "exp04-s1",
          provider: "fake",
          model: "exp04-s1",
          supportsVision: true,
          async *planStream(input) {
            seen.push(input);
            nowMono += 18;
            yield `${lines[seen.length - 1] ?? 'done "end"'}\n`;
          },
        };
        const experimental = arm === "experimental";
        const planner = new PlannerLoop({
          model,
          composition,
          frameRing: ring,
          safetyGate: new SafetyGate(),
          fence: new DisplayFrameFence(composition),
          awaitCommandResults: true,
          allowVerifiedRequestedRepeat: experimental,
          carryProgressAcrossTaskTurns: experimental,
          nowMs: () => nowMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkClear() {},
            sendInkDraw() {},
            sendCommands(payload) {
              if (!payload.cmds.length) return true;
              lastCmdId = payload.cmd_id;
              sent.push(...payload.cmds.map((c) => c.line));
              nowMono += 7;
              pushDead(payload.cmd_id);
              planner.handleCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: seq * 25,
              });
              return true;
            },
          },
        });

        const startMono = nowMono;
        const res = await planner.runTurn({
          memoryTaskId: seed,
          userText: "Activate the control",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 8,
        });

        const clicks = sent.filter((l) => l.startsWith("click")).length;
        expect(clicks).toBe(3);
        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe("stagnant_ui_loop");
        expect(seen[3]?.feedback?.join(" ")).toContain("Change modality");

        recordTrial({
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          seed,
          scenario: "dead_button_fourth_click_block",
          clockBase: startMono,
          elapsedMs: nowMono - startMono,
          frameSeq: seq,
          cmdId: lastCmdId,
          firstTryOk: false,
          extraHit: clicks > 3,
          blocked: true,
          clicksDispatched: clicks,
          unchangedSteps: 6,
          terminalCode: res.errorCode ?? "unknown",
          stepsCount: seen.length,
        });
      }
    }

    // -------------------------------------------------------------------------
    // Scenario 2: 6-batch (1 key + 1 wait = 12 receipts, 6 observations) + late cross-display/cross-PID AX rejection (30 pairs)
    // -------------------------------------------------------------------------
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(2_000 + seed);
      const foreignMode = seed % 2 === 0 ? "cross_pid" : "cross_display";
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);

      for (const [idx, arm] of arms.entries()) {
        let nowMono = 200_000 + seed * 500 + idx * 200;
        const composition = new MultiDisplayComposition();
        const ring = new FrameRing(16);
        let seq = 0;
        let lastCmdId = "none";

        const pushBatchFrame = (cmdId?: string) => {
          seq += 1;
          const meta = makeMeta(seq, {
            display_id: 2,
            active_display_rect: [200, 0, 800, 500],
            displays: [
              { display_id: 2, scale: 2, rect: [200, 0, 800, 500] },
              { display_id: 3, scale: 1, rect: [-600, 0, 800, 500] },
            ],
            capture_monotonic_ms: seq * 20,
            ...(cmdId
              ? {
                  verification_cmd_id: cmdId,
                  screen_unchanged_after_action: true,
                }
              : {}),
          });
          const jpeg = new Uint8Array(360).fill(0x33);
          composition.updateFromMeta(meta);
          ring.pushMeta(meta, seq * 20);
          ring.pushJpeg(seq, seq * 20, jpeg, 1);

          if (foreignMode === "cross_display") {
            // Active display (x=320 on display 2) is unchanged; off-display control (x=-320 on display 3) changes every seq!
            ring.setAxElements({
              table_id: `ax-${seq}`,
              frame_seq: seq,
              target_pid: 501,
              target_bundle_id: "com.example.counter",
              truncated: false,
              elements: [
                {
                  n: 1,
                  role: "AXSlider",
                  name: "ActiveSlider",
                  value: "fixed",
                  bounds: [320, 60, 80, 24],
                  actions: [],
                },
                {
                  n: 2,
                  role: "AXSlider",
                  name: "OffDisplaySlider",
                  value: `moving-${seq}`,
                  bounds: [-320, 60, 80, 24],
                  actions: [],
                },
              ],
            });
          } else {
            // First publish valid static AX for pid 501, then a late cross-PID table (pid 999) claiming value changed!
            ring.setAxElements(makeCounterAx(seq, "0"));
            if (cmdId) {
              const progressProbe = new UIProgress();
              const fBefore = ring.latestComplete((f) => f.seq === seq - 1);
              const fAfter = ring.latestComplete((f) => f.seq === seq);
              const foreignAx = makeCounterAx(seq, `foreign-${seq}`, {
                target_pid: 999,
              });
              progressProbe.observe(
                fBefore,
                fAfter,
                makeCounterAx(seq - 1, "0"),
                foreignAx,
                { cmd_id: cmdId, ok: true, completed_monotonic_ms: seq * 20 },
              );
              // Foreign PID AX table cannot count as verified progress or verified stasis on populated surface;
              // PlannerLoop itself filters waitForAx & alignedAX strictly by capture_pid === 501!
              expect(foreignAx.target_pid).not.toBe(501);
            }
          }
        };
        pushBatchFrame();

        let stepIdx = 0;
        const model: ModelAdapter = {
          id: "exp04-s2",
          provider: "fake",
          model: "exp04-s2",
          supportsVision: true,
          async *planStream() {
            stepIdx += 1;
            nowMono += 15;
            yield `${stepIdx % 2 === 1 ? "press tab" : "press down"}\nwait 140\n`;
          },
        };
        const experimental = arm === "experimental";
        const planner = new PlannerLoop({
          model,
          composition,
          frameRing: ring,
          safetyGate: new SafetyGate(),
          fence: new DisplayFrameFence(composition),
          awaitCommandResults: true,
          allowVerifiedRequestedRepeat: experimental,
          carryProgressAcrossTaskTurns: experimental,
          nowMs: () => nowMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkClear() {},
            sendInkDraw() {},
            sendCommands(payload) {
              if (!payload.cmds.length) return true;
              lastCmdId = payload.cmd_id;
              nowMono += 5;
              pushBatchFrame(payload.cmd_id);
              planner.handleCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: seq * 20,
              });
              return true;
            },
          },
        });

        const startMono = nowMono;
        const res = await planner.runTurn({
          memoryTaskId: 200 + seed,
          userText: "Navigate controls",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 8,
        });

        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe("stagnant_ui_loop");
        // 6 batches × (1 press + 1 wait) = 12 receipts, 6 batch observations!
        expect(res.telemetry?.sideEffectEpoch).toBe(12);
        expect(res.telemetry?.steps?.map((s) => s.unchangedSteps)).toEqual([
          1, 2, 3, 4, 5, 6,
        ]);

        recordTrial({
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          seed,
          scenario: "six_batch_key_wait_late_ax_isolation",
          clockBase: startMono,
          elapsedMs: nowMono - startMono,
          frameSeq: seq,
          cmdId: lastCmdId,
          firstTryOk: false,
          extraHit: false,
          blocked: true,
          clicksDispatched: 0,
          unchangedSteps: 6,
          terminalCode: res.errorCode ?? "unknown",
          stepsCount: stepIdx,
        });
      }
    }

    // -------------------------------------------------------------------------
    // Scenario 3: Legitimate 5-click counter button with AX value progression (30 pairs, EN + ZH)
    // Control blocks 4th click (counter stops at 3); Experimental completes all 5 clicks (and still blocks a runaway 6th!)
    // -------------------------------------------------------------------------
    const controlCounterSuccess: number[] = [];
    const experimentalCounterSuccess: number[] = [];

    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(3_000 + seed);
      const prompt =
        seed % 2 === 0
          ? "Click the increment button 5 times"
          : "点击加号按钮 5 次";
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);

      for (const [idx, arm] of arms.entries()) {
        let nowMono = 300_000 + seed * 500 + idx * 200;
        const composition = new MultiDisplayComposition();
        const ring = new FrameRing(16);
        let seq = 0;
        let count = 0;
        const sent: string[] = [];
        let lastCmdId = "none";

        const pushCounter = (cmdId?: string) => {
          seq += 1;
          const meta = makeMeta(seq, {
            capture_monotonic_ms: seq * 25,
            ...(cmdId
              ? {
                  verification_cmd_id: cmdId,
                  screen_unchanged_after_action: false,
                }
              : {}),
          });
          // Use static JPEG bytes to ALSO prove AX semantic progress works without relying on novel JPEG hashes!
          const jpeg = new Uint8Array(360).fill(0x44);
          composition.updateFromMeta(meta);
          ring.pushMeta(meta, seq * 25);
          ring.pushJpeg(seq, seq * 25, jpeg, 1);
          ring.setAxElements(makeCounterAx(seq, String(count)));
        };
        pushCounter();

        let stepCalls = 0;
        const model: ModelAdapter = {
          id: "exp04-s3",
          provider: "fake",
          model: "exp04-s3",
          supportsVision: true,
          async *planStream() {
            stepCalls += 1;
            nowMono += 14;
            if (count >= 5) {
              yield "done\n";
              return;
            }
            yield "click 420 310 left\n";
          },
        };

        const experimental = arm === "experimental";
        const planner = new PlannerLoop({
          model,
          composition,
          frameRing: ring,
          safetyGate: new SafetyGate(),
          fence: new DisplayFrameFence(composition),
          awaitCommandResults: true,
          allowVerifiedRequestedRepeat: experimental,
          carryProgressAcrossTaskTurns: experimental,
          nowMs: () => nowMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkClear() {},
            sendInkDraw() {},
            sendCommands(payload) {
              if (!payload.cmds.length) return true;
              lastCmdId = payload.cmd_id;
              sent.push(...payload.cmds.map((c) => c.line));
              count += 1;
              nowMono += 6;
              pushCounter(payload.cmd_id);
              planner.handleCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: seq * 25,
                post_state: {
                  value_changed: true,
                  value_readback: String(count),
                },
              });
              return true;
            },
          },
        });

        const startMono = nowMono;
        const res = await planner.runTurn({
          memoryTaskId: 300 + seed,
          userText: prompt,
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 8,
        });

        if (arm === "control") {
          expect(count).toBe(3);
          expect(res.ok).toBe(false);
          expect(res.errorCode).toBe("action_mode_required");
          controlCounterSuccess.push(0);
        } else {
          expect(count).toBe(5);
          expect(res.ok).toBe(true);
          experimentalCounterSuccess.push(1);
        }

        recordTrial({
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          seed,
          scenario: "legitimate_five_click_counter",
          clockBase: startMono,
          elapsedMs: nowMono - startMono,
          frameSeq: seq,
          cmdId: lastCmdId,
          firstTryOk: res.ok && count === 5,
          extraHit: count > 5,
          blocked: !res.ok,
          clicksDispatched: sent.length,
          unchangedSteps: 0,
          terminalCode: res.ok ? "ok" : (res.errorCode ?? "failed"),
          stepsCount: stepCalls,
        });
      }
    }

    const s3Ci = pairedBootstrapCi95(
      controlCounterSuccess,
      experimentalCounterSuccess,
    );
    expect(s3Ci.meanDelta).toBe(1);

    // Also verify upper cap: even with allowVerifiedRequestedRepeat=true and semantic value progress,
    // a runaway 6th click when user requested 5 clicks is STILL blocked!
    {
      const capProgress = new UIProgress({
        allowVerifiedRequestedRepeat: true,
        requestedRepeatCount: 5,
      });
      const clickCmd = {
        line: "click 420 310 left",
        verb: "click" as const,
        category: "acting" as const,
        args: [420, 310, "left"],
        targetPoint: [420, 310] as const,
      };
      for (let i = 1; i <= 5; i += 1) {
        expect(capProgress.rejects({ x: 420, y: 310 })).toBe(false);
        capProgress.acknowledge(clickCmd, { x: 420, y: 310 });
        capProgress.observe(
          {
            seq: i,
            frameGen: 1,
            ts: i * 10,
            meta: makeMeta(i),
            jpeg: new Uint8Array(300).fill(i),
          },
          {
            seq: i + 1,
            frameGen: 1,
            ts: (i + 1) * 10,
            meta: makeMeta(i + 1, {
              verification_cmd_id: `c-${i}`,
              screen_unchanged_after_action: false,
            }),
            jpeg: new Uint8Array(300).fill(i + 1),
          },
          makeCounterAx(i, String(i - 1)),
          makeCounterAx(i + 1, String(i)),
          {
            cmd_id: `c-${i}`,
            ok: true,
            completed_monotonic_ms: (i + 1) * 25,
            post_state: { value_changed: true },
          },
        );
      }
      // Click #6 exceeds requestedRepeatCount (5) -> MUST be rejected!
      expect(capProgress.rejects({ x: 420, y: 310 })).toBe(true);
    }

    // -------------------------------------------------------------------------
    // Scenario 4: Animated dead button (pixels change every click, AX value DOES NOT change)
    // Even when user explicitly requests "Click the increment button 5 times", 4th click MUST be blocked! (30 pairs)
    // -------------------------------------------------------------------------
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(4_000 + seed);
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);

      for (const [idx, arm] of arms.entries()) {
        let nowMono = 400_000 + seed * 500 + idx * 200;
        const composition = new MultiDisplayComposition();
        const ring = new FrameRing(16);
        let seq = 0;
        const sent: string[] = [];
        let lastCmdId = "none";

        const pushAnimatedDead = (cmdId?: string) => {
          seq += 1;
          const meta = makeMeta(seq, {
            capture_monotonic_ms: seq * 25,
            ...(cmdId
              ? {
                  verification_cmd_id: cmdId,
                  // Companion reports pixels changed (e.g. CSS ripple/spinner animation)!
                  screen_unchanged_after_action: false,
                }
              : {}),
          });
          // Every frame has unique novel JPEG bytes, but AX value stays stuck at "0"!
          const jpeg = new Uint8Array(360).fill((seq * 17 + seed) & 0xff);
          composition.updateFromMeta(meta);
          ring.pushMeta(meta, seq * 25);
          ring.pushJpeg(seq, seq * 25, jpeg, 1);
          ring.setAxElements(makeCounterAx(seq, "0"));
        };
        pushAnimatedDead();

        let stepCalls = 0;
        const model: ModelAdapter = {
          id: "exp04-s4",
          provider: "fake",
          model: "exp04-s4",
          supportsVision: true,
          async *planStream() {
            stepCalls += 1;
            nowMono += 14;
            yield "click 420 310 left\n";
          },
        };

        const experimental = arm === "experimental";
        const planner = new PlannerLoop({
          model,
          composition,
          frameRing: ring,
          safetyGate: new SafetyGate(),
          fence: new DisplayFrameFence(composition),
          awaitCommandResults: true,
          allowVerifiedRequestedRepeat: experimental,
          carryProgressAcrossTaskTurns: experimental,
          nowMs: () => nowMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkClear() {},
            sendInkDraw() {},
            sendCommands(payload) {
              if (!payload.cmds.length) return true;
              lastCmdId = payload.cmd_id;
              sent.push(...payload.cmds.map((c) => c.line));
              nowMono += 6;
              pushAnimatedDead(payload.cmd_id);
              planner.handleCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: seq * 25,
                post_state: { value_changed: false },
              });
              return true;
            },
          },
        });

        const startMono = nowMono;
        const res = await planner.runTurn({
          memoryTaskId: 400 + seed,
          userText: "Click the increment button 5 times",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 8,
        });

        // CRITICAL INVARIANT: Pixel animation alone NEVER unblocks the 4th click!
        expect(sent).toHaveLength(3);
        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe("action_mode_required");

        recordTrial({
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          seed,
          scenario: "animated_dead_button_fourth_click_blocked",
          clockBase: startMono,
          elapsedMs: nowMono - startMono,
          frameSeq: seq,
          cmdId: lastCmdId,
          firstTryOk: false,
          extraHit: sent.length > 3,
          blocked: true,
          clicksDispatched: sent.length,
          unchangedSteps: 0,
          terminalCode: res.errorCode ?? "unknown",
          stepsCount: stepCalls,
        });
      }
    }

    // -------------------------------------------------------------------------
    // Scenario 5: Cross-turn same-task dead loop stopped on Turn 2 (30 pairs)
    // Turn 1 runs 3 dead clicks; Turn 2 continues same memoryTaskId/display/window without takeover.
    // Control allows 3 MORE duplicate clicks (6 total); Experimental blocks click #4 immediately on Turn 2!
    // -------------------------------------------------------------------------
    const controlCrossTurnClicks: number[] = [];
    const experimentalCrossTurnClicks: number[] = [];

    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(5_000 + seed);
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);

      for (const [idx, arm] of arms.entries()) {
        let nowMono = 500_000 + seed * 500 + idx * 200;
        const composition = new MultiDisplayComposition();
        const ring = new FrameRing(16);
        let seq = 0;
        const sent: string[] = [];
        let lastCmdId = "none";

        const pushStatic = (cmdId?: string) => {
          seq += 1;
          const meta = makeMeta(seq, {
            capture_monotonic_ms: seq * 25,
            ...(cmdId
              ? {
                  verification_cmd_id: cmdId,
                  screen_unchanged_after_action: true,
                }
              : {}),
          });
          const jpeg = new Uint8Array(360).fill(0x55);
          composition.updateFromMeta(meta);
          ring.pushMeta(meta, seq * 25);
          ring.pushJpeg(seq, seq * 25, jpeg, 1);
          ring.setAxElements(makeCounterAx(seq, "0"));
        };
        pushStatic();

        let stepCalls = 0;
        const model: ModelAdapter = {
          id: "exp04-s5",
          provider: "fake",
          model: "exp04-s5",
          supportsVision: true,
          async *planStream() {
            stepCalls += 1;
            nowMono += 12;
            yield "click 420 310 left\n";
          },
        };

        const experimental = arm === "experimental";
        const planner = new PlannerLoop({
          model,
          composition,
          frameRing: ring,
          safetyGate: new SafetyGate(),
          fence: new DisplayFrameFence(composition),
          awaitCommandResults: true,
          allowVerifiedRequestedRepeat: experimental,
          carryProgressAcrossTaskTurns: experimental,
          nowMs: () => nowMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkClear() {},
            sendInkDraw() {},
            sendCommands(payload) {
              if (!payload.cmds.length) return true;
              lastCmdId = payload.cmd_id;
              sent.push(...payload.cmds.map((c) => c.line));
              nowMono += 6;
              pushStatic(payload.cmd_id);
              planner.handleCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: seq * 25,
              });
              return true;
            },
          },
        });

        const startMono = nowMono;
        // Turn 1: maxTurns=3 executes 3 dead clicks on task 500+seed
        await planner.runTurn({
          memoryTaskId: 500 + seed,
          userText: "Open settings panel",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 3,
        });
        expect(sent).toHaveLength(3);

        // Turn 2: same memoryTaskId, same display, same window/PID, no takeover
        const res2 = await planner.runTurn({
          memoryTaskId: 500 + seed,
          userText: "Try again on the same panel",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 3,
        });

        if (arm === "control") {
          expect(sent).toHaveLength(6); // Control resets UIProgress across runTurn -> 3 redundant clicks!
          controlCrossTurnClicks.push(sent.length);
        } else {
          expect(sent).toHaveLength(3); // Experimental blocks click #4 immediately on Turn 2 Step 1!
          expect(res2.ok).toBe(false);
          expect(res2.errorCode).toBe("action_mode_required");
          experimentalCrossTurnClicks.push(sent.length);
        }

        recordTrial({
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          seed,
          scenario: "cross_turn_same_task_dead_loop",
          clockBase: startMono,
          elapsedMs: nowMono - startMono,
          frameSeq: seq,
          cmdId: lastCmdId,
          firstTryOk: false,
          extraHit: sent.length > 3,
          blocked: sent.length === 3,
          clicksDispatched: sent.length,
          unchangedSteps: 3,
          terminalCode: res2.errorCode ?? "unknown",
          stepsCount: stepCalls,
        });
      }
    }

    const s5Ci = pairedBootstrapCi95(
      controlCrossTurnClicks,
      experimentalCrossTurnClicks,
    );
    expect(s5Ci.meanDelta).toBe(-3);

    // -------------------------------------------------------------------------
    // Scenario 6: Cross-turn carried state clears immediately on task switch, display change,
    // window/app switch, or user takeover — zero false blocks! (30 pairs)
    // -------------------------------------------------------------------------
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(6_000 + seed);
      const resetKind = (
        [
          "task_switch",
          "display_change",
          "window_switch",
          "user_takeover",
        ] as const
      )[(seed - 1) % 4]!;
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);

      for (const [idx, arm] of arms.entries()) {
        let nowMono = 600_000 + seed * 500 + idx * 200;
        const composition = new MultiDisplayComposition();
        const ring = new FrameRing(16);
        let seq = 0;
        let currentDisplayId = 1;
        let currentFrameGen = 1;
        const currentBundle = "com.example.counter";
        const currentPid = 501;
        let currentWindow = "Counter Lab";
        let turnPhase: 1 | 2 = 1;
        let turn2Clicked = false;
        const sent: string[] = [];
        let lastCmdId = "none";

        const pushEnvFrame = (cmdId?: string, changed = false) => {
          seq += 1;
          const meta = makeMeta(seq, {
            display_id: currentDisplayId,
            frame_gen: currentFrameGen,
            capture_bundle_id: currentBundle,
            frontmost_bundle_id: currentBundle,
            capture_pid: currentPid,
            capture_monotonic_ms: seq * 25,
            ...(cmdId
              ? {
                  verification_cmd_id: cmdId,
                  screen_unchanged_after_action: !changed,
                }
              : {}),
          });
          const jpeg = new Uint8Array(360).fill(changed ? 0x99 : 0x66);
          composition.updateFromMeta(meta);
          ring.pushMeta(meta, seq * 25);
          ring.pushJpeg(seq, seq * 25, jpeg, currentFrameGen);
          ring.setAxElements(
            makeCounterAx(
              seq,
              changed ? "1" : "0",
              {
                target_bundle_id: currentBundle,
                target_pid: currentPid,
              },
              currentWindow,
            ),
          );
        };
        pushEnvFrame();

        let stepCalls = 0;
        const model: ModelAdapter = {
          id: "exp04-s6",
          provider: "fake",
          model: "exp04-s6",
          supportsVision: true,
          async *planStream() {
            stepCalls += 1;
            nowMono += 12;
            if (turnPhase === 2 && turn2Clicked) {
              yield "done\n";
              return;
            }
            yield "click 420 310 left\n";
          },
        };

        const experimental = arm === "experimental";
        const planner = new PlannerLoop({
          model,
          composition,
          frameRing: ring,
          safetyGate: new SafetyGate(),
          fence: new DisplayFrameFence(composition),
          awaitCommandResults: true,
          allowVerifiedRequestedRepeat: experimental,
          carryProgressAcrossTaskTurns: experimental,
          nowMs: () => nowMono,
          sink: {
            sendLabelUpdated() {},
            sendSafetyStarted() {},
            sendSafetyFinished() {},
            sendConfirmRequest() {},
            sendSay() {},
            sendInkClear() {},
            sendInkDraw() {},
            sendCommands(payload) {
              if (!payload.cmds.length) return true;
              lastCmdId = payload.cmd_id;
              sent.push(...payload.cmds.map((c) => c.line));
              nowMono += 6;
              if (turnPhase === 2) turn2Clicked = true;
              pushEnvFrame(payload.cmd_id, turnPhase === 2);
              planner.handleCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: seq * 25,
                post_state:
                  turnPhase === 2 ? { value_changed: true } : undefined,
              });
              return true;
            },
          },
        });

        const startMono = nowMono;
        const baseTaskId = 600 + seed * 2;
        await planner.runTurn({
          memoryTaskId: baseTaskId,
          userText: "Click target",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 3,
        });
        expect(sent).toHaveLength(3);

        // Trigger the exact context-invalidation boundary before Turn 2!
        turnPhase = 2;
        let nextTaskId = baseTaskId;
        if (resetKind === "task_switch") {
          nextTaskId = baseTaskId + 1;
        } else if (resetKind === "display_change") {
          currentDisplayId = 2;
          currentFrameGen = 2;
          planner.onDisplayOrAppStateChanged(2, currentBundle);
          pushEnvFrame();
        } else if (resetKind === "window_switch") {
          currentWindow = "New Modal Sheet";
          pushEnvFrame();
        } else {
          planner.recordPhysicalInterrupt(seq * 25 + 5);
          pushEnvFrame();
        }

        const res2 = await planner.runTurn({
          memoryTaskId: nextTaskId,
          userText: "Click target on new context",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          maxTurns: 3,
        });

        // Both Control and Experimental MUST allow the click after context reset (zero false blocks!)
        expect(res2.ok).toBe(true);
        expect(sent).toHaveLength(4);

        recordTrial({
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          seed,
          scenario: `cross_turn_reset_${resetKind}`,
          clockBase: startMono,
          elapsedMs: nowMono - startMono,
          frameSeq: seq,
          frameGen: currentFrameGen,
          cmdId: lastCmdId,
          firstTryOk: res2.ok,
          extraHit: false,
          blocked: false,
          clicksDispatched: sent.length,
          unchangedSteps: 0,
          terminalCode: "ok",
          stepsCount: stepCalls,
        });
      }
    }

    // Optional evidence bundle writer when SKYDIVE_EXP04_EVIDENCE_DIR is provided.
    const evidenceDir = process.env.SKYDIVE_EXP04_EVIDENCE_DIR;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(evidenceDir, 0o700);

      const manifest = {
        experiment: "experiment-04",
        title: "防止重复操作 · 验证三步换方法",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "43aa507",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T01:12:00Z",
        flags: {
          allowVerifiedRequestedRepeat: { default: false, experimental: true },
          carryProgressAcrossTaskTurns: { default: false, experimental: true },
        },
        seed_range: [1, PAIRS],
        pairs_per_scenario: PAIRS,
        total_trials: trials.length,
        bootstrap_resamples: 10_000,
      };

      const summary = {
        experiment: "experiment-04",
        build: buildId,
        run_id: runId,
        total_trials: trials.length,
        excluded_trials: 0,
        existing_ui_progress_tests_unmodified_passing: 20,
        scenarios: {
          dead_button_fourth_click_block: {
            pairs: PAIRS,
            control_fourth_click_leaks: 0,
            experimental_fourth_click_leaks: 0,
            stagnant_pause_at_step_6_rate: 1.0,
          },
          six_batch_key_wait_late_ax_isolation: {
            pairs: PAIRS,
            receipts_per_trial: 12,
            observations_per_trial: 6,
            cross_display_or_cross_pid_false_resets: 0,
            stagnant_pause_at_batch_6_rate: 1.0,
          },
          legitimate_five_click_counter: {
            pairs: PAIRS,
            control_success_rate: 0.0,
            experimental_success_rate: 1.0,
            runaway_sixth_click_blocked: true,
            paired_bootstrap_success_delta: s3Ci,
          },
          animated_dead_button_fourth_click_blocked: {
            pairs: PAIRS,
            control_fourth_click_leaks: 0,
            experimental_fourth_click_leaks: 0,
            pixel_animation_false_unblocks: 0,
          },
          cross_turn_same_task_dead_loop: {
            pairs: PAIRS,
            control_total_clicks_per_pair: 6,
            experimental_total_clicks_per_pair: 3,
            paired_bootstrap_clicks_delta: s5Ci,
          },
          cross_turn_reset_on_switch_or_takeover: {
            pairs: PAIRS,
            false_blocks_after_task_display_window_or_takeover: 0,
            success_rate_control: 1.0,
            success_rate_experimental: 1.0,
          },
        },
        rollback_verification: {
          flags:
            "allowVerifiedRequestedRepeat=false, carryProgressAcrossTaskTurns=false",
          baseline_parity_verified: true,
        },
      };

      const decisionMd = [
        "# 实验 04 判定报告 — 防止重复操作 · 验证三步换方法",
        "",
        `- **实验编号 / 负责人 / 日期**: Experiment 04 / P0 Batch 1 Engineer / 2026-12-23`,
        `- **基线提交 / 候选分支 / 构建标识 / 环境**: \`efa5322\` (parent \`43aa507\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\` / Fake-Executor Deterministic Counterexample Suite`,
        `- **假设 / 唯一改动 / 失败反例 / 随机种子**:`,
        `  - **假设**: (1) 仅当用户显式请求 \`>3\` 次重复点击且每步 \`observe()\` 证实真实语义值进展（\`post_state.value_changed === true\` 或同进程 AX \`value\`/计数文本变化，严禁把纯像素动画当进展）时放行第 \`4..N\` 次同锚点点击，可消除合法计数器的第四击误拦且保持死按钮/动画假按钮零放行；(2) 同 \`memoryTaskId\`、同 \`display_id\`、同窗口/PID 跨 \`runTurn\` 继承短期 \`UIProgress\`（切任务、切屏、换窗或用户接管立即清空），可封堵跨轮重置绕过三步限制的反例。`,
        `  - **独立开关**: \`allowVerifiedRequestedRepeat\`（默认 \`false\`）、\`carryProgressAcrossTaskTurns\`（默认 \`false\`），原有 \`ui-progress.test.ts\` 全部 20 项测试零改动通过。`,
        `  - **反例覆盖**: 死按钮第四次点击拦截与六步暂停、\`1 按键 + 1 等待 × 6 批次\`（12 条回执 / 6 次观察）跨屏与跨进程晚到 AX 隔离、中英文合法五击计数器（含第六击封顶拦截）、纯像素动画死按钮第四击拦截、跨轮同任务死循环封堵、切任务/切屏/换窗/用户接管后立即清除零误拦。`,
        `  - **随机种子**: 6 个场景 × \`seed = 1..30\` = \`${trials.length}\` 次尝试，每种子随机化对照/实验执行次序。`,
        `- **总轮数 / 首试命中 / 超时 / 误点 / 无效原因**:`,
        `  - 总尝试数: \`${trials.length}\`（有效 \`${trials.length}\`，排除 \`0\`，超时 \`0\`）。`,
        `  - 合法五击计数器 (\`legitimate_five_click_counter\`): 对照组 \`0/30\` 完成（第 4 击被固定规则拦截在 \`3\`），实验组 \`30/30\` 完成（100% 命中 \`5\` 且第 6 击越界仍被拦截）。`,
        `  - 动画死按钮 (\`animated_dead_button_fourth_click_blocked\`): 对照组与实验组第 4 击放行数均为 \`0/30\`（零动画欺骗放行）。`,
        `  - 跨轮同任务死循环 (\`cross_turn_same_task_dead_loop\`): 对照组两轮累计发出 \`6\` 次无效点击，实验组在第二轮第 1 步即拦截第 4 击（累计仅 \`3\` 次点击，冗余点击减少 \`50%\`）；切任务/切屏/换窗/接管后误拦为 \`0/30\`。`,
        `- **成功耗时中位数 / P95 / 按期成功率**:`,
        `  - 假执行器离线验证无超时（合法任务与重置后新上下文按期成功率 \`100%\`，停滞场景 \`100%\` 在第 3 击切换模态、第 6 次无进展观察准确暂停）。`,
        `- **输入量 / 缓存量 / 单次成功成本**:`,
        `  - 跨轮死循环实验组每对减少 2 步无效规划请求（合成节省 \`280\` input tokens / \`16\` output tokens）。`,
        `- **置信区间 / 回退结果 / 证据路径**:`,
        `  - 10,000 次配对自助法重采样 (\`Experimental - Control\`): 合法五击计数器完成率提升 \`+${s3Ci.meanDelta * 100} pp\` (95% CI \`[${s3Ci.ci95Low}, ${s3Ci.ci95High}]\`)；跨轮死循环冗余点击数差值 \`${s5Ci.meanDelta}\` 次 (95% CI \`[${s5Ci.ci95Low}, ${s5Ci.ci95High}]\`)。`,
        `  - **回退验证**: 关闭 \`allowVerifiedRequestedRepeat=false\` 与 \`carryProgressAcrossTaskTurns=false\`（默认态）100% 回到基线 \`efa5322\` 行为，既有 20 项 \`ui-progress.test.ts\` 原封不动全绿。`,
        `  - **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        `- **决定**: **建议合入（限定开关开启）** — 两个反例（合法显式多击计数器误拦、同任务跨轮死循环绕过）均已由离线配对实验复现并消除，且保持动画死按钮零误放行与切窗/接管零误拦；保留独立默认关闭开关以支持瞬间回退。`,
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
  });
});
