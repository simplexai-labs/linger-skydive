import { describe, expect, it } from "vitest";
import {
  DEFAULT_VISUAL_PRIMITIVE_PROFILE,
  type ComputerCommandsData,
  type ComputerCommandResultsData,
  type MediaFrameMetaData,
} from "../protocol/index.js";
import {
  CompanionExecutor,
  type CompanionExecutorTransport,
} from "./companion-executor.js";
import { LIVE_HELD_INPUT_VERBS, parseLiveCommand } from "./grammar.js";
import {
  buildLiveSystemPrompt,
  MODE_SLOW,
  REFLEX_OUTPUT_CONTRACT,
  VISUAL_TARGET_RULE,
} from "./prompts.js";
import type { LiveFrame } from "./types.js";

function makeFrame(seq: number): LiveFrame {
  return {
    seq,
    ts: 10_000 + seq * 50,
    jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    width: 1280,
    height: 720,
    companionSeq: seq,
    frameGen: 1,
    activeDisplayId: 1,
    activeDisplayRect: [0, 0, 1440, 810],
    captureMonotonicMs: 1_000 + seq * 50,
  };
}

function makeMeta(seq: number): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 720,
    scale: 2,
    active_display_rect: [0, 0, 1440, 810],
    displays: [{ display_id: 1, rect: [0, 0, 1440, 810], scale: 2 }],
    cursor: { x: 100, y: 100 },
    capture_pid: 42,
    capture_bundle_id: "com.example.game",
    frontmost_bundle_id: "com.example.game",
    capture_monotonic_ms: 1_000 + seq * 50,
  };
}

