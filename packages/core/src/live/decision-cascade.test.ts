import { it, describe, expect, vi } from "vitest";
import type {
  AxElementEntry,
  AxElementsData,
  ComputerCommandsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import {
  DecisionCascade,
  type JevQuestion,
  type JevScorer,
} from "./decision-cascade.js";
import { LiveLoop } from "./loop.js";
import { CompanionExecutor } from "./companion-executor.js";
import type { LiveFrame, LiveCommand } from "./types.js";

const bundle = "com.apple.iCal";
function control(n: number, name: string, selected = false): AxElementEntry {
  return {
    n,
    name,
    role: "AXRadioButton",
    actions: ["AXPress"],
    bounds: [100 * n, 100, 80, 40],
    enabled: true,
    value: selected ? "1" : "0",
  };
}
function snapshot(
  seq = 1,
  elements: AxElementEntry[] = [
    control(1, "日视图"),
    control(2, "Week"),
    control(3, "月", true),
  ],
) {
  const frame: LiveFrame = {
    seq,
    companionSeq: seq,
    frameGen: 7,
    width: 500,
    height: 400,
    ts: Date.now(),
    jpeg: Uint8Array.of(1, seq, 3),
    activeDisplayId: 1,
    activeDisplayRect: [0, 0, 1000, 800],
  };
  const meta: MediaFrameMetaData = {
    seq,
    frame_gen: 7,
    width: 1000,
    height: 800,
    scale: 1,
    display_id: 1,
    active_display_rect: [0, 0, 1000, 800],
    displays: [],
    cursor: { x: 240, y: 120 },
    frontmost_bundle_id: bundle,
    capture_bundle_id: bundle,
    capture_pid: 7,
  };
  const ax: AxElementsData = {
    frame_seq: seq,
    table_id: "t" + String(seq),
    target_pid: 7,
    target_bundle_id: bundle,
    truncated: false,
    elements,
  };
  return { frame, meta, ax };
}
function vote(task: JevQuestion, label: string, prob = 0.96) {
  const choice =
    Object.keys(task.criteria).find((k) => task.criteria[k]?.includes(label)) ??
    "plan";
  const probabilities = Object.fromEntries(
    Object.keys(task.criteria).map((k) => [
      k,
      k === choice
        ? prob
        : (1 - prob) / (Object.keys(task.criteria).length - 1),
    ]),
  );
  return { choice, probabilities };
}
function setup(score?: JevScorer) {
  const state = snapshot();
  const ac = new AbortController();
  const cascade = new DecisionCascade(() => state, score);
  const plan = (goal = "点击周视图") =>
    cascade.plan(goal, state.frame, "norm1000", ac.signal);
  return { state, cascade, plan, ac };
}
const semantic = "换成一次能看到七天的那种";
describe("closed-set navigation", () => {
  it("maps an exact unique bilingual target through the current display without a model call", async () => {
    const score = vi.fn<JevScorer>();
    const { state, cascade, plan, ac } = setup(score);
    const req = await plan();
    expect(req?.command).toMatchObject({
      verb: "click",
      args: { x: 240, y: 150 },
      observation: { index: 2, tableId: "t1" },
    });
    expect(
      (await cascade.plan("点周视图", state.frame, "pixels", ac.signal))
        ?.command.args,
    ).toMatchObject({ x: 120, y: 60 });
    expect((await plan("打开日历"))?.command.verb).toBe("open_app");
    expect(score).not.toHaveBeenCalled();
    expect(await req?.verified(state.frame)).toBe(false);
    Object.assign(state, snapshot(2));
    expect(req?.current()).toBe(false);
    expect(await req?.verified(state.frame)).toBe(false);
    Object.assign(state, snapshot(3, [control(2, "Week", true)]));
    expect(await req?.verified(state.frame)).toBe(true);
    state.meta = { ...state.meta, frontmost_bundle_id: "other" };
    expect(await req?.verified(state.frame)).toBe(false);
  });
  it("only scores safe labels, requires agreement after permutation, and ignores a stale revision", async () => {
    const score = vi.fn(async (t: JevQuestion) => vote(t, "周视图"));
    const { state, plan } = setup(score);
    state.ax = {
      ...state.ax,
      elements: [...state.ax.elements, control(4, "personal note")],
      selected_text: "sensitive",
    };
    expect((await plan(semantic))?.stage).toEqual("jev-ax");
    expect(score).toHaveBeenCalledTimes(2);
    expect(score.mock.calls[0]![0].criteria).not.toEqual(
      score.mock.calls[1]![0].criteria,
    );
    expect(JSON.stringify(score.mock.calls)).not.toMatch(
      /sensitive|personal|table_id|bounds/,
    );
    score.mockImplementationOnce(async (t) => vote(t, "日视图"));
    expect(await plan(semantic)).toBeUndefined();
    score.mockImplementationOnce(async (t) => {
      Object.assign(state, snapshot(2));
      return vote(t, "周视图");
    });
    expect(await plan(semantic)).toBeUndefined();
  });
  it("refuses low, malformed, interrupted and unavailable scores", async () => {
    const score = vi.fn(async (t: JevQuestion) => vote(t, "周视图", 0.86));
    const { plan, ac } = setup(score);
    expect(await plan(semantic)).toBeUndefined();
    score.mockResolvedValueOnce({ choice: "c0", probabilities: { c0: 1 } });
    expect(await plan(semantic)).toBeUndefined();
    score.mockRejectedValueOnce(new Error("timeout"));
    expect(await plan(semantic)).toBeUndefined();
    score.mockImplementationOnce(async (t) => {
      ac.abort();
      return vote(t, "周视图");
    });
    expect(await plan(semantic)).toBeUndefined();
  });
  it("does not guess among duplicate controls, stale tables, secure or incomplete trees", async () => {
    const { plan, state } = setup();
    const { ax, meta } = state;
    for (const change of [
      { elements: [...ax.elements, control(4, "周视图")] },
      { frame_seq: 0 },
      { target_pid: 8 },
      { truncated: true },
      { elements: [{ ...control(2, "Week"), in_dialog: true }] },
      { elements: [{ ...control(2, "Week"), enabled: false }] },
    ]) {
      state.ax = { ...ax, ...change };
      expect(await plan()).toBeUndefined();
    }
    state.ax = ax;
    for (const change of [
      { secure_input: true },
      { display_id: 2 },
      { frame_gen: 6 },
      { frontmost_bundle_id: "org.other" },
    ]) {
      state.meta = { ...meta, ...change };
      expect(await plan()).toBeUndefined();
    }
  });
  it("leaves conditional, destructive, compound, ambiguous and visual tasks to the original path", async () => {
    const score = vi.fn<JevScorer>();
    const { plan } = setup(score);
    for (const text of [
      "向下滚直到找到明天的会议",
      "点击发送",
      "不要点击周视图",
      "把日历切到周视图，然后删除日程",
      "请点击日历上的12月25日",
      "先点日视图再点周视图",
      "点击周视图，不对，月视图",
      "滚一下",
      "请点击设置",
      "点今天",
      "点击周视图两次",
    ]) {
      expect(await plan(text), text).toBeUndefined();
    }
    expect(score).not.toHaveBeenCalled();
  });
  it("requires a unique scroll area and matching scroll direction in the new observation", async () => {
    const pane: AxElementEntry = {
      n: 1,
      role: "AXScrollArea",
      name: "",
      actions: [],
      bounds: [100, 80, 800, 600],
    };
    const page = (seq: number, value: string) =>
      snapshot(seq, [
        pane,
        {
          n: 2,
          role: "AXScrollBar",
          name: "",
          bounds: [885, 80, 15, 600],
          actions: [],
          value,
        },
      ]);
    const { state, plan } = setup(async (t) => vote(t, "向上滚动"));
    Object.assign(state, page(1, "0.5"));
    expect((await plan("往回翻一点"))?.stage).toBe("jev-scroll");
    const req = await plan("往下滚半页");
    expect(req?.command.args).toMatchObject({ dx: 0, dy: 300 });
    Object.assign(state, page(2, "0.3"));
    expect(await req?.verified(state.frame)).toBe(false);
    Object.assign(state, page(3, "0.8"));
    expect(await req?.verified(state.frame)).toBe(true);
    Object.assign(state, snapshot(4, [pane, { ...pane, n: 3 }]));
    expect(await plan("往下滚半页")).toBeUndefined();
  });
  it("does not retry a rejected AX target by clicking the underlying coordinates", async () => {
    const { state, plan, ac } = setup();
    const req = await plan();
    const sent: ComputerCommandsData[] = [];
    const executor: CompanionExecutor = new CompanionExecutor({
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            sent.push(payload);
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: false,
                error: "stale_target",
              }),
            );
          }
          return true;
        },
      },
    });
    executor.beginTask();
    try {
      executor.onFrameMeta(state.meta);
      const pending = executor.alignNavigationFrame(state.frame, ac.signal);
      executor.onAxElements(state.ax);
      await pending;
      expect(
        (await executor.execute(req!.command, state.frame, ac.signal)).ok,
      ).toBe(false);
      expect(sent[0]?.cmds[0]?.element).toEqual({ table_id: "t1", index: 2 });
      executor.onAxElements({ ...state.ax, table_id: "replaced" });
      expect(
        (await executor.execute(req!.command, state.frame, ac.signal)).ok,
      ).toBe(false);
      expect(sent).toHaveLength(1);
    } finally {
      await executor.endTask();
      executor.dispose();
    }
  });
});
describe("navigation in LiveLoop", () => {
  it.each(["verified", "unverified", "new speech", "model-only", "disabled"])(
    "preserves fallback and avoids replay in %s",
    async (scenario) => {
      const score = vi.fn(async (t: JevQuestion) => vote(t, "周视图"));
      const { state, cascade } = setup(score);
      const calls: string[] = [];
      const loop = new LiveLoop({
        os: "macos",
        cascade: scenario === "disabled" ? undefined : cascade,
        frames: {
          latest: () => state.frame,
          capture: async () => state.frame,
          waitFresh: async () => ({ frame: state.frame, fresh: true }),
        },
        model: {
          async *streamFast() {
            calls.push("fast");
            yield "done ok\n";
          },
          async completeSlow() {
            calls.push("slow");
            return {
              content:
                '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 8192;
          },
        },
        executor: {
          beginTask() {},
          async releaseAll() {},
          async endTask() {},
          async execute(command: LiveCommand) {
            calls.push(command.verb);
            const startedAt = Date.now();
            Object.assign(
              state,
              snapshot(2, [control(2, "Week", scenario !== "unverified")]),
            );
            if (scenario === "new speech")
              loop.pushLive({ speech: "改成月视图" });
            return { command, ok: true, startedAt, finishedAt: Date.now() };
          },
        },
      });
      try {
        if (scenario === "verified") {
          await loop.submitPartial("换成一次能看到七天的那种");
          expect(calls).toEqual([]);
          expect(score.mock.calls[0]?.[0].state.goal).toBe("");
        }
        const event = await loop.submitTask(
          scenario === "model-only" ? "看一下明天的安排" : "点击周视图",
          "voice",
        );
        expect(event.status).toBe("completed");
        expect(calls).toEqual(
          scenario === "verified"
            ? ["click"]
            : scenario === "unverified" || scenario === "new speech"
              ? ["click", "slow"]
              : ["fast", "slow"],
        );
      } finally {
        await loop.close();
      }
    },
  );
});
