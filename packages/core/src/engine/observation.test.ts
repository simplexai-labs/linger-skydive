import { describe, expect, it, vi } from "vitest";
import {
  CodexCliModelAdapter,
  CodexUpdateUnavailable,
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  SkydiveEngine,
  type AxElementsData,
  type ComputerCommandsData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
} from "../index.js";

function meta(
  seq: number,
  extra: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 2,
    can_verify_choice: true,
    width: 1600,
    height: 900,
    scale: 2,
    active_display_rect: [100, 100, 800, 450],
    displays: [],
    cursor: { x: 20, y: 30 },
    capture_pid: 10,
    capture_bundle_id: "test",
    frontmost_bundle_id: "test",
    capture_monotonic_ms: seq * 100,
    ...extra,
  };
}
function table(seq: number, pid = 10): AxElementsData {
  return {
    table_id: "table-" + seq,
    frame_seq: seq,
    target_pid: pid,
    target_bundle_id: "test",
    truncated: false,
    elements: [
      {
        n: 1,
        role: "AXButton",
        name: "Next",
        bounds: [50 * seq, 20, 54, 24],
        actions: ["AXPress"],
      },
    ],
  };
}
const params = {
  userText: "Choose the button",
  mode: "drive",
  coordinateSpace: "pixels",
  requiresVision: true,
  maxTurns: 1,
} as const;
function fixture(
  planStream: ModelAdapter["planStream"],
  overrides: Partial<PlannerDispatchSink> = {},
  turnTimeoutMs = 1500,
) {
  const composition = new MultiDisplayComposition();
  const ring = new FrameRing(6);
  function add(m: MediaFrameMetaData, withPixels = true) {
    composition.updateFromMeta(m);
    ring.pushMeta(m);
    if (withPixels) ring.pushJpeg(m.seq, Date.now(), new Uint8Array([m.seq]));
  }
  add(meta(1));
  ring.setAxElements(table(1));
  const commands: ComputerCommandsData[] = [];
  const sink: PlannerDispatchSink = {
    sendLabelUpdated() {},
    sendSafetyStarted() {},
    sendSafetyFinished() {},
    sendConfirmRequest() {},
    sendSay() {},
    sendInkClear() {},
    sendInkDraw() {},
    sendCommands(d) {
      commands.push(d);
      planner.handleCommandResult({
        cmd_id: d.cmd_id,
        ok: true,
        status: "succeeded",
        received_monotonic_ms: 170,
        completed_monotonic_ms: 205,
      });
      return true;
    },
    ...overrides,
  };
  const planner = new PlannerLoop({
    model: {
      provider: "codex-cli",
      id: "test",
      model: "test",
      supportsVision: true,
      planStream,
    },
    composition,
    frameRing: ring,
    fence: new DisplayFrameFence(composition),
    sink,
    safetyGate: new SafetyGate(),
    awaitCommandResults: true,
    commandResultTimeoutMs: 120,
    settleTimeoutMs: 100,
    turnTimeoutMs,
  });
  return { add, ring, planner, commands };
}

