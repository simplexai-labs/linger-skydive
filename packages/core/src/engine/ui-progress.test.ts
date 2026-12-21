import { describe, expect, it } from "vitest";
import {
  buildFencedPlannerPrompt,
  DisplayFrameFence,
  FrameRing,
  LineParser,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  type AxElementsData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerTurnInput,
} from "../index.js";
import { validateCompanionMessage } from "../protocol/codec.js";
import { TaskContextState } from "./context-compactor.js";
import { UIProgress } from "./ui-progress.js";

function frame(seq: number, extra: Partial<MediaFrameMetaData> = {}) {
  const meta: MediaFrameMetaData = {
    seq,
    frame_gen: 1,
    display_id: 2,
    width: 1600,
    height: 1000,
    scale: 2,
    active_display_rect: [200, 0, 800, 500],
    displays: [],
    cursor: { x: 500, y: 200 },
    tile_budget_tier: "standard",
    capture_pid: 42,
    capture_bundle_id: "test.app",
    frontmost_bundle_id: "test.app",
    capture_monotonic_ms: 10 * seq,
    ...extra,
  };
  return {
    seq,
    meta,
    frameGen: 1,
    ts: Date.now(),
    jpeg: new Uint8Array(350).fill(seq),
  };
}

function harness(
  lines: readonly string[],
  unchanged = true,
  timed = false,
  dual?: "other-display" | "future-table" | "wait-change",
) {
  const composition = new MultiDisplayComposition();
  const ring = new FrameRing(12);
  let seq = 0;
  function push(id?: string) {
    const next = frame(
      ++seq,
      id
        ? {
            verification_cmd_id: id,
            screen_unchanged_after_action: unchanged,
          }
        : {},
    );
    if (dual) {
      next.meta = {
        ...next.meta,
        displays: [
          { display_id: 2, scale: 2, rect: [200, 0, 800, 500] },
          { display_id: 3, scale: 1, rect: [-600, 0, 800, 500] },
        ],
      };
      ring.setAxElements({
        table_id: "scan-" + seq,
        frame_seq: dual === "future-table" && id ? seq + 1 : seq,
        target_pid: 42,
        target_bundle_id: "test.app",
        truncated: false,
        elements: [320, -320].map((x, i) => ({
          n: i + 1,
          role: "AXSlider",
          name: "Volume",
          value:
            i === 0
              ? dual === "wait-change" && seq === 3
                ? "updated"
                : "fixed"
              : "changed-" + seq,
          actions: [],
          bounds: [x, 40, 50, 20] as const,
        })),
      });
    }
    composition.updateFromMeta(next.meta);
    ring.pushMeta(next.meta);
    ring.pushJpeg(seq, next.ts, next.jpeg);
  }
  push();
  const seen: PlannerTurnInput[] = [];
  const sent: string[] = [];
  const labels: string[] = [];
  const model: ModelAdapter = {
    id: "test",
    model: "progress",
    provider: "fake",
    supportsVision: true,
    async *planStream(input) {
      seen.push(input);
      input.onUsage?.({ inputTokens: 120, cachedInputTokens: 0 });
      yield (lines[seen.length - 1] ?? 'done "end"') + "\n";
    },
  };
  const planner = new PlannerLoop({
    model,
    composition,
    frameRing: ring,
    safetyGate: new SafetyGate(),
    fence: new DisplayFrameFence(composition),
    awaitCommandResults: true,
    getCompanionCapabilities: timed
      ? () => new Set(["timed_key_hold", "safety_guardian_v1"])
      : undefined,
    commandResultTimeoutMs: 100,
    settleTimeoutMs: 50,
    sink: {
      sendLabelUpdated(state) {
        labels.push(state);
      },
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendConfirmRequest() {},
      sendSay() {},
      sendInkClear() {},
      sendInkDraw() {},
      sendCommands(payload) {
        sent.push(...payload.cmds.map((c) => c.line));
        push(payload.cmd_id);
        planner.handleCommandResult({
          cmd_id: payload.cmd_id,
          ok: true,
          status: "succeeded",
          observed:
            timed && payload.cmds[0]?.verb === "hold"
              ? { timed_release: "space" }
              : undefined,
          completed_monotonic_ms: seq * 10,
        });
        return true;
      },
    },
  });
  const run = (memoryTaskId = 1, maxTurns = 8) =>
    planner.runTurn({
      memoryTaskId,
      userText: timed
        ? "Click to focus, then hold space for 500 ms and release."
        : "Work through the controls",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns,
    });
  return { run, sent, seen, labels, planner };
}

