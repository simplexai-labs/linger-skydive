import { it, describe, expect, vi } from "vitest";
import type {
  AxElementEntry,
  AxElementsData,
  ComputerCommandsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import {
  DecisionCascade,
  explicitScroll,
  constrainScroll,
  type JevQuestion,
  type JevScorer,
} from "./decision-cascade.js";
import { InputFeedback } from "./action-session.js";
import { LiveLedger } from "./ledger.js";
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
  it.each([
    ["然后往下滑往下滑。", "down", 0, 5],
    ["往下滑一点。", "down", 0, 5],
    ["往上滚半页", "up", 0, -5],
    ["scroll left", "left", -5, 0],
    ["向右滑动", "right", 5, 0],
  ] as const)(
    "retains an explicit direction through a visual proposal: %s",
    (raw, axis, dx, dy) => {
      expect(explicitScroll(raw)).toBe(axis);
      const cmd: LiveCommand = {
        kind: "gui",
        verb: "scroll",
        raw: "scroll 123 456 0 -5",
        args: { x: 123, y: 456, dx: 0, dy: -5 },
      };
      const next = constrainScroll(cmd, axis);
      expect(next.args).toEqual({ x: 123, y: 456, dx, dy });
      expect(next.raw).toBe(["scroll", 123, 456, dx, dy].join(" "));
      expect(constrainScroll({ ...cmd, verb: "click" }, axis).verb).toBe(
        "click",
      );
    },
  );
  it.each([
    "不要往下滑",
    "往下滑然后点击",
    "往下滑往上滑",
    "搜索往下滑",
    "往下移一点",
  ])("does not infer a scroll from %s", (text) =>
    expect(explicitScroll(text)).toBeUndefined(),
  );
  describe("scroll gestures at the native pointer", () => {
    const win: AxElementEntry = {
      n: 1,
      role: "AXWindow",
      name: "",
      window_id: 42,
      actions: [],
      bounds: [-1000, 0, 1000, 800],
    };
    const pane: AxElementEntry = {
      ...win,
      n: 2,
      role: "AXWebArea",
      bounds: [-960, 80, 900, 700],
    };
    function rig() {
      const state = snapshot(1, [win, pane]);
      state.frame.capturePid = 7;
      state.frame.activeDisplayRect = win.bounds;
      state.meta = {
        ...state.meta,
        active_display_rect: win.bounds,
        cursor: { x: -750, y: 400 },
      };
      state.ax = { ...state.ax, truncated: true };
      const score = vi.fn<JevScorer>();
      const align = vi.fn(async () => {});
      const cascade = new DecisionCascade(() => state, score, align);
      const ac = new AbortController();
      const plan = (goal = "往下滑。") =>
        cascade.plan(goal, state.frame, "norm1000", ac.signal);
      return { state, plan, score, align, ac };
    }
    it("uses only the current pointer and never scores an explicit gesture", async () => {
      const { state, plan, score, align, ac } = rig();
      const p = await plan("然后往下滑往下滑。");
      expect(p?.stage).toBe("scroll");
      expect(p?.command).toMatchObject({
        verb: "scroll",
        args: { x: 250, y: 500, dx: 0, dy: 175 },
        observation: { seq: 1, pid: 7, tableId: "t1" },
      });
      expect(p?.current()).toBe(true);
      expect(align).toHaveBeenCalledWith(state.frame, ac.signal, 80);
      expect((await plan("向上滑动"))?.command.args.dy).toBe(-175);
      expect(score).not.toHaveBeenCalled();
      state.meta = { ...state.meta, cursor: { x: -1020, y: 400 } };
      expect(p?.current()).toBe(false);
      expect(await plan()).toBeUndefined();
    });
    it.each([
      "stale",
      "pid",
      "modal",
      "edit",
      "secure",
      "different-window",
      "ambiguous",
      "no-content",
      "no-owner",
      "slider",
    ])(
      "rejects a pointer gesture without trusted viewport evidence (%s)",
      async (kind) => {
        const { state, plan } = rig();
        if (kind === "stale") state.ax = { ...state.ax, frame_seq: 0 };
        if (kind === "pid") state.frame.capturePid = 87;
        if (kind === "secure") state.frame.secureInput = true;
        if (kind === "edit")
          state.ax = {
            ...state.ax,
            elements: [win, { ...pane, is_focused_editable: true }],
          };
        if (kind === "no-content") state.ax = { ...state.ax, elements: [win] };
        if (kind === "no-owner")
          state.ax = {
            ...state.ax,
            elements: [{ ...win, window_id: undefined }, pane],
          };
        if (kind === "different-window")
          state.ax = {
            ...state.ax,
            elements: [win, { ...pane, window_id: 43 }],
          };
        if (["modal", "slider", "ambiguous"].includes(kind)) {
          const role =
            kind === "modal"
              ? "AXDialog"
              : kind === "slider"
                ? "AXSlider"
                : "AXScrollArea";
          state.ax = {
            ...state.ax,
            elements: [win, pane, { ...pane, n: 3, role }],
          };
        }
        expect(await plan()).toBeUndefined();
      },
    );
    it.each([
      "不往下滑",
      "往下滑，然后点击第三项",
      "搜索往上滑",
      "向上滑向下滑",
    ])("does not dispatch a fragment of %s", async (goal) => {
      const { plan } = rig();
      expect(await plan(goal)).toBeUndefined();
    });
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
      // A raw Fast/Slow click cannot be retried against another display.
      executor.onFrameMeta({
        ...state.meta,
        seq: 3,
        frame_gen: 9,
        display_id: 2,
      });
      const raw = { ...req!.command, observation: undefined };
      expect((await executor.execute(raw, state.frame, ac.signal)).error).toBe(
        "stale_display_frame",
      );
      expect(sent).toHaveLength(1);
    } finally {
      await executor.endTask();
      executor.dispose();
    }
  });
});
describe("spoken activation routing", () => {
  it("keeps exact actions local and masks names and follow-up instructions", async () => {
    const score = vi.fn(async (q: JevQuestion) => vote(q, "点击目标"));
    const { cascade, ac } = setup(score);
    const route = (text: string) => cascade.routeActivation(text, ac.signal);
    expect((await route("点击页面上的Journal"))?.via).toBe("local");
    for (const t of [
      "不要点击Journal",
      "如果点击Journal",
      "我说是点击Journal，然后删除内容",
      "我说是点击Journal，然后不要点击News",
      "双击Journal",
      "我没说点击Journal",
      "输入点击Journal",
      "我说是点击Journal吗",
      "点击「Journal，然后点击News」",
    ]) {
      expect(await route(t), t).toBeUndefined();
    }
    expect(
      await cascade.preparePartial(
        "我说是点击页面上的Journal",
        snapshot().frame,
        ac.signal,
      ),
    ).toBe(true);
    expect(score).not.toHaveBeenCalled();
    expect(
      await route(
        "哦，然后帮我点到页面上的Journal，然后点开Journal里面的第一项。",
      ),
    ).toEqual({
      via: "jev",
      goal: "点击页面上的journal",
      compound: true,
    });
    expect(await route("我说是点击页面上的Journal。")).toEqual({
      via: "jev",
      goal: "点击页面上的journal",
      compound: false,
    });
    expect(score.mock.calls.map(([q]) => q.state.goal)).toEqual([
      "点到页面上的【目标】",
      "我说是点击页面上的【目标】",
    ]);
    expect((await route("麻烦你把页面上的Journal点开"))?.via).toBe("jev");
    expect(JSON.stringify(score.mock.calls)).not.toMatch(/journal|第一项/i);
    score.mockImplementationOnce(async (q) => vote(q, "点击目标", 0.55));
    expect((await route("请你选中私人区域里的项目"))?.via).toBe("visual");
    score.mockImplementationOnce(async (q) => {
      ac.abort();
      return vote(q, "点击目标");
    });
    expect(await route("我说是点击工具栏里的Journal")).toBeUndefined();
  });

  it.each([
    "selected",
    "verified",
    "popup",
    "replaced",
    "speech",
    "wrong",
    "ambiguous",
    "low",
    "missing",
    "timeout",
    "refresh-during-ocr",
    "refresh-during-fast",
    "owner-change",
    "near-label",
  ])(
    "binds one operation to one image and preserves the remaining goal: %s",
    async (scenario) => {
      const tab = { ...control(2, "Journal"), role: "AXTab" };
      const compound = scenario === "selected" || scenario === "verified";
      const calls: string[] = [];
      let seq = 0;
      let popup = scenario === "popup" || scenario === "replaced";
      let selected = scenario === "selected";
      let fast = 0;
      function page() {
        const s = snapshot(++seq, [
          { ...tab, value: selected ? "1" : "0" },
          {
            ...control(1, "Window"),
            role: "AXWindow",
            actions: [],
            bounds: [0, 0, 1000, 800],
            ax_identifier:
              scenario === "replaced" && !popup ? "another" : "original",
          },
        ]);
        s.frame.frontmostApp = "Google Chrome";
        s.frame.capturePid = 7;
        if (!compound && scenario !== "low")
          s.ax = { ...s.ax, frame_seq: seq - 1 };
        return s;
      }
      let s = page();
      const score = vi.fn(async (q: JevQuestion) =>
        vote(q, "点击目标", scenario === "low" ? 0.6 : 0.98),
      );
      const cascade = new DecisionCascade(
        () => s,
        score,
        undefined,
        async (_frame, name, _signal, mode) => {
          expect(name).toBe("journal");
          expect(mode).toBe("label");
          if (popup) return [];
          if (scenario === "speech") loop.pushLive({ speech: "改成别的" });
          if (scenario === "refresh-during-ocr") s = page();
          if (scenario === "missing") return [];
          if (scenario === "timeout") throw new Error("lookup timeout");
          return scenario === "ambiguous"
            ? [
                [0.2, 0.2, 0.1, 0.1],
                [0.6, 0.2, 0.1, 0.1],
              ]
            : [[0.2, 0.2, 0.1, 0.1]];
        },
      );
      const loop = new LiveLoop({
        os: "macos",
        cascade,
        getCoordinateSpace: () => "norm1000",
        params: { maxStepsPerTask: 5 },
        frames: {
          latest: () => s.frame,
          capture: async () => s.frame,
          waitFresh: async () => {
            s = page();
            return { frame: s.frame, fresh: true };
          },
        },
        model: {
          async *streamFast(messages) {
            fast++;
            if (
              scenario === "refresh-during-fast" ||
              scenario === "owner-change"
            ) {
              s = page();
              if (scenario === "owner-change") {
                s.frame.capturePid = 99;
                s.meta = { ...s.meta, capture_pid: 99 };
              }
            }
            if (compound) {
              expect(JSON.stringify(messages)).toContain("第二项");
              yield 'done "ok"\n';
            } else if (popup) yield "press escape\nclick 250 125\n";
            else if (
              scenario === "wrong" ||
              (scenario === "popup" && fast === 2)
            )
              yield "click 250 125\n";
            else if (scenario === "near-label") yield "click 250 302\n";
            else yield "click 250 250\n";
          },
          async completeSlow() {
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
          async endTask() {},
          async releaseAll() {},
          async execute(cmd) {
            const startedAt = Date.now();
            calls.push(cmd.observation ? "ax" : cmd.raw);
            if (cmd.verb === "press") popup = false;
            if (cmd.verb === "click") selected = true;
            s = page();
            return {
              command: cmd,
              ok: true,
              startedAt,
              finishedAt: s.frame.ts,
            };
          },
        },
      });
      try {
        const result = await loop.submitTask(
          compound
            ? "帮我点到页面上的Journal，然后点击第二项"
            : "我说是点击页面上的Journal。",
          "voice",
        );
        expect(score).toHaveBeenCalledTimes(1);
        if (compound) {
          expect(calls).toEqual(scenario === "verified" ? ["ax"] : []);
          expect(fast).toBe(1);
          expect(result.reason).toBe("remaining_action_unconfirmed");
        } else if (scenario === "speech" || scenario === "replaced") {
          expect(calls).toEqual(
            scenario === "replaced" ? ["press escape"] : [],
          );
          expect(result.status).toBe("paused");
          expect(result.reason).toBe(
            scenario === "replaced"
              ? "target_focus_lost"
              : "live_speech_interrupt",
          );
        } else if (scenario === "popup") {
          expect(calls).toEqual(["press escape", "click 250 250"]);
          expect(fast).toBe(3);
        } else if (scenario === "wrong") {
          expect(calls).toEqual([]);
          expect(fast).toBe(2);
          expect(result.reason).toBe("target_position_unconfirmed");
        } else if (scenario === "owner-change") {
          expect(calls).toEqual([]);
          expect(result.status).not.toBe("completed");
        } else {
          expect(calls).toEqual([
            scenario === "near-label" ? "click 250 302" : "click 250 250",
          ]);
          expect(fast).toBe(1);
        }
      } finally {
        await loop.close();
      }
    },
  );
});

describe("navigation in LiveLoop", () => {
  it.each([
    "verified",
    "unverified",
    "new speech",
    "model-only",
    "disabled",
    "unchanged link",
    "web promise",
    "shortened input",
    "different destination",
  ])("preserves fallback and avoids replay in %s", async (scenario) => {
    const score = vi.fn(async (t: JevQuestion) => vote(t, "周视图"));
    const { state, cascade } = setup(score);
    const link = { ...control(2, "Journal"), role: "AXLink" };
    if (scenario === "unchanged link")
      Object.assign(state, snapshot(1, [link]));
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
          if (
            scenario === "shortened input" ||
            scenario === "different destination"
          ) {
            yield scenario === "shortened input"
              ? 'type "卡比兽"\npress enter\n'
              : 'open_app "Chrome"\n';
            return;
          }
          if (scenario === "web promise") {
            yield 'say "我来帮你搜"\ndone "ok"\n';
            return;
          }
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
          if (scenario === "unchanged link") {
            Object.assign(state, snapshot(2, [link]));
            state.frame.jpeg = Uint8Array.of(1, 1, 3);
          }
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
      if (
        scenario === "shortened input" ||
        scenario === "different destination"
      ) {
        const event = await loop.submitTask(
          "在里面搜索卡比兽的照片。",
          "voice",
        );
        expect(event).toMatchObject({
          status: "paused",
          reason: "input_unconfirmed",
        });
        expect(calls).toEqual(["fast"]);
        return;
      }
      if (scenario === "web promise") {
        const event = await loop.submitTask(
          "你帮我打开网页搜一下openI的最新新闻。",
          "voice",
        );
        expect(event).toMatchObject({
          status: "paused",
          reason: "search_unconfirmed",
        });
        expect(calls).toContain("slow");
        return;
      }
      const event = await loop.submitTask(
        scenario === "unchanged link"
          ? "点击 Journal"
          : scenario === "model-only"
            ? "看一下明天的安排"
            : "点击周视图",
        "voice",
      );
      if (scenario === "unchanged link") {
        expect(calls).toEqual(["click", "slow"]);
        expect(event.status).toBe("paused");
        return;
      }
      if (scenario === "unverified") {
        expect(event).toMatchObject({
          status: "paused",
          reason: "selection_unconfirmed",
        });
      } else if (scenario === "new speech") {
        expect(event).toMatchObject({
          status: "paused",
          reason: "live_speech_interrupt",
        });
      } else expect(event.status).toBe("completed");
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
  });
});

describe("screen objects and bounded effects", () => {
  it("uses the same runtime object for a mark and a tab selection across app and layout changes", async () => {
    const { state, plan } = setup();
    const tab = { ...control(3, "Lumen 82"), role: "AXTab" };
    state.ax = {
      ...state.ax,
      target_bundle_id: "test.studio",
      elements: [tab],
    };
    state.meta = {
      ...state.meta,
      capture_bundle_id: "test.studio",
      frontmost_bundle_id: "test.studio",
    };
    const mark = await plan("圈出Lumen 82");
    const click = await plan("切换到Lumen 82");
    expect(mark?.command).toMatchObject({
      kind: "overlay",
      verb: "ellipse",
      args: { cx: 340, cy: 150 },
    });
    expect(click?.command).toMatchObject({
      kind: "gui",
      verb: "click",
      args: { x: 340, y: 150 },
      observation: { index: 3 },
    });
    state.ax = {
      ...state.ax,
      table_id: "moved",
      elements: [{ ...tab, bounds: [20, 20, 80, 40] }],
    };
    expect(mark?.current()).toBe(false);
    expect(click?.current()).toBe(false);
    expect((await plan("圈出Lumen 82"))?.command.args.cx).toBe(60);
    state.ax = {
      ...state.ax,
      elements: [{ ...tab, role: "AXStaticText", actions: [] }],
    };
    expect((await plan("圈出Lumen 82"))?.command.kind).toBe("overlay");
    expect(await plan("点击Lumen 82")).toBeUndefined();
  });
  it("disambiguates separated targets, but asks about ties and wrong owners", async () => {
    const { state, plan } = setup();
    const a = { ...control(1, "轨道"), role: "AXTab" };
    const b = { ...control(4, "轨道"), role: "AXTab" };
    state.ax = { ...state.ax, elements: [b, a] };
    expect((await plan("点击轨道"))?.stage).toBe("clarify");
    expect((await plan("圈右边的轨道"))?.command.args.cx).toBe(440);
    expect((await plan("点击左侧轨道"))?.command.observation?.index).toBe(1);
    state.meta = {
      ...state.meta,
      frontmost_app: "合成器",
      visual_labels: [{ text: "星图", bounds: [1, 0, 80, 20] }],
    };
    expect((await plan("圈出合成器里的星图"))?.stage).toBe("clarify");
    state.ax = {
      ...state.ax,
      elements: [
        {
          ...control(5, "彩色"),
          role: "AXWindow",
          actions: [],
          bounds: [0, 40, 1000, 740],
        },
        a,
      ],
    };
    expect((await plan("圈出合成器里的轨道"))?.stage).toBe("mark-ax");
  });
  it("deduplicates two sources without granting clicks to OCR", async () => {
    const { state, plan } = setup();
    state.ax = {
      ...state.ax,
      elements: [{ ...control(1, "合奏"), role: "AXTab" }],
    };
    state.meta = {
      ...state.meta,
      visual_labels: [
        { text: "合奏", bounds: [110, 110, 36, 20] },
        { text: "导出", bounds: [240, 110, 36, 20] },
      ],
    };
    expect((await plan("圈出合奏"))?.stage).toBe("mark-ax");
    expect((await plan("圈出导出"))?.stage).toBe("mark-ocr");
    expect((await plan("点击导出"))?.stage).toBe("clarify");
  });
  it("projects OCR on the active display and rejects invalid spans and unbound clicks", async () => {
    const { state, ac } = setup();
    state.meta = {
      ...state.meta,
      displays: [
        { display_id: 1, scale: 1 },
        { display_id: 2, scale: 1 },
      ],
    };
    state.frame.sourceWidth = 1000;
    state.frame.sourceHeight = 800;
    const lookup = vi.fn<import("./decision-cascade.js").ScreenTextLookup>(
      async () => [[0.1, 0.2, 0.1, 0.1]],
    );
    const c = new DecisionCascade(() => state, undefined, undefined, lookup);
    const mark = () => c.plan("圈出纹理", state.frame, "norm1000", ac.signal);
    expect((await mark())?.command).toMatchObject({
      kind: "overlay",
      args: { cx: 150, cy: 250 },
    });
    expect(
      await c.plan("点击周视图", state.frame, "norm1000", ac.signal),
    ).toBeUndefined();
    lookup.mockResolvedValueOnce([[0.98, 0.1, 0.1, 0.1]]);
    expect(await mark()).toBeUndefined();
    state.frame.secureInput = true;
    expect(await mark()).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(2);
  });
  it("does not dispatch expired OCR, a canceled goal or an invalid box", async () => {
    const { state, ac } = setup();
    const c = new DecisionCascade(
      () => state,
      undefined,
      undefined,
      async () => {
        Object.assign(state, snapshot(2));
        return [[0, 0, 0.1, 0.1]];
      },
    );
    expect(
      await c.plan("圈出斑点", state.frame, "pixels", ac.signal),
    ).toBeUndefined();
    const bad = new DecisionCascade(
      () => state,
      undefined,
      undefined,
      async () => [[0, 0, 3, 4]],
    );
    expect(
      await bad.plan("圈出斑点", state.frame, "pixels", ac.signal),
    ).toBeUndefined();
    ac.abort();
    expect(
      await c.plan("圈出周视图", state.frame, "pixels", ac.signal),
    ).toBeUndefined();
  });
  it("masks object names and accepts only calibrated read-only proposals", async () => {
    const score = vi.fn(async (t: JevQuestion) => vote(t, "只在屏幕"));
    const { state, plan } = setup(score);
    state.ax = {
      ...state.ax,
      elements: [control(3, "私有甲")],
      selected_text: "sensitive",
    };
    expect((await plan("把私有甲的位置标给我"))?.stage).toBe("jev-mark");
    expect(JSON.stringify(score.mock.calls)).not.toMatch(
      /私有甲|sensitive|bounds|AXRadio/,
    );
    score.mockImplementationOnce(async (t) => vote(t, "实际点击"));
    expect(await plan("把私有甲的位置标给我")).toBeUndefined();
    score.mockImplementationOnce(async (t) => vote(t, "只在屏幕", 0.65));
    expect(await plan("把私有甲的位置标给我")).toBeUndefined();
  });
  it("preserves the visual fallback but never dispatches an OS click on an annotation request", async () => {
    const { state, cascade } = setup();
    const calls: string[] = [];
    const loop = new LiveLoop({
      os: "macos",
      cascade,
      frames: {
        latest: () => state.frame,
        capture: async () => state.frame,
        waitFresh: async () => ({ fresh: true, frame: state.frame }),
      },
      model: {
        async *streamFast() {
          calls.push("fast");
          yield "click 20 40\n";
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
        async execute(command) {
          calls.push(command.verb);
          return { command, ok: true, startedAt: 0, finishedAt: 0 };
        },
      },
    });
    try {
      await loop.submitTask("圈出蓝色图标", "text");
      expect(calls).toEqual(["fast", "slow"]);
    } finally {
      await loop.close();
    }
  });
});

it("keeps interruption metadata in the audit trail without prompting Fast to repeat it", () => {
  const ledger = new LiveLedger({ systemPrompt: "test" });
  ledger.appendUser("first", []);
  ledger.appendAssistant("click 8 9\n# interrupted by user", {
    tag: "interrupted",
  });
  ledger.appendUser("second", []);
  ledger.appendAssistant("# interrupted by user", { tag: "interrupted" });
  expect(JSON.stringify(ledger.messages())).not.toContain(
    "# interrupted by user",
  );
  expect(ledger.messages()[2]?.content).toBe("click 8 9");
  expect(ledger.turns.at(-1)?.text).toBe("# interrupted by user");
});

it("requests the current AX frame when the native companion deduplicates unchanged elements", async () => {
  const prev = snapshot(1),
    next = snapshot(2);
  const requested: number[] = [];
  const executor: CompanionExecutor = new CompanionExecutor({
    transport: {
      isClientConnected: true,
      sendJson(type, data) {
        if (type === "computer.inspect.request") {
          const req = data as { ax_frame_seq: number };
          requested.push(req.ax_frame_seq);
          queueMicrotask(() => executor.onAxElements(next.ax));
        }
        return true;
      },
    },
  });
  executor.onFrameMeta(prev.meta);
  executor.onAxElements(prev.ax);
  executor.onFrameMeta(next.meta);
  const signal = new AbortController().signal;
  await executor.alignNavigationFrame(next.frame, signal);
  expect(executor.latestAxElements?.table_id).toBe("t2");
  await executor.alignNavigationFrame(next.frame, signal);
  const hidden = snapshot(3);
  executor.onFrameMeta({ ...hidden.meta, secure_input: true });
  await executor.alignNavigationFrame(
    { ...hidden.frame, secureInput: true },
    signal,
  );
  expect(requested).toEqual([2]);
});

describe("browser navigation across displays", () => {
  function browser() {
    const s = snapshot(1, [
      {
        ...control(1, "[Images](https://www.google.com)"),
        role: "AXLink",
        bounds: [-800, 100, 100, 40],
      },
      {
        ...control(2, "Search"),
        role: "AXSearchField",
        actions: [],
        bounds: [-700, 40, 200, 36],
      },
      {
        ...control(3, "[Journal](https://example.com)"),
        role: "AXLink",
        bounds: [-630, 290, 110, 28],
      },
      {
        ...control(4, "Browser"),
        role: "AXWindow",
        actions: [],
        bounds: [-990, 0, 980, 790],
      },
    ]);
    const app = "com.google.Chrome";
    s.meta = {
      ...s.meta,
      displays: [
        { display_id: 3, scale: 1 },
        { display_id: 2, scale: 1 },
      ],
      display_id: 3,
      frontmost_bundle_id: app,
      capture_bundle_id: app,
      active_display_rect: [-1000, 0, 1000, 800],
    };
    s.ax = { ...s.ax, target_bundle_id: app };
    Object.assign(s.frame, {
      activeDisplayId: 3,
      activeDisplayRect: s.meta.active_display_rect,
      displays: s.meta.displays,
      sourceWidth: 1000,
      sourceHeight: 800,
    });
    const cascade = new DecisionCascade(() => s);
    const plan = (goal: string) =>
      cascade.plan(goal, s.frame, "norm1000", new AbortController().signal);
    return { s, plan };
  }
  it.each([
    ["native refresh", true],
    ["title", true],
    ["app", true],
    ["owner", false],
    ["dialog", false],
    ["private", false],
    ["click", false],
    ["wrong", false],
    ["foreign", false],
    ["unknown", false],
    ["local", false],
  ] as const)(
    "checks owner and action scope across a document refresh: %s",
    async (scenario, allowed) => {
      const { s } = browser();
      Object.assign(s.frame, { frontmostApp: "Google Chrome", capturePid: 7 });
      const win = {
        ...s.ax.elements[3]!,
        window_id: scenario === "unknown" ? undefined : 42,
      };
      const native = scenario === "native refresh";
      if (native) {
        s.frame.frontmostApp = "Preview";
        s.ax = { ...s.ax, target_bundle_id: "com.apple.Preview" };
        s.meta = {
          ...s.meta,
          frontmost_bundle_id: "com.apple.Preview",
          capture_bundle_id: "com.apple.Preview",
        };
      }
      s.ax = { ...s.ax, truncated: !native, elements: [win] };
      const sent: string[] = [];
      const goal = native
        ? "在当前窗口操作"
        : scenario === "app"
          ? "打开晨风"
          : scenario === "local"
            ? "在里面搜索wind"
            : "你先搜索吧，你先搜索wind。";
      const url =
        scenario === "foreign"
          ? "https://example.org/search?q=wind"
          : "https://www.google.com/search?q=" +
            (scenario === "wrong" ? "other" : "wind");
      const loop = new LiveLoop({
        os: "macos",
        cascade: new DecisionCascade(() => s),
        frames: {
          latest: () => s.frame,
          capture: async () => s.frame,
          waitFresh: async () => ({ frame: s.frame, fresh: true }),
        },
        model: {
          async *streamFast() {
            if (sent.length) {
              yield 'done "ok"\n';
              return;
            }
            s.ax = {
              ...s.ax,
              elements: [
                {
                  ...win,
                  name: scenario === "owner" ? win.name : "Updated",
                  window_id: scenario === "owner" ? 43 : win.window_id,
                  in_dialog: scenario === "dialog",
                },
              ],
            };
            if (native) {
              if (s.frame.seq === 1) {
                s.frame = {
                  ...s.frame,
                  seq: 2,
                  companionSeq: 2,
                  ts: Date.now(),
                };
                s.meta = { ...s.meta, seq: 2 };
                s.ax = { ...s.ax, frame_seq: 2 };
                yield "click 101 101\n";
              } else yield "click 303 303\n";
              return;
            }
            if (scenario === "private")
              s.meta = { ...s.meta, secure_input: true };
            yield (scenario === "app"
              ? 'open_app "晨风"'
              : scenario === "click"
                ? "click 240 140"
                : 'open_url "' + url + '"') + "\n";
          },
          async completeSlow() {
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
          async endTask() {},
          async releaseAll() {},
          async execute(command) {
            sent.push(native ? command.raw : command.verb);
            const ts = Date.now();
            s.frame = {
              ...s.frame,
              ts,
              seq: 2,
              companionSeq: 2,
              jpeg: Uint8Array.of(4, 5, 6),
            };
            return { ok: true, command, startedAt: ts, finishedAt: ts };
          },
        },
      });
      try {
        await loop.submitTask(goal, "voice");
        expect(sent).toEqual(
          native
            ? ["click 303 303"]
            : allowed
              ? [scenario === "app" ? "open_app" : "open_url"]
              : [],
        );
      } finally {
        await loop.close();
      }
    },
  );
  it("rejects a Fast click above a named link without dispatching OCR as a click", async () => {
    const { s } = browser();
    s.frame.frontmostApp = "Google Chrome";
    const obsolete = { ...s.ax, frame_seq: 0 };
    const cascade = new DecisionCascade(
      () => ({ meta: s.meta, ax: obsolete }),
      undefined,
      undefined,
      async (_frame, literal) =>
        literal === "videos"
          ? [[250 / 1148, 159 / 672, 34 / 1148, 10 / 672]]
          : [],
    );
    const ac = new AbortController();
    const goal = "呃，点击页面上的videos。";
    expect(
      await cascade.plan(goal, s.frame, "norm1000", ac.signal),
    ).toBeUndefined();
    const hint = await cascade.fastHint(goal, s.frame, "norm1000", ac.signal);
    expect(hint?.text).toContain("233 244");
    expect(hint?.accepts?.(234, 183)).toBe(false);
    expect(hint?.accepts?.(233, 244)).toBe(true);
    expect(
      await cascade.fastHint("不要点击 Videos", s.frame, "norm1000", ac.signal),
    ).toBeUndefined();
    expect(
      await cascade.fastHint(
        goal,
        { ...s.frame, secureInput: true },
        "norm1000",
        ac.signal,
      ),
    ).toBeUndefined();
    ac.abort();
    expect(hint?.accepts?.(233, 244)).toBe(false);
  });

  it("keeps the window and display binding when visual clicks outlive a capture", async () => {
    const { s } = browser();
    s.frame.frontmostApp = "Google Chrome";
    s.frame.capturePid = 7;
    const cascade = new DecisionCascade(
      () => s,
      undefined,
      undefined,
      async () => [],
    );
    const original = s.meta;
    const ac = new AbortController();
    s.meta = { ...original, seq: 2 };
    const hint = await cascade.fastHint(
      "点击页面上的Journal",
      s.frame,
      "norm1000",
      ac.signal,
    );
    expect(hint?.accepts?.(425, 380)).toBe(true);
    s.meta = { ...original, seq: 18 };
    expect(hint?.accepts?.(425, 380)).toBe(true);
    for (const change of [
      { display_id: 2 },
      { capture_pid: 8 },
      { frame_gen: 8 },
      { secure_input: true },
      { frontmost_bundle_id: "test.other" },
      { active_display_rect: [0, 0, 1000, 800] as const },
    ]) {
      s.meta = { ...original, seq: 19, ...change };
      expect(hint?.accepts?.(425, 380)).toBe(false);
    }
    s.meta = original;
    s.ax = {
      ...s.ax,
      elements: s.ax.elements.map((e) =>
        e.role === "AXWindow" ? { ...e, ax_identifier: "other" } : e,
      ),
    };
    expect(hint?.accepts?.(425, 380)).toBe(false);
  });

  it("keeps local scope through fallback and never treats a truncated field as authority", async () => {
    const { s, plan } = browser();
    const goal = "在里面搜索卡比兽的照片。";
    const cascade = new DecisionCascade(() => s);
    expect(cascade.requestedValue(goal)).toMatchObject({
      local: true,
      value: "卡比兽的照片",
      commit: true,
      web: false,
    });
    s.ax = { ...s.ax, truncated: true };
    expect(await plan(goal)).toBeUndefined();
    expect(
      (
        await cascade.fastHint(
          goal,
          s.frame,
          "norm1000",
          new AbortController().signal,
        )
      )?.text,
    ).toContain("current page");
    s.ax = {
      ...s.ax,
      truncated: false,
      elements: s.ax.elements.map((e) =>
        e.role === "AXWindow" ? { ...e, name: "Google Search" } : e,
      ),
    };
    const action = await plan(goal);
    expect(
      new URL(String(action?.command.args.url)).searchParams.get("q"),
    ).toBe("卡比兽的照片");
    expect(await action?.verified(s.frame)).toBe(false);
  });
  it("grounds spoken search with polite prefixes, and rejects empty partials", async () => {
    const { s, plan } = browser();
    s.ax = {
      ...s.ax,
      elements: s.ax.elements.map((e) =>
        e.role === "AXWindow" ? { ...e, name: "Google Search" } : e,
      ),
    };
    for (const goal of [
      "哦，你现在帮我搜索一下皮卡丘。",
      "你现在帮我重新搜索一下皮卡丘吧。",
      "你帮我搜索一下anthropic。",
    ]) {
      const p = await plan(goal);
      expect(p?.command.verb).toBe("open_url");
      expect(new URL(String(p!.command.args.url)).searchParams.get("q")).toBe(
        goal.includes("anthropic") ? "anthropic" : "皮卡丘",
      );
    }
    for (const goal of [
      "你帮我打开网页搜一下openI的最新新闻。",
      "打开浏览器，然后搜一下openI的最新新闻。",
      "在网页上搜索openI的最新新闻。",
    ]) {
      const p = await plan(goal);
      expect(p?.stage).toBe("search");
      expect(new URL(String(p?.command.args.url)).searchParams.get("q")).toBe(
        "openI的最新新闻",
      );
    }
    for (const goal of [
      "不要打开网页搜一下新闻",
      "帮我搜索一下",
      "打开浏览器搜索密码",
      "打开网页搜一下A然后发给他",
      "啊，帮我打开一下openI的最新闻。",
    ])
      expect((await plan(goal))?.stage).not.toBe("search");
    const pending = new DecisionCascade(() => undefined);
    expect(
      (
        await pending.fastHint(
          "打开网页搜一下 Open AI",
          s.frame,
          "norm1000",
          new AbortController().signal,
        )
      )?.text,
    ).toContain("default search");
    expect(
      await pending.fastHint(
        "打开网页搜一下密码",
        s.frame,
        "norm1000",
        new AbortController().signal,
      ),
    ).toBeUndefined();
  });
  it("projects active-window targets at a negative display origin and invalidates stale bindings", async () => {
    const { s, plan } = browser();
    const p = await plan("呃，帮我点击页面上的image。");
    expect(p?.command).toMatchObject({
      verb: "click",
      args: { x: 250, y: 150 },
      observation: { index: 1 },
    });
    expect((await plan("点击 Journal"))?.command.observation?.index).toBe(3);
    expect((await plan("点击搜索框"))?.command.observation?.index).toBe(2);
    expect(await plan("不要点击 Journal")).toBeUndefined();
    s.meta = { ...s.meta, display_id: 2 };
    expect(p?.current()).toBe(false);
    expect(await plan("点击 Journal")).toBeUndefined();
  });
  it("counts visible AX image tiles by row and binds the enclosing link, never the preview", async () => {
    const { s, plan } = browser();
    const cards = [3, 1, 2, 0, 5, 4].flatMap((i) => {
      const bounds: [number, number, number, number] = [
        -980 + i * 140,
        155 + (i % 3),
        120,
        100,
      ];
      return [
        { ...control(10 + i, "Preview " + i), role: "AXLink", bounds },
        { ...control(20 + i, ""), role: "AXImage", bounds, actions: [] },
      ];
    });
    s.ax = { ...s.ax, elements: [...s.ax.elements, ...cards] };
    const p = await plan("呃，然后帮我点开第一行的第三个图片。");
    expect(p?.command.observation?.index).toBe(12);
    expect((await plan("点击第1行第3张图片"))?.command.observation?.index).toBe(
      12,
    );
    expect((await plan("点击第1行第9张图片"))?.command.kind).not.toBe("gui");
    expect((await plan("不要点第一行第三张图片"))?.command.kind).not.toBe(
      "gui",
    );
    s.ax = { ...s.ax, truncated: true };
    expect(await plan("点击第1行第3张图片")).toBeUndefined();
  });
  it("activates a unique other browser before relying on its display and AX table", async () => {
    const { s, plan } = browser();
    s.frame.frontmostApp = "Notes";
    s.frame.otherDisplayWindows = [{ display_id: 2, app: "Google Chrome" }];
    s.frame.displays = [
      { display_id: 2, scale: 1 },
      { display_id: 3, scale: 1 },
    ];
    s.meta = {
      ...s.meta,
      frontmost_bundle_id: "com.apple.Notes",
      capture_bundle_id: "com.apple.Notes",
      frontmost_app: "Notes",
      other_display_windows: s.frame.otherDisplayWindows,
    };
    s.ax = { ...s.ax, target_bundle_id: "com.apple.Notes" };
    const p = await plan("点开第一行第三张图片");
    expect(p?.command).toMatchObject({
      verb: "open_app",
      args: { app: "Google Chrome" },
    });
    expect(await p?.verified(s.frame)).toBe(false);
    const peekOnly = {
      ...s.frame,
      frameGen: 8,
      seq: 2,
      companionSeq: 2,
      activeDisplayId: 2,
    };
    // A display peek alone leaves Notes in the foreground.
    expect(await p?.verified(peekOnly)).toBe(false);
    expect(
      await p?.verified({ ...peekOnly, frontmostApp: "Google Chrome" }),
    ).toBe(true);
    expect(await plan("点击提交")).toBeUndefined();
    s.frame.otherDisplayWindows = [
      ...s.frame.otherDisplayWindows,
      { display_id: 4, app: "Safari" },
    ];
    expect(await plan("点开第一行第三张图片")).toBeUndefined();
  });

  it("peeks without relaunching only when the foreground browser window is on the other display", async () => {
    const { s, plan } = browser();
    s.frame.frontmostApp = "Google Chrome";
    s.frame.otherDisplayWindows = [{ display_id: 2, app: "Google Chrome" }];
    s.frame.displays = [
      { display_id: 2, scale: 1, rect: [0, 0, 1000, 800] },
      { display_id: 3, scale: 1, rect: [-1000, 0, 1000, 800] },
    ];
    s.meta = {
      ...s.meta,
      frontmost_app: "Google Chrome",
      other_display_windows: s.frame.otherDisplayWindows,
    };
    expect((await plan("点击页面上的image"))?.command.verb).toBe("click");
    s.ax = {
      ...s.ax,
      elements: [
        {
          ...control(1, "Browser"),
          role: "AXWindow",
          bounds: [0, 0, 990, 780],
        },
      ],
    };
    expect((await plan("点击页面上的image"))?.command).toMatchObject({
      verb: "switch_display",
      args: { display: 2 },
    });
    s.ax = { ...s.ax, truncated: true };
    expect(await plan("点击页面上的image")).toBeUndefined();
  });
  it("uses the current search provider only with a grounded search surface and verifies the new query", async () => {
    const { s, plan } = browser();
    const goal = "现在帮我搜索一下呃呃宝可梦。";
    expect(await plan(goal)).toBeUndefined();
    const old = s.ax.elements.map((e) =>
      e.role === "AXWindow" ? { ...e, name: "Google Search" } : e,
    );
    s.ax = { ...s.ax, elements: old };
    const p = await plan(goal);
    expect(p?.command.verb).toBe("open_url");
    expect(new URL(String(p?.command.args.url)).searchParams.get("q")).toBe(
      "宝可梦",
    );
    expect(await p?.verified(s.frame)).toBe(false);
    expect(await plan("搜索一下")).toBeUndefined();
    expect(await plan("搜索邮件然后发送")).toBeUndefined();
    s.frame = { ...s.frame, seq: 2, companionSeq: 2 };
    s.meta = { ...s.meta, seq: 2 };
    s.ax = {
      ...s.ax,
      frame_seq: 2,
      table_id: "t2",
      elements: old.map((e) =>
        e.role === "AXSearchField" ? { ...e, value: "宝可梦" } : e,
      ),
    };
    expect(await p?.verified(s.frame)).toBe(true);
  });
  it("preserves spoken scope and literal data through a vocative and an operator", () => {
    const { s } = browser();
    const cascade = new DecisionCascade(() => s);
    expect(cascade.requestedValue("你搜索呀宝可梦拯救者。")?.value).toBe(
      "宝可梦拯救者",
    );
    expect(cascade.requestedValue("你先搜索吧，你先搜索微风。")?.value).toBe(
      "微风",
    );
    expect(
      cascade.requestedValue("你先搜索海风，你先搜索微风。"),
    ).toBeUndefined();
    expect(cascade.requestedValue("你搜索呀微风。")?.value).toBe("微风");
    expect(cascade.requestedValue("输入呀微风。")?.value).toBe("呀微风");
    expect(cascade.requestedValue("在里面搜索微风。")?.local).toBe(true);
  });
  it.each(["single", "remaining", "premature done"])(
    "keeps the entire goal across deduplicated native observations: %s",
    async (scenario) => {
      const { s } = browser();
      s.ax = {
        ...s.ax,
        elements: s.ax.elements.map((e) =>
          e.role === "AXWindow" ? { ...e, name: "Google Search" } : e,
        ),
      };
      const calls: string[] = [];
      const loop = new LiveLoop({
        os: "macos",
        cascade: new DecisionCascade(() => s),
        frames: {
          latest: () => s.frame,
          capture: async () => s.frame,
          waitFresh: async () => ({ frame: s.frame, fresh: true }),
        },
        model: {
          async *streamFast(messages) {
            calls.push("fast");
            expect(JSON.stringify(messages)).toContain("点开第一个结果");
            if (scenario === "remaining" && !calls.includes("click"))
              yield "click 250 200\n";
            else yield 'done "ok"\n';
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
          async endTask() {},
          async releaseAll() {},
          async execute(command) {
            calls.push(command.verb);
            const ts = Date.now();
            if (command.verb === "open_url")
              expect(
                new URL(String(command.args.url)).searchParams.get("q"),
              ).toBe("寂寞克");
            if (command.verb === "click") {
              s.frame = {
                ...s.frame,
                ts,
                seq: 3,
                companionSeq: 3,
                jpeg: Uint8Array.of(91, 4, 61, 3),
              };
              s.meta = { ...s.meta, seq: 3 };
              s.ax = { ...s.ax, frame_seq: 3, table_id: "t3" };
              return { command, ok: true, startedAt: ts, finishedAt: ts };
            }
            s.frame = { ...s.frame, ts, companionSeq: 2 };
            s.meta = { ...s.meta, seq: 2 };
            s.ax = {
              ...s.ax,
              frame_seq: 2,
              table_id: "t2",
              elements: s.ax.elements.map((e) =>
                e.role === "AXSearchField" ? { ...e, value: "寂寞克" } : e,
              ),
            };
            return { command, ok: true, startedAt: ts, finishedAt: ts };
          },
        },
      });
      try {
        const result = await loop.submitTask(
          "打开网页搜一下寂寞克" +
            (scenario === "single" ? "。" : "点开第一个结果。"),
          "voice",
        );
        if (scenario === "single") {
          expect(result.status).toBe("completed");
          expect(calls).toEqual(["open_url"]);
        } else if (scenario === "premature done") {
          expect(result.reason).toBe("remaining_action_unconfirmed");
          expect(calls.filter((v) => v === "open_url")).toHaveLength(1);
          expect(calls.filter((v) => v === "fast")).toHaveLength(3);
        } else {
          expect(calls.filter((v) => v === "click")).toHaveLength(1);
          expect(result.status).toBe("completed");
        }
      } finally {
        await loop.close();
      }
    },
  );
  it("requires fresh, matching destination evidence, not just a click receipt", async () => {
    const { s, plan } = browser();
    const p = await plan("点击 Journal");
    s.frame = { ...s.frame, seq: 2, companionSeq: 2 };
    s.meta = { ...s.meta, seq: 2 };
    s.ax = { ...s.ax, frame_seq: 2, table_id: "t2" };
    expect(await p?.verified(s.frame)).toBe(false);
    s.ax = {
      ...s.ax,
      elements: [
        ...s.ax.elements,
        {
          ...control(22, "Journal"),
          role: "AXHeading",
          actions: [],
          bounds: [-900, 320, 120, 28],
        },
      ],
    };
    expect(await p?.verified(s.frame)).toBe(true);
    s.ax = {
      ...s.ax,
      elements: s.ax.elements.map((e) =>
        e.role === "AXWindow" ? { ...e, n: 54 } : e,
      ),
    };
    expect(await p?.verified(s.frame)).toBe(false);
  });
  it("scores indirect navigation with the label masked and leaves low confidence to Fast", async () => {
    const { s } = browser();
    const score = vi.fn(async (t: JevQuestion) => vote(t, "进入或查看", 0.98));
    const c = new DecisionCascade(() => s, score);
    const plan = () =>
      c.plan(
        "带我去 Journal 看看",
        s.frame,
        "norm1000",
        new AbortController().signal,
      );
    expect((await plan())?.stage).toBe("jev-ax");
    expect(JSON.stringify(score.mock.calls)).not.toMatch(
      /journal|example.com/i,
    );
    score.mockImplementationOnce(async (t) => vote(t, "进入或查看", 0.53));
    expect(await plan()).toBeUndefined();
    expect(
      await c.plan(
        "带我去 Journal 然后删除",
        s.frame,
        "norm1000",
        new AbortController().signal,
      ),
    ).toBeUndefined();
  });
});

it("accepts a slower exact AX scan, never a previous observation", async () => {
  const s = snapshot(2);
  const executor = new CompanionExecutor({
    transport: {
      isClientConnected: true,
      sendJson() {
        return true;
      },
    },
  });
  vi.useFakeTimers();
  try {
    executor.onFrameMeta(s.meta);
    executor.onAxElements(snapshot(1).ax);
    const cascade = new DecisionCascade(
      () => ({ meta: s.meta, ax: executor.latestAxElements! }),
      undefined,
      (frame, signal, budget) =>
        executor.alignNavigationFrame(frame, signal, budget),
    );
    const ac = new AbortController();
    const pending = cascade.plan("点击周视图", s.frame, "norm1000", ac.signal);
    await vi.advanceTimersByTimeAsync(130);
    executor.onAxElements(s.ax);
    expect((await pending)?.command.observation?.seq).toBe(2);
  } finally {
    executor.dispose();
    vi.useRealTimers();
  }
});

it.each(["off-target", "lease_preempted"])(
  "does not retry a %s click in the same task",
  async (kind) => {
    const s = snapshot(1, []);
    s.frame.frontmostApp = "Google Chrome";
    const calls: string[] = [];
    const cascade = new DecisionCascade(
      () => s,
      undefined,
      undefined,
      async () => [[250 / 1148, 159 / 672, 34 / 1148, 10 / 672]],
    );
    const loop = new LiveLoop({
      os: "macos",
      cascade,
      getCoordinateSpace: () => "norm1000",
      frames: {
        latest: () => s.frame,
        capture: async () => s.frame,
        waitFresh: async () => ({ frame: s.frame, fresh: true }),
      },
      model: {
        async *streamFast() {
          calls.push("fast");
          yield kind === "off-target" ? "click 234 183\n" : "click 233 244\n";
        },
        async completeSlow() {
          calls.push("slow");
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 2,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 8192;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(command) {
          calls.push(command.verb);
          return {
            command,
            ok: false,
            error: "lease_preempted",
            startedAt: Date.now(),
            finishedAt: Date.now(),
          };
        },
      },
    });
    try {
      const ev = await loop.submitTask("点击页面上的 Videos", "voice");
      expect(calls).toEqual(
        kind === "off-target" ? ["fast"] : ["fast", "click"],
      );
      expect(ev.status).toBe(kind === "off-target" ? "failed" : "paused");
    } finally {
      await loop.close();
    }
  },
);

describe("navigation across application handoffs", () => {
  const win: AxElementEntry = {
    n: 80,
    role: "AXWindow",
    name: "private window",
    actions: [],
    bounds: [262, 130, 402, 260],
  };
  const month = (picked = false): AxElementEntry => ({
    ...control(3, "月", picked),
    bounds: [465, 135, 24, 14],
  });
  const week: AxElementEntry = {
    ...control(2, "周", true),
    bounds: [438, 135, 24, 14],
  };
  function surface(seq: number, selected = false) {
    const s = snapshot(seq, [win, week, month(selected)]);
    const rect = [0, 0, 1216, 622] as const;
    Object.assign(s.meta, {
      display_id: 2,
      active_display_rect: rect,
      width: 1216,
      height: 622,
    });
    Object.assign(s.frame, {
      frontmostApp: "日历",
      capturePid: 7,
      activeDisplayId: 2,
      activeDisplayRect: rect,
      width: 1216,
      height: 622,
    });
    return s;
  }
  it.each(["呃，帮我切回那个月日历。", "我说切回月日历。", "点击月日历。"])(
    "resolves a spoken presentation request on the new display: %s",
    async (goal) => {
      const state = snapshot(1, []);
      Object.assign(state.frame, {
        frontmostApp: "Google Chrome",
        capturePid: 18,
      });
      Object.assign(state.meta, {
        frontmost_bundle_id: "com.google.Chrome",
        capture_pid: 18,
      });
      Object.assign(state.ax, {
        target_bundle_id: "com.google.Chrome",
        target_pid: 18,
      });
      const score = vi.fn(async (t: JevQuestion) => vote(t, "月视图"));
      const cascade = new DecisionCascade(() => state, score);
      const calls: LiveCommand[] = [];
      let fast = 0;
      const loop = new LiveLoop({
        os: "macos",
        cascade,
        getCoordinateSpace: () => "norm1000",
        frames: {
          latest: () => state.frame,
          capture: async () => state.frame,
          waitFresh: async () => ({ frame: state.frame, fresh: true }),
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(command) {
            calls.push(command);
            const startedAt = Date.now();
            Object.assign(
              state,
              surface(state.frame.seq + 1, command.verb === "click"),
            );
            return { command, ok: true, startedAt, finishedAt: Date.now() };
          },
        },
        model: {
          async *streamFast() {
            fast++;
            yield fast === 1 ? 'open_app "日历"\n' : "click 400 188\n";
          },
          async completeSlow() {
            throw Error("unexpected Slow");
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 8192;
          },
        },
      });
      try {
        const result = await loop.submitTask(goal, "voice");
        expect(result.status).toBe("completed");
        expect(fast).toBe(1);
        expect(calls.map((c) => c.verb)).toEqual(["open_app", "click"]);
        expect(calls[1]).toMatchObject({
          observation: { pid: 7, index: 3, tableId: "t2" },
          args: { x: 392, y: 228 },
        });
        expect(JSON.stringify(score.mock.calls)).not.toContain(
          "private window",
        );
      } finally {
        await loop.close();
      }
    },
  );
  it("rejects both recorded misses above the window and rejects a stale screen", () => {
    const s = surface(2);
    const cascade = new DecisionCascade(() => s);
    const guard = cascade.windowGuard(s.frame, "norm1000");
    expect(guard(417, 188)).toBe(false);
    expect(guard(400, 188)).toBe(false);
    expect(guard(392, 228)).toBe(true);
    s.ax = {
      ...s.ax,
      elements: [{ ...win, name: "different window" }, week, month()],
    };
    expect(guard(392, 228)).toBe(false);
  });
  it("requires positive selection state and refuses to substitute a missing date or ungrounded object", async () => {
    const s = surface(2, true);
    const score = vi.fn(async (t: JevQuestion) => vote(t, "月视图"));
    const c = new DecisionCascade(() => s, score);
    const plan = (goal: string) =>
      c.plan(goal, s.frame, "norm1000", new AbortController().signal);
    expect((await plan("切回月日历"))?.satisfied).toBe(true);
    score.mockClear();
    for (const g of [
      "点击12月25日",
      "点击月报",
      "别切回月日历",
      "查看月日历里的会议",
      "如果没事切回月日历",
    ])
      expect(await plan(g)).toBeUndefined();
    s.ax = { ...s.ax, truncated: true };
    expect(await plan("切回月日历")).toBeUndefined();
    expect(score).not.toHaveBeenCalled();
  });
});

describe("local retrieval before provider limits", () => {
  function crowded(labels: string[]) {
    return snapshot(
      1,
      labels.map((name, i) => ({
        ...control(i + 1, name),
        bounds: [(i % 20) * 48, Math.floor(i / 20) * 40, 42, 24] as const,
      })),
    );
  }
  const other = [
    "日",
    "年",
    "月",
    "今天",
    "网格",
    "列表",
    "放大",
    "缩小",
    "前进",
    "返回",
    "首页",
    "上一页",
    "下一页",
    "显示边栏",
  ];
  it.each([7, 8, 14, 15])(
    "keeps a last-position target and both abstentions with %i controls",
    async (count) => {
      const s = crowded([...other.slice(0, count - 1), "周"]);
      const score = vi.fn(async (t: JevQuestion) => vote(t, "周视图"));
      const c = new DecisionCascade(() => s, score);
      const p = await c.plan(
        "换成默认视图",
        s.frame,
        "norm1000",
        new AbortController().signal,
      );
      expect(p?.command.observation?.index).toBe(count);
      expect(score).toHaveBeenCalledTimes(2);
      for (const [task] of score.mock.calls) {
        expect(task.criteria).toHaveProperty("wait");
        expect(task.criteria).toHaveProperty("plan");
        expect(Object.keys(task.criteria)).toHaveLength(
          (count === 15 ? 6 : count) + 2,
        );
      }
    },
  );
  it("keeps a late exact control, rejects duplicate aliases and never transmits private labels", async () => {
    const labels = Array.from({ length: 300 }, (_, i) => "private" + i);
    const s = crowded([...labels, "周"]);
    const score = vi.fn(async (t: JevQuestion) => vote(t, "周视图"));
    const c = new DecisionCascade(() => s, score);
    const plan = (text: string) =>
      c.plan(text, s.frame, "norm1000", new AbortController().signal);
    expect((await plan("点击周视图"))?.command.observation?.index).toBe(301);
    expect(score).not.toHaveBeenCalled();
    Object.assign(s, crowded(["Week", ...labels, "周"]));
    expect(await plan("点击周视图")).toBeUndefined();
    Object.assign(s, crowded([...labels, "日", "月", "周"]));
    expect((await plan(semantic))?.command.observation?.index).toBe(303);
    expect(JSON.stringify(score.mock.calls)).not.toContain("private");
    Object.assign(s, crowded([...labels, "月"]));
    expect(await plan(semantic)).toBeUndefined();
    expect(await plan("点击周视图")).toBeUndefined();
    expect(score).toHaveBeenCalledTimes(2);
  });
  it("uses the full tree to verify an exact tab and declines when the snapshot was truncated", async () => {
    const labels = Array.from({ length: 260 }, (_, i) => "other" + i);
    const s = crowded([...labels, "Lumen"]);
    s.ax = {
      ...s.ax,
      elements: s.ax.elements.map((e) => ({ ...e, role: "AXTab" })),
    };
    const c = new DecisionCascade(() => s);
    const plan = () =>
      c.plan("点击Lumen", s.frame, "norm1000", new AbortController().signal);
    const p = await plan();
    expect(p?.command.observation?.index).toBe(261);
    Object.assign(
      s,
      snapshot(
        2,
        s.ax.elements.map((e) => ({ ...e, value: e.n === 261 ? "1" : "0" })),
      ),
    );
    expect(await p?.verified(s.frame)).toBe(true);
    s.ax = { ...s.ax, truncated: true };
    expect(await plan()).toBeUndefined();
  });
});

it("honors an explicit region across duplicate tabs without leaking context", async () => {
  const entry = (
    n: number,
    role: string,
    name: string,
    bounds: AxElementEntry["bounds"],
  ): AxElementEntry => ({
    ...control(n, name),
    role,
    bounds,
    actions: role === "AXTab" ? ["AXPress"] : [],
  });
  const s = snapshot(1, [
    entry(1, "AXWindow", "confidential", [0, 0, 960, 780]),
    entry(2, "AXToolbar", "", [0, 0, 900, 80]),
    entry(3, "AXTab", "Journal", [10, 20, 100, 30]),
    entry(4, "AXRow", "私人", [0, 100, 900, 100]),
    entry(5, "AXTab", "Journal", [10, 120, 100, 30]),
  ]);
  const score = vi.fn<JevScorer>();
  const cascade = new DecisionCascade(() => s, score);
  const plan = (goal: string) =>
    cascade.plan(goal, s.frame, "pixels", new AbortController().signal);
  expect((await plan("点击Journal"))?.stage).toBe("clarify");
  expect(
    (await plan("点击工具栏里的Journal"))?.command.observation?.index,
  ).toBe(3);
  expect(
    (await plan("点击私人行里的Journal"))?.command.observation?.index,
  ).toBe(5);
  expect((await plan("点击另一行里的Journal"))?.stage).toBe("clarify");
  s.ax = {
    ...s.ax,
    elements: [...s.ax.elements, entry(6, "AXRow", "私人", [0, 220, 900, 100])],
  };
  expect((await plan("点击私人行里的Journal"))?.stage).toBe("clarify");
  expect(score).not.toHaveBeenCalled();
});

it.each(["complete", "still-partial", "abort", "overtaken"])(
  "waits for a replacement of a truncated table once per frame: %s",
  async (scenario) => {
    const state = snapshot();
    const ac = new AbortController();
    const partial = { ...state.ax, truncated: true };
    let scans = 0;
    const executor: CompanionExecutor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type) {
          if (type === "computer.inspect.request") {
            scans++;
            queueMicrotask(() => {
              executor.onAxElements(partial);
              if (scenario === "abort") ac.abort();
              else if (scenario === "overtaken")
                executor.onFrameMeta({ ...state.meta, seq: 2 });
              else
                setTimeout(
                  () =>
                    executor.onAxElements({
                      ...state.ax,
                      table_id: "t1-expanded",
                      truncated: scenario === "still-partial",
                    }),
                  5,
                );
            });
          }
          return true;
        },
      },
    });
    try {
      executor.onFrameMeta(state.meta);
      executor.onAxElements(partial);
      await executor.alignNavigationFrame(state.frame, ac.signal, 80);
      expect(scans).toBe(0);
      await executor.alignNavigationFrame(state.frame, ac.signal, 240);
      expect(executor.latestAxElements?.table_id).toBe(
        scenario === "abort" || scenario === "overtaken" ? "t1" : "t1-expanded",
      );
      await executor.alignNavigationFrame(state.frame, ac.signal, 240);
      expect(scans).toBe(1);
      const c = new DecisionCascade(() => ({
        meta: state.meta,
        ax: executor.latestAxElements!,
      }));
      const result = await c.plan(
        "点击周视图",
        state.frame,
        "pixels",
        ac.signal,
      );
      expect(result?.command.observation?.index).toBe(
        scenario === "complete" ? 2 : undefined,
      );
    } finally {
      executor.dispose();
    }
  },
);

describe("bind each input primitive to current AX evidence", () => {
  const ac = new AbortController();
  const win: AxElementEntry = {
    n: 1,
    role: "AXWindow",
    name: "Example",
    bounds: [0, 0, 900, 750],
    actions: [],
    ax_identifier: "win",
  };
  const bar: AxElementEntry = {
    n: 2,
    role: "AXTextField",
    name: "Address and search bar",
    bounds: [50, 25, 650, 30],
    actions: [],
    ax_identifier: "bar",
  };
  function page(
    seq: number,
    field: Partial<AxElementEntry> = {},
    owner: Partial<AxElementEntry> = {},
    bundle = "com.google.Chrome",
  ) {
    const v = snapshot(seq, [
      { ...win, ...owner },
      { ...bar, ...field },
    ]);
    v.ax = { ...v.ax, target_bundle_id: bundle };
    v.meta = {
      ...v.meta,
      frontmost_bundle_id: bundle,
      capture_bundle_id: bundle,
    };
    return v;
  }
  it("keeps app scope across a spoken connector and never overwrites an occupied editor", async () => {
    const v = page(1, {
      is_focused_editable: true,
      value: "https://example.test/posts",
    });
    const c = new DecisionCascade(() => v);
    const goal = "呃，帮我打开一下浏览器，去搜索一下AI行业新闻。";
    expect(c.requestedValue(goal)?.value).toBe("AI行业新闻");
    expect(await c.plan(goal, v.frame, "norm1000", ac.signal)).toMatchObject({
      stage: "focus",
      command: { verb: "hotkey" },
    });
    expect(
      c.requestedValue("打开一下浏览器，别去搜索AI行业新闻")?.value,
    ).toBeUndefined();
    expect(c.requestedValue("打开浏览器，去搜索去北京的车票")?.value).toBe(
      "去北京的车票",
    );
    expect(
      await c.plan("填写标题", v.frame, "norm1000", ac.signal),
    ).toBeUndefined();
  });
  it("grounds a restarted operator, observes exact values and guards focus changes", async () => {
    let v = page(1);
    const score = vi.fn();
    const cascade = new DecisionCascade(() => v, score);
    const plan = () =>
      cascade.plan(
        "嗯，打开呃，帮我搜索一下那个呃海边风景吧。",
        v.frame,
        "norm1000",
        ac.signal,
      );
    const focus = await plan();
    expect(focus).toMatchObject({ stage: "focus", continues: true });
    v = page(
      2,
      { is_focused_editable: true, value: "" },
      { ax_identifier: "other" },
    );
    expect(await focus?.verified(v.frame)).toBe(false);
    v = page(3, { is_focused_editable: true, value: "" });
    expect(await focus?.verified(v.frame)).toBe(true);
    const insert = await plan();
    expect(insert).toMatchObject({
      stage: "insert",
      continues: true,
      command: {
        args: { text: "海边风景" },
        observation: { inputIndex: 2, seq: 3 },
      },
    });
    v = page(4, { is_focused_editable: true, value: "海边" });
    expect(await insert?.verified(v.frame)).toBe(false);
    expect(await plan()).toBeUndefined();
    v = page(5, { is_focused_editable: true, value: "海边风景" });
    expect(await insert?.verified(v.frame)).toBe(true);
    const submit = await plan();
    expect(submit).toMatchObject({
      stage: "commit",
      continues: false,
      command: { args: { key: "enter" } },
    });
    v = page(
      6,
      { value: "https://example.test/?q=wrong" },
      { name: "海边风景" },
    );
    expect(await submit?.verified(v.frame)).toBe(false);
    v = page(
      7,
      { value: "https://example.test/?q=海边风景" },
      { name: "海边风景" },
    );
    expect(await submit?.verified(v.frame)).toBe(true);
    expect(score).not.toHaveBeenCalled();
  });
  it("can fill an editor without implying submit and refuses missing, ambiguous or protected targets", async () => {
    const editor = { is_focused_editable: true, value: "", name: "Title" };
    const v = page(2, editor, {}, "com.apple.reminders");
    const c = new DecisionCascade(() => v);
    const plan = (text = "填写周末计划") =>
      c.plan(text, v.frame, "norm1000", ac.signal);
    expect(await plan()).toMatchObject({ stage: "insert", continues: false });
    for (const text of [
      "搜索周末计划",
      "不要输入周末计划",
      "输入密码",
      "填写内容然后发送",
      "打开文件，帮我填写标题",
    ])
      expect(await plan(text)).toBeUndefined();
    v.ax = { ...v.ax, truncated: true };
    expect(await plan()).toBeUndefined();
    v.ax = {
      ...v.ax,
      truncated: false,
      elements: [...v.ax.elements, { ...bar, ...editor, n: 3 }],
    };
    expect(await plan()).toBeUndefined();
    v.frame = { ...v.frame, secureInput: true };
    expect(await plan()).toBeUndefined();
  });
  it.each(["", "blue sky"])(
    "sends native input_focus and rejects a stale table for %s",
    async (value) => {
      const v = page(3, { is_focused_editable: true, value });
      const cascade = new DecisionCascade(() => v);
      const proposal = await cascade.plan(
        "搜索blue sky",
        v.frame,
        "norm1000",
        ac.signal,
      );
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
                executor.onCommandResult({ cmd_id: payload.cmd_id, ok: true }),
              );
            }
            return true;
          },
        },
      });
      executor.beginTask();
      try {
        executor.onFrameMeta(v.meta);
        const align = executor.alignNavigationFrame(v.frame, ac.signal);
        executor.onAxElements(v.ax);
        await align;
        const r = await executor.execute(proposal!.command, v.frame, ac.signal);
        expect(r.error).toBeUndefined();
        expect(sent[0]).toMatchObject({
          target_bundle_id: "com.google.Chrome",
          input_capture_pid: 7,
          cmds: [
            {
              verb: value ? "press" : "type",
              input_focus: { table_id: "t3", index: 2 },
            },
          ],
        });
        executor.onAxElements({ ...v.ax, table_id: "changed" });
        expect(
          (await executor.execute(proposal!.command, v.frame, ac.signal)).ok,
        ).toBe(false);
        expect(sent).toHaveLength(1);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );
  it.each(["ok", "missing", "changed", "late", "blocked"])(
    "selects exactly one capability per observation with a %s receipt",
    async (scenario) => {
      let v = page(1);
      const calls: string[] = [];
      const focus = { is_focused_editable: true, value: "" };
      const arrived = () =>
        page(
          5,
          { value: "https://example.org/?q=sunrise" },
          { name: "sunrise results" },
        );
      const cascade = new DecisionCascade(() => v);
      const loop = new LiveLoop({
        os: "macos",
        cascade,
        frames: {
          latest: () => v.frame,
          capture: async () => v.frame,
          waitFresh: async () => {
            if (scenario === "late" && v.frame.seq === 4) v = arrived();
            return { frame: v.frame, fresh: true };
          },
        },
        model: {
          async *streamFast() {
            calls.push("fast");
            yield "press enter\n";
          },
          async completeSlow() {
            calls.push("slow");
            return {
              content:
                '{"task_completed":false,"should_continue":true,"next_action_plan":"try again"}',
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
          async endTask() {},
          async releaseAll() {},
          async execute(command) {
            const startedAt = Date.now();
            calls.push(command.verb);
            if (command.verb === "hotkey") v = page(2, focus);
            else if (command.verb === "type")
              v = page(
                3,
                { ...focus, value: scenario === "missing" ? "" : "sunrise" },
                scenario === "changed" ? { ax_identifier: "other" } : {},
              );
            else if (command.verb === "press")
              v =
                scenario === "ok"
                  ? arrived()
                  : page(4, { ...focus, value: "sunrise" });
            return { command, ok: true, startedAt, finishedAt: v.frame.ts };
          },
        },
      });
      try {
        const result = await loop.submitTask("搜索sunrise", "voice");
        if (scenario === "changed" || scenario === "missing") {
          expect(calls).toEqual(["hotkey", "type"]);
          expect(result.status).toBe("paused");
        } else if (scenario === "blocked") {
          expect(calls).toEqual(["hotkey", "type", "press", "slow"]);
          expect(result.status).toBe("paused");
        } else {
          expect(calls).toEqual(["hotkey", "type", "press"]);
          expect(result.status).toBe("completed");
        }
      } finally {
        await loop.close();
      }
    },
  );
  it.each([
    "suggestions",
    "amendment",
    "tab",
    "window",
    "field",
    "secure",
    "process",
    "dialog",
  ])("rechecks a deferred write across a %s update", async (change) => {
    let current = page(1);
    const observe = (seq: number) => {
      const focus = {
        is_focused_editable: true,
        value:
          seq === 4
            ? "sunrise"
            : seq === 5
              ? "https://example.test/?q=sunrise"
              : "",
      };
      const v = page(
        seq,
        seq === 1 ? {} : focus,
        seq === 5 ? { name: "sunrise results" } : {},
      );
      v.frame = { ...v.frame, capturePid: 7 };
      const primary: AxElementEntry = {
        n: 3,
        role: "AXWebArea",
        name: "document",
        bounds: [0, 95, 860, 500],
        actions: [],
      };
      v.ax = {
        ...v.ax,
        frame_seq: seq === 1 ? 0 : seq,
        elements: [...v.ax.elements, primary],
      };
      if (seq === 3) {
        if (change === "secure") v.frame = { ...v.frame, secureInput: true };
        if (change === "process") v.frame = { ...v.frame, capturePid: 10 };
        const extra: AxElementEntry = {
          ...primary,
          n: 4,
          name: "suggestions",
          bounds: [50, 65, 610, 100],
          in_dialog: change === "dialog",
        };
        const elements = v.ax.elements.map((e) =>
          change === "tab" && e.n === 3
            ? { ...e, name: "another document" }
            : (change === "field" && e.n === 2) ||
                (change === "window" && e.n === 1)
              ? { ...e, ax_identifier: "replacement" }
              : e,
        );
        v.ax = { ...v.ax, elements: [...elements, extra] };
      }
      current = v;
    };
    observe(1);
    let amended = false;
    const sent: LiveCommand[] = [];
    const loop = new LiveLoop({
      os: "macos",
      cascade: new DecisionCascade(() => current),
      frames: {
        latest: () => current.frame,
        capture: async () => current.frame,
        waitFresh: async () => ({ frame: current.frame, fresh: true }),
      },
      model: {
        async *streamFast() {
          if (change === "amendment" && !amended) {
            amended = loop.amendActiveTask("然后去搜索一下里面呃sunrise。");
            yield "noop\n";
            return;
          }
          if (current.frame.seq === 1) yield "click 360 45\n";
          else {
            observe(3);
            yield 'type "model paraphrase"\n';
          }
        },
        async completeSlow() {
          throw new Error("unexpected review");
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 8192;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(command) {
          sent.push(command);
          const startedAt = Date.now();
          observe(
            command.verb === "click" ? 2 : command.verb === "type" ? 4 : 5,
          );
          return { ok: true, command, startedAt, finishedAt: current.frame.ts };
        },
      },
    });
    try {
      const event = await loop.submitTask(
        change === "amendment" ? "打开浏览器" : "打开浏览器，去搜索sunrise",
        "voice",
      );
      if (change === "suggestions" || change === "amendment") {
        expect(event.status).toBe("completed");
        expect(sent.map((c) => c.verb)).toEqual(["click", "type", "press"]);
        expect(sent[1]).toMatchObject({
          args: { text: "sunrise" },
          observation: { seq: 3, inputIndex: 2 },
        });
      } else {
        expect(event).toMatchObject({
          status: "paused",
          reason: "control_target_changed",
        });
        expect(sent.map((c) => c.verb)).toEqual(["click"]);
      }
    } finally {
      await loop.close();
    }
  });
  it("restricts fallback typing to a known browser focus even on an incomplete tree", () => {
    const v = page(8, {
      is_focused_editable: true,
      value: "https://example.test/articles",
    });
    v.ax = { ...v.ax, truncated: true };
    const c = new DecisionCascade(() => v);
    const cmd: LiveCommand = {
      kind: "gui",
      verb: "type",
      args: { text: "hello" },
      raw: "type hello",
    };
    c.restrictInput(cmd);
    expect(cmd.observation).toMatchObject({
      tableId: "t8",
      seq: 8,
      pid: 7,
      inputIndex: 2,
    });
    expect(c.editorAnchor("填写hello", v.frame)).toBeUndefined();
  });
  it("does not retry ineffective input after a planner switch and never blocks releases", () => {
    const guard = new InputFeedback();
    const cmd: LiveCommand = {
      kind: "gui",
      verb: "hold_key",
      raw: "hold_key left 200",
      args: { key: "left", ms: 200 },
    };
    expect(guard.record(cmd, "unchanged")).toBe(true);
    expect(guard.allows({ ...cmd, verb: "press" })).toBe(false);
    expect(guard.allows({ ...cmd, verb: "key_up" })).toBe(true);
    expect(guard.allows({ ...cmd, args: { key: "right" } })).toBe(true);
    guard.record(cmd, "verified");
    expect(guard.allows(cmd)).toBe(true);
  });
});