describe("Command observations and receipts", () => {
  it("dispatches a complete line immediately and keeps its original coordinates and AX table", async () => {
    const { planner, commands, add, ring } = fixture(async function* (input) {
      expect(input.frameMeta?.seq).toBe(1);
      yield "click 8";
      add(meta(2, { width: 1000 }));
      ring.setAxElements(table(2));
      yield "00 400\n";
      await new Promise<void>((r) => setImmediate(r));
      expect(commands).toHaveLength(1);
      yield "press #1\n";
    });
    const result = await planner.runTurn(params);
    expect(result.errorCode).toBe("unverified_result");
    expect(commands).toHaveLength(2);
    const first = result.telemetry?.steps?.[0];
    expect(first?.deltaCount).toBe(3);
    expect(first?.maxDeltaGapMs).toBeGreaterThanOrEqual(0);
    expect(first?.firstDeltaMs).toBeGreaterThanOrEqual(first!.inputReadyMs!);
    expect(commands[0]).toMatchObject({
      frame_seq: 1,
      input_capture_pid: 10,
      input_capture_monotonic_ms: 100,
      cmds: [{ target: { x: 500, y: 300 } }],
    });
    expect(commands[1]?.cmds[0]).toMatchObject({
      element: { table_id: "table-1", index: 1 },
      target: { x: 77, y: 32 },
    });
  });

  it("retains the exact table used by each step while unrelated frames keep arriving", async () => {
    const retained: string[] = [];
    const referenceFrames: number[] = [];
    const { planner, add, ring } = fixture(
      async function* (input) {
        expect(input.axElements?.table_id).toBe(retained.at(-1));
        if (input.turnNumber === 1) {
          for (let seq = 2; seq <= 12; seq += 1) {
            add(meta(seq));
            ring.setAxElements(table(seq));
          }
          yield "press #1\n";
          await new Promise<void>((resolve) => setImmediate(resolve));
          add(meta(13));
          ring.setAxElements(table(13));
        } else {
          yield 'done "Confirmed"';
        }
      },
      {
        sendLabelUpdated(state, _label, _detail, tableId, frameSeq) {
          if (state === "thinking" && tableId) retained.push(tableId);
          if (state === "thinking" && frameSeq) referenceFrames.push(frameSeq);
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(retained).toEqual(["table-1", "table-13"]);
    expect(referenceFrames).toEqual([1, 13]);
  });

  it.each(["replaced", "clock", "started", "unpaired"] as const)(
    "refreshes an unstarted Astra decision only on a complete control change (%s)",
    async (scenario) => {
      const frames: number[] = [];
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      const { planner, ring, add, commands } = fixture(adapter.planStream);
      const before = {
        ...table(1).elements[0]!,
        // Chromium sometimes discovers AXButton before its AXPress action.
        actions: ["AXShowMenu", "AXScrollToVisible"],
        bounds: [180, 150, 54, 24] as const,
      };
      ring.setAxElements({ ...table(1), elements: [before] });
      planner.setModelAdapter(adapter);
      adapter.planStream = async function* (input) {
        const seq = input.frameMeta!.seq;
        frames.push(seq);
        if (seq === 1) {
          if (scenario === "started") yield "done ";
          add(meta(2), scenario !== "unpaired");
          const changed = {
            ...table(2),
            elements: [
              {
                ...before,
                name: scenario === "clock" ? before.name : "New",
                actions: ["AXPress"],
              },
              {
                ...before,
                n: 2,
                role: "AXStaticText",
                name: "10:22",
                actions: [],
              },
            ],
          };
          ring.setAxElements(changed);
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (input.generationSignal?.aborted) return;
          yield scenario === "started" ? '"checked"' : 'done "old"';
          return;
        }
        if (seq === 2) {
          expect(input.axElements?.table_id).toBe("table-2");
          // Another change before output may not starve the task.
          add(meta(3));
          ring.setAxElements(table(3));
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (input.generationSignal?.aborted) return;
          yield 'done "current"';
        }
      };
      const result = await planner.runTurn({ ...params, maxTurns: 5 });
      expect(frames).toEqual(scenario === "replaced" ? [1, 2] : [1]);
      expect(result.ok).toBe(true);
      expect(result.doneSummary).toBe(
        scenario === "replaced"
          ? "current"
          : scenario === "started"
            ? "checked"
            : "old",
      );
      expect(commands).toEqual([]);
    },
  );

  it("waits for complete pixels taken after execution and a matching AX scan before accepting done", async () => {
    const seen: number[] = [];
    const { planner, add, ring } = fixture(async function* (input) {
      seen.push(input.frameMeta?.seq ?? -1);
      if (input.turnNumber === 1) {
        yield 'click 50 50\ndone "too soon"\n';
        await new Promise<void>((resolve) => setImmediate(resolve));
        add(meta(2));
        ring.setAxElements(table(2));
        add(meta(3), false);
        setImmediate(() => {
          ring.pushJpeg(3, Date.now(), new Uint8Array([3]));
          ring.setAxElements(table(3, 77));
          setImmediate(() => ring.setAxElements(table(3)));
        });
      } else {
        expect(input.frameJpeg?.[0]).toBe(3);
        expect(input.axElements?.target_pid).toBe(10);
        expect(input.axElements?.frame_seq).toBe(3);
        yield 'done "verified"';
      }
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(seen).toEqual([1, 3]);
    expect(result).toMatchObject({ ok: true, doneSummary: "verified" });
    expect(result.telemetry?.steps?.[0]).toMatchObject({
      postFrameSeq: 3,
      captureAfterAckMs: 95,
      captureToQueueMs: 70,
    });
    expect(ring.setAxElements(table(2)).frame_seq).toBe(3);
  });

  it("keeps the first post-action AX scan when a duplicate frame lands before the next decision", async () => {
    const { planner, add, ring } = fixture(async function* (input) {
      if (input.turnNumber === 1) {
        yield "click 50 50\n";
        await new Promise<void>((resolve) => setImmediate(resolve));
        add(meta(2, { capture_monotonic_ms: 220 }));
        ring.setAxElements(table(2));
        add(meta(3));
      } else {
        expect(input.frameMeta?.seq).toBe(3);
        expect(input.axElements?.frame_seq).toBe(2);
        yield 'done "verified"';
      }
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(result.telemetry?.steps?.[0]?.postFrameSeq).toBe(3);
  });

  it.each([10, undefined])(
    "rejects AX from a pre-receipt capture even when the latest frame has PID %s",
    async (capture_pid) => {
      const { planner, add, ring } = fixture(async function* (input) {
        if (input.turnNumber === 1) {
          yield "click 50 50\n";
          await new Promise<void>((resolve) => setImmediate(resolve));
          add(meta(2, { capture_pid }));
          ring.setAxElements(table(2));
          add(meta(3, { capture_pid }));
        } else {
          expect(input.frameMeta?.seq).toBe(3);
          expect(input.axElements).toBeUndefined();
          yield 'done "verified"';
        }
      });
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(true);
      expect(result.telemetry?.steps?.[1]?.axFrameSeq).toBeUndefined();
    },
  );

  it("does not move the dispatch baseline when a note follows the new frame", async () => {
    const { planner, add, ring } = fixture(async function* (input) {
      if (input.turnNumber === 1) {
        yield "click 50 50\n";
        await new Promise<void>((resolve) => setImmediate(resolve));
        add(meta(3));
        ring.setAxElements(table(3));
        yield 'note "working"\n';
      } else {
        expect(input.frameMeta?.seq).toBe(3);
        yield 'done "verified"';
      }
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(result.telemetry?.steps?.[0]?.postFrameSeq).toBe(3);
  });

  it.each(["observed", "current"])(
    "requests confirmation for a risky coordinate in the %s AX table",
    async (source) => {
      function button(seq: number, name: string): AxElementsData {
        return {
          ...table(seq),
          elements: [
            { ...table(seq).elements[0]!, name, bounds: [100, 100, 50, 50] },
          ],
        };
      }
      const { planner, ring, add, commands } = fixture(
        async function* () {
          add(meta(2));
          ring.setAxElements(button(2, source === "current" ? "Send" : "Next"));
          yield "click 50 50\n";
        },
        {
          sendConfirmRequest(id) {
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                approved: false,
              }),
            );
          },
        },
      );
      ring.setAxElements(button(1, source === "observed" ? "Send" : "Next"));
      const result = await planner.runTurn(params);
      expect(result.cancelledReason).toBe("confirm_denied");
      expect(result.records[0]?.verdict.rule).toBe("rule3_always_confirm");
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["click 50 50", "double 50 50", "press #2", "click #2"])(
    "checks the enclosing button when %s lands on its static label",
    async (line) => {
      const { planner, ring, commands } = fixture(
        async function* () {
          yield line + "\n";
        },
        {
          sendConfirmRequest(id) {
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                approved: false,
              }),
            );
          },
        },
      );
      ring.setAxElements({
        ...table(1),
        elements: [
          {
            ...table(1).elements[0]!,
            name: "Send",
            bounds: [100, 100, 50, 50],
          },
          {
            n: 2,
            role: "AXStaticText",
            name: "Caption",
            bounds: [110, 120, 30, 10],
            actions: [],
          },
        ],
      });
      const result = await planner.runTurn(params);
      expect(result.cancelledReason).toBe("confirm_denied");
      expect(result.records[0]?.verdict.rule).toBe("rule3_always_confirm");
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["planning", "confirmation"])(
    "does not click a control replaced during %s",
    async (phase) => {
      const put = (seq: number, name: string) => {
        add(meta(seq));
        ring.setAxElements({
          ...table(seq),
          elements: [
            { ...table(seq).elements[0]!, name, bounds: [100, 100, 50, 50] },
          ],
        });
      };
      const { planner, commands, add, ring } = fixture(
        async function* () {
          if (phase === "planning") put(3, "Other");
          yield "click 50 50\npress tab\n";
        },
        {
          sendConfirmRequest(id) {
            put(3, "Other");
            queueMicrotask(() =>
              planner.handleConfirmResponse({ confirm_id: id, approved: true }),
            );
          },
        },
      );
      put(2, phase === "planning" ? "Next" : "Send");
      const result = await planner.runTurn(params);
      expect(result.records[0]?.commandResult?.code).toBe("stale_context");
      expect(commands).toHaveLength(0);
      expect(result.ok).toBe(false);
    },
  );

  it("rejects an unknown guide target even after drawing a valid marker", async () => {
    const labels: string[] = [];
    const { planner } = fixture(
      async function* () {
        yield 'point #1 "First"\npoint #9 "Missing"\ndone "bad"\n';
      },
      { sendInkDraw: (draw) => labels.push(draw.text ?? "") },
    );
    const result = await planner.runTurn({ ...params, mode: "guide" });
    expect(labels).toEqual(["First"]);
    expect(result.ok).toBe(false);
    expect(result.records[1]?.commandResult?.code).toBe("stale_context");
  });

  it("does not send cached controls to another instance of the same app", async () => {
    const { planner, commands, add } = fixture(async function* () {
      add(meta(2, { capture_pid: 11 }));
      yield "click 20 70\npress #1\n";
    });
    const result = await planner.runTurn(params);
    expect(commands).toHaveLength(0);
    expect(result.records[0]?.commandResult?.code).toBe("stale_context");
    expect(result.ok).toBe(false);
    expect(result.telemetry?.ttfaMs).toBeUndefined();
  });

  it.each([
    ["inspect 50 50 80 90\nclick 20 30", false],
    ["click 20 30\ninspect 50 50 80 90", false],
    ["inspect 50 50 80 90\nclick 20 30", true],
    ["click 20 30\ninspect 50 50 80 90", true],
  ] as const)(
    "checks the screen after a mixed inspection %s with fresh pixels %s",
    async (actions, fresh) => {
      const seen: number[] = [];
      const { planner, add, ring } = fixture(
        async function* (input) {
          seen.push(input.frameMeta!.seq);
          if (input.turnNumber === 1) yield actions + '\ndone "premature"\n';
          else {
            expect(input.inspectJpeg).toBeUndefined();
            yield 'done "checked"';
          }
        },
        {
          sendCommands(d) {
            const inspect = d.cmds[0]?.verb === "inspect";
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 205,
              crop_jpeg_base64: inspect ? "AQ==" : undefined,
            });
            if (!inspect) {
              add(meta(2));
              if (fresh) {
                add(meta(3));
                ring.setAxElements(table(3));
              }
            }
            return true;
          },
          sendInspectRequest() {
            return false;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(seen).toEqual(fresh ? [1, 3] : [1]);
      expect(result.ok).toBe(fresh);
      if (fresh) expect(result.doneSummary).toBe("checked");
      else expect(result.errorCode).toBe("no_post_action_frame");
    },
  );

  it.each([false, true])(
    "publishes completion only after a successful stream (failed=%s)",
    async (failed) => {
      const labels: string[] = [];
      const { planner } = fixture(
        async function* () {
          yield 'done "checked"\n';
          await new Promise<void>((resolve) => setImmediate(resolve));
          labels.push("end");
          if (failed) throw new Error("Connection closed");
        },
        {
          sendLabelUpdated(state) {
            labels.push(state);
          },
        },
      );
      const result = await planner.runTurn(params);
      expect(result.ok).toBe(!failed);
      expect(labels.slice(-2)).toEqual(["end", failed ? "error" : "done"]);
      expect(labels.filter((state) => state === "done")).toHaveLength(
        failed ? 0 : 1,
      );
    },
  );

  it.each([true, false])(
    "fails a disconnected typing stream (receipts=%s)",
    async (awaitCommandResults) => {
      const sent: ComputerCommandsData[] = [];
      const { planner } = fixture(
        async function* () {
          yield 'type "Hello there"\n';
        },
        {
          sendCommands(data) {
            sent.push(data);
            return false;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        requiresVision: false,
        enableLiveTyping: true,
        awaitCommandResults,
      });
      expect(result.ok).toBe(false);
      expect(result.records.some((record) => record.executed)).toBe(false);
      if (awaitCommandResults) {
        expect(sent[0]?.cmds[0]?.verb).toBe("type");
        expect(result.records[0]?.commandResult?.error).toBe(
          "command_not_sent",
        );
      }
    },
  );

  it.each(["wait 500", "inspect 10 10 60 60"])(
    "rejects same-step completion after %s when the observation is missing",
    async (line) => {
      const { planner } = fixture(async function* (input) {
        if (input.turnNumber === 1) yield line + '\ndone "premature"\n';
        else yield 'done "still stale"';
      });
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(false);
      expect(result.telemetry?.turnsUsed).toBe(1);
      expect(result.records.map((r) => r.command.verb)).not.toContain("done");
    },
  );

  it.each(["wait 500", "inspect 10 10 60 60"])(
    "shows the result of %s to the next model step before accepting done",
    async (line) => {
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield line + '\ndone "premature"\n';
          else {
            expect(input.confirmedCommands).toEqual([line]);
            if (line === "wait 500") expect(input.frameMeta?.seq).toBe(3);
            else expect(input.inspectJpeg?.[0]).toBe(42);
            yield 'done "checked"';
          }
        },
        {
          sendCommands(d) {
            const inspect = d.cmds[0]?.verb === "inspect";
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              completed_monotonic_ms: 205,
              crop_jpeg_base64: inspect ? "Kg==" : undefined,
            });
            if (!inspect) {
              add(meta(3));
              ring.setAxElements(table(3));
            }
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result).toMatchObject({ ok: true, doneSummary: "checked" });
    },
  );

  it("keeps the receipt budget available after a fixed ten-second wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let sleepMode: ComputerCommandsData["sleep_mode"];
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield "click 50 50\nwait 10000\n";
          else yield 'done "verified"';
        },
        {
          sendCommands(d) {
            if (d.cmds[0]?.verb === "wait") {
              sleepMode = d.sleep_mode;
              setTimeout(() => {
                planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
                add(meta(3));
                ring.setAxElements(table(3));
              }, 10_010);
            } else {
              planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
            }
            return true;
          },
        },
        15_000,
      );
      const pending = planner.runTurn({ ...params, maxTurns: 2 });
      await vi.advanceTimersByTimeAsync(10_020);
      expect(sleepMode).toBe("fixed");
      expect(await pending).toMatchObject({
        ok: true,
        doneSummary: "verified",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a long wait immediately and ignores the late receipt", async () => {
    const sent: string[] = [];
    const { planner } = fixture(
      async function* () {
        yield "wait 10000\nclick 50 50\n";
      },
      {
        sendCommands(d) {
          sent.push(d.cmd_id);
          queueMicrotask(() => planner.cancelActiveTurn("user_takeover"));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.cancelledReason).toBe("user_takeover");
    expect(sent).toHaveLength(1);
    expect(planner.handleCommandResult({ cmd_id: sent[0]!, ok: true })).toBe(
      false,
    );
  });

  it("ignores unrelated inspect responses and uses only the matched high resolution image", async () => {
    const { planner, add } = fixture(
      async function* (input) {
        if (input.turnNumber === 1) yield "inspect 50 50 80 90\n";
        else {
          expect(input.frameMeta?.width).toBe(2000);
          expect(input.frameJpeg?.[0]).toBe(4);
          expect(input.inspectJpeg).toBeUndefined();
          yield 'done "read"';
        }
      },
      {
        sendInspectRequest(d) {
          add(meta(2, { request_id: "other", tile_budget_tier: "inspect" }));
          add(meta(3));
          setImmediate(() =>
            add(
              meta(4, {
                request_id: d.request_id,
                tile_budget_tier: "inspect",
                width: 2000,
              }),
            ),
          );
          return true;
        },
      },
    );
    expect(
      (await planner.runTurn({ ...params, maxTurns: 2 })).doneSummary,
    ).toBe("read");
  });

  it.each(["skipped", "error"] as const)(
    "halts the batch and rejects done on an old screen after status %s",
    async (status) => {
      let sent = 0;
      let turns = 0;
      const { planner, add } = fixture(
        async function* () {
          turns++;
          if (turns === 1) yield 'click 42 37\npress tab\ndone "no"\n';
          else yield 'done "not verified"\n';
        },
        {
          sendCommands(d) {
            sent++;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: status === "skipped",
              status,
              completed_monotonic_ms: 205,
            });
            add(meta(2));
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(turns).toBe(1);
      expect(sent).toBe(1);
      expect(result.ok).toBe(false);
      expect(result.records[0]?.executed).toBe(false);
      expect(result.telemetry?.ttfaMs).toBeUndefined();
    },
  );

  it.each(['done "bad"', "click 42 37", "inspect 50 50 80 90"])(
    "does not accept %s as proof of recovery without new pixels",
    async (line) => {
      const sent: string[] = [];
      const { planner } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield "click 42 37\n";
          else if (input.turnNumber === 2) yield line + "\n";
          else yield 'done "still unverified"';
        },
        {
          sendCommands(d) {
            const verb = d.cmds[0]!.verb;
            sent.push(verb);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: verb === "inspect",
            });
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        requiresVision: false,
        maxTurns: 3,
      });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("command_failed");
      expect(sent).toEqual(
        line.startsWith("inspect") ? ["click", "inspect"] : ["click"],
      );
    },
  );

  it("stops when cancellation arrives before the input interruption", async () => {
    const sent: string[] = [];
    const { planner, add } = fixture(
      async function* () {
        yield 'wait 5000\nclick 80 70\ndone "bad"';
      },
      {
        sendCommands(d) {
          sent.push(d.cmds[0]!.verb);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: false,
            status: "skipped",
            code: "cancelled",
            completed_monotonic_ms: 205,
          });
          add(meta(3));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.cancelledReason).toBe("command_cancelled");
    expect(result.ok).toBe(false);
    expect(sent).toEqual(["wait"]);
  });

  it("replans from a fresh observation after a known failure", async () => {
    const { planner, add, ring } = fixture(
      async function* (input) {
        if (input.turnNumber === 1) yield "click 50 50\n";
        else {
          expect(input.frameMeta?.seq).toBe(3);
          expect(input.axElements?.frame_seq).toBe(3);
          expect(input.feedback?.length).toBeGreaterThan(0);
          yield 'done "verified"';
        }
      },
      {
        sendCommands(d) {
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: false,
            status: "skipped",
            code: "stale_context",
            completed_monotonic_ms: 205,
          });
          add(meta(3));
          ring.setAxElements(table(3));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(result.telemetry?.steps?.[0]?.postFrameSeq).toBe(3);
  });

  it("checks the held modifier at execution and refuses a late confirmation", async () => {
    let confirm = "";
    const { planner, commands } = fixture(
      async function* () {
        yield "hold cmd\npress return\npress tab\n";
      },
      {
        sendConfirmRequest(id) {
          const approved = confirm === "";
          confirm = id;
          queueMicrotask(() =>
            planner.handleConfirmResponse({ confirm_id: id, approved }),
          );
        },
      },
    );
    const result = await planner.runTurn(params);
    expect(result.cancelledReason).toBe("confirm_denied");
    expect(result.records[1]?.verdict.rule).toBe("rule3_always_confirm");
    expect(confirm).not.toBe("");
    expect(
      planner.handleConfirmResponse({ confirm_id: confirm, approved: true }),
    ).toBe(false);
    expect(commands.map((c) => c.cmds[0]?.verb)).toEqual(["hold", "release"]);
  });

  it("releases old holds before the next task even while its generator is still open", async () => {
    const sent: string[] = [];
    let closeOld!: () => void;
    let closeNew!: () => void;
    let releaseId = "";
    const oldStream = new Promise<void>((resolve) => {
      closeOld = resolve;
    });
    const newStream = new Promise<void>((resolve) => {
      closeNew = resolve;
    });
    const { planner } = fixture(
      async function* (input) {
        if (input.userText === "first") {
          yield "hold a\n";
          await oldStream;
        } else {
          yield "hold b\n";
          await newStream;
        }
      },
      {
        sendCommands(d) {
          const line = d.cmds[0]!.line;
          sent.push(line);
          if (line === "release all" && !releaseId) releaseId = d.cmd_id;
          else planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
          return true;
        },
      },
    );
    const first = planner.runTurn({ ...params, userText: "first" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = planner.runTurn({ ...params, userText: "second" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeAck = [...sent];
    planner.handleCommandResult({ cmd_id: releaseId, ok: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    closeOld();
    const oldResult = await first;
    const afterOldExit = [...sent];
    closeNew();
    await second;
    expect(oldResult.cancelledReason).toBe("superseded_by_new_turn");
    expect(beforeAck).toEqual(["hold a", "release all"]);
    expect(afterOldExit).toEqual(["hold a", "release all", "hold b"]);
    expect(sent).toEqual([...afterOldExit, "release all"]);
  });

  it.each(["cancelled", "skipped"])(
    "does not start a replacement when input release is %s",
    async (scenario) => {
      const planned: string[] = [];
      let releaseId = "";
      const { planner } = fixture(
        async function* (input) {
          planned.push(input.userText);
          yield input.userText === "first" ? "hold a\n" : 'done "verified"';
        },
        {
          sendCommands(d) {
            if (d.cmds[0]?.verb === "release") releaseId = d.cmd_id;
            else planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
            return true;
          },
        },
      );
      await planner.runTurn({ ...params, userText: "first" });
      const second = planner.runTurn({ ...params, userText: "second" });
      if (scenario === "skipped") {
        planner.handleCommandResult({
          cmd_id: releaseId,
          ok: true,
          status: "skipped",
        });
        expect((await second).cancelledReason).toBe("input_release_failed");
      } else {
        planner.cancelActiveTurn("user_takeover");
        expect((await second).cancelledReason).toBe("user_takeover");
        const third = planner.runTurn({ ...params, userText: "third" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(planned).toEqual(["first"]);
        expect(
          planner.handleCommandResult({ cmd_id: releaseId, ok: true }),
        ).toBe(true);
        expect((await third).ok).toBe(true);
      }
      expect(planned).not.toContain("second");
    },
  );

  it("stops after an unconfirmed write before dispatching a dependent action", async () => {
    const sent: string[] = [];
    let calls = 0;
    const { planner, add } = fixture(
      async function* () {
        calls++;
        yield 'type #1 "sample"\npress tab\ndone "bad"';
      },
      {
        sendCommands(data) {
          sent.push(data.cmds[0]!.verb);
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: false,
            status: "error",
            code: "effect_unknown",
          });
          add(meta(3));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 3 });
    expect(sent).toEqual(["type"]);
    expect(calls).toBe(1);
    expect(result).toMatchObject({ ok: false, errorCode: "effect_unknown" });
  });

  it("never retries an unacknowledged action even if a fresh frame arrives", async () => {
    let turns = 0;
    const { planner, add } = fixture(
      async function* () {
        turns++;
        yield 'click 80 70\ndone "bad"';
      },
      {
        sendCommands() {
          add(meta(3));
          return true;
        },
      },
    );
    const res = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(turns).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("command_result_timeout");
    expect(res.records[0]?.commandResult?.error).toBe("command_result_timeout");
  });

  it.each([
    [undefined, 10, true],
    [4, 4, false],
  ] as const)(
    "lets a continuous task verify after eight actions and respects a caller limit of %s",
    async (limit, expectedRounds, verified) => {
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      let rounds = 0;
      adapter.planStream = async function* (input) {
        rounds++;
        expect(input.frameMeta?.seq).toBe(rounds);
        yield rounds === 10
          ? 'done "verified"'
          : "click " + (400 + rounds) + " 320";
      };
      const { planner, add, ring } = fixture(adapter.planStream, {
        sendCommands(d) {
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: rounds * 100 + 10,
          });
          add(meta(rounds + 1));
          ring.setAxElements(table(rounds + 1));
          return true;
        },
      });
      planner.setModelAdapter(adapter);
      const result = await planner.runTurn({ ...params, maxTurns: limit });
      expect(rounds).toBe(expectedRounds);
      expect(result.ok).toBe(verified);
      if (!verified) expect(result.errorCode).toBe("unverified_result");
    },
  );

  it.each([
    [true, "", 1],
    [false, "", 0],
    [true, "Private instructions", 0],
  ] as const)(
    "prepares only enabled stock Astra before a companion connects (%s, %s)",
    async (enabled, systemPrompt, calls) => {
      const model = new CodexCliModelAdapter({
        model: "gpt-6.3-astra",
        supportsVision: true,
      });
      const prepare = vi.spyOn(model, "prepare").mockImplementation(() => {});
      const engine = new SkydiveEngine({
        enabled,
        settings: {
          provider: model.provider,
          modelName: model.model,
          systemPrompt,
          mode: "drive",
        },
        modelAdapter: model,
      });
      vi.spyOn(engine.server, "start").mockResolvedValue("test");
      try {
        await engine.start();
        expect(prepare).toHaveBeenCalledTimes(calls);
        if (calls)
          expect(prepare).toHaveBeenCalledWith({
            mode: "drive",
            coordinateSpace: "pixels",
            systemPrompt: undefined,
          });
      } finally {
        await engine.stop();
      }
    },
  );

  it("still supports offline dry-run diagnostics", async () => {
    const engine = new SkydiveEngine({
      settings: { provider: "fake", mode: "guide" },
    });
    expect((await engine.runDryRunCheck()).ok).toBe(true);
    await engine.stop("shutdown");
  });
});

function choices(
  seq: number,
  label = seq % 2 ? "Leaf" : "Pine",
): AxElementsData {
  const options = seq % 2 ? ["Leaf", "Pine"] : ["Pine", "Leaf"];
  return {
    ...table(seq),
    elements: [
      {
        n: 21,
        role: "AXHeading",
        name: "Pick " + label,
        enabled: true,
        bounds: [200, 160, 240, 48],
        actions: [],
      },
      {
        n: 25,
        role: "AXWindow",
        name: "Panel",
        bounds: [100, 100, 680, 440],
        actions: [],
      },
      ...options.map((name, i) => ({
        // Chrome can expose a named button without AXPress on its first scan.
        n: seq * 2 + i,
        role: "AXButton",
        name,
        enabled: true,
        bounds: [200 + i * 120, 240, 100, 44] as const,
        actions: ["AXShowMenu"],
      })),
    ],
  };
}

function menu(seq: number): AxElementsData {
  const [heading, top, bottom] = [
    ["Home", "Settings", "History"],
    ["Settings", "General", "Fonts"],
    ["Fonts", "Spacing", "Style"],
    ["Spacing", "Short", "Tall"],
  ][seq - 1]!;
  const base = { actions: [], enabled: true };
  const press = { role: "AXButton", actions: ["AXPress"], enabled: true };
  return {
    ...table(seq),
    elements: [
      {
        ...base,
        n: 1,
        role: "AXWindow",
        name: "Test",
        bounds: [100, 100, 800, 450],
      },
      {
        ...base,
        n: 2,
        role: "AXWebArea",
        name: "Navigation",
        bounds: [100, 140, 800, 390],
      },
      {
        ...base,
        n: 4,
        role: "AXHeading",
        name: heading!,
        bounds: [200, 175, 440, 44],
      },
      { ...press, n: 7, name: top!, bounds: [200, 240, 440, 44] },
      { ...press, n: 8, name: bottom!, bounds: [200, 290, 440, 44] },
    ],
  };
}

describe("Bounded menu navigation", () => {
  async function navigate(
    change: (next: AxElementsData) => AxElementsData = (next) => next,
    line = 'path #7 "Fonts" "Spacing"',
    legacy = false,
    userText = "Settings > Fonts > Spacing",
  ) {
    const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
    const sent: ComputerCommandsData[] = [];
    const planned: number[] = [];
    const scans: number[] = [];
    const { planner, add, ring } = fixture(adapter.planStream, {
      sendCommands(d) {
        sent.push(d);
        planner.handleCommandResult({
          cmd_id: d.cmd_id,
          ok: true,
          status: "succeeded",
          completed_monotonic_ms: d.frame_seq * 100 + 10,
        });
        const next = d.frame_seq + 1;
        add(meta(next));
        ring.setAxElements(next === 2 ? change(menu(next)) : menu(next));
        return true;
      },
      sendInspectRequest(d) {
        if (d.ax_frame_seq !== 2) return false;
        scans.push(d.ax_frame_seq);
        ring.setAxElements({ ...menu(2), table_id: "late" });
        return true;
      },
    });
    planner.setModelAdapter(adapter);
    if (legacy) add(meta(2, { can_verify_choice: undefined }));
    ring.setAxElements(menu(legacy ? 2 : 1));
    adapter.planStream = async function* (input) {
      planned.push(input.frameMeta!.seq);
      if (planned.length === 1)
        expect(input.pathFollow).toBe(legacy ? undefined : true);
      yield planned.length === 1 ? line : 'done "checked"';
    };
    const result = await planner.runTurn({
      ...params,
      userText,
      maxTurns: 4,
    });
    return { sent, planned, scans, result };
  }

  it("resolves each label in a new menu and leaves verification to the model", async () => {
    const { result, sent, planned } = await navigate();
    expect(result.ok).toBe(true);
    expect(planned).toEqual([1, 4]);
    expect(sent.map((d) => d.cmds.map((cmd) => cmd.element))).toEqual(
      [7, 8, 7].map((index, i) => [
        { index, table_id: "table-" + (i + 1), cue_index: 4 },
      ]),
    );
  });

  it("reads again when a row disappears before the heading updates", async () => {
    const { sent, scans } = await navigate((page) => ({
      ...page,
      elements: menu(1).elements.slice(0, -1),
    }));
    expect(scans).toEqual([2]);
    expect(sent.map((d) => d.frame_seq)).toEqual([1, 2, 3]);
    expect(sent[1]?.cmds[0]?.element?.table_id).toBe("late");
  });

  it("also refreshes when the new heading precedes the new rows", async () => {
    const { sent, scans } = await navigate((page) => ({
      ...page,
      elements: [...page.elements.slice(0, 3), ...menu(1).elements.slice(3)],
    }));
    expect(scans).toEqual([2]);
    expect(sent.map((d) => d.frame_seq)).toEqual([1, 2, 3]);
  });

  it.each(["", "This change is permanent"])(
    "stops on a separate message, including unnamed text",
    async (name) => {
      const { sent, planned } = await navigate((page) => ({
        ...page,
        elements: [
          ...page.elements,
          {
            n: 10,
            role: "AXStaticText",
            name,
            bounds: [220, 360, 300, 40],
            actions: [],
          },
        ],
      }));
      expect(sent).toHaveLength(1);
      expect(planned).toEqual([1, 2]);
    },
  );

  it.each([
    "Open Settings only",
    "Fonts > Spacing",
    "Settings > Spacing > Fonts",
    "Settings > Fonts > Spacings",
  ])(
    "rejects destinations added or reordered by the model: %s",
    async (request) => {
      const { sent } = await navigate(undefined, undefined, false, request);
      expect(sent).toHaveLength(0);
    },
  );

  it.each([
    ["wrong heading", 4, { name: "Help" }],
    ["duplicate", 7, { name: "Fonts" }],
    ["missing", 8, { name: "Font" }],
    ["disabled", 8, { enabled: false }],
    ["sensitive", 7, { name: "Delete" }],
    ["another window", 1, { name: "Other" }],
    ["new web area", 2, { name: "Other" }],
    ["another heading", 7, { role: "AXHeading", actions: [] }],
    ["form", 7, { role: "AXTextField", actions: [] }],
    ["dialog", 7, { role: "AXSheet", actions: [] }],
  ] as const)("stops before clicking on %s", async (_, n, changes) => {
    const { sent, planned } = await navigate((page) => ({
      ...page,
      elements: page.elements.map((e) =>
        e.n === n ? { ...e, ...changes } : e,
      ),
    }));
    expect(sent).toHaveLength(1);
    expect(planned).toEqual([1, 2]);
  });

  it.each([
    "path #7 Fonts",
    'path #7 "Fonts" "Fonts"',
    'path #7 "History"',
    'path #7 "Delete"',
    'path #7 "Fonts" "Spacing" "Tall"',
    'path #2 "Fonts"',
  ])("rejects invalid paths without partial input: %s", async (line) => {
    const { sent } = await navigate(undefined, line);
    expect(sent).toHaveLength(0);
  });

  it("requires a companion that validates the cue at mouse down", async () => {
    const { sent } = await navigate(undefined, 'path #8 "Spacing"', true);
    expect(sent).toHaveLength(0);
  });
});

describe("Model-authorized matching", () => {
  it.each(["late", "mixed"] as const)(
    "pairs %s browser controls with post-action pixels without a second capture",
    async (kind) => {
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      const sends: number[] = [],
        refreshed: number[] = [];
      const { planner, add, ring } = fixture(adapter.planStream, {
        sendCommands(d) {
          sends.push(d.frame_seq);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: d.frame_seq * 100 + 10,
          });
          add(meta(d.frame_seq + 1));
          const page = choices(d.frame_seq, "Leaf");
          ring.setAxElements({
            ...page,
            elements:
              kind === "mixed" && sends.length === 1
                ? page.elements.map((e) =>
                    e.role === "AXButton" ? { ...e, name: "Pine" } : e,
                  )
                : page.elements,
            frame_seq: d.frame_seq + 1,
            table_id: "post-" + d.frame_seq,
          });
          return true;
        },
        sendInspectRequest(d) {
          expect(d.ax_frame_seq).toBe(2);
          refreshed.push(d.ax_frame_seq!);
          ring.setAxElements({ ...choices(2, "Pine"), table_id: "late" });
          return true;
        },
      });
      planner.setModelAdapter(adapter);
      ring.setAxElements(choices(1));
      adapter.planStream = async function* (input) {
        yield input.turnNumber === 1 ? "follow #21 #2 2" : 'done "checked"';
      };
      const result = await planner.runTurn({ ...params, maxTurns: 3 });
      expect(result.ok).toBe(true);
      expect(sends).toEqual([1, 2]);
      expect(refreshed).toEqual([2]);
    },
  );

  it("dispatches one fresh, checked click per changing cue, then returns to Astra for verification", async () => {
    const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
    const modelFrames: number[] = [];
    const sent: ComputerCommandsData[] = [];
    const { planner, add, ring } = fixture(adapter.planStream, {
      sendCommands(d) {
        sent.push(d);
        const next = sent.length + 1;
        planner.handleCommandResult({
          cmd_id: d.cmd_id,
          ok: true,
          status: "succeeded",
          completed_monotonic_ms: next * 100 - 5,
        });
        add(meta(next));
        ring.setAxElements(choices(next));
        return true;
      },
    });
    planner.setModelAdapter(adapter);
    ring.setAxElements(choices(1));
    adapter.planStream = async function* (input) {
      modelFrames.push(input.frameMeta!.seq);
      if (modelFrames.length === 1) {
        expect(input.followLimit).toBe(3);
        yield "fol";
        yield 'low #21 #2 3\nclick 20 20\ndone "early"';
      } else {
        expect(input.followLimit).toBeUndefined();
        expect(input.feedback?.at(-1)).toContain("3 of 3");
        yield 'done "observed"';
      }
    };
    const result = await planner.runTurn({ ...params, maxTurns: 4 });
    expect(result.ok).toBe(true);
    expect(modelFrames).toEqual([1, 4]);
    expect(sent.map((d) => d.cmds[0]?.element)).toEqual([
      { table_id: "table-1", index: 2, cue_index: 21 },
      { table_id: "table-2", index: 4, cue_index: 21 },
      { table_id: "table-3", index: 6, cue_index: 21 },
    ]);
    expect(result.telemetry?.steps?.map((s) => s.source)).toEqual([
      "model",
      "follow",
      "follow",
      "model",
    ]);
    expect(result.telemetry?.steps?.[1]?.modelMs).toBeUndefined();
  });

  it.each([
    "unseen",
    "duplicate",
    "different cue",
    "unchanged",
    "old scan",
    "stale",
    "timeout",
    "takeover",
    "sensitive",
    "over budget",
    "invalid binding",
    "incomplete",
    "no receipt clock",
    "unpaired frame",
    "overlay",
    "other window",
    "disconnected group",
  ] as const)("does not continue on %s", async (scenario) => {
    const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
    let calls = 0,
      actions = 0;
    const { planner, add, ring } = fixture(adapter.planStream, {
      sendCommands(d) {
        actions++;
        if (scenario === "takeover") {
          planner.cancelActiveTurn("user_takeover");
          return true;
        }
        if (scenario !== "timeout")
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms:
              scenario === "no receipt clock" ? undefined : 160,
          });
        add(meta(2));
        let next = choices(2, scenario === "unchanged" ? "Leaf" : "Pine");
        if (scenario === "unseen")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.name === "Leaf" ? { ...e, name: "New" } : e,
            ),
          };
        if (scenario === "duplicate")
          next = {
            ...next,
            elements: [...next.elements, { ...next.elements[1]!, n: 12 }],
          };
        if (scenario === "different cue")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.n === 21 ? { ...e, name: "Skip Pine" } : e,
            ),
          };
        if (scenario === "sensitive")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.name === "Leaf" ? { ...e, name: "Delete" } : e,
            ),
          };
        if (scenario === "unpaired frame") add(meta(3));
        if (scenario === "overlay")
          next = {
            ...next,
            elements: [
              ...next.elements,
              {
                n: 84,
                role: "AXLink",
                name: "Delete",
                enabled: true,
                bounds: [220, 240, 50, 40],
                actions: ["AXPress"],
              },
            ],
          };
        if (scenario === "other window")
          next = {
            ...next,
            elements: [
              ...next.elements,
              {
                n: 85,
                role: "AXWindow",
                name: "Other",
                bounds: [110, 110, 300, 300],
                actions: [],
              },
            ],
          };
        if (scenario === "disconnected group")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.name === "Pine" ? { ...e, bounds: [500, 300, 100, 44] } : e,
            ),
          };
        if (scenario === "incomplete") next = { ...next, truncated: true };
        if (scenario !== "old scan") ring.setAxElements(next);
        return true;
      },
    });
    planner.setModelAdapter(adapter);
    ring.setAxElements(choices(1));
    adapter.planStream = async function* () {
      if (++calls > 1) {
        yield 'done "stopped"';
        return;
      }
      if (scenario === "stale") {
        yield "follow ";
        add(meta(2));
        ring.setAxElements(choices(2));
        yield "#21 #2 3";
      } else {
        yield scenario === "over budget"
          ? "follow #21 #2 4"
          : scenario === "invalid binding"
            ? "follow #21 #3 2"
            : "follow #21 #2 3";
      }
    };
    const result = await planner.runTurn({ ...params, maxTurns: 4 });
    expect(actions).toBe(
      ["stale", "invalid binding", "over budget"].includes(scenario) ? 0 : 1,
    );
    if (scenario === "timeout" || scenario === "takeover")
      expect(result.ok).toBe(false);
    else expect(calls).toBe(2);
  });
});

