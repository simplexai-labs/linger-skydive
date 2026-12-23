import { describe, expect, it } from "vitest";
import {
  DisplayFrameFence,
  FrameRing,
  GuardianClassifier,
  MultiDisplayComposition,
  PlannerLoop,
  formatActionProgressLabel,
  LineParser,
  type AxElementsData,
  type ComputerCommandsData,
  type ComputerInspectRequestData,
  type InkDrawData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
  type PlannerTurnInput,
} from "../packages/core/src/index.js";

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
      {
        display_id: 2,
        rect: [1440, 0, 1920, 1080],
        width: 1920,
        height: 1080,
        scale: 1,
        is_active: false,
        is_primary: false,
      },
    ],
    frontmost_bundle_id: "com.apple.calculator",
    frontmost_app: "Calculator",
    capture_bundle_id: "com.apple.calculator",
    capture_pid: 5150,
    cursor: { x: 300, y: 300 },
    capture_monotonic_ms: 10_000 + seq * 50,
    tile_budget_tier: "standard",
    ...overrides,
  };
}

function makeCalculatorAx(
  frameSeq: number,
  displayVal = "0",
  overrides: Partial<AxElementsData> = {},
): AxElementsData {
  return {
    table_id: `calc-ax-${frameSeq}`,
    chain_id: "chain-portc",
    is_keyframe: true,
    frame_seq: frameSeq,
    target_bundle_id: "com.apple.calculator",
    target_pid: 5150,
    truncated: false,
    elements: [
      {
        n: 1,
        role: "AXWindow",
        name: "Calculator",
        bounds: [100, 100, 320, 460],
        enabled: true,
        actions: [],
      },
      {
        n: 2,
        role: "AXStaticText",
        name: "Display",
        value: displayVal,
        bounds: [120, 130, 280, 48],
        enabled: true,
        actions: [],
      },
      {
        n: 3,
        role: "AXButton",
        name: "Equals",
        bounds: [320, 460, 64, 48],
        enabled: true,
        actions: ["AXPress"],
      },
      {
        n: 4,
        role: "AXButton",
        name: "Delete Forever",
        bounds: [200, 500, 120, 36],
        enabled: true,
        actions: ["AXPress"],
      },
    ],
    ...overrides,
  };
}

function pushObs(
  composition: MultiDisplayComposition,
  frameRing: FrameRing,
  seq: number,
  nowMs: () => number,
  displayVal = "0",
  metaOverrides: Partial<MediaFrameMetaData> = {},
  axOverrides: Partial<AxElementsData> = {},
) {
  const ts = nowMs();
  const meta = makeFrameMeta(seq, {
    capture_monotonic_ms: ts,
    ...metaOverrides,
  });
  const jpeg = new Uint8Array(64);
  jpeg[0] = 0xff;
  jpeg[1] = 0xd8;
  jpeg.fill(seq & 0xff, 2, 62);
  jpeg[62] = 0xff;
  jpeg[63] = 0xd9;
  composition.updateFromMeta(meta);
  frameRing.pushMeta(meta, ts);
  frameRing.pushJpeg(seq, ts, jpeg, meta.frame_gen);
  frameRing.setAxElements(makeCalculatorAx(seq, displayVal, axOverrides));
}

