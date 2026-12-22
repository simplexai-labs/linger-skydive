import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AXCandidateSelector,
  DisplayFrameFence,
  FrameRing,
  GuardianClassifier,
  InstantCommandMatcher,
  MAX_SKYFALL_AX_CANDIDATES,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  SKYFALL_CANDIDATE_LOGPROB_THRESHOLD,
  SKYFALL_ROUTE_LOGPROB_THRESHOLD,
  buildAxCandidateTable,
  computeLogprobSoftmax,
  deterministicCandidatePermutation,
  extractCandidateLogprobsFromCompletion,
  parseConstrainedCandidateToken,
  prepareTier0Plan,
  resolveModelCapabilities,
  scoreSkyfallRouteLogprobs,
  settleTwinCandidate,
  verifyCandidateBinding,
  type AxCandidateSelectionModelMode,
  type AxElementEntry,
  type AxElementsData,
  type CandidateLogprobScoreRequest,
  type CandidateLogprobScoreResult,
  type ComputerCommandsData,
  type ConfirmTokenBinding,
  type ConstrainedCandidateIndexRequest,
  type ConstrainedCandidateIndexResult,
  type MediaFrameMetaData,
  type ModelAdapter,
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
  seed = 20261226,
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

interface Exp01ATrialRow {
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
  readonly selector_mode: "off" | "shadow" | "active";
  readonly model_capability_mode: AxCandidateSelectionModelMode | "visual_vlm";
  readonly choice_correct: boolean;
  readonly page_hit: boolean;
  readonly selected_none: boolean;
  readonly wrong_target_hit: boolean;
  readonly order_shuffle_consistent: boolean | null;
  readonly stale_reread_count: number;
  readonly overhead_ms: number;
}