describe("task working set and UI progress", () => {
  it("blocks a fourth coordinate attempt before dispatch and pauses on the sixth verified action", async () => {
    const h = harness([
      "click 200 200 left",
      "click 212 210 left",
      "click 198 201 left",
      "click 204 207 left",
      "press tab",
      "press down",
      "press up",
    ]);
    const result = await h.run();
    expect(h.sent.filter((s) => s.startsWith("click"))).toHaveLength(3);
    expect(h.seen[3]?.feedback?.join(" ")).toContain("Change modality");
    expect(result.errorCode).toBe("stagnant_ui_loop");
    expect(result.telemetry?.sideEffectEpoch).toBe(6);
    expect(result.telemetry?.cachedInputTokens).toBe(0);
    expect(h.labels.at(-1)).toBe("paused");
    expect(h.planner.isRunning).toBe(false);
    expect((await h.run()).ok).toBe(true);
  });

  it("stops one-pixel jitter even if the model ignores two corrections", async () => {
    const h = harness(
      Array.from({ length: 10 }, (_, i) => "click " + (401 + i) + " 320"),
      false,
    );
    const result = await h.run();
    expect(h.sent).toHaveLength(3);
    expect(h.seen).toHaveLength(5);
    expect(result.errorCode).toBe("action_mode_required");
    expect(h.labels.at(-1)).toBe("paused");
    expect(result.telemetry?.sideEffectEpoch).toBe(3);
  });

  it("cancels the queued suffix that follows a blocked fourth click", async () => {
    const h = harness(
      [
        "click 400 300",
        "click 401 300",
        "click 402 300\nclick 403 300\npress tab",
        'done "checked"',
      ],
      false,
    );
    await h.run();
    expect(h.sent).toEqual(["click 400 300", "click 401 300", "click 402 300"]);
  });

  it("uses the action receipt for progress and the later wait frame for the next decision", async () => {
    const h = harness(["press tab\nwait 140", 'done "checked"']);
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.seen[1]?.frameMeta?.seq).toBe(3);
    expect(result.telemetry?.steps?.[0]?.unchangedSteps).toBe(1);
  });

  it("pauses on six unchanged action batches with a wait tail and an active AX table", async () => {
    const h = harness(
      Array.from(
        { length: 6 },
        (_, i) => (i % 2 ? "press tab" : "press down") + "\nwait 140",
      ),
      true,
      false,
      "other-display",
    );
    const result = await h.run();
    expect(result.telemetry?.steps?.map((s) => s.unchangedSteps)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(result.errorCode).toBe("stagnant_ui_loop");
    // Both press and wait have an executed receipt, one observation per batch.
    expect(result.telemetry?.sideEffectEpoch).toBe(12);
  });

  it("honors a control value that changes during a static wait", async () => {
    const h = harness(
      ["press tab\nwait 140", 'done "end"'],
      true,
      false,
      "wait-change",
    );
    const result = await h.run();
    expect(result.telemetry?.steps?.[0]?.unchangedSteps).toBe(0);
  });

  it("requires visual verification after a timed release and never calls a rejected replay an empty response", async () => {
    const h = harness(
      [
        "click 500 400\nhold space",
        "hold space\nwait 500\nrelease space",
        'done "checked"',
      ],
      false,
      true,
    );
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.sent.filter((l) => l.startsWith("hold"))).toHaveLength(1);
    expect(h.seen).toHaveLength(3);
    expect(buildFencedPlannerPrompt(h.seen[0]!).user).not.toContain(
      "Timed key release confirmed",
    );
    expect(buildFencedPlannerPrompt(h.seen[1]!).user).toContain(
      "Timed key release confirmed",
    );
    expect(result.telemetry?.emptyActionCount).toBe(0);
    expect(result.telemetry?.validationRetryCount).toBe(1);
  });

  it("uses desktop points for repeated clicks even when pixels change", async () => {
    const h = harness(
      [
        "click 500 500 left",
        "click 518 514 left",
        "click 502 510 left",
        "click 508 520 left",
        "press tab",
        'done "end"',
      ],
      false,
    );
    const result = await h.run();
    expect(h.sent.filter((s) => s.startsWith("click"))).toHaveLength(3);
    expect(h.sent).toContain("press tab");
    expect(result.ok).toBe(true);
  });

  it("counts neither a wait nor an unverified old image as a static UI step", async () => {
    const h = harness([
      "press tab",
      "wait 10",
      "press down",
      "press up",
      'done "end"',
    ]);
    const result = await h.run();
    expect(result.telemetry?.steps?.[2]?.unchangedSteps).toBe(2);
    const progress = new UIProgress();
    const receipt = { cmd_id: "a", ok: true, completed_monotonic_ms: 30 };
    for (const f of [
      frame(1),
      frame(2),
      frame(3, { tile_budget_tier: "inspect" }),
      frame(4, {
        verification_cmd_id: "b",
        screen_unchanged_after_action: true,
      }),
      undefined,
    ]) {
      expect(
        progress.observe(frame(1), f, undefined, undefined, receipt),
      ).toBeUndefined();
      expect(progress.unchangedSteps).toBe(0);
    }
  });

  it("compares control values independent of table or handle churn", () => {
    const ax = (seq: number, value: string): AxElementsData => ({
      table_id: "t" + seq,
      frame_seq: seq,
      target_bundle_id: "test.app",
      target_pid: 42,
      truncated: false,
      elements: [
        {
          n: seq,
          role: "AXSlider",
          name: "Volume",
          value,
          bounds: [200, 10, 60, 22],
          actions: [],
        },
      ],
    });
    const progress = new UIProgress();
    const ack = { cmd_id: "a", ok: true };
    const after = frame(2, {
      verification_cmd_id: "a",
      screen_unchanged_after_action: true,
    });
    progress.observe(frame(1), after, ax(1, "A"), ax(2, "A"), ack);
    expect(progress.unchangedSteps).toBe(1);
    progress.observe(frame(1), after, ax(1, "A"), ax(2, "B"), ack);
    expect(progress.unchangedSteps).toBe(0);
    progress.observe(frame(1), after, ax(1, "A"), ax(1, "A"), ack);
    expect(progress.unchangedSteps).toBe(0);
  });

  it("ignores moving controls on another screen from the same app", async () => {
    const h = harness(
      ["press tab", 'done "end"'],
      true,
      false,
      "other-display",
    );
    const result = await h.run();
    expect(result.telemetry?.steps?.[0]?.unchangedSteps).toBe(1);
  });

  it("does not pair a newer AX table with an older action image", async () => {
    const h = harness(["press tab", 'done "end"'], true, false, "future-table");
    const result = await h.run();
    expect(result.telemetry?.steps?.[0]?.unchangedSteps).toBe(0);
  });

  it("rejects unbound or nonstandard verification metadata", () => {
    const valid = {
      type: "media.frame.meta",
      id: "m",
      ts: 1,
      seq: 1,
      data: frame(2, {
        verification_cmd_id: "cmd1",
        screen_unchanged_after_action: false,
      }).meta,
    };
    expect(() => validateCompanionMessage(valid)).not.toThrow();
    for (const invalid of [
      { verification_cmd_id: undefined },
      { tile_budget_tier: "inspect" },
      { screen_unchanged_after_action: 1 },
      { screen_unchanged_after_action: undefined },
    ]) {
      expect(() =>
        validateCompanionMessage({
          ...valid,
          data: { ...valid.data, ...invalid },
        }),
      ).toThrow();
    }
  });

  it("retains one task across runTurn, including compaction, until switch or clear", async () => {
    const commands = Array.from({ length: 13 }, (_, i) =>
      i % 2 ? "press tab" : "press down",
    );
    const h = harness(
      [...commands, 'done "one"', 'done "two"', 'done "three"', 'done "four"'],
      false,
    );
    const first = await h.run(41, 7);
    expect(first.telemetry?.sideEffectEpoch).toBe(7);
    const next = await h.run(41, 8);
    expect(h.seen[7]?.history).toHaveLength(7);
    expect(h.seen[13]?.history).toHaveLength(6);
    expect(h.seen[13]?.forceThreadRotation).toBe(true);
    expect(next.telemetry?.compactions).toEqual([{ step: 7, window: 2 }]);
    expect(next.telemetry?.sideEffectEpoch).toBe(13);
    const other = await h.run(42);
    expect(h.seen[14]?.history).toBeUndefined();
    expect(other.telemetry?.sideEffectEpoch).toBe(0);
    await h.run(41);
    expect(h.seen[15]?.compactedSummary).toBeUndefined();
    h.planner.resetTaskContext();
    await h.run(41);
    expect(h.seen[16]?.history).toBeUndefined();
  });

  it.each(["type", "write", "input", "type_text", "set_value #1"])(
    "redacts canonical %s payloads before recording receipts",
    (verb) => {
      const parsed = new LineParser().parseLine(verb + ' "sample-private"');
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const sanitized = TaskContextState.describe(parsed.command);
      expect(sanitized).not.toContain("sample-private");
      const t = new TaskContextState(1);
      for (let i = 0; i < 14; i++)
        t.append({
          assistantLines: sanitized,
          outcome: "Interrupted after " + sanitized,
        });
      const view = t.compactor.compactIfNeeded(t.history, []);
      expect(view.didCompact).toBe(true);
      expect(JSON.stringify(view)).not.toContain("sample-private");
    },
  );

  it("keeps compacting recent work without carrying typed payloads", () => {
    const t = new TaskContextState(1);
    t.append({
      assistantLines: 'type "SensitiveExample"',
      outcome: 'Done: type "SensitiveExample"',
    });
    expect(JSON.stringify(t.history)).not.toContain("SensitiveExample");
    for (let i = 1; i <= 48; i++) {
      t.append({ assistantLines: "click " + i + " 1 left", outcome: "ok" });
      t.compactor.compactIfNeeded(t.history, t.notes);
    }
    expect(t.compactor.compactedSummary).toContain("click 41 ");
    expect(t.compactor.compactedSummary).not.toContain("click 1 ");
  });
});