describe("Port C (d7b7212a @ 1da6f8a + dirty) — HUD Progress Labels, Single-Prompt & Speech Retention Contracts, Multi-Display Annotations, and Interruption Release Fence", () => {
  it("formats human-readable action captions for WorkingPill and masks secure fields", () => {
    const parser = new LineParser({ coordinateSpace: "pixels" });
    const ax: AxElementsData = {
      ...makeCalculatorAx(1),
      elements: [
        ...makeCalculatorAx(1).elements,
        {
          n: 5,
          role: "AXSecureTextField",
          name: "API Secret",
          bounds: [100, 200, 200, 30],
          enabled: true,
          actions: [],
        },
      ],
    };

    const cases: ReadonlyArray<[string, string]> = [
      ['open "Calculator"', "Opening Calculator"],
      ["click #3", 'Clicking "Equals"'],
      ["click 320 460 left", "Clicking"],
      ["press #3", 'Pressing "Equals"'],
      ["press cmd+shift+p", "Pressing cmd+shift+p"],
      ['type "98*98"', 'Typing "98*98"'],
      ['type #5 "sk-super-secret-key"', "Typing"],
      ["double #3", 'Double-clicking "Equals"'],
      ["focus #3", 'Focusing "Equals"'],
      ["drag 100 100 300 300", "Dragging"],
      ["scroll 300 300 0 -120", "Scrolling"],
      ["move 250 250", "Moving pointer"],
      ["inspect 100 100 200 200", "Inspecting screen"],
      ["wait 200", "Waiting"],
    ];

    for (const [raw, expected] of cases) {
      const parsed = parser.parseLine(raw);
      expect(parsed.ok, raw).toBe(true);
      if (parsed.ok) {
        expect(formatActionProgressLabel(parsed.command, ax)).toBe(expected);
      }
    }
  });

  it("separates pure-action silent Done (0 spoken/reply summaries) from 98 x 98 = 9604 spoken replies across consecutive user questions", async () => {
    let clock = 20_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(8);
    const labels: Array<{ state: string; label: string }> = [];
    const spokenReplies: Array<{ text: string; speak: boolean }> = [];
    let seq = 1;

    let turnCall = 0;
    const model: ModelAdapter = {
      id: "portc-calc",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream(_input: PlannerTurnInput) {
        turnCall += 1;
        if (turnCall === 1) {
          // Turn 1 (pure UI action): click Equals -> bare done
          yield "press #3\n";
          return;
        }
        if (turnCall === 2) {
          yield "done\n";
          return;
        }
        // Turn 2 (consecutive user question asking 98 * 98): spoken/visible reply 9604
        yield 'done "98 × 98 = 9604"\n';
      },
    };

    const loopHolder: { current?: PlannerLoop } = {};
    const sink: PlannerDispatchSink = {
      sendCommands(data) {
        if (data.cmds.length > 0) {
          const acting = data.cmds.some((c) => c.verb !== "release");
          queueMicrotask(() => {
            loopHolder.current?.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: nowMs(),
            });
            if (acting) {
              setImmediate(() => {
                seq += 1;
                pushObs(composition, frameRing, seq, nowMs, "9604", {
                  verification_cmd_id: data.cmd_id,
                  screen_unchanged_after_action: false,
                });
              });
            }
          });
        }
        return true;
      },
      sendLabelUpdated(state, label) {
        labels.push({ state, label });
      },
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendConfirmRequest() {},
      sendSay(text, speak) {
        spokenReplies.push({ text, speak });
      },
      sendInkDraw() {},
      sendInkClear() {},
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      sink,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      nowMs,
    });
    loopHolder.current = loop;
    pushObs(composition, frameRing, seq, nowMs, "98*98");

    // Question 1: pure action with long >26-char user prompt
    const q1 =
      "Please press the Equals button on the Calculator window right now";
    const res1 = await loop.runTurn({
      turnId: "portc-q1",
      userText: q1,
      fromSpeech: true,
      mode: "drive",
      coordinateSpace: "pixels",
      requiresVision: true,
    });
    expect(res1.ok).toBe(true);
    expect(res1.doneSummary).toBe("Done");
    // Pure action emits 0 spoken/reply messages and never echoes user question into HUD labels!
    expect(spokenReplies).toEqual([]);
    expect(labels.some((l) => l.label.includes(q1))).toBe(false);
    expect(
      labels.some(
        (l) => l.state === "working" && l.label === 'Pressing "Equals"',
      ),
    ).toBe(true);
    expect(labels.at(-1)).toEqual({ state: "done", label: "Done" });

    // Question 2: consecutive follow-up asking for 98 x 98 spoken answer
    const q2 =
      "What is ninety-eight times ninety-eight on the Calculator display?";
    const res2 = await loop.runTurn({
      turnId: "portc-q2",
      userText: q2,
      fromSpeech: true,
      mode: "drive",
      coordinateSpace: "pixels",
      requiresVision: true,
    });
    expect(res2.ok).toBe(true);
    expect(res2.doneSummary).toBe("98 × 98 = 9604");
    expect(spokenReplies).toEqual([{ text: "98 × 98 = 9604", speak: true }]);
    expect(labels.some((l) => l.label.includes(q2))).toBe(false);
  });

  it("preserves multi-display 8s/300s annotation TTLs (no 3.5s single-panel regression) and clears cleanly", async () => {
    let clock = 30_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(8);
    const inkDraws: InkDrawData[] = [];
    let inkClears = 0;

    let step = 0;
    const model: ModelAdapter = {
      id: "portc-ink",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream() {
        step += 1;
        if (step === 1) {
          yield 'circle 320 460 40 cyan "Equals"\n';
          yield 'line 200 200 320 460 "Target" teal\n';
          yield "done\n";
          return;
        }
        yield "clearAnnotations\ndone\n";
      },
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      nowMs,
      sink: {
        sendCommands: () => true,
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw(d) {
          inkDraws.push(d);
        },
        sendInkClear() {
          inkClears += 1;
        },
      },
    });

    pushObs(composition, frameRing, 1, nowMs, "9604");

    const drawTurn = await loop.runTurn({
      turnId: "portc-annotate",
      userText: "Highlight and point to the Equals button",
      mode: "guide",
      coordinateSpace: "pixels",
      requiresVision: true,
    });
    expect(drawTurn.ok).toBe(true);
    expect(inkDraws).toHaveLength(2);
    // Keep efa5322 300s circle TTL and 8s line/arrow TTL (never Port C's 3.5s regression!)
    expect(inkDraws[0]).toMatchObject({
      shape: "circle",
      color: "#00ffff",
      text: "Equals",
      ttl_ms: 300_000,
      clip: [0, 0, 1440, 900],
    });
    expect(inkDraws[1]).toMatchObject({
      shape: "line",
      color: "#008080",
      text: "Target",
      ttl_ms: 8_000,
      clip: [0, 0, 1440, 900],
    });

    pushObs(composition, frameRing, 2, nowMs, "9604");
    const clearTurn = await loop.runTurn({
      turnId: "portc-clear",
      userText: "Clear the annotations",
      mode: "guide",
      coordinateSpace: "pixels",
      requiresVision: true,
    });
    expect(clearTurn.ok).toBe(true);
    expect(inkClears).toBe(1);
  });

  it("enforces fence-first interruption order, releases held inputs with post-stop input = 0, and forces fresh frame + AX re-observation on resume", async () => {
    let clock = 40_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(8);

    const wireEvents: string[] = [];
    const postStopNonReleaseCommands: string[] = [];
    const inspectRequests: ComputerInspectRequestData[] = [];
    const observedSeqsByTurn: number[] = [];
    let stopped = false;

    const loopHolder: { current?: PlannerLoop } = {};
    let turnIndex = 0;
    const model: ModelAdapter = {
      id: "portc-interrupt",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream(input: PlannerTurnInput) {
        turnIndex += 1;
        observedSeqsByTurn.push(input.frameMeta?.seq ?? -1);
        if (turnIndex === 1) {
          // Hold plain navigation key `a`, then trigger high-risk "Delete Forever" confirm (#4), plus a queued click:
          yield "hold a\nclick #4\nclick 320 460 left\n";
          return;
        }
        yield 'done "Resumed cleanly on fresh post-cancel observation"\n';
      },
    };

    const sink: PlannerDispatchSink = {
      sendTurnCancel(reason) {
        stopped = true;
        wireEvents.push(`turn.cancel:${reason}`);
      },
      sendCommands(data: ComputerCommandsData) {
        for (const cmd of data.cmds) {
          wireEvents.push(`cmd:${cmd.line}`);
          if (stopped && cmd.verb !== "release") {
            postStopNonReleaseCommands.push(cmd.line);
          }
        }
        if (data.cmds.length > 0) {
          queueMicrotask(() => {
            loopHolder.current?.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: nowMs(),
            });
          });
        }
        return true;
      },
      sendConfirmRequest(confirmId) {
        wireEvents.push(`confirm.request:${confirmId}`);
        // User hits ordinary Stop/Cancel while held modifier (`shift`) + confirm + queued command are active!
        queueMicrotask(() => {
          loopHolder.current?.cancelActiveTurn("user_stop");
        });
      },
      sendInspectRequest(req) {
        inspectRequests.push(req);
        wireEvents.push(`inspect.request:${req.request_id}`);
        // Companion responds asynchronously with fresh post-cancel frame seq=2 & fresh AX table!
        setImmediate(() => {
          pushObs(composition, frameRing, 2, nowMs, "9604");
        });
        return true;
      },
      sendLabelUpdated() {},
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendSay() {},
      sendInkDraw() {},
      sendInkClear() {},
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      sink,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      getCompanionCapabilities: () =>
        new Set(["safety_guardian_v1", "guardian_patch_v1"]),
      enforceStrictInterruptionReleaseFence: true,
      requirePostInterruptFreshFrame: true,
      nowMs,
    });
    loopHolder.current = loop;

    // Initial pre-cancel observation is seq = 1
    pushObs(composition, frameRing, 1, nowMs, "0");

    const cancelled = await loop.runTurn({
      turnId: "portc-turn-1",
      userText: "Hold shift and click Delete Forever",
      mode: "drive",
      coordinateSpace: "pixels",
      requiresVision: true,
    });

    expect(cancelled.ok).toBe(false);
    expect(cancelled.cancelledReason).toBe("user_stop");
    // Post-stop non-release input MUST be strictly 0!
    expect(postStopNonReleaseCommands).toEqual([]);
    // Wire order: `hold shift` -> `confirm.request` -> `turn.cancel:user_stop` -> `cmd:release all`
    const cancelIdx = wireEvents.indexOf("turn.cancel:user_stop");
    const releaseIdx = wireEvents.indexOf("cmd:release all");
    expect(cancelIdx).toBeGreaterThan(-1);
    expect(releaseIdx).toBeGreaterThan(cancelIdx);

    // Deterministic interruption timeline order:
    const timelineAfterCancel = loop
      .getInterruptionTimeline()
      .map((e) => e.event);
    expect(timelineAfterCancel).toEqual([
      "fence_closed",
      "queue_invalidated",
      "release_dispatched",
      "confirm_cancelled",
      "model_aborted",
    ]);

    // Resume with a new turn BEFORE any new frame was pushed: PlannerLoop MUST NOT plan on stale seq=1,
    // must request fresh post-interrupt observation (`inspect.request`), and plan on fresh seq=2!
    stopped = false;
    const resumed = await loop.runTurn({
      turnId: "portc-turn-2",
      userText: "Read the calculator total",
      mode: "drive",
      coordinateSpace: "pixels",
      requiresVision: true,
    });

    expect(resumed.ok).toBe(true);
    expect(resumed.doneSummary).toBe(
      "Resumed cleanly on fresh post-cancel observation",
    );
    expect(inspectRequests.length).toBeGreaterThanOrEqual(1);
    expect(observedSeqsByTurn).toEqual([1, 2]);
    expect(
      loop.getInterruptionTimeline().some((e) => e.event === "fresh_reobserved"),
    ).toBe(true);
  });

  it("supports independent rollback of overlay (formatActionLabels=false) and interruption (enforceStrictInterruptionReleaseFence=false) switches while preserving mainline stop & takeover", async () => {
    let clock = 50_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(8);
    const workingLabels: string[] = [];
    const wireCommands: string[] = [];

    const loopHolder: { current?: PlannerLoop } = {};
    let step = 0;
    const model: ModelAdapter = {
      id: "portc-rollback",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream() {
        step += 1;
        if (step === 1) {
          yield "hold a\npress #3\n";
          return;
        }
        yield "done\n";
      },
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      getCompanionCapabilities: () =>
        new Set(["safety_guardian_v1", "guardian_patch_v1"]),
      // Roll back both Port C switches independently:
      formatActionLabels: false,
      enforceStrictInterruptionReleaseFence: false,
      nowMs,
      sink: {
        sendCommands(data) {
          for (const cmd of data.cmds) {
            wireCommands.push(cmd.line);
          }
          if (data.cmds.some((c) => c.verb === "hold")) {
            queueMicrotask(() => {
              loopHolder.current?.handleCommandResult({
                cmd_id: data.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
                completed_monotonic_ms: nowMs(),
              });
              // Mainline stop MUST still cancel and release held inputs even under rollback!
              loopHolder.current?.cancelActiveTurn("user_stop");
            });
          } else if (data.cmds.length > 0) {
            queueMicrotask(() => {
              loopHolder.current?.handleCommandResult({
                cmd_id: data.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
                completed_monotonic_ms: nowMs(),
              });
            });
          }
          return true;
        },
        sendLabelUpdated(state, label) {
          if (state === "working") workingLabels.push(label);
        },
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    loopHolder.current = loop;
    pushObs(composition, frameRing, 1, nowMs, "0");

    const res = await loop.runTurn({
      turnId: "portc-rb-1",
      userText: "Hold shift and press Equals",
      mode: "drive",
      coordinateSpace: "pixels",
      requiresVision: true,
    });

    expect(res.ok).toBe(false);
    expect(res.cancelledReason).toBe("user_stop");
    // Raw baseline verb label (`"hold"`) used instead of formatted action label
    expect(workingLabels).toContain("hold");
    // Mainline stop STILL prevented `press #3` and STILL dispatched `release all`!
    expect(wireCommands).toEqual(["hold a", "release all"]);
  });
});