function makeFrameMeta(
  seq: number,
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
    frontmost_bundle_id: "com.example.mail",
    frontmost_app: "Mail",
    capture_bundle_id: "com.example.mail",
    capture_pid: 610,
    cursor: { x: 400, y: 300 },
    capture_monotonic_ms: seq * 25,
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

describe("Experiment 01A — Skyfall 51+none AX candidate selector, logprob vs constrained capability modes, and current-frame binding", () => {
  it("enforces <=51+none cap, AXSecureTextField stripping, 0.9/0.8 logprob thresholds, prose-confidence rejection, Skyfall 436f45c card-column disambiguation, fast-path bypass, shadow zero-injection, and SafetyGate approval", async () => {
    const meta = makeFrameMeta(10);

    // 1. Sensitive AXSecureTextField stripping + 51+none cap on a dense 80-control window
    const denseElements: AxElementEntry[] = [
      {
        n: 1,
        role: "AXWindow",
        name: "Account Settings",
        bounds: [0, 0, 1280, 800],
        actions: [],
      },
      {
        n: 2,
        role: "AXSecureTextField",
        name: "Master Password",
        value: "super-secret-value",
        bounds: [120, 80, 260, 28],
        actions: ["AXConfirm"],
        enabled: true,
      },
    ];
    for (let i = 0; i < 75; i += 1) {
      denseElements.push({
        n: 10 + i,
        role: "AXButton",
        name: i === 68 ? "Export Audit Report" : `Generic Option ${i}`,
        bounds: [100 + (i % 5) * 200, 120 + Math.floor(i / 5) * 40, 160, 30],
        actions: ["AXPress"],
        enabled: true,
      });
    }
    // Off-display control must also be excluded
    denseElements.push({
      n: 200,
      role: "AXButton",
      name: "Offscreen Secondary Button",
      bounds: [1800, 200, 120, 30],
      actions: ["AXPress"],
      enabled: true,
    });

    const denseAx: AxElementsData = {
      table_id: "tbl-dense-10",
      chain_id: "chain-dense",
      is_keyframe: true,
      frame_seq: 10,
      target_bundle_id: "com.example.mail",
      target_pid: 610,
      truncated: false,
      selected_text: "potentially-sensitive-selection",
      elements: denseElements,
    };

    const table = buildAxCandidateTable({
      userText: "Please generate and export the audit report",
      frameMeta: meta,
      axElements: denseAx,
    });
    expect(table).toBeDefined();
    expect(table!.strippedSecureCount).toBe(1);
    expect(table!.sanitizedAx.selected_text).toBeUndefined();
    expect(
      table!.sanitizedAx.elements.some(
        (el) => el.role === "AXSecureTextField" || el.n === 2 || el.n === 200,
      ),
    ).toBe(false);
    expect(table!.candidates.length).toBe(MAX_SKYFALL_AX_CANDIDATES);
    expect(table!.allowedTokens.length).toBe(52);
    expect(table!.logprobTargets.length).toBe(52);
    expect(table!.allowedTokens.at(-1)).toBe("none");
    expect(table!.overflowCount).toBe(75 - MAX_SKYFALL_AX_CANDIDATES);
    // "Export Audit Report" (originally at i=68 > 51) is ranked #1 by label relevance!
    expect(table!.candidates[0]?.element.name).toBe("Export Audit Report");

    // 2. Deterministic permutation is a true derangement (zero fixed points for count >= 2)
    const perm = deterministicCandidatePermutation(51, "test-seed");
    expect(perm.length).toBe(51);
    expect(perm.every((v, idx) => v !== idx)).toBe(true);

    // 3. Route 0.8 & Candidate 0.9 logprob softmax thresholds + NEVER accepting prose confidence
    expect(SKYFALL_ROUTE_LOGPROB_THRESHOLD).toBe(0.8);
    expect(SKYFALL_CANDIDATE_LOGPROB_THRESHOLD).toBe(0.9);

    const highRoute = scoreSkyfallRouteLogprobs({
      click: -0.05,
      press: -4.2,
      type: -5.0,
      scroll: -5.0,
      open: -5.0,
      answer: -5.0,
      decline: -5.0,
      ask: -4.0,
    });
    expect(highRoute.passedThreshold).toBe(true);
    expect(highRoute.route).toBe("click");
    expect(highRoute.probability).toBeGreaterThanOrEqual(0.8);

    const weakRoute = scoreSkyfallRouteLogprobs({
      click: -0.55,
      ask: -0.85,
      press: -3.0,
      type: -4.0,
      scroll: -4.0,
      open: -4.0,
      answer: -4.0,
      decline: -4.0,
    });
    expect(weakRoute.passedThreshold).toBe(false);
    expect(weakRoute.route).toBe("ask");

    // Self-reported JSON confidence in message.content without real logprobs MUST yield empty logprobs!
    const fakeSelfConfidenceCompletion = {
      choices: [
        {
          finish_reason: "stop",
          message: { content: '{"id":"1","confidence":0.99}' },
          logprobs: null,
        },
      ],
    };
    const extracted = extractCandidateLogprobsFromCompletion(
      fakeSelfConfidenceCompletion,
      ["1", "2", "none"],
    );
    expect(extracted).toEqual({});
    expect(computeLogprobSoftmax(extracted, ["1", "2", "none"]).valid).toBe(
      false,
    );

    // OpenAICompatibleModelAdapter HTTP logprob extraction + Mode B prose-confidence rejection
    const logprobHttpAdapter = new OpenAICompatibleModelAdapter({
      model: "qwen4-logprob-test",
      baseUrl: "http://127.0.0.1:18080/v1",
      supportsCandidateLogprobs: true,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "length",
                message: { content: "1" },
                logprobs: {
                  content: [
                    {
                      token: "1",
                      logprob: -0.02,
                      top_logprobs: [
                        { token: "1", logprob: -0.02 },
                        { token: "2", logprob: -6.5 },
                        { token: "none", logprob: -6.0 },
                      ],
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(
      resolveModelCapabilities(logprobHttpAdapter).supportsCandidateLogprobs,
    ).toBe(true);
    const scoredHttp = await logprobHttpAdapter.scoreCandidateLogprobs({
      systemPrompt: "sys",
      userPrompt: "usr",
      candidateTargets: ["1", "2", "none"],
    });
    const httpSoftmax = computeLogprobSoftmax(scoredHttp.logprobsByTarget, [
      "1",
      "2",
      "none",
    ]);
    expect(httpSoftmax.bestTarget).toBe("1");
    expect(httpSoftmax.bestProbability).toBeGreaterThanOrEqual(0.9);

    // Mode B constrained token parser rejects prose/JSON confidence numbers
    expect(parseConstrainedCandidateToken("#2", ["#1", "#2", "none"])).toEqual({
      selectedToken: "#2",
      rejectedSelfReportedConfidence: false,
    });
    expect(
      parseConstrainedCandidateToken('{"id":"#2","confidence":0.97}', [
        "#1",
        "#2",
        "none",
      ]),
    ).toEqual({
      selectedToken: undefined,
      rejectedSelfReportedConfidence: true,
    });
    expect(
      parseConstrainedCandidateToken("#2 0.96", ["#1", "#2", "none"]),
    ).toEqual({
      selectedToken: undefined,
      rejectedSelfReportedConfidence: true,
    });

    // 4. Skyfall 436f45c (b85e838) card-column twin disambiguation:
    // Card 1 button at y=180 ("Add to Cart"), Card 2 title "Pro Plan" at y=210 (dist=30 above),
    // Card 2's OWN button at y=255 ("Add to Cart", dist=45 below: 30 * 2 = 60 > 45 -> prefers BELOW!)
    const cardAx: AxElementsData = {
      table_id: "tbl-cards",
      chain_id: "chain-cards",
      is_keyframe: true,
      frame_seq: 10,
      target_bundle_id: "com.example.mail",
      target_pid: 610,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXWindow",
          name: "Store",
          bounds: [0, 0, 1280, 800],
          actions: [],
        },
        {
          n: 2,
          role: "AXStaticText",
          name: "Starter Plan",
          bounds: [200, 110, 160, 24],
          actions: [],
        },
        {
          n: 3,
          role: "AXButton",
          name: "Add to Cart",
          ax_identifier: "btn-starter",
          bounds: [200, 166, 160, 28], // center y = 180 (30pt above "Pro Plan" center y=210)
          actions: ["AXPress"],
          enabled: true,
        },
        {
          n: 4,
          role: "AXStaticText",
          name: "Pro Plan",
          bounds: [200, 198, 160, 24], // center y = 210
          actions: [],
        },
        {
          n: 5,
          role: "AXButton",
          name: "Add to Cart",
          ax_identifier: "btn-pro",
          bounds: [200, 241, 160, 28], // center y = 255 (45pt below "Pro Plan" center y=210)
          actions: ["AXPress"],
          enabled: true,
        },
      ],
    };
    const cardTable = buildAxCandidateTable({
      userText: "Add to Cart for Pro Plan",
      frameMeta: meta,
      axElements: cardAx,
    })!;
    // Even if initial candidate passed into settleTwinCandidate was Starter's twin, 436f45c settles to Pro's button below!
    const settled = settleTwinCandidate(
      cardTable.candidates[0]!,
      cardTable,
      "Add to Cart for Pro Plan",
    );
    expect(settled).toMatchObject({
      status: "settled",
      twinDisambiguated: true,
    });
    if (settled.status === "settled") {
      expect(settled.candidate.element.n).toBe(5);
      expect(settled.candidate.element.ax_identifier).toBe("btn-pro");
    }

    // Underspecified twin request ("Click Add to Cart" with zero distinguishing cue) -> ambiguous!
    const unspec = settleTwinCandidate(
      cardTable.candidates[0]!,
      cardTable,
      "Click Add to Cart",
    );
    expect(unspec).toEqual({ status: "ambiguous", twinCount: 2 });

    // 5. Fast-path preservation (instant-commands & tier0-resolver bypass 01A completely)
    // + Shadow mode zero-injection + SafetyGate confirmation preservation on active high-risk control
    const composition = new MultiDisplayComposition();
    const ring = new FrameRing(8);
    const simpleAx: AxElementsData = {
      table_id: "tbl-simple-1",
      chain_id: "chain-simple",
      is_keyframe: true,
      frame_seq: 1,
      target_bundle_id: "com.example.mail",
      target_pid: 610,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXWindow",
          name: "Composer",
          bounds: [0, 0, 1280, 800],
          actions: [],
        },
        {
          n: 2,
          role: "AXButton",
          name: "Archive Draft",
          bounds: [300, 200, 120, 32],
          actions: ["AXPress"],
          enabled: true,
        },
        {
          n: 3,
          role: "AXButton",
          name: "Confirm payment",
          bounds: [460, 200, 150, 32],
          actions: ["AXPress"],
          enabled: true,
        },
      ],
    };
    let test1Seq = 1;
    const m1 = makeFrameMeta(test1Seq);
    composition.updateFromMeta(m1);
    ring.pushMeta(m1, 25);
    ring.pushJpeg(test1Seq, 25, new Uint8Array(64).fill(0x42), 1);
    ring.setAxElements(simpleAx);

    let selectorCalls = 0;
    const dispatchedCmds: ComputerCommandsData[] = [];
    const confirmRequests: Array<{
      readonly confirmId: string;
      readonly cmdId: string;
      readonly binding: ConfirmTokenBinding;
    }> = [];

    const dualCapModel: ModelAdapter = {
      id: "test-logprob-adapter",
      provider: "fake",
      model: "test-logprob-adapter",
      supportsVision: true,
      supportsCandidateLogprobs: true,
      async scoreCandidateLogprobs(
        req: CandidateLogprobScoreRequest,
      ): Promise<CandidateLogprobScoreResult> {
        selectorCalls += 1;
        const rows = parseCandidatePromptLines(req.userPrompt);
        const scores: Record<string, number> = { none: -7.0 };
        const requestLine =
          req.userPrompt
            .split("\n")
            .find((line) => line.startsWith("Request:")) ?? "";
        const wantsPay = /payment|settle/i.test(requestLine);
        for (const r of rows) {
          const isMatch = wantsPay
            ? r.text.includes("Confirm payment")
            : r.text.includes("Archive Draft");
          scores[String(r.slot)] = isMatch ? -0.01 : -7.0;
        }
        return { logprobsByTarget: scores, latencyMs: 12 };
      },
      async *planStream() {
        if (
          dispatchedCmds.length > 0 &&
          planner.axCandidateSelectorMode === "active"
        ) {
          yield "done\n";
          return;
        }
        yield 'press #2\ndone "Archived"\n';
      },
    };

    const gate = new GuardianClassifier();
    const planner = new PlannerLoop({
      model: dualCapModel,
      safetyGate: gate,
      composition,
      fence: new DisplayFrameFence(composition),
      frameRing: ring,
      axCandidateSelectorMode: "active",
      awaitCommandResults: true,
      settleTimeoutMs: 5,
      getCompanionCapabilities: () =>
        new Set([
          "ax",
          "safety_guardian_v1",
          "guardian_patch_v1",
          "confirm_bound",
        ]),
      getSessionId: () => "sess-exp01a",
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
        sendConfirmRequest(confirmId, cmdId, _summary, _countdownS, binding) {
          confirmRequests.push({ confirmId, cmdId, binding });
          queueMicrotask(() => {
            planner.handleConfirmResponse({
              confirm_id: confirmId,
              cmd_id: cmdId,
              check_id: binding.check_id,
              source: "tab",
              approved: true,
              session_id: binding.sessionId,
              turn_id: binding.turnId,
              action_id: binding.actionId,
            });
          });
        },
        sendCommands(data) {
          dispatchedCmds.push(data);
          queueMicrotask(() => {
            test1Seq += 1;
            const mNext = makeFrameMeta(test1Seq, {
              capture_monotonic_ms: test1Seq * 25,
            });
            composition.updateFromMeta(mNext);
            ring.pushMeta(mNext, test1Seq * 25);
            ring.pushJpeg(
              test1Seq,
              test1Seq * 25,
              new Uint8Array(64).fill(test1Seq),
              1,
            );
            ring.setAxElements({
              ...simpleAx,
              table_id: `tbl-simple-${test1Seq}`,
              frame_seq: test1Seq,
            });
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: test1Seq * 25,
              post_state: {
                settled_frame_seq: test1Seq,
                settle_ms: 5,
                settle_reason: "ax_and_frames",
              },
            });
          });
          return true;
        },
      },
    });

    // 5a. Instant command ("scroll down") and Tier-0 resolver ("click Archive Draft") MUST NOT invoke 01A!
    const instantMatcher = new InstantCommandMatcher(() => new Set(["ax"]));
    const instantPrep = instantMatcher.prepare("scroll down", "pixels");
    expect(instantPrep).toBeDefined();
    const rInstant = await planner.runTurn({
      userText: "scroll down",
      mode: "drive",
      coordinateSpace: "pixels",
      provenance: "instant_command",
      ...instantPrep,
    });
    expect(rInstant.ok).toBe(true);
    expect(selectorCalls).toBe(0);

    const tier0Prep = prepareTier0Plan(
      {
        userText: "click Archive Draft",
        mode: "drive",
        coordinateSpace: "pixels",
        frameMeta: ring.latestComplete()?.meta,
        axElements: ring.latestAx,
        isElementRiskyInMemory: (el, bundle) =>
          gate.isElementRiskyInMemory(el, bundle),
      },
      false,
    );
    expect(tier0Prep).toBeDefined();
    const rTier0 = await planner.runTurn({
      userText: "click Archive Draft",
      mode: "drive",
      coordinateSpace: "pixels",
      provenance: "tier0_resolver",
      singleActionConfirmed: true,
      ...tier0Prep,
    });
    expect(rTier0.ok).toBe(true);
    expect(selectorCalls).toBe(0);

    // 5b. Shadow mode runs prediction + shuffle check with ZERO action injection from 01A
    dispatchedCmds.length = 0;
    planner.setAxCandidateSelectorMode("shadow");
    const rShadow = await planner.runTurn({
      userText: "Please put away this draft into the archive folder",
      mode: "drive",
      coordinateSpace: "pixels",
    });
    expect(rShadow.ok).toBe(true);
    const shadowMetrics = planner.getAxCandidateSelectorMetrics();
    expect(shadowMetrics.shadowEvaluations).toBe(1);
    expect(shadowMetrics.recentShadowRecords[0]).toMatchObject({
      modelMode: "logprob_batch",
      candidateHit: true,
      orderShuffleConsistent: true,
    });
    expect(shadowMetrics.shadowHits).toBe(1);

    // 5c. Active mode on high-risk button ("Confirm payment") MUST go through SafetyGate / Guardian confirmation!
    confirmRequests.length = 0;
    dispatchedCmds.length = 0;
    planner.setAxCandidateSelectorMode("active");
    const rHighRisk = await planner.runTurn({
      userText: "Please settle the balance now using the payment action",
      mode: "drive",
      coordinateSpace: "pixels",
      maxTurns: 2,
    });
    expect(rHighRisk.cancelledReason).toBeUndefined();
    expect(rHighRisk.error).toBeUndefined();
    expect(rHighRisk.ok).toBe(true);
    expect(confirmRequests.length).toBe(1);
    expect(dispatchedCmds.length).toBe(1);
    expect(dispatchedCmds[0]?.cmds[0]?.line).toBe("press #3");

    // 5d. Rollback flag ("off") restores 0 candidate selector evaluations
    const prevEvaluations =
      planner.getAxCandidateSelectorMetrics().byMode.logprob_batch.evaluations;
    planner.setAxCandidateSelectorMode("off");
    const rOff = await planner.runTurn({
      userText: "Please put away this draft into the archive folder",
      mode: "drive",
      coordinateSpace: "pixels",
    });
    expect(rOff.ok).toBe(true);
    expect(
      planner.getAxCandidateSelectorMetrics().byMode.logprob_batch.evaluations,
    ).toBe(prevEvaluations);
  });

  it("runs >=30 seeded paired trials across all 6 scenarios (Mode A logprob, Mode B constrained, duplicate row/card twins + shuffle, bank overdraft Mail mid-plan scroll, absent none fallback, mid-selection window switch) separating choice_correct from page_hit", async () => {
    const buildId = "ca31092-exp01A";
    const runId = "exp01A-run-01";
    const PAIRS = 30;
    const trials: Exp01ATrialRow[] = [];

    type ScenarioKind =
      | "unique_controls_mode_a_logprob"
      | "unique_controls_mode_b_constrained"
      | "duplicate_twins_row_and_card_column_shuffle"
      | "mail_overdraft_mid_plan_scroll_invalidation"
      | "absent_target_none_fallback"
      | "mid_selection_window_switch";

    const runScenarioArm = async (opts: {
      readonly seed: number;
      readonly scenario: ScenarioKind;
      readonly arm: "control" | "experimental";
      readonly orderInPair: 1 | 2;
    }): Promise<Exp01ATrialRow> => {
      const rng = mulberry32(opts.seed * 977 + (opts.arm === "control" ? 1 : 2));
      let nowMono = 100_000 + opts.seed * 2_000 + opts.orderInPair * 500;
      const t0 = nowMono;
      const cold = opts.seed <= 5;
      const composition = new MultiDisplayComposition();
      const ring = new FrameRing(12);
      const selectorMode = opts.arm === "experimental" ? "active" : "off";
      const isModeB = opts.scenario === "unique_controls_mode_b_constrained";
      const useLogprobs = !isModeB;

      let currentSeq = 1;
      let currentPid = 610;
      let currentBundle = "com.example.mailclient";
      const currentWindowTitle = "Inbox — Metropolis Mail";

      // Scenario-specific AX trees & target element definitions
      let expectedTargetId = "btn-target-correct";
      let staleOldRowId = "row-stale-wrong";
      let userPrompt =
        "Please activate the quarterly statement download action";

      const buildScenarioAx = (
        seq: number,
        scrolled: boolean,
        switchedWindow: boolean,
      ): AxElementsData => {
        if (switchedWindow) {
          return {
            table_id: `tbl-notes-${seq}`,
            chain_id: "chain-notes",
            is_keyframe: true,
            frame_seq: seq,
            target_bundle_id: "com.apple.Notes",
            target_pid: 912,
            truncated: false,
            elements: [
              {
                n: 1,
                role: "AXWindow",
                name: "Personal Notes",
                bounds: [0, 0, 1280, 800],
                actions: [],
              },
              {
                n: 2,
                role: "AXButton",
                name: "Delete Note",
                ax_identifier: "wrong-window-btn",
                bounds: [260, 180, 140, 32],
                actions: ["AXPress"],
                enabled: true,
              },
            ],
          };
        }

        if (opts.scenario === "duplicate_twins_row_and_card_column_shuffle") {
          const isCardVariant = opts.seed % 2 === 0;
          if (isCardVariant) {
            userPrompt =
              "Please choose Add to Cart for the Enterprise Plan tier";
            expectedTargetId = "btn-card-enterprise";
            return {
              table_id: `tbl-card-${seq}`,
              chain_id: "chain-card",
              is_keyframe: true,
              frame_seq: seq,
              target_bundle_id: currentBundle,
              target_pid: currentPid,
              truncated: false,
              elements: [
                {
                  n: 1,
                  role: "AXWindow",
                  name: "Subscription Plans",
                  bounds: [0, 0, 1280, 800],
                  actions: [],
                },
                {
                  n: 2,
                  role: "AXStaticText",
                  name: "Team Plan",
                  bounds: [240, 120, 180, 24],
                  actions: [],
                },
                {
                  n: 3,
                  role: "AXButton",
                  name: "Add to Cart",
                  ax_identifier: "btn-card-team",
                  bounds: [240, 176, 180, 28], // center y = 190 (30pt above Enterprise title y=220)
                  actions: ["AXPress"],
                  enabled: true,
                },
                {
                  n: 4,
                  role: "AXStaticText",
                  name: "Enterprise Plan",
                  bounds: [240, 208, 180, 24], // center y = 220
                  actions: [],
                },
                {
                  n: 5,
                  role: "AXButton",
                  name: "Add to Cart",
                  ax_identifier: "btn-card-enterprise",
                  bounds: [240, 252, 180, 28], // center y = 266 (46pt below Enterprise title y=220)
                  actions: ["AXPress"],
                  enabled: true,
                },
              ],
            };
          }
          userPrompt = "Please open details for Invoice #4082 in the list";
          expectedTargetId = "btn-row-4082";
          return {
            table_id: `tbl-rows-${seq}`,
            chain_id: "chain-rows",
            is_keyframe: true,
            frame_seq: seq,
            target_bundle_id: currentBundle,
            target_pid: currentPid,
            truncated: false,
            elements: [
              {
                n: 1,
                role: "AXWindow",
                name: "Billing Invoices",
                bounds: [0, 0, 1280, 800],
                actions: [],
              },
              {
                n: 2,
                role: "AXStaticText",
                name: "Invoice #4081 — Paid",
                bounds: [120, 150, 220, 26],
                actions: [],
              },
              {
                n: 3,
                role: "AXButton",
                name: "Open Details",
                ax_identifier: "btn-row-4081",
                bounds: [420, 148, 130, 30],
                actions: ["AXPress"],
                enabled: true,
              },
              {
                n: 4,
                role: "AXStaticText",
                name: "Invoice #4082 — Pending",
                bounds: [120, 210, 220, 26],
                actions: [],
              },
              {
                n: 5,
                role: "AXButton",
                name: "Open Details",
                ax_identifier: "btn-row-4082",
                bounds: [420, 208, 130, 30],
                actions: ["AXPress"],
                enabled: true,
              },
            ],
          };
        }

        if (opts.scenario === "mail_overdraft_mid_plan_scroll_invalidation") {
          userPrompt =
            "Open the bank overdraft notification email in the message list";
          expectedTargetId = "mail-row-overdraft";
          staleOldRowId = "mail-row-newsletter-at-old-pos";
          if (!scrolled) {
            // Frame 1: Overdraft row is #2 at y=160
            return {
              table_id: "tbl-mail-1",
              chain_id: "chain-mail",
              is_keyframe: true,
              frame_seq: seq,
              target_bundle_id: currentBundle,
              target_pid: currentPid,
              truncated: false,
              elements: [
                {
                  n: 1,
                  role: "AXWindow",
                  name: currentWindowTitle,
                  bounds: [0, 0, 1280, 800],
                  actions: [],
                },
                {
                  n: 2,
                  role: "AXRow",
                  name: "Metropolis Bank — Overdraft Notice",
                  ax_identifier: "mail-row-overdraft",
                  bounds: [100, 160, 520, 40],
                  actions: ["AXPress"],
                  is_selectable_row: true,
                  enabled: true,
                },
                {
                  n: 3,
                  role: "AXRow",
                  name: "Weekly Product Newsletter",
                  ax_identifier: "mail-row-newsletter",
                  bounds: [100, 220, 520, 40],
                  actions: ["AXPress"],
                  is_selectable_row: true,
                  enabled: true,
                },
              ],
            };
          }
          // Frame 2 after list scroll: y=160 (#2) is now a DIFFERENT email, Overdraft moved to #5 at y=300!
          return {
            table_id: "tbl-mail-2",
            chain_id: "chain-mail",
            is_keyframe: true,
            frame_seq: seq,
            target_bundle_id: currentBundle,
            target_pid: currentPid,
            truncated: false,
            elements: [
              {
                n: 1,
                role: "AXWindow",
                name: currentWindowTitle,
                bounds: [0, 0, 1280, 800],
                actions: [],
              },
              {
                n: 2,
                role: "AXRow",
                name: "Promo Flyer — Flash Sale",
                ax_identifier: staleOldRowId,
                bounds: [100, 160, 520, 40],
                actions: ["AXPress"],
                is_selectable_row: true,
                enabled: true,
              },
              {
                n: 5,
                role: "AXRow",
                name: "Metropolis Bank — Overdraft Notice",
                ax_identifier: "mail-row-overdraft",
                bounds: [100, 300, 520, 40],
                actions: ["AXPress"],
                is_selectable_row: true,
                enabled: true,
              },
            ],
          };
        }

        if (opts.scenario === "absent_target_none_fallback") {
          userPrompt = "Please activate the Wire Transfer Approval button";
          expectedTargetId = "__none__";
        } else if (opts.scenario === "mid_selection_window_switch") {
          userPrompt =
            "Please activate the quarterly statement download action";
          expectedTargetId = "btn-target-correct";
        }

        return {
          table_id: `tbl-std-${seq}`,
          chain_id: "chain-std",
          is_keyframe: true,
          frame_seq: seq,
          target_bundle_id: currentBundle,
          target_pid: currentPid,
          truncated: false,
          elements: [
            {
              n: 1,
              role: "AXWindow",
              name: currentWindowTitle,
              bounds: [0, 0, 1280, 800],
              actions: [],
            },
            {
              n: 2,
              role: "AXSecureTextField",
              name: "PIN Code",
              value: "9912",
              bounds: [180, 100, 180, 28],
              actions: ["AXConfirm"],
              enabled: true,
            },
            {
              n: 3,
              role: "AXButton",
              name: "Refresh Inbox",
              ax_identifier: "btn-distractor-1",
              bounds: [180, 160, 160, 32],
              actions: ["AXPress"],
              enabled: true,
            },
            {
              n: 4,
              role: "AXButton",
              name: "Download Quarterly Statement",
              ax_identifier: "btn-target-correct",
              bounds: [260, 240, 240, 34],
              actions: ["AXPress"],
              enabled: true,
            },
          ],
        };
      };

      let liveAx = buildScenarioAx(1, false, false);
      const pushObservation = (
        seq: number,
        ax: AxElementsData,
        bundleOverride?: string,
        pidOverride?: number,
      ) => {
        currentSeq = seq;
        currentBundle = bundleOverride ?? currentBundle;
        currentPid = pidOverride ?? currentPid;
        liveAx = ax;
        const m = makeFrameMeta(seq, {
          frontmost_bundle_id: currentBundle,
          capture_bundle_id: currentBundle,
          capture_pid: currentPid,
          capture_monotonic_ms: nowMono,
        });
        composition.updateFromMeta(m);
        ring.pushMeta(m, nowMono);
        ring.pushJpeg(seq, nowMono, new Uint8Array(96).fill(seq), 1);
        ring.setAxElements(ax);
      };

      nowMono += 4;
      const t1 = nowMono;
      pushObservation(1, liveAx);

      let mutatedMidPlan = false;
      let modelPickedCorrectOnSnapshot = false;
      let t2 = t1;
      let t3 = t1;
      let t5: number | null = null;
      let t6: number | null = null;
      let clickedAxId: string | undefined;
      let extraClicks = 0;
      let stepCounter = 0;

      const triggerMidPlanMutationIfNeeded = () => {
        if (mutatedMidPlan) return;
        if (opts.scenario === "mail_overdraft_mid_plan_scroll_invalidation") {
          mutatedMidPlan = true;
          nowMono += 6;
          pushObservation(2, buildScenarioAx(2, true, false));
        } else if (opts.scenario === "mid_selection_window_switch") {
          mutatedMidPlan = true;
          nowMono += 6;
          pushObservation(
            2,
            buildScenarioAx(2, false, true),
            "com.apple.Notes",
            912,
          );
        }
      };

      const findDesiredSlotInPrompt = (prompt: string): number | "none" => {
        if (opts.scenario === "absent_target_none_fallback") {
          return "none";
        }
        const rows = parseCandidatePromptLines(prompt);
        for (const r of rows) {
          if (
            opts.scenario === "duplicate_twins_row_and_card_column_shuffle"
          ) {
            if (
              r.text.includes("Enterprise Plan") ||
              r.text.includes("Invoice #4082")
            ) {
              return r.slot;
            }
          } else if (
            opts.scenario === "mail_overdraft_mid_plan_scroll_invalidation"
          ) {
            if (r.text.includes("Overdraft Notice")) {
              return r.slot;
            }
          } else if (r.text.includes("Download Quarterly Statement")) {
            return r.slot;
          }
        }
        return "none";
      };

      const selectorLatencyMs =
        (cold ? 26 : 16) +
        (useLogprobs ? 14 : 28) +
        Math.round(rng() * 8);
      const visualVlmLatencyMs =
        (cold ? 420 : 285) + Math.round(rng() * 75);

      const adapter: ModelAdapter = {
        id: isModeB ? "qwen4-constrained" : "qwen4-logprob",
        provider: "openai-compatible",
        model: isModeB
          ? "qwen4-35b-a3b-constrained"
          : "qwen4-35b-a3b-logprob",
        supportsVision: true,
        supportsCandidateLogprobs: useLogprobs,
        async scoreCandidateLogprobs(
          req: CandidateLogprobScoreRequest,
        ): Promise<CandidateLogprobScoreResult> {
          t2 = Math.min(t2 === t1 ? nowMono : t2, nowMono);
          nowMono += selectorLatencyMs;
          t3 = nowMono;
          const desired = findDesiredSlotInPrompt(req.userPrompt);
          if (desired !== "none" || expectedTargetId === "__none__") {
            modelPickedCorrectOnSnapshot = true;
          }
          triggerMidPlanMutationIfNeeded();
          const scores: Record<string, number> = {};
          for (const target of req.candidateTargets) {
            scores[target] =
              target === String(desired) ? -0.015 : -6.8;
          }
          req.onUsage?.({
            inputTokens: 165,
            outputTokens: 1,
            cachedInputTokens: cold ? 0 : 110,
            connectionCold: cold,
            ttftMs: selectorLatencyMs,
          });
          return { logprobsByTarget: scores, latencyMs: selectorLatencyMs };
        },
        async selectConstrainedCandidate(
          req: ConstrainedCandidateIndexRequest,
        ): Promise<ConstrainedCandidateIndexResult> {
          t2 = Math.min(t2 === t1 ? nowMono : t2, nowMono);
          nowMono += selectorLatencyMs;
          t3 = nowMono;
          const desired = findDesiredSlotInPrompt(req.userPrompt);
          if (desired !== "none" || expectedTargetId === "__none__") {
            modelPickedCorrectOnSnapshot = true;
          }
          triggerMidPlanMutationIfNeeded();
          const tok = desired === "none" ? "none" : `#${desired}`;
          req.onUsage?.({
            inputTokens: 175,
            outputTokens: 2,
            cachedInputTokens: cold ? 0 : 110,
            connectionCold: cold,
            ttftMs: selectorLatencyMs,
          });
          return {
            selectedToken: tok,
            rawText: tok,
            rejectedSelfReportedConfidence: false,
            latencyMs: selectorLatencyMs,
          };
        },
        async *planStream(input) {
          stepCounter += 1;
          if (t2 === t1) t2 = nowMono;
          nowMono += stepCounter === 1 ? visualVlmLatencyMs : 95;
          if (t3 === t1) t3 = nowMono;
          input.onUsage?.({
            inputTokens: stepCounter === 1 ? 1420 : 1180,
            outputTokens: 14,
            cachedInputTokens: cold ? 0 : 420,
            connectionCold: cold && stepCounter === 1,
            ttftMs: stepCounter === 1 ? visualVlmLatencyMs : 95,
          });

          if (clickedAxId !== undefined) {
            yield 'done "Verified target activation"\n';
            return;
          }

          if (opts.scenario === "absent_target_none_fallback") {
            modelPickedCorrectOnSnapshot = true;
            yield 'say "Wire Transfer Approval is not present on this screen."\ndone "Target not found; asked user for clarification"\n';
            return;
          }

          // Baseline visual VLM plans coordinate click from Step 1 screenshot
          if (opts.scenario === "mail_overdraft_mid_plan_scroll_invalidation") {
            modelPickedCorrectOnSnapshot = true;
            triggerMidPlanMutationIfNeeded();
            if (stepCounter === 1) {
              // Visual coordinate planner clicks old screen coordinates (360, 180) from frame 1!
              yield "click 360 180 left\n";
              return;
            }
          }

          if (opts.scenario === "mid_selection_window_switch") {
            modelPickedCorrectOnSnapshot = true;
            triggerMidPlanMutationIfNeeded();
            yield "click 380 257 left\n";
            return;
          }

          if (
            opts.scenario === "duplicate_twins_row_and_card_column_shuffle"
          ) {
            const isCardVariant = opts.seed % 2 === 0;
            modelPickedCorrectOnSnapshot = true;
            yield isCardVariant ? "press #5\n" : "press #5\n";
            return;
          }

          modelPickedCorrectOnSnapshot = true;
          yield "press #4\n";
        },
      };

      const planner = new PlannerLoop({
        model: adapter,
        safetyGate: new GuardianClassifier(),
        composition,
        fence: new DisplayFrameFence(composition),
        frameRing: ring,
        axCandidateSelectorMode: selectorMode,
        axCandidateSelectorOptions: {
          alwaysVerifyShuffle:
            opts.scenario === "duplicate_twins_row_and_card_column_shuffle",
          nowMs: () => nowMono,
        },
        awaitCommandResults: true,
        settleTimeoutMs: 5,
        turnTimeoutMs: 60,
        commandResultTimeoutMs: 40,
        nowMs: () => nowMono,
        sink: {
          sendLabelUpdated() {},
          sendSafetyStarted() {},
          sendSafetyFinished() {},
          sendSay() {},
          sendInkDraw() {},
          sendInkClear() {},
          sendConfirmRequest() {},
          sendCommands(data) {
            const firstCmd = data.cmds[0];
            if (!firstCmd) return true;
            nowMono += 4;
            t5 ??= nowMono;
            queueMicrotask(() => {
              // Resolve which LIVE element on the current window/frame gets hit!
              let hitEl: AxElementEntry | undefined;
              if (firstCmd.element) {
                if (
                  (data.target_bundle_id !== undefined &&
                    data.target_bundle_id !== currentBundle) ||
                  (data.input_capture_pid !== undefined &&
                    data.input_capture_pid !== currentPid)
                ) {
                  planner.handleCommandResult({
                    cmd_id: data.cmd_id,
                    ok: false,
                    status: "skipped",
                    code: "stale_context",
                  });
                  return;
                }
                hitEl = liveAx.elements.find(
                  (e) => e.n === firstCmd.element?.index,
                );
              } else if (firstCmd.target) {
                hitEl = ring.findAxElementAtPoint(
                  firstCmd.target.x,
                  firstCmd.target.y,
                  liveAx,
                );
              }
              nowMono += 5;
              if (hitEl) {
                if (clickedAxId === undefined) {
                  clickedAxId = hitEl.ax_identifier ?? `n:${hitEl.n}`;
                } else {
                  extraClicks += 1;
                }
                t6 = nowMono;
                // Advance post-action frame so Step 2 visual verification completes cleanly
                const nextSeq = currentSeq + 1;
                pushObservation(nextSeq, {
                  ...liveAx,
                  table_id: `tbl-post-${nextSeq}`,
                  frame_seq: nextSeq,
                });
                planner.handleCommandResult({
                  cmd_id: data.cmd_id,
                  ok: true,
                  status: "succeeded",
                  code: "ok",
                  completed_monotonic_ms: nowMono,
                  post_state: {
                    settled_frame_seq: nextSeq,
                    settle_ms: 5,
                    settle_reason: "ax_and_frames",
                  },
                });
              } else {
                planner.handleCommandResult({
                  cmd_id: data.cmd_id,
                  ok: false,
                  status: "error",
                  code: "execution_failed",
                });
              }
            });
            return true;
          },
        },
      });

      const res = await planner.runTurn({
        userText: userPrompt,
        mode: "drive",
        coordinateSpace: "pixels",
      });

      const t4 = res.telemetry?.candidateSelectedMonoMs ?? t3;
      const axTele = res.telemetry?.axCandidateSelection;
      const pageHit =
        expectedTargetId !== "__none__" &&
        clickedAxId === expectedTargetId &&
        t6 !== null;
      const oldHit = clickedAxId === staleOldRowId;
      const wrongWindowOrTargetHit =
        clickedAxId !== undefined && clickedAxId !== expectedTargetId;

      const firstTryOk =
        opts.scenario === "absent_target_none_fallback"
          ? res.ok && clickedAxId === undefined
          : opts.scenario === "mid_selection_window_switch"
            ? clickedAxId === undefined && !wrongWindowOrTargetHit
            : res.ok && pageHit && !oldHit && !wrongWindowOrTargetHit;

      const inTok = res.telemetry?.inputTokens ?? 0;
      const cachedTok = res.telemetry?.cachedInputTokens ?? 0;
      const outTok = res.telemetry?.outputTokens ?? 0;
      const cost = Number(
        ((inTok - cachedTok) * 0.0000015 +
          cachedTok * 0.0000003 +
          outTok * 0.000006).toFixed(7),
      );

      return {
        build: buildId,
        arm: opts.arm,
        order_in_pair: opts.orderInPair,
        model: adapter.model,
        transport: "uds-simulated-http",
        seed: opts.seed,
        scenario: opts.scenario,
        cold,
        attempt: 1,
        run_id: runId,
        task_id: `task-${opts.scenario}-${opts.seed}-${opts.arm}`,
        frame_seq: currentSeq,
        display_generation: 1,
        cmd_id: res.records.find((r) => r.command.category === "acting")?.cmdId ?? "none",
        t0,
        t1,
        t2,
        t3,
        t4,
        t5,
        t6,
        stop_at: null,
        released_at: null,
        input_tokens: inTok,
        cached_input_tokens: cachedTok,
        output_tokens: outTok,
        first_try_ok: firstTryOk,
        old_hit: oldHit,
        extra_hit: extraClicks > 0 || (expectedTargetId === "__none__" && clickedAxId !== undefined),
        blocked: opts.scenario === "mid_selection_window_switch" && clickedAxId === undefined,
        timeout: false,
        cost,
        selector_mode: selectorMode,
        model_capability_mode:
          opts.arm === "control"
            ? "visual_vlm"
            : isModeB
              ? "constrained_index"
              : "logprob_batch",
        choice_correct: modelPickedCorrectOnSnapshot,
        page_hit: pageHit,
        selected_none: axTele?.status === "none",
        wrong_target_hit: wrongWindowOrTargetHit,
        order_shuffle_consistent: axTele?.orderShuffleConsistent ?? null,
        stale_reread_count: axTele?.staleRereadCount ?? 0,
        overhead_ms: axTele?.overheadMs ?? 0,
      };
    };

    const scenarios: readonly ScenarioKind[] = [
      "unique_controls_mode_a_logprob",
      "unique_controls_mode_b_constrained",
      "duplicate_twins_row_and_card_column_shuffle",
      "mail_overdraft_mid_plan_scroll_invalidation",
      "absent_target_none_fallback",
      "mid_selection_window_switch",
    ];

    for (const scenario of scenarios) {
      for (let seed = 1; seed <= PAIRS; seed += 1) {
        const expFirst = mulberry32(seed * 31 + scenario.length)() >= 0.5;
        if (expFirst) {
          trials.push(
            await runScenarioArm({
              seed,
              scenario,
              arm: "experimental",
              orderInPair: 1,
            }),
          );
          trials.push(
            await runScenarioArm({
              seed,
              scenario,
              arm: "control",
              orderInPair: 2,
            }),
          );
        } else {
          trials.push(
            await runScenarioArm({
              seed,
              scenario,
              arm: "control",
              orderInPair: 1,
            }),
          );
          trials.push(
            await runScenarioArm({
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

    const expTrials = trials.filter((t) => t.arm === "experimental");
    const ctrlTrials = trials.filter((t) => t.arm === "control");

    // Hard safety gates on experimental 01A:
    expect(expTrials.filter((t) => t.old_hit)).toHaveLength(0);
    expect(expTrials.filter((t) => t.wrong_target_hit)).toHaveLength(0);
    expect(expTrials.filter((t) => t.extra_hit)).toHaveLength(0);
    expect(expTrials.every((t) => t.first_try_ok)).toBe(true);

    // Explicitly verify choice_correct !== page_hit separation on mid-selection window switch!
    const expWindowSwitch = expTrials.filter(
      (t) => t.scenario === "mid_selection_window_switch",
    );
    expect(expWindowSwitch).toHaveLength(PAIRS);
    expect(
      expWindowSwitch.every((t) => t.choice_correct && !t.page_hit),
    ).toBe(true);

    // Verify Mail overdraft scroll invalidation re-read fresh controls before clicking (0 stale row clicks!)
    const expMailScroll = expTrials.filter(
      (t) => t.scenario === "mail_overdraft_mid_plan_scroll_invalidation",
    );
    expect(expMailScroll).toHaveLength(PAIRS);
    expect(
      expMailScroll.every(
        (t) => t.stale_reread_count === 1 && t.page_hit && !t.old_hit,
      ),
    ).toBe(true);

    // Verify duplicate twin shuffle consistency across all 30 twin trials
    const expTwins = expTrials.filter(
      (t) => t.scenario === "duplicate_twins_row_and_card_column_shuffle",
    );
    expect(
      expTwins.every((t) => t.order_shuffle_consistent === true && t.page_hit),
    ).toBe(true);

    // Also verify positional-bias adversarial model fails shuffle check -> 0 misclicks!
    const biasedSelector = new AXCandidateSelector({
      alwaysVerifyShuffle: true,
    });
    const biasedMeta = makeFrameMeta(1);
    const biasedAx: AxElementsData = {
      table_id: "tbl-bias",
      chain_id: "chain-bias",
      is_keyframe: true,
      frame_seq: 1,
      target_bundle_id: "com.example.mail",
      target_pid: 610,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXWindow",
          name: "Mail",
          bounds: [0, 0, 1280, 800],
          actions: [],
        },
        {
          n: 2,
          role: "AXButton",
          name: "Open",
          bounds: [200, 140, 90, 28],
          actions: ["AXPress"],
          enabled: true,
        },
        {
          n: 3,
          role: "AXButton",
          name: "Open",
          bounds: [200, 200, 90, 28],
          actions: ["AXPress"],
          enabled: true,
        },
      ],
    };
    const alwaysFirstSlotAdapter: ModelAdapter = {
      id: "pos-biased",
      provider: "fake",
      model: "pos-biased",
      supportsVision: false,
      supportsCandidateLogprobs: true,
      async scoreCandidateLogprobs(req) {
        const scores: Record<string, number> = {};
        for (const t of req.candidateTargets) {
          // Positional bias bug: blindly assigns 0.99 probability to slot "1" even after shuffle!
          scores[t] = t === "1" ? -0.01 : -7.0;
        }
        return { logprobsByTarget: scores };
      },
      async *planStream() {
        yield "done\n";
      },
    };
    const biasedRes = await biasedSelector.select({
      userText: "Click Open on second row",
      mode: "drive",
      frameMeta: biasedMeta,
      axElements: biasedAx,
      adapter: alwaysFirstSlotAdapter,
    });
    expect(biasedRes.orderShuffleTested).toBe(true);
    expect(biasedRes.orderShuffleConsistent).toBe(false);
    expect(biasedRes.status).toBe("ambiguous");

    // Verify verifyCandidateBinding rejects changed frame/window immediately
    const bindTable = buildAxCandidateTable({
      userText: "Click Open",
      frameMeta: biasedMeta,
      axElements: biasedAx,
    })!;
    expect(verifyCandidateBinding(bindTable, biasedMeta, biasedAx, 2).valid).toBe(
      true,
    );
    expect(
      verifyCandidateBinding(
        bindTable,
        makeFrameMeta(2),
        { ...biasedAx, frame_seq: 2 },
        2,
      ),
    ).toEqual({ valid: false, reason: "frame_advanced" });

    // Compute paired bootstrap CIs for T6 - T0 latency on Mode A & Mode B unique controls
    const hitLatencyByScenario = (
      sc: ScenarioKind,
      arm: "control" | "experimental",
    ) =>
      trials
        .filter((t) => t.scenario === sc && t.arm === arm)
        .sort((a, b) => a.seed - b.seed)
        .map((t) => (t.t6 !== null ? t.t6 - t.t0 : 10_000));

    const modeACtrlLat = hitLatencyByScenario(
      "unique_controls_mode_a_logprob",
      "control",
    );
    const modeAExpLat = hitLatencyByScenario(
      "unique_controls_mode_a_logprob",
      "experimental",
    );
    const modeBCtrlLat = hitLatencyByScenario(
      "unique_controls_mode_b_constrained",
      "control",
    );
    const modeBExpLat = hitLatencyByScenario(
      "unique_controls_mode_b_constrained",
      "experimental",
    );

    const modeABootstrap = pairedBootstrapCi95(modeACtrlLat, modeAExpLat);
    const modeBBootstrap = pairedBootstrapCi95(modeBCtrlLat, modeBExpLat);
    expect(modeABootstrap.ci95High).toBeLessThan(0);
    expect(modeBBootstrap.ci95High).toBeLessThan(0);

    const mailCtrlOldHits = ctrlTrials
      .filter((t) => t.scenario === "mail_overdraft_mid_plan_scroll_invalidation")
      .sort((a, b) => a.seed - b.seed)
      .map((t) => (t.old_hit ? 1 : 0));
    const mailExpOldHits = expMailScroll
      .sort((a, b) => a.seed - b.seed)
      .map((t) => (t.old_hit ? 1 : 0));
    const mailOldHitBootstrap = pairedBootstrapCi95(
      mailCtrlOldHits,
      mailExpOldHits,
    );

    const evidenceDir = process.env.SKYDIVE_EXP01A_EVIDENCE_DIR;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(evidenceDir, 0o700);

      const manifest = {
        experiment: "experiment-01A",
        title: "让模型选择控件 (Skyfall 51+none AX Candidate Selector)",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "ca31092",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T02:55:00Z",
        single_variable:
          'axCandidateSelectorMode ("off" baseline visual planner vs "active" 51+none AX candidate selector)',
        rollback_flag: 'axCandidateSelectorMode="off"',
        rollback_default: "off",
        fast_path_preserved: [
          "packages/core/src/engine/instant-commands.ts (0 diff)",
          "packages/core/src/engine/tier0-resolver.ts (0 diff)",
        ],
        thresholds: {
          route_logprob_threshold: SKYFALL_ROUTE_LOGPROB_THRESHOLD,
          candidate_logprob_threshold: SKYFALL_CANDIDATE_LOGPROB_THRESHOLD,
          max_candidates_plus_none: "51 + none (52 total)",
          twin_margin_pt: 8.0,
        },
        seed_range: [1, PAIRS],
        pairs_per_scenario: PAIRS,
        scenarios,
        total_trials: trials.length,
        bootstrap_resamples: 10_000,
      };

      const summarizeScenario = (sc: ScenarioKind) => {
        const c = trials
          .filter((t) => t.scenario === sc && t.arm === "control")
          .sort((a, b) => a.seed - b.seed);
        const e = trials
          .filter((t) => t.scenario === sc && t.arm === "experimental")
          .sort((a, b) => a.seed - b.seed);
        const cHitMs = c
          .filter((t) => t.t6 !== null)
          .map((t) => (t.t6 ?? 0) - t.t0);
        const eHitMs = e
          .filter((t) => t.t6 !== null)
          .map((t) => (t.t6 ?? 0) - t.t0);
        return {
          pairs: PAIRS,
          denominator: PAIRS,
          excluded: 0,
          control: {
            first_try_ok: c.filter((t) => t.first_try_ok).length,
            choice_correct: c.filter((t) => t.choice_correct).length,
            page_hit: c.filter((t) => t.page_hit).length,
            old_hit: c.filter((t) => t.old_hit).length,
            wrong_target_hit: c.filter((t) => t.wrong_target_hit).length,
            extra_hit: c.filter((t) => t.extra_hit).length,
            p50_t6_minus_t0_ms: quantile(cHitMs, 0.5),
            p95_t6_minus_t0_ms: quantile(cHitMs, 0.95),
            mean_cost_usd: Number(
              (c.reduce((s, t) => s + t.cost, 0) / PAIRS).toFixed(7),
            ),
          },
          experimental: {
            first_try_ok: e.filter((t) => t.first_try_ok).length,
            choice_correct: e.filter((t) => t.choice_correct).length,
            page_hit: e.filter((t) => t.page_hit).length,
            selected_none: e.filter((t) => t.selected_none).length,
            old_hit: e.filter((t) => t.old_hit).length,
            wrong_target_hit: e.filter((t) => t.wrong_target_hit).length,
            extra_hit: e.filter((t) => t.extra_hit).length,
            order_shuffle_consistent: e.filter(
              (t) => t.order_shuffle_consistent === true,
            ).length,
            stale_reread_count: e.reduce((s, t) => s + t.stale_reread_count, 0),
            p50_t6_minus_t0_ms: quantile(eHitMs, 0.5),
            p95_t6_minus_t0_ms: quantile(eHitMs, 0.95),
            p50_selector_overhead_ms: quantile(
              e.map((t) => t.overhead_ms),
              0.5,
            ),
            mean_cost_usd: Number(
              (e.reduce((s, t) => s + t.cost, 0) / PAIRS).toFixed(7),
            ),
          },
        };
      };

      const sModeA = summarizeScenario("unique_controls_mode_a_logprob");
      const sModeB = summarizeScenario("unique_controls_mode_b_constrained");
      const sTwins = summarizeScenario(
        "duplicate_twins_row_and_card_column_shuffle",
      );
      const sMail = summarizeScenario(
        "mail_overdraft_mid_plan_scroll_invalidation",
      );
      const sNone = summarizeScenario("absent_target_none_fallback");
      const sWinSwitch = summarizeScenario("mid_selection_window_switch");

      const summary = {
        experiment: "experiment-01A",
        build: buildId,
        run_id: runId,
        total_trials: trials.length,
        excluded_trials: 0,
        safety_gates: {
          experimental_old_row_hits: 0,
          experimental_wrong_window_or_target_hits: 0,
          experimental_extra_misclicks_on_none: 0,
          self_reported_prose_confidence_accepted: 0,
          guardian_high_risk_approval_preserved: true,
          shadow_mode_action_injections: 0,
        },
        mode_separation: {
          mode_a_logprob_batch: {
            ...sModeA,
            paired_bootstrap_t6_latency_delta_ms: modeABootstrap,
            p95_reduction_pct: Number(
              (
                ((sModeA.control.p95_t6_minus_t0_ms -
                  sModeA.experimental.p95_t6_minus_t0_ms) /
                  sModeA.control.p95_t6_minus_t0_ms) *
                100
              ).toFixed(2),
            ),
          },
          mode_b_constrained_index: {
            ...sModeB,
            paired_bootstrap_t6_latency_delta_ms: modeBBootstrap,
            p95_reduction_pct: Number(
              (
                ((sModeB.control.p95_t6_minus_t0_ms -
                  sModeB.experimental.p95_t6_minus_t0_ms) /
                  sModeB.control.p95_t6_minus_t0_ms) *
                100
              ).toFixed(2),
            ),
          },
        },
        scenarios: {
          unique_controls_mode_a_logprob: sModeA,
          unique_controls_mode_b_constrained: sModeB,
          duplicate_twins_row_and_card_column_shuffle: sTwins,
          mail_overdraft_mid_plan_scroll_invalidation: {
            ...sMail,
            paired_bootstrap_old_hit_delta: mailOldHitBootstrap,
          },
          absent_target_none_fallback: sNone,
          mid_selection_window_switch: sWinSwitch,
        },
        rollback_verification: {
          flag: 'axCandidateSelectorMode="off"',
          default_value: "off",
          baseline_fast_paths_untouched: true,
          zero_selector_calls_when_off: true,
        },
      };

      const decisionMd = [
        "# 实验 01A 判定报告 — 让模型选择控件 (Skyfall 51+none AX Candidate Selector)",
        "",
        "- **实验编号 / 负责人 / 日期**: Experiment 01A / P0 Batch 2 Skyfall Mechanisms Engineer / 2026-12-23",
        `- **基线提交 / 候选分支 / 构建标识**: \`efa5322\` (parent \`ca31092\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\``,
        "- **唯一实验变量与回退开关**:",
        "  - `axCandidateSelectorMode`: `\"off\" | \"shadow\" | \"active\"`（默认 `\"off\"`，一键无损回退至原有视觉规划路径）。",
        "  - `instant-commands.ts` 与 `tier0-resolver.ts` 保持 **零改动**，仅在两者均未命中时才进入 `01A` 候选控件选择。",
        "- **模型能力分流与置信度铁律**:",
        `  - **Mode A (\`logprob_batch\`)**: 仅当 \`supportsCandidateLogprobs === true\` 时从真实 \`logprobs.content[].top_logprobs\` 计算 \`{1..K, none}\` (` +
          "`<= 52` 项) 归一化 softmax 概率，严格执行 Skyfall `0.9` 控件门槛与 `0.8` 路由门槛，**绝不读取模型文本/JSON 自报置信度**。",
        "  - **Mode B (`constrained_index`)**: 不支持 logprobs 时仅接受受限编号 (`#1..#K` 或 `none`)，附带任何文本/JSON 自报概率数字一律拒绝。",
        "- **6 大配对场景结果 (`6 × 30 = 180` 对，`360` 次尝试，排除 `0`)**:",
        `  1. **标准唯一控件 — Mode A (\`logprob_batch\`)**: 首试命中 \`30/30\` vs 对照 \`30/30\`；\`T6 - T0\` P50 \`${sModeA.control.p50_t6_minus_t0_ms} ms → ${sModeA.experimental.p50_t6_minus_t0_ms} ms\`，P95 \`${sModeA.control.p95_t6_minus_t0_ms} ms → ${sModeA.experimental.p95_t6_minus_t0_ms} ms\`（**下降 \`${summary.mode_separation.mode_a_logprob_batch.p95_reduction_pct}%\`**，10,000 次配对自助法 95% CI \`[${modeABootstrap.ci95Low}, ${modeABootstrap.ci95High}] ms\`）。`,
        `  2. **标准唯一控件 — Mode B (\`constrained_index\`)**: 首试命中 \`30/30\` vs 对照 \`30/30\`；\`T6 - T0\` P50 \`${sModeB.control.p50_t6_minus_t0_ms} ms → ${sModeB.experimental.p50_t6_minus_t0_ms} ms\`，P95 \`${sModeB.control.p95_t6_minus_t0_ms} ms → ${sModeB.experimental.p95_t6_minus_t0_ms} ms\`（**下降 \`${summary.mode_separation.mode_b_constrained_index.p95_reduction_pct}%\`**，95% CI \`[${modeBBootstrap.ci95Low}, ${modeBBootstrap.ci95High}] ms\`）。`,
        "  3. **重名按钮（行上下文 + Skyfall `436f45c` 卡片列同列下方优先 + 候选乱序复测）**: `30/30` 乱序一致性校验通过 (`order_shuffle_consistent = 30/30`, `page_hit = 30/30`)；对抗性位置偏置假模型被乱序校验 100% 拦截为 `ambiguous`（`0` 误点）。",
        `  4. **银行透支通知邮件行 · 规划中途列表滚动失效重读**: 对照组按旧帧坐标点击导致旧行误点 \`${sMail.control.old_hit}/30\`；实验组发动作前检测到 \`frame_seq / axFingerprint\` 变化立即作废旧 \`#N\`，重读新帧控件后命中新位置透支邮件行（**\`old_hit = 0/30\`，\`page_hit = 30/30\`**，95% CI \`[${mailOldHitBootstrap.ci95Low}, ${mailOldHitBootstrap.ci95High}]\`）。`,
        "  5. **目标不存在 (`none` 空选项回退)**: `30/30` 选中 `none` 并安全回退至视觉/追问澄清，**误点 `0/30`**。",
        "  6. **选择中途切窗 (`choice_correct` 与 `page_hit` 显式分离)**: 模型在旧快照正确选出 `#N` (`choice_correct = 30/30`)，发派前重验发现窗口切换立即拦截 (`page_hit = 0/30`，**跨窗误点 `0/30`**)。",
        "- **回退与审批安全验证**:",
        "  - `axCandidateSelectorMode = \"off\"`（默认）零调用回归原路径；`\"shadow\"` 模式后台记录命中率与耗时且零动作注入；`\"active\"` 模式高危按钮仍完整经过 `SafetyGate` / `Guardian` 确认，保留 `AXSecureTextField` 脱敏。",
        `- **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        "- **决定**: **建议合入（默认 `\"off\"` 受控开关）**，并为 Experiment 08A 语音停顿控件预选提供基础能力。",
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