function drawing(seq: number, change = false): AxElementsData {
  return {
    ...table(seq),
    elements: [
      {
        n: 1,
        role: "AXWindow",
        name: "Window",
        bounds: [100, 100, 800, 450],
        actions: [],
      },
      {
        n: 2,
        role: "AXWebArea",
        name: "Panel",
        bounds: [120, 122, change ? 700 : 740, 380],
        actions: [],
      },
    ],
  };
}

describe("On-device text observations", () => {
  it.each([
    "unavailable",
    "short budget",
    "shrunk",
    "overlap",
    "late resize",
  ] as const)(
    "binds a revised answer only to an unchanged canvas and keeps a verification step (%s)",
    async (condition) => {
      const model = new CodexCliModelAdapter({ model: "gpt-6.2-sol" });
      const seen: number[] = [];
      const { planner, ring, add, commands } = fixture(model.planStream);
      planner.setModelAdapter(model);
      function panel(seq: number, shrink = false) {
        const base = drawing(seq, shrink);
        ring.setAxElements({
          ...base,
          elements: [
            ...base.elements,
            {
              n: 4,
              role: "AXWindow",
              name: "Controls",
              actions: [],
              bounds: [
                106,
                condition === "overlap" ? 130 : 100,
                65,
                15,
              ] as const,
            },
          ],
        });
      }
      add(meta(2, { can_read_labels: true }));
      panel(2);
      model.planStream = async function* (input) {
        const seq = input.frameMeta!.seq;
        seen.push(seq);
        if (seq === 2) {
          expect(input.visualFollow).toBe(
            condition === "overlap" ? undefined : true,
          );
          add(meta(3, { can_read_labels: true, replaced_surface_seq: 2 }));
          panel(3, condition === "shrunk");
          await new Promise<void>((r) => setImmediate(r));
          if (!input.generationSignal?.aborted) yield 'done "no update"';
          return;
        }
        if (seq === 3) {
          if (condition === "short budget" || condition === "shrunk") {
            expect(input.canvasReplacement).toBeUndefined();
            yield 'done "fresh"';
            return;
          }
          expect(input.canvasReplacement?.frame).toBe(input.frameMeta);
          add(meta(4, { can_read_labels: true }));
          panel(4, true);
          if (condition === "unavailable") throw new CodexUpdateUnavailable();
          yield "click 1486 230";
          return;
        }
        expect(seq).toBe(4);
        expect(input.canvasReplacement).toBeUndefined();
        yield 'done "rechecked"';
      };
      const result = await planner.runTurn({
        ...params,
        maxTurns: condition === "short budget" ? 3 : 5,
      });
      expect(commands).toEqual([]);
      expect(seen).toEqual(
        condition === "overlap"
          ? [2]
          : condition === "late resize" || condition === "unavailable"
            ? [2, 3, 4]
            : [2, 3],
      );
      expect(result.ok).toBe(true);
    },
  );

  it.each([
    "replacement",
    "partial",
    "started",
    "different owner",
    "inspection",
    "unrelated",
  ] as const)(
    "only abandons an untouched answer on verified canvas replacement (%s)",
    async (condition) => {
      const model = new CodexCliModelAdapter({ model: "gpt-6.2-sol" });
      const seen: number[] = [];
      const { planner, ring, add, commands } = fixture(model.planStream);
      planner.setModelAdapter(model);
      add(meta(2, { can_read_labels: true }));
      ring.setAxElements(drawing(2));
      model.planStream = async function* (input) {
        const seq = input.frameMeta!.seq;
        seen.push(seq);
        if (seq === 2) {
          expect(input.visualFollow).toBe(true);
          if (condition === "started") yield "done ";
          add(
            meta(3, {
              replaced_surface_seq: condition === "unrelated" ? 1 : 2,
              capture_pid: condition === "different owner" ? 11 : 10,
              request_id: condition === "inspection" ? "scan" : undefined,
            }),
            condition !== "partial",
          );
          await new Promise<void>((r) => setImmediate(r));
          if (input.generationSignal?.aborted) return;
          yield condition === "started" ? '"complete"' : 'done "unchanged"';
          return;
        }
        expect(input.axElements).toBeUndefined();
        add(meta(4, { replaced_surface_seq: 3 }));
        await new Promise<void>((r) => setImmediate(r));
        yield 'done "new"';
      };
      const result = await planner.runTurn({ ...params, maxTurns: 5 });
      expect(result.ok).toBe(true);
      expect(seen).toEqual(condition === "replacement" ? [2, 3] : [2]);
      expect(commands).toEqual([]);
    },
  );

  it.each([
    "matched",
    "combined",
    "tall word",
    "new image",
    "image moved",
    "second refusal",
    "unspecified stale",
    "ambiguous",
    "new label",
    "new surface",
    "old cue",
    "no labels",
    "one request",
    "unexpected heading",
    "wrong name",
    "wrong tile",
    "takeover",
    "changed layout",
    "changed text",
    "overlap",
    "other controls",
    "changed app",
    "sensitive",
    "out of bounds",
    "new neighbor",
    "missing receipt",
    "late image",
  ] as const)(
    "checks each visual choice against the current observation: %s",
    async (scenario) => {
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      const frames: number[] = [],
        sent: ComputerCommandsData[] = [];
      let seq = 2,
        scans = 0;
      const previews: number[] = [];
      const { planner, ring, add } = fixture(adapter.planStream, {
        sendLabelUpdated(state, _title, _detail, _table, frame, area) {
          if (!area) return;
          expect(state).toBe("thinking");
          expect(area).toEqual([120, 122, 740, 380]);
          previews.push(frame!);
        },
        sendInspectRequest(d) {
          expect(d.read_labels).toBe(true);
          expect(d.rect).toEqual([120, 122, 740, 380]);
          const first =
            scans++ === 0 ||
            (scans === 2 &&
              ["new image", "second refusal", "unspecified stale"].includes(
                scenario,
              ));
          if (!first && scenario === "takeover") {
            planner.cancelActiveTurn("user_takeover");
            return true;
          }
          const cue = first || scenario === "old cue" ? "Leaf" : "Pine";
          const names = first
            ? ["Leaf", "Pine", "Rose"]
            : ["Rose", "Leaf", "Pine"];
          if (!first && scenario === "new label") names[1] = "Cloud";
          if (scenario === "sensitive") names[1] = "Delete";
          const labels: NonNullable<
            MediaFrameMetaData["visual_labels"]
          >[number][] = [
            {
              text:
                (!first && scenario === "changed text" ? "Skip " : "Pick ") +
                cue,
              bounds: [200, 161, 150, 36],
            },
            ...names.map((text, i) => ({
              text,
              bounds: [200 + 125 * i, 252, 60, 20] as const,
            })),
          ];
          if (!first && scenario === "tall word")
            labels[3] = { text: "Pine", bounds: [450, 246, 60, 32] };
          if (!first && scenario === "ambiguous")
            labels.push({ text: "Pine", bounds: [600, 252, 60, 20] });
          if (!first && scenario === "overlap")
            labels.push({ text: "X", bounds: [460, 255, 15, 12] });
          if (!first && scenario === "new neighbor")
            labels.push({ text: "Delete", bounds: [575, 252, 60, 20] });
          if (!first && scenario === "out of bounds")
            labels[1] = { text: "Rose", bounds: [201, 252, -60, 20] };
          if (!first && scenario === "changed layout")
            labels[3] = { text: "Pine", bounds: [478, 252, 60, 20] };
          const version = ++seq;
          add(
            meta(version, {
              can_read_labels: true,
              request_id: d.request_id,
              visual_labels: scenario === "no labels" ? undefined : labels,
              capture_pid: !first && scenario === "changed app" ? 11 : 10,
            }),
          );
          ring.setAxElements(
            drawing(version, !first && scenario === "new surface"),
          );
          if (!first && scenario === "late image")
            add(meta(++seq, { can_read_labels: true }));
          return true;
        },
        sendCommands(d) {
          sent.push(d);
          const refuse =
            (sent.length === 1 &&
              ["new image", "image moved", "unspecified stale"].includes(
                scenario,
              )) ||
            scenario === "second refusal";
          if (scenario !== "missing receipt")
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: !refuse,
              status: refuse ? "skipped" : "succeeded",
              code: refuse ? "stale_context" : "ok",
              observed:
                refuse && scenario !== "unspecified stale"
                  ? { skipped_before_down: "image_superseded" }
                  : undefined,
              received_monotonic_ms: seq * 100 + 15,
              completed_monotonic_ms: seq * 100 + 20,
            });
          const inline = scenario === "combined" && sent.length === 1;
          add(
            meta(++seq, {
              can_read_labels: true,
              visual_labels: inline
                ? [
                    { text: "Pick Pine", bounds: [200, 161, 150, 36] },
                    { text: "Rose", bounds: [200, 252, 60, 20] },
                    { text: "Leaf", bounds: [325, 252, 60, 20] },
                    { text: "Pine", bounds: [450, 252, 60, 20] },
                  ]
                : undefined,
            }),
          );
          ring.setAxElements(drawing(seq));
          return true;
        },
      });
      add(meta(seq, { can_read_labels: true }));
      const initial = drawing(seq);
      ring.setAxElements(
        scenario === "other controls"
          ? {
              ...initial,
              elements: [
                ...initial.elements,
                {
                  n: 3,
                  role: "AXLink",
                  actions: ["AXPress"],
                  name: "Link",
                  bounds: [200, 252, 20, 20],
                },
              ],
            }
          : initial,
      );
      planner.setModelAdapter(adapter);
      adapter.planStream = async function* (input) {
        frames.push(input.frameMeta!.seq);
        expect(previews).toEqual(scenario === "other controls" ? [] : [2]);
        if (frames.length > 1) {
          expect(input.followLimit).toBeUndefined();
          expect(input.frameMeta!.seq).toBe(seq);
          yield 'done "checked"';
          return;
        }
        if (scenario === "other controls") {
          expect(input.visualFollow).toBeUndefined();
          yield 'done "no choice"';
          return;
        }
        expect(input.visualFollow).toBe(true);
        if (scenario === "one request") {
          yield 'done "observed"';
          return;
        }
        const heading =
          scenario === "unexpected heading"
            ? "Skip Leaf"
            : scenario === "wrong name"
              ? "Pick Pine"
              : "Pick Leaf";
        const name = scenario === "wrong name" ? "Pine" : "Leaf";
        const target = scenario === "wrong tile" ? 520 : 260;
        yield "follow " +
          target +
          ' 324 "' +
          heading +
          '" "' +
          name +
          '" 2\nclick 40 40\ndone "wrong"';
      };
      const result = await planner.runTurn({ ...params, maxTurns: 4 });
      if (scenario === "new image" || scenario === "second refusal") {
        expect(frames).toHaveLength(2);
        expect(sent.map((d) => d.cmds[0]?.target?.x)).toEqual(
          scenario === "new image" ? [230, 230, 480] : [230, 230],
        );
        expect(sent.map((d) => d.frame_seq)).toEqual(
          scenario === "new image" ? [3, 5, 7] : [3, 5],
        );
      } else if (
        scenario === "matched" ||
        scenario === "combined" ||
        scenario === "tall word"
      ) {
        const combined = scenario === "combined";
        expect(scans).toBe(combined ? 1 : 2);
        expect(result.ok).toBe(true);
        expect(frames).toEqual([2, combined ? 5 : 6]);
        expect(sent.map((d) => d.frame_seq)).toEqual([3, combined ? 4 : 5]);
        expect(sent.map((d) => d.cmds[0]?.read_labels_after)).toEqual([
          true,
          undefined,
        ]);
        expect(sent.map((d) => d.cmds[0]?.target?.x)).toEqual([230, 480]);
        expect(result.telemetry?.steps?.map((s) => s.source)).toEqual([
          "model",
          "follow",
          "model",
        ]);
        expect(result.telemetry?.steps?.[0]?.actionFrameSeq).toBe(3);
        expect(result.telemetry?.steps?.[0]?.captureToQueueMs).toBe(15);
        expect(result.telemetry?.steps?.[1]?.modelMs).toBeUndefined();
      } else {
        const skip = [
          "sensitive",
          "unexpected heading",
          "wrong name",
          "wrong tile",
          "one request",
          "other controls",
          "no labels",
        ].includes(scenario);
        expect(sent).toHaveLength(skip ? 0 : 1);
        if (["one request", "other controls"].includes(scenario))
          expect(scans).toBe(0);
        if (["takeover", "missing receipt"].includes(scenario))
          expect(result.ok).toBe(false);
      }
    },
  );
});