describe("P2 visual primitive grammar", () => {
  it("parses hold_until and trigger_once with point/bbox anchors, conditions, and bounded timeout", () => {
    expect(LIVE_HELD_INPUT_VERBS.has("hold_until")).toBe(true);
    expect(LIVE_HELD_INPUT_VERBS.has("trigger_once")).toBe(false);

    const hold = parseLiveCommand(
      "hold_until right target=200,500 bbox=180,480,40,40 cross_x=650 dir=inc timeout=3500",
    );
    expect(hold).toBeDefined();
    expect(hold?.verb).toBe("hold_until");
    expect(hold?.kind).toBe("gui");
    expect(hold?.args).toMatchObject({
      key: "right",
      targetX: 200,
      targetY: 500,
      bbox: [180, 480, 40, 40],
      condition: "cross_x",
      threshold: 650,
      direction: "increasing",
      timeoutMs: 3500,
    });

    const trigKey = parseLiveCommand(
      "trigger_once space target=300,400 enter=500,350,80,100 timeout=1500",
    );
    expect(trigKey).toBeDefined();
    expect(trigKey?.verb).toBe("trigger_once");
    expect(trigKey?.args).toMatchObject({
      key: "space",
      targetX: 300,
      targetY: 400,
      condition: "enter",
      region: [500, 350, 80, 100],
      timeoutMs: 1500,
    });

    const trigClick = parseLiveCommand(
      "trigger_once click=620,410 target=250,410 cross_y=300 dir=dec",
    );
    expect(trigClick).toBeDefined();
    expect(trigClick?.args).toMatchObject({
      clickX: 620,
      clickY: 410,
      targetX: 250,
      targetY: 410,
      condition: "cross_y",
      threshold: 300,
      direction: "decreasing",
      timeoutMs: 2000,
    });
  });

  it("accepts named keys and rejects ambiguous or unfilled controls", () => {
    const target = "target=265,512 cross_x=487";
    expect(parseLiveCommand(`hold_until key=A ${target}`)?.args).toMatchObject({
      key: "A",
      targetX: 265,
      targetY: 512,
      threshold: 487,
    });
    expect(parseLiveCommand(`trigger_once key=space ${target}`)?.args.key).toBe(
      "space",
    );
    for (const input of [
      "KEY W",
      "key=NAME",
      "KEY press=space",
      "a key=d",
      "key=a key=d",
    ]) {
      expect(
        parseLiveCommand(`trigger_once ${input} ${target}`),
      ).toBeUndefined();
    }
  });

  it("rejects zero-distance holds without suppressing an immediate trigger", () => {
    for (const line of ["cross_x=250", "cross_y=390"]) {
      const spec = `target=250,390 ${line}`;
      expect(parseLiveCommand(`hold_until key=a ${spec}`)).toBeUndefined();
      expect(parseLiveCommand(`trigger_once key=b ${spec}`)?.verb).toBe(
        "trigger_once",
      );
    }
  });

  it("rejects malformed or ambiguous visual primitive syntax", () => {
    // Missing condition
    expect(parseLiveCommand("hold_until space target=200,300")).toBeUndefined();
    // Multiple conditions
    expect(
      parseLiveCommand(
        "hold_until space target=200,300 cross_x=500 cross_y=400",
      ),
    ).toBeUndefined();
    // click= is forbidden on hold_until
    expect(
      parseLiveCommand("hold_until click=500,500 target=200,300 cross_x=500"),
    ).toBeUndefined();
    // Both key and click= on trigger_once is ambiguous
    expect(
      parseLiveCommand(
        "trigger_once space click=500,500 target=200,300 cross_x=500",
      ),
    ).toBeUndefined();
    // Zero-width enter region
    expect(
      parseLiveCommand("trigger_once space target=200,300 enter=500,300,0,50"),
    ).toBeUndefined();
    // OS shortcut combos are forbidden on hold_until / while_held
    expect(
      parseLiveCommand("hold_until key=cmd+w target=200,300 cross_x=500"),
    ).toBeUndefined();
    expect(
      parseLiveCommand(
        "trigger_once key=space while_held=ctrl+c target=200,300 cross_x=500",
      ),
    ).toBeUndefined();
    // Relative condition requires ref_target and positive distance
    expect(
      parseLiveCommand("trigger_once key=up target=200,300 gap_x_lt=80"),
    ).toBeUndefined();
    expect(
      parseLiveCommand(
        "trigger_once key=up target=200,300 ref_target=400,300 dist_lt=0",
      ),
    ).toBeUndefined();
    // Duplicate key between while_held and trigger key is forbidden
    expect(
      parseLiveCommand(
        "trigger_once key=right while_held=right target=200,300 cross_x=500",
      ),
    ).toBeUndefined();
    // Unknown options (never silently drop while= or hold=) and visual options on hold_key are forbidden
    expect(
      parseLiveCommand(
        "trigger_once up while=right hold=220 target=720,510 cross_x=420",
      ),
    ).toBeUndefined();
    expect(
      parseLiveCommand(
        "hold_key ArrowRight 300 target=250,500 cross_x=600",
      ),
    ).toBeUndefined();
    // Conflicting aliases and identical relative anchors are forbidden
    expect(
      parseLiveCommand(
        "trigger_once up target=200,300 ref_target=400,300 target2=500,300 gap_x_lt=80",
      ),
    ).toBeUndefined();
    expect(
      parseLiveCommand(
        "trigger_once up target=250,500 ref_target=250,500 gap_x_lt=80",
      ),
    ).toBeUndefined();
    expect(
      parseLiveCommand(
        "hold_until right target=200,300 enter=400,250,80,80 dir=inc",
      ),
    ).toBeUndefined();
  });

  it("parses combo hold_until, timed hold_ms + while_held trigger_once, and 2-target relative conditions", () => {
    const comboHold = parseLiveCommand(
      "hold_until key=ArrowRight+ArrowUp target=220,520 enter=600,400,80,80 timeout=2500",
    );
    expect(comboHold?.args).toMatchObject({
      key: "right+up",
      targetX: 220,
      targetY: 520,
      condition: "enter",
      region: [600, 400, 80, 80],
      timeoutMs: 2500,
    });

    const relTrigger = parseLiveCommand(
      "trigger_once key=ArrowUp hold_ms=220 while_held=ArrowRight target=220,680 ref_target=540,680 ref_bbox=520,660,40,40 gap_x_lt=90 timeout=3000",
    );
    expect(relTrigger?.verb).toBe("trigger_once");
    expect(relTrigger?.args).toMatchObject({
      key: "up",
      holdMs: 220,
      whileHeld: "right",
      targetX: 220,
      targetY: 680,
      refTargetX: 540,
      refTargetY: 680,
      refBbox: [520, 660, 40, 40],
      condition: "gap_x_lt",
      threshold: 90,
      timeoutMs: 3000,
    });

    const distTrigger = parseLiveCommand(
      "trigger_once key=space hold_ms=180 while_held=d+w target=300,400 ref_target=460,480 dist_lt=75",
    );
    expect(distTrigger?.args).toMatchObject({
      key: "space",
      holdMs: 180,
      whileHeld: "d+w",
      condition: "dist_lt",
      threshold: 75,
    });
  });
});

