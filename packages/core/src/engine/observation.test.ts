import { describe, expect, it, vi } from "vitest";
import {
  CodexCliModelAdapter,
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

  it("still supports offline dry-run diagnostics", async () => {
    const engine = new SkydiveEngine({
      settings: { provider: "fake", mode: "guide" },
    });
    expect((await engine.runDryRunCheck()).ok).toBe(true);
    await engine.stop("shutdown");
  });
});