describe("P2 prompt capability gating", () => {
  it("omits visual primitive verbs when capability is absent and advertises them when negotiated", () => {
    const baseline = buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "norm1000",
    });
    expect(baseline).not.toContain("hold_until");
    expect(baseline).not.toContain("trigger_once");
    expect(baseline).not.toContain(VISUAL_TARGET_RULE);

    const enabled = buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "norm1000",
      visualPrimitives: DEFAULT_VISUAL_PRIMITIVE_PROFILE,
    });
    expect(enabled.split(VISUAL_TARGET_RULE)).toHaveLength(2);
    const visualLines = enabled
      .split("\n")
      .filter((line) => !baseline.includes(line));
    expect(visualLines.join("\n")).not.toMatch(/\b(player|camera|item)\b/i);
    const [reflex, arbiter] = enabled.split(MODE_SLOW);
    for (const op of DEFAULT_VISUAL_PRIMITIVE_PROFILE.operations) {
      expect(reflex).toContain(`${op} key=NAME target=X,Y cross_x=LINE`);
      expect(arbiter).toContain(op);
    }
    expect(reflex).toContain("exactly ONE condition");
    expect(arbiter).toContain("leave current coordinates");
  });

  it("only offers negotiated actions, anchors and conditions", () => {
    const prompt = buildLiveSystemPrompt({
      os: "macos",
      visualPrimitives: {
        ...DEFAULT_VISUAL_PRIMITIVE_PROFILE,
        operations: ["trigger_once"],
        conditions: ["enter"],
        anchor: ["point"],
      },
    });
    expect(prompt).toContain("trigger_once key=NAME target=X,Y enter=X,Y,W,H");
    expect(prompt).toContain(VISUAL_TARGET_RULE);
    expect(prompt).not.toMatch(/hold_until|bbox=|cross_[xy]=|dir=inc/);
  });

  it("only requires a box when point tracking is unavailable", () => {
    const prompt = buildLiveSystemPrompt({
      os: "macos",
      visualPrimitives: {
        ...DEFAULT_VISUAL_PRIMITIVE_PROFILE,
        operations: ["hold_until"],
        conditions: ["cross_y"],
        anchor: ["bbox"],
      },
    });
    expect(prompt).toContain(
      "hold_until key=NAME target=X,Y bbox=X,Y,W,H cross_y=LINE",
    );
    expect(prompt).not.toMatch(/trigger_once|cross_x=|enter=/);
  });

  it("keeps the allowed short sequences in the final Reflex reminder", () => {
    expect(REFLEX_OUTPUT_CONTRACT).toContain("static keypad");
    expect(REFLEX_OUTPUT_CONTRACT).toContain("verified form");
  });
});

describe("P2 CompanionExecutor visual primitive dispatch and fail-closed fallback", () => {
  it("fails closed with unsupported_visual_primitive and sends zero commands when capability is absent", async () => {
    const sent: Array<{ type: string; data: unknown }> = [];
    const transport: CompanionExecutorTransport = {
      isClientConnected: true,
      sendJson: (type, data) => {
        sent.push({ type, data });
        return true;
      },
    };
    const executor = new CompanionExecutor({
      transport,
      targetOs: "windows",
      getCoordinateSpace: () => "norm1000",
      getVisualPrimitives: () => undefined,
    });
    executor.onFrameMeta(makeMeta(10));

    const holdCmd = parseLiveCommand(
      "hold_until right target=200,500 cross_x=700 timeout=1200",
    )!;
    const trigCmd = parseLiveCommand(
      "trigger_once space target=200,500 enter=600,450,80,80 timeout=1200",
    )!;

    const ac = new AbortController();
    const res1 = await executor.execute(holdCmd, makeFrame(10), ac.signal);
    const res2 = await executor.execute(trigCmd, makeFrame(10), ac.signal);

    expect(res1.ok).toBe(false);
    expect(res1.error).toBe("unsupported_visual_primitive");
    expect(res2.ok).toBe(false);
    expect(res2.error).toBe("unsupported_visual_primitive");
    expect(sent.filter((m) => m.type === "computer.commands")).toHaveLength(0);
  });

  it("projects norm1000 coordinates to global display points, sends visual_primitive wire payload, and surfaces visualOutcome without retrying stale_context", async () => {
    const dispatched: ComputerCommandsData[] = [];
    let nextReceiptFactory: (cmdId: string) => ComputerCommandResultsData;
    const sink: { deliver?: (r: ComputerCommandResultsData) => void } = {};

    const transport: CompanionExecutorTransport = {
      isClientConnected: true,
      sendJson: (type, data) => {
        if (type === "computer.commands") {
          const payload = data as ComputerCommandsData;
          dispatched.push(payload);
          queueMicrotask(() => {
            sink.deliver?.(nextReceiptFactory(payload.cmd_id));
          });
        }
        return true;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      targetOs: "macos",
      getCoordinateSpace: () => "norm1000",
      getVisualPrimitives: () => DEFAULT_VISUAL_PRIMITIVE_PROFILE,
    });
    sink.deliver = (r) => {
      executor.onCommandResult(r);
    };
    executor.onFrameMeta(makeMeta(15));
    executor.beginTask();

    // 1. Successful hold_until with norm1000 -> 1440x810 projection
    nextReceiptFactory = (cmdId) => ({
      cmd_id: cmdId,
      ok: true,
      status: "succeeded",
      code: "ok",
      received_monotonic_ms: 1755,
      started_monotonic_ms: 1756,
      completed_monotonic_ms: 2010,
      observed_monotonic_ms: 1995,
      local_vision_process_ms: 6.4,
      visual_outcome: {
        status: "released",
        tracker_state: "tracking",
        frames_processed: 6,
        backtrack_ms: 4.1,
        lead_compensation_ms: 35,
        final_point: [1008, 405],
      },
    });

    const holdCmd = parseLiveCommand(
      "hold_until right target=250,500 cross_x=700 dir=inc timeout=1500",
    )!;
    const ac = new AbortController();
    const res = await executor.execute(holdCmd, makeFrame(15), ac.signal);

    expect(res.ok).toBe(true);
    expect(res.observedMonotonicMs).toBe(1995);
    expect(res.localVisionProcessMs).toBe(6.4);
    expect(res.visualOutcome?.status).toBe("released");
    expect(dispatched).toHaveLength(1);
    const vp = dispatched[0]!.cmds[0]!.visual_primitive;
    expect(vp).toBeDefined();
    expect(vp?.operation).toBe("hold_until");
    expect(vp?.condition).toBe("cross_x");
    expect(vp?.reference_frame_seq).toBe(15);
    expect(vp?.anchor.x).toBeCloseTo(360, 0); // 0.25 * 1440
    expect(vp?.anchor.y).toBeCloseTo(405, 0); // 0.50 * 810
    expect(vp?.threshold).toBeCloseTo(1008, 0); // 0.70 * 1440

    // 2. missed_historical / stale_context MUST NOT auto-retry blindly
    nextReceiptFactory = (cmdId) => ({
      cmd_id: cmdId,
      ok: false,
      status: "skipped",
      code: "stale_context",
      error: "visual_missed_historical",
      visual_outcome: {
        status: "missed_historical",
        tracker_state: "tracking",
        frames_processed: 4,
      },
    });
    const trigCmd = parseLiveCommand(
      "trigger_once space target=250,500 cross_x=500 timeout=1000",
    )!;
    const resMissed = await executor.execute(trigCmd, makeFrame(15), ac.signal);
    expect(resMissed.ok).toBe(false);
    expect(resMissed.error).toBe("visual_missed_historical");
    expect(resMissed.visualOutcome?.status).toBe("missed_historical");
    // Exactly 1 additional dispatch (zero auto-retries on stale_context).
    expect(dispatched).toHaveLength(2);

    // 3. 2-target relative gap_x_lt with hold_ms and while_held projects second_anchor and scaled threshold
    nextReceiptFactory = (cmdId) => ({
      cmd_id: cmdId,
      ok: true,
      status: "succeeded",
      code: "ok",
      observed_monotonic_ms: 2500,
      local_vision_process_ms: 8.2,
      visual_outcome: {
        status: "triggered",
        tracker_state: "tracking",
        frames_processed: 9,
        backtrack_ms: 3.8,
        lead_compensation_ms: 35,
        final_point: [360, 550],
        second_final_point: [490, 550],
        tracker_backend: "hybrid_vision_ncc",
      },
    });
    const relCmd = parseLiveCommand(
      "trigger_once key=ArrowUp hold_ms=220 while_held=ArrowRight target=250,680 ref_target=500,680 gap_x_lt=100 timeout=2500",
    )!;
    const resRel = await executor.execute(relCmd, makeFrame(15), ac.signal);
    expect(resRel.ok).toBe(true);
    expect(resRel.visualOutcome?.tracker_backend).toBe("hybrid_vision_ncc");
    expect(resRel.visualOutcome?.second_final_point).toEqual([490, 550]);
    const relVp = dispatched[2]!.cmds[0]!.visual_primitive;
    expect(relVp?.condition).toBe("gap_x_lt");
    expect(relVp?.second_anchor?.x).toBeCloseTo(720, 0); // 0.50 * 1440
    expect(relVp?.threshold).toBeCloseTo(144, 0); // 100 / 1000 * 1440
    expect(relVp?.hold_ms).toBe(220);
    expect(relVp?.while_held).toBe("right");
  });

  it("fails closed when a 2-target relative condition is dispatched to a max_targets=1 companion", async () => {
    const sent: Array<{ type: string; data: unknown }> = [];
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson: (type, data) => {
          sent.push({ type, data });
          return true;
        },
      },
      targetOs: "macos",
      getCoordinateSpace: () => "norm1000",
      getVisualPrimitives: () => ({
        ...DEFAULT_VISUAL_PRIMITIVE_PROFILE,
        max_targets: 1,
      }),
    });
    executor.onFrameMeta(makeMeta(10));
    const relCmd = parseLiveCommand(
      "trigger_once key=up target=200,500 ref_target=500,500 gap_x_lt=80",
    )!;
    const res = await executor.execute(
      relCmd,
      makeFrame(10),
      new AbortController().signal,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe("unsupported_visual_primitive");
    expect(sent.filter((m) => m.type === "computer.commands")).toHaveLength(0);
  });

  it("rejects out-of-range coordinates and missing reference_frame_seq without counting pre-transport refusals as dispatched", async () => {
    const sent: Array<{ type: string; data: unknown }> = [];
    const recorded: Array<{ op: string; status: string | undefined; ok: boolean }> =
      [];
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson: (type, data) => {
          sent.push({ type, data });
          return true;
        },
      },
      targetOs: "macos",
      getCoordinateSpace: () => "norm1000",
      getVisualPrimitives: () => DEFAULT_VISUAL_PRIMITIVE_PROFILE,
      metrics: {
        recordCommandDispatched: () => {},
        recordLeaseAcquired: () => {},
        recordVisualPrimitiveOutcome: (op, status, ok) => {
          recorded.push({ op, status, ok });
        },
      },
    });
    executor.onFrameMeta(makeMeta(10));

    // Out-of-range norm1000 anchor (>1000) is rejected instead of clamped.
    const oobCmd = parseLiveCommand(
      "hold_until right target=1200,500 cross_x=700",
    )!;
    const oobRes = await executor.execute(
      oobCmd,
      makeFrame(10),
      new AbortController().signal,
    );
    expect(oobRes.ok).toBe(false);
    expect(sent.filter((m) => m.type === "computer.commands")).toHaveLength(0);
    expect(recorded).toHaveLength(0);

    // Missing companionSeq on frame and no meta -> rejected instead of reference_frame_seq=0.
    const executorNoMeta = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson: (type, data) => {
          sent.push({ type, data });
          return true;
        },
      },
      targetOs: "macos",
      getCoordinateSpace: () => "norm1000",
      getVisualPrimitives: () => DEFAULT_VISUAL_PRIMITIVE_PROFILE,
    });
    const frameNoSeq: LiveFrame = {
      ...makeFrame(10),
      companionSeq: 0,
    };
    const validCmd = parseLiveCommand(
      "hold_until right target=200,500 cross_x=700",
    )!;
    const noSeqRes = await executorNoMeta.execute(
      validCmd,
      frameNoSeq,
      new AbortController().signal,
    );
    expect(noSeqRes.ok).toBe(false);
    expect(sent.filter((m) => m.type === "computer.commands")).toHaveLength(0);
  });

  it("preserves observed planning frame_seq on coordinate clicks even after newer live frames arrive during TTFT", async () => {
    const sent: Array<{ type: string; data: Record<string, unknown> }> = [];
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson: (type, data) => {
          sent.push({ type, data: data as Record<string, unknown> });
          if (type === "computer.commands") {
            const payload = data as { cmd_id: string; frame_seq: number };
            queueMicrotask(() => {
              executor.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: payload.frame_seq === 12,
                ...(payload.frame_seq === 12
                  ? {}
                  : {
                      status: "skipped" as const,
                      code: "stale_context" as const,
                      error: "stale_context",
                      observed: { skipped_before_down: "image_superseded" },
                    }),
              });
            });
          }
          return true;
        },
      },
      targetOs: "macos",
      getCoordinateSpace: () => "norm1000",
      getVisualPrimitives: () => DEFAULT_VISUAL_PRIMITIVE_PROFILE,
    });

    executor.onFrameMeta(makeMeta(12));
    const plannedFrame = makeFrame(12);
    executor.freezeActionBasis(plannedFrame);
    // Simulate animated background advancing live frame seq while the model is thinking.
    executor.onFrameMeta(makeMeta(18));
    executor.onFrameMeta(makeMeta(19));

    const clickCmd = parseLiveCommand("click 500 790")!;
    const res = await executor.execute(
      clickCmd,
      plannedFrame,
      new AbortController().signal,
    );

    expect(res.ok).toBe(true);
    const wireBatch = sent.find((m) => m.type === "computer.commands")
      ?.data as { frame_seq: number };
    expect(wireBatch.frame_seq).toBe(12);
  });
});
