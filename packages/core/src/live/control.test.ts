import { describe, expect, it, vi } from "vitest";
import * as jpeg from "jpeg-js";
import {
  ControlSession,
  controlIntent,
  controlRequest,
  physicalDirection,
  type ControlIO,
} from "./control.js";
import { DecisionCascade } from "./decision-cascade.js";
import { LiveLoop } from "./loop.js";
import { CompanionExecutor } from "./companion-executor.js";
import type {
  ComputerCommandsData,
  MediaFrameMetaData,
  AxElementsData,
} from "../protocol/types.js";
import type { LiveFrame } from "./types.js";
import { LiveTriggerRouter } from "./triggers.js";
import { estimateTranslation, stablePoint } from "./frames.js";

function scene(seq: number, shift = 0, vertical = 0): LiveFrame {
  const width = 256,
    height = 144,
    data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const v =
        (Math.imul((x + shift) >> 2, 71) +
          Math.imul((y + vertical) >> 2, 113) +
          ((x + shift) >> 2) * ((y + vertical) >> 2) * 3) %
        256;
      data[i] = data[i + 1] = data[i + 2] = v;
    }
  return {
    width,
    height,
    seq,
    frameGen: 2,
    capturePid: 42,
    activeDisplayId: 2,
    ts: Date.now(),
    companionSeq: seq,
    jpeg: jpeg.encode({ width, height, data }, 90).data,
  };
}
async function drive(
  session: ControlSession,
  raw: string,
  frame: LiveFrame | undefined,
  io: ControlIO,
  signal: AbortSignal,
) {
  const steps = session.steps(raw, frame, io, signal);
  let next = await steps.next();
  while (!next.done) {
    const action = next.value;
    try {
      next = await steps.next(
        await io.execute(
          action.command,
          action.frame,
          action.step,
          action.signal,
          action.scope,
        ),
      );
    } catch (err) {
      next = await steps.throw(err);
    }
  }
  return next.value;
}
function rig() {
  const session = new ControlSession(),
    events: string[] = [];
  let f = scene(1);
  let owner = "surface1";
  const io: ControlIO = {
    allowed: () => true,
    now: Date.now,
    scope: async () => owner,
    note: () => {},
    frames: {
      latest: () => f,
      capture: async () => f,
      waitFresh: async () => ({ frame: f, fresh: true }),
    },
    model: {
      async *streamFast() {
        events.push("fast");
        yield events.filter((v) => v === "fast").length === 1
          ? '{"surface":"interactive","scene":"active","key":"left","axis":"left","ms":350}'
          : '{"status":"stop"}';
      },
      async completeSlow() {
        events.push("slow");
        return { content: '{"status":"stop"}', elapsedMs: 3 };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 8192;
      },
    },
    execute: async (command) => {
      events.push(command.raw);
      const startedAt = Date.now();
      f = scene(f.seq + 1, (f.seq % 5) * 8);
      return { command, startedAt, finishedAt: f.ts, ok: true };
    },
  };
  return {
    session,
    io,
    events,
    change: () => {
      owner = "surface2";
    },
    run: (text: string) =>
      drive(session, text, f, io, new AbortController().signal),
  };
}
describe("bounded control through ordinary desktop inputs", () => {
  it.each([
    "玩一把这个游戏",
    "操作一轮这个模拟",
    "不说话，我就你开始玩游戏。",
    "你自己玩",
    "请你开始操控晨风练习",
    "帮我直接开始打晨风游戏。",
    "不是不是，开始玩游戏，你直接帮我。",
    "你帮我开始进行晨风练习。",
  ])("scores a private delegation before vision: %s", async (goal) => {
    const { run, io, events } = rig();
    io.score = async (q) => {
      events.push("jev");
      expect(JSON.stringify(q.state)).not.toMatch(/晨风|不说话|游戏/);
      return { choice: "auto", probabilities: { auto: 1, plan: 0 } };
    };
    await run(goal);
    expect(events.slice(0, 3)).toEqual(["jev", "fast", "hold_key left 350"]);
  });
  it.each([
    "我想玩一把这个游戏",
    "玩一把这个游戏吗",
    "不要开始操控这个模拟",
    "如果你开始操控这个模拟",
    "说你开始操控这个模拟",
    "你开始操控然后支付练习",
    "打开未知工具然后开始操作一轮",
    "帮我搜索玩一把这个游戏",
    "你开始操控这个模拟，再输入名字",
    "开始删除这个任务",
    "帮我开始打字。",
    "不是不是，不要开始操作，你直接帮我。",
    "不要帮我开始打晨风游戏。",
    "你帮我开始打开发送练习。",
    "你帮我开始打开晨风练习。",
    "点击开始玩游戏。",
  ])("does not delegate on %s", (goal) => {
    expect(controlRequest(goal, true)).toBeUndefined();
  });
  it.each(["用WASD自己玩", "往上走然后自己操作"])(
    "requires authority before executing the leading segment of %s",
    async (goal) => {
      const { run, io, events } = rig();
      io.score = async (q) => {
        expect(q.state.goal).not.toMatch(/wasd/iu);
        events.push("jev");
        return { choice: "plan", probabilities: { plan: 1, auto: 0 } };
      };
      expect((await run(goal))?.reason).toBe("control_ambiguous");
      expect(events).toEqual(["jev"]);
    },
  );
  it.each(["ready", "reject", "missing", "cancel"])(
    "requires a confirmed destination and live authority before planning (%s)",
    async (mode) => {
      const { run, io, events, session } = rig();
      io.score = async (q) => {
        events.push("jev");
        expect(JSON.stringify(q.state)).not.toMatch(/chrome|浏览器|晨风/iu);
        return mode === "reject"
          ? { choice: "plan", probabilities: { auto: 0, plan: 1 } }
          : { choice: "auto", probabilities: { auto: 1, plan: 0 } };
      };
      io.activate = async (app, f) => {
        events.push("activate");
        expect(app.toLowerCase()).toContain("chrome");
        if (mode === "cancel") session.yieldControl();
        return mode === "missing" ? undefined : f;
      };
      await run(
        "你给我回的，现在你回到原来的这个呃chrome浏览器上，然后开始直接帮我开始操控晨风练习。",
      );
      expect(events).toEqual(
        mode === "ready"
          ? ["jev", "activate", "fast", "hold_key left 350", "fast"]
          : mode === "reject"
            ? ["jev"]
            : ["jev", "activate"],
      );
    },
  );
  it("requires an existing, matching session to return control", async () => {
    const { run, session, change, events } = rig();
    expect(await run("继续玩")).toMatchObject({ reason: "control_no_session" });
    await run("听我指挥");
    session.yieldControl();
    await run("嗯");
    expect(session.mode).toBe("directed");
    change();
    expect(await run("恢复自动")).toMatchObject({
      reason: "control_target_changed",
    });
    expect(events).toEqual([]);
    expect(session.active).toBe(false);
  });

  it.each(["ended", "dialog", "inactive", "transition", "blocked"])(
    "stops at %s even with an axis and conflicting fields",
    async (scene) => {
      const { run, io, events, session } = rig();
      io.model.streamFast = async function* () {
        yield JSON.stringify({ scene, axis: "up", repeat: 2 });
      };
      const r = await run("自己玩");
      expect(events).toEqual([]);
      expect(r?.reason).toBe(
        scene === "transition" ? "control_no_feedback" : "control_" + scene,
      );
      if (scene === "ended") expect(session.active).toBe(false);
    },
  );

  it.each(["left", "down"])(
    "reobserves a static surface and limits a Slow %s replan",
    async (axis) => {
      const { run, io, events } = rig();
      const latest = io.frames.latest,
        bytes = latest()!.jpeg;
      io.frames.latest = () => ({ ...latest()!, jpeg: bytes });
      const left =
        '{"surface":"interactive","scene":"active","axis":"left","ms":300,"repeat":2}';
      io.model.streamFast = async function* () {
        events.push("fast");
        yield left;
      };
      io.model.completeSlow = async () => {
        events.push("slow");
        return {
          content: JSON.stringify({
            surface: "interactive",
            scene: "active",
            axis,
            ms: 300,
          }),
          elapsedMs: 5,
        };
      };
      const result = await run("自己玩");
      expect(events).toEqual([
        "fast",
        "hold_key left 300",
        "fast",
        "slow",
        ...(axis === "down" ? ["hold_key down 300"] : []),
      ]);
      expect(result?.reason).toBe(
        axis === "down" ? "motion_unconfirmed" : "motion_blocked",
      );
    },
  );

  it("distinguishes a terminal scene from a motion failure before asking Slow to reroute", async () => {
    const { run, io, events, session } = rig();
    const latest = io.frames.latest,
      bytes = latest()!.jpeg;
    io.frames.latest = () => ({ ...latest()!, jpeg: bytes });
    io.model.streamFast = async function* () {
      yield events.length
        ? '{"scene":"ended"}'
        : '{"surface":"interactive","scene":"active","axis":"right","ms":210,"repeat":2}';
    };
    expect(await run("自己玩")).toMatchObject({ reason: "control_ended" });
    expect(events).toEqual(["hold_key right 210"]);
    expect(session.active).toBe(false);
  });

  it("keeps a physical user-provided layout and changing directions bypasses both visual models", async () => {
    const { run, events, session } = rig();
    expect(await run("听我指挥听我指挥。听我指挥。")).toMatchObject({
      status: "completed",
    });
    expect(session.mode).toBe("directed");
    await run("按WASD往左走。");
    await run("往右走");
    await run("往下走往下走。");
    expect(events).toEqual([
      "hold_key a 550",
      "hold_key d 550",
      "hold_key s 550",
    ]);
    expect(physicalDirection("esdf", "left")).toBe("s");
    expect(physicalDirection("ijkl", "down")).toBe("k");
    expect(physicalDirection("zxpo", "right")).toBeUndefined();
    expect(await run("停")).toMatchObject({ status: "cancelled" });
    expect(session.active).toBe(false);
  });
  it("performs one local instruction at a time with no typing, shortcut or negation inference", () => {
    for (const input of [
      "不要往左走",
      "帮我搜索往下走",
      "如果往左走",
      "往上滚一下",
      "按住cmd+q",
      "他已经可以自己玩游戏了。",
      "往下走然后删除",
    ])
      expect(controlIntent(input, true)).toBeUndefined();
    expect(controlIntent("往上走，再往右")).toMatchObject({
      directions: ["up", "right"],
    });
    expect(controlIntent("一直往下走")).toMatchObject({ sustained: true });
    expect(controlIntent("按住A两分钟")).toBeUndefined();
    expect(controlIntent("按住A三秒然后关掉窗口")).toBeUndefined();
  });
  it("handles a spoken movement followed by an autonomous handoff exactly once", async () => {
    const { run, events, io } = rig();
    io.model.streamFast = async function* () {
      events.push("fast");
      yield events.length === 2
        ? '{"surface":"interactive","scene":"active","axis":"left","ms":260,"repeat":2}'
        : '{"status":"stop"}';
    };
    const raw = "往上走往上走往上走，自己开始玩吧，你自己玩。";
    expect(controlIntent(raw)).toMatchObject({
      kind: "move",
      directions: ["up"],
      auto: true,
    });
    expect(controlIntent("可以可以往下走。")).toMatchObject({
      directions: ["down"],
    });
    expect(controlIntent("往上走往上走往下走。")).toMatchObject({
      directions: ["up", "down"],
    });
    expect(controlIntent("上上下下")).toBeUndefined();
    expect(controlIntent("上上下下", true)).toMatchObject({
      directions: ["up", "up", "down", "down"],
    });
    for (const invalid of [
      "往左走，不要自己玩",
      "他怎么不往下走？",
      "自己玩了再发消息",
      "请搜索自己玩",
      "一直往右走然后自己玩",
      "王左王左",
      "往上走，自己玩？",
    ])
      expect(controlIntent(invalid, true)).toBeUndefined();
    // Give the rig a matching vertical translation for the directed action.
    const execute = io.execute;
    io.execute = async (...args) => {
      const result = await execute(...args);
      if (events.length <= 4) {
        const f = io.frames.latest()!;
        f.jpeg = scene(f.seq, (f.seq - 2) * 8, 8).jpeg;
      }
      return result;
    };
    await run(raw);
    expect(events).toEqual([
      "hold_key up 550",
      "fast",
      "hold_key left 260",
      "hold_key left 260",
      "fast",
    ]);
  });
  it("retries one newer AX capture only with a matching prior window", async () => {
    for (const changed of [false, true]) {
      const { run, io, events } = rig();
      await run("听我指挥");
      const next = scene(2);
      const latest = io.frames.latest;
      let advanced = false;
      io.scope = async (f) => {
        if (f.seq === 1) {
          advanced = true;
          return;
        }
        return changed ? "surface2" : "surface1";
      };
      io.canRefresh = () => true;
      io.frames.latest = () => (advanced ? next : latest());
      await run("往下走");
      expect(events).toEqual(changed ? [] : ["hold_key down 550"]);
    }
  });
  it("replans on fresh images and switches to directed mode on uncertainty", async () => {
    const { run, events, session } = rig();
    await run("你自己玩吧");
    expect(events).toEqual(["fast", "hold_key left 350", "fast"]);
    expect(session.mode).toBe("directed");
    expect(await run("哦")).toMatchObject({ status: "completed" });
    expect(session.active).toBe(true);
    expect(events).toHaveLength(3);
    await run("往左走");
    expect(events.at(-1)).toBe("hold_key left 550");
    await run("你继续自己玩");
    expect(events.at(-1)).toBe("fast");
  });
  it("preserves manual authority while updating preferences, stops at a changed surface", async () => {
    const { run, events, change, session } = rig();
    await run("听我指挥");
    await run("优先往左边");
    expect(events).toEqual([]);
    change();
    expect(await run("往下走")).toMatchObject({
      status: "paused",
      reason: "control_target_changed",
    });
    expect(events).toEqual([]);
    expect(session.active).toBe(false);
  });
  it("discards stale choices after speech interrupts and never falls back to unguarded typing", async () => {
    const { session, run, io, events } = rig();
    io.score = vi.fn(async () => {
      session.interrupt();
      return {
        choice: "z",
        probabilities: { z: 1, x: 0, p: 0, o: 0, plan: 0 },
      };
    });
    expect(await run("用ZXPO往左走")).toMatchObject({ status: "superseded" });
    expect(events).toEqual([]);
    // Only the first key decision was interrupted. The next spoken
    // delegation passes JEV but cannot turn visual output into a shortcut.
    io.score = async () => ({
      choice: "auto",
      probabilities: { auto: 1, plan: 0 },
    });
    io.model.streamFast = async function* () {
      yield '{"surface":"interactive","scene":"active","axis":"left","key":"cmd+q"}';
    };
    await run("你自己玩吧");
    expect(events).toEqual(["slow"]);
  });
  it("never acts on a direction when scene classification is missing or inactive", async () => {
    for (const output of [
      '{"scene":"inactive","axis":"up"}',
      '{"axis":"up"}',
      '{"scene":"active","axis":"down"}',
      '{"surface":"interface","scene":"active","axis":"down"}',
      '{"surface":"interactive","scene":"active","status":"stop","axis":"up"}',
    ]) {
      const { run, io, events } = rig();
      io.model.streamFast = async function* () {
        yield output;
      };
      await run("自己玩");
      expect(events.filter((e) => e.startsWith("hold_key"))).toEqual([]);
    }
  });
  it("steers an active run without waiting on a stale planner and keeps the goal on resume", async () => {
    const { session, run, io, events } = rig();
    const plans: string[] = [];
    io.model.streamFast = async function* (messages) {
      plans.push(JSON.stringify(messages));
      events.push("fast");
      if (plans.length === 1) {
        session.interrupt();
        yield '{"surface":"interactive","scene":"active","axis":"left","key":"left","ms":250}';
      } else yield '{"status":"stop"}';
    };
    await run("听我指挥");
    await run("优先往右边");
    expect(await run("你自己玩吧")).toMatchObject({ status: "superseded" });
    expect(session.mode).toBe("autonomous");
    await run("往右走");
    expect(events).toEqual(["fast", "hold_key right 550", "fast"]);
    expect(plans[1]).toContain("优先往右边");
    expect(plans[1]).toContain("autonomous play");
    await run("听我指挥");
    await run("左");
    expect(events.at(-1)).toBe("hold_key left 550");
    expect(session.mode).toBe("directed");
  });
  it("can continue once on fresh motion without calling Fast per hold", async () => {
    const { run, io, events } = rig();
    io.model.streamFast = async function* () {
      const first = !events.length;
      events.push("fast");
      yield first
        ? '{"surface":"interactive","scene":"active","axis":"right","key":"right","ms":260,"repeat":2}'
        : '{"status":"stop"}';
    };
    await run("自己玩");
    expect(events).toEqual([
      "fast",
      "hold_key right 260",
      "hold_key right 260",
      "fast",
    ]);
  });
  it("does not extend a hold into a different window or repeat a stale plan", async () => {
    const { run, io, events, change } = rig();
    const act = io.execute;
    io.execute = async (...args) => {
      const result = await act(...args);
      change();
      return result;
    };
    io.model.streamFast = async function* () {
      yield '{"surface":"interactive","scene":"active","axis":"right","key":"right","ms":260,"repeat":2}';
    };
    expect(await run("自己玩")).toMatchObject({
      reason: "control_target_changed",
    });
    expect(events).toEqual(["hold_key right 260"]);
    const stale = rig();
    stale.io.model.streamFast = async function* () {
      stale.io.now = () => Date.now() + 2500;
      yield '{"surface":"interactive","scene":"active","axis":"left","key":"left","ms":200}';
    };
    expect(await stale.run("自己玩")).toMatchObject({
      reason: "control_plan_expired",
    });
    expect(stale.events).toEqual([]);
  });
  it("uses the newest observation after a wait and rejects invalid input focus", async () => {
    const { run, io, events, change } = rig();
    io.model.streamFast = async function* () {
      events.push("fast");
      yield '{"status":"wait"}';
    };
    const wait = io.frames.waitFresh;
    io.frames.waitFresh = async (...args) => {
      change();
      return wait(...args);
    };
    expect(await run("自己玩")).toMatchObject({
      reason: "control_target_changed",
    });
    expect(events).toEqual(["fast"]);
  });
  it("maps a visual direction locally and carries a user layout across a handoff", async () => {
    const { run, io, session, events } = rig();
    io.model.streamFast = async function* () {
      const first = !events.length;
      events.push("fast");
      yield first
        ? '{"surface":"interactive","scene":"active","axis":"left","ms":300}'
        : '{"status":"stop"}';
    };
    await run("用ESDF自己玩");
    expect(events).toEqual(["fast", "hold_key s 300", "fast"]);
    expect(session.mode).toBe("directed");
    await run("往右走");
    expect(events.at(-1)).toBe("hold_key f 550");
    await run("用WASD控制");
    await run("往右走");
    expect(events.at(-1)).toBe("hold_key d 550");
  });

  it("starts play from natural speech without acquiring control on a negation", () => {
    for (const command of [
      "开始玩",
      "你开始玩吧",
      "开始玩游戏。",
      "你自己开始玩",
    ])
      expect(controlIntent(command)).toEqual({ kind: "auto" });
    for (const command of ["别开始玩", "我想开始玩什么", "不要自己开始玩"])
      expect(controlIntent(command)).toBeUndefined();
  });
  it("discards an expired direction and replans on a newer frame only", async () => {
    const { io, run, events } = rig();
    const latest = io.frames.latest;
    const first = latest()!;
    let calls = 0;
    io.model.streamFast = async function* () {
      if (++calls === 1) {
        first.ts -= 2200;
        const second = scene(2);
        io.frames.latest = () =>
          latest() === first
            ? second
            : { ...latest()!, companionSeq: latest()!.companionSeq + 1 };
        yield '{"surface":"interactive","scene":"active","axis":"right","ms":180}';
      } else if (calls === 2)
        yield '{"surface":"interactive","scene":"active","axis":"left","ms":260}';
      else yield '{"status":"stop"}';
    };
    await run("自己玩");
    expect(events).toEqual(["hold_key left 260"]);
  });
  it("waits once for a missing capture after slow inference without extending the expired choice", async () => {
    const { io, run, events } = rig();
    const old = io.frames.latest()!;
    let calls = 0;
    io.frames.waitFresh = vi.fn(async () => {
      const newer = scene(2);
      io.frames.latest = () => newer;
      return { frame: newer, fresh: true };
    });
    io.model.streamFast = async function* () {
      if (++calls === 1) {
        old.ts -= 2200;
        yield '{"surface":"interactive","scene":"active","axis":"up"}';
      } else yield '{"scene":"ended"}';
    };
    expect(await run("自己玩")).toMatchObject({ reason: "control_ended" });
    expect(io.frames.waitFresh).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });
  const menu = {
    surface: "interactive",
    scene: "selection",
    free: true,
    options: "1234",
    names: ["dash", "speed", "shield", "heal"],
    choice: "2",
  };
  function menuRig(plans: unknown[]) {
    const test = rig();
    const { io } = test;
    const latest = io.frames.latest;
    let offset = 0;
    io.frames.latest = () => ({
      ...latest()!,
      companionSeq: latest()!.companionSeq + offset,
    });
    io.frames.waitFresh = async () => {
      offset++;
      return { frame: io.frames.latest(), fresh: true };
    };
    io.model.streamFast = async function* () {
      yield JSON.stringify(plans.shift() ?? { status: "stop" });
    };
    return test;
  }
  const activeScene = {
    surface: "interactive",
    scene: "active",
    axis: "left",
    ms: 230,
  };
  function vote(io: ControlIO, choice: string) {
    const questions: { cue: string; options: string[] }[] = [];
    io.score = async ({ state, criteria }) => {
      const options = Object.keys(criteria);
      questions.push({ cue: state.goal, options });
      return {
        choice,
        probabilities: Object.fromEntries(
          options.map((k) => [k, Number(k === choice)]),
        ),
      };
    };
    return questions;
  }
  it("keeps direct steering local and asks the scorer before vision on an unparsed modifier", async () => {
    const { run, io, events } = rig();
    const seen = vote(io, "auto");
    await run("往左走");
    expect(seen).toHaveLength(0);
    expect(events).toEqual(["hold_key left 550"]);
    await run("然后你自己大胆一点走位一下。");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options).toEqual(["auto", "plan"]);
    expect(seen[0]!.cue).not.toContain("大胆");
    expect(events.slice(1, 3)).toEqual(["fast", "hold_key left 350"]);
  });
  it.each([
    "呃，你继续自己玩。",
    "然后自己疯狂走动。",
    "自己快速移动。",
    "自己平稳地驾驶。",
  ])(
    "binds a fresh delegation once before choosing and moving: %s",
    async (goal) => {
      const { io, run, events } = menuRig([
        menu,
        menu,
        activeScene,
        { scene: "ended" },
      ]);
      const votes = vote(io, "auto");
      await run(goal);
      expect(votes).toHaveLength(1);
      expect(votes[0]!.cue).not.toMatch(/疯狂|快速|平稳/u);
      expect(events).toEqual(["hold_key 2 90", "hold_key left 230"]);
    },
  );
  it("does not infer new control from an unowned continuation, speech about someone else or a rejected vote", async () => {
    for (const phrase of [
      "疯狂走动。",
      "继续玩吧。",
      "我自己快速移动。",
      "他自己快速移动。",
      "呃，恢复自动。",
    ]) {
      const { io, run, events } = rig();
      vote(io, "auto");
      await run(phrase);
      expect(events).toEqual([]);
    }
    const { io, run, events } = rig();
    vote(io, "plan");
    expect((await run("你继续自己执行"))?.reason).toBe("control_ambiguous");
    expect(events).toEqual([]);
  });
  it("allows a subjectless follow-up only within a continuing grant", () => {
    const followup = "疯狂走动。";
    expect(controlRequest(followup, true, false)).toBeUndefined();
    expect(controlRequest(followup, true, true)).toMatchObject({
      kind: "semantic",
      question: "auto",
      allowAuto: true,
    });
    expect(controlRequest("我自己走动。", true, true)).toBeUndefined();
    expect(controlRequest("疯狂走动窗口。", true, true)).toBeUndefined();
  });
  it("does not use local authorization to prune the compound vote", async () => {
    const { io, events, run } = rig();
    const seen = vote(io, "auto");
    await run("随便选择一个，然后继续操作。");
    expect(seen.map((q) => q.options)).toEqual([["auto", "choose", "plan"]]);
    expect(events).toEqual([]);
  });
  it("starts a single redacted vote during AX alignment but waits for the original window", async () => {
    for (const same of [true, false]) {
      const { io, events, run } = menuRig([menu, menu, activeScene]);
      let release!: () => void;
      const ready = new Promise<void>((r) => {
        release = r;
      });
      const notes: string[] = [];
      io.anchor = () => "owner";
      io.canRefresh = () => true;
      io.scope = async (f) => {
        if (f.companionSeq === 1) {
          await ready;
          await io.frames.waitFresh(f.ts, 100);
          return;
        }
        return same ? "owner" : "other";
      };
      io.score = async () => {
        notes.push("score");
        release();
        return { choice: "choose", probabilities: { choose: 1, plan: 0 } };
      };
      await run("继续选择，随便选一个。");
      expect(notes).toEqual(["score"]);
      expect(events).toEqual(same ? ["hold_key 2 90"] : []);
    }
  });
  it("keeps a complete delegation when the speaker adds opaque qualifications", async () => {
    const { io, events, run } = rig();
    const seen = vote(io, "auto");
    await run("哦，你开始自己控制，自己走路，自己打小怪。");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cue).not.toContain("小怪");
    expect(events).toContain("hold_key left 350");
    for (const phrase of [
      "你开始自己控制，自己打开文件。",
      "你开始自己控制，自己不要走。",
      "你开始自己控制，自己发送消息。",
    ]) {
      expect(controlRequest(phrase)).toBeUndefined();
    }
  });
  it("does not infer authority over an unknown object from a positive vote", async () => {
    for (const choice of ["auto", "plan"]) {
      const { io, events, run } = rig();
      const seen = vote(io, choice);
      const r = await run("你自己控制一下晨风模拟。");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.cue).not.toContain("晨风");
      expect(events).toEqual([]);
      if (choice === "auto") expect(r?.reason).toBe("control_ambiguous");
      else expect(r).toBeUndefined();
    }
  });
  it("keeps a compound delegation through six different panels and six subsequent movements", async () => {
    const panels = Array.from({ length: 6 }, (_, i) => ({
      ...menu,
      names: menu.names.map((n) => n + i),
    }));
    const { run, io, events } = menuRig([
      ...panels.flatMap((m) => [m, m, activeScene]),
      { scene: "ended" },
    ]);
    const seen = vote(io, "auto");
    const result = await run("你自己继续选择，然后继续操作。");
    expect(seen.map((q) => q.options)).toEqual([["auto", "choose", "plan"]]);
    expect(events).toEqual(
      panels.flatMap(() => ["hold_key 2 90", "hold_key left 230"]),
    );
    expect(result?.reason).toBe("control_ended");
  });
  it("does not skip the initial selection or grant an implicit continuing goal", async () => {
    const first = menuRig([activeScene]);
    vote(first.io, "auto");
    expect((await first.run("你自己继续选择，然后继续操作。"))?.reason).toBe(
      "control_no_choice",
    );
    expect(first.events).toEqual([]);
    for (const phrase of [
      "继续选择，随便选一个。",
      "继续选啊。",
      "你自己选择，然后我来操作。",
    ]) {
      const { run, io, events } = menuRig([menu, menu, activeScene]);
      const seen = vote(io, "choose");
      await run(phrase);
      expect(seen.flatMap((q) => q.options)).not.toContain("auto");
      expect(events).toEqual(phrase.includes("我来") ? [] : ["hold_key 2 90"]);
    }
  });
  it("requires an explicit start-over request and two consistent free entries", async () => {
    const retry = {
      scene: "ended",
      surface: "interactive",
      free: true,
      label: "Restart",
      x: 500,
      y: 450,
    };
    for (const kind of ["valid", "implicit", "paid", "shifted"]) {
      const { run, io, events } = menuRig([
        retry,
        { ...retry, free: kind !== "paid", x: kind === "shifted" ? 150 : 500 },
        activeScene,
        { scene: "ended" },
      ]);
      io.entryPoint = (_f, x, y) => [x * 1000, y * 1000];
      const seen = vote(io, "auto");
      await run(
        "对，然后打开这个嗯晨风模拟，然后" +
          (kind === "implicit" ? "" : "重新") +
          "开始操作，你自己开始操作吧。",
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]!.cue).not.toContain("晨风");
      expect(events).toEqual(
        kind === "valid" ? ["click 500 450", "hold_key left 230"] : [],
      );
    }
  });
  it("constrains spatial requests to one visible movement on the specified axes", async () => {
    for (const axis of ["left", "right"]) {
      const { run, io, events } = menuRig([
        { ...activeScene, axis },
        activeScene,
      ]);
      const seen = vote(io, "move");
      await run("然后右上角有个星标去靠近它。");
      expect(seen[0]!.cue).not.toContain("星标");
      expect(events).toEqual(axis === "right" ? ["hold_key right 230"] : []);
    }
    for (const goal of [
      "去右上角的链接",
      "去右上角点击按钮",
      "别去右上角",
      "向右移动这个窗口",
      "你自己操作然后购买",
      "如果你自己操作",
      "往下滚动一点",
    ])
      expect(controlRequest(goal, true)).toBeUndefined();
  });
  it("falls through JEV, Fast and Slow in order without granting the fallback a key", async () => {
    const { run, io, events } = menuRig([menu, menu, activeScene]);
    const stream = io.model.streamFast;
    io.score = async () => {
      events.push("jev");
      return { choice: "choose", probabilities: { choose: 0.52, plan: 0.48 } };
    };
    io.model.streamFast = async function* (...args) {
      if (events.length === 1) {
        events.push("fast");
        yield "invalid";
        return;
      }
      yield* stream(...args);
    };
    io.model.completeSlow = async () => {
      events.push("slow");
      return { content: "choose", elapsedMs: 1 };
    };
    await run("继续选择，随便选一个。");
    expect(events).toEqual(["jev", "fast", "slow", "hold_key 2 90"]);
  });
  it("releases a cancelled vote even if the scorer ignores abort", async () => {
    const { run, session, io, events } = rig();
    io.score = () =>
      new Promise(() => {
        session.interrupt();
      });
    expect((await run("你自己继续选择，然后继续操作。"))?.status).toBe(
      "superseded",
    );
    expect(events).toEqual([]);
  });
  it("classifies a spoken handoff after local redaction and requires a live owner", async () => {
    for (const invalidate of ["none", "stop", "window"]) {
      const { io, run, events, session, change } = rig();
      let captured = "";
      io.score = async (q) => {
        captured = q.state.goal;
        if (invalidate === "stop") session.yieldControl();
        if (invalidate === "window") change();
        return { choice: "auto", probabilities: { auto: 1, plan: 0 } };
      };
      await run("能不能全程由你来操控这个场景啊？");
      expect(captured).toContain("操控");
      expect(events).toEqual(
        invalidate === "none" ? ["fast", "hold_key left 350", "fast"] : [],
      );
    }
    for (const phrase of [
      "别自己操控",
      "他说你自己选",
      "你控制应用窗口",
      "请代选我的私人联系人",
      "输入你自己来移动吧",
      "我来选",
    ])
      expect(controlRequest(phrase, true)).toBeUndefined();
  });
  it("limits a semantic movement to the spoken direction and reuses the actuator", async () => {
    const { io, run, events } = rig();
    io.score = async (q) => {
      expect(Object.keys(q.criteria)).toEqual(["move", "plan"]);
      return { choice: "move", probabilities: { move: 1, plan: 0 } };
    };
    await run("请你稍微往左边挪一点吧");
    expect(events).toEqual(["hold_key left 220"]);
  });
  it.each([
    "往下来一点往下来一点。",
    "往下移，让捉间上宠往下移。",
    "往左移，往左移。",
  ])(
    "routes repeated directed speech through a masked vote and a visual check: %s",
    async (raw) => {
      const axis = raw.includes("左") ? "left" : "down";
      const { run, io, events } = menuRig([{ ...activeScene, axis }]);
      const seen = vote(io, "move");
      const r = await run(raw);
      expect(seen.map((q) => q.options)).toEqual([["move", "plan"]]);
      expect(seen[0]?.cue).not.toMatch(/捉间|宠/);
      expect(events).toEqual(["hold_key " + axis + " 230"]);
      expect(r?.steps).toBe(1);
    },
  );
  it("does not dispatch a repeated direction when visual verification disagrees", async () => {
    const { run, io, events } = menuRig([activeScene]);
    const seen = vote(io, "move");
    await run("往下来一点往下来一点。");
    expect(seen).toHaveLength(1);
    expect(events).toEqual([]);
    for (const raw of [
      "往下来一点，往下滚动",
      "不要往下移，往下移。",
      "往下移，向上移，往下移。",
      "往左移窗口往左移。",
    ])
      expect(controlRequest(raw)).toBeUndefined();
  });
  it("accepts ASR hesitation and repeated direction tokens without granting a lasting goal", async () => {
    const { events, run } = rig();
    await run("往右往右继续往右");
    expect(events).toEqual(["hold_key right 550"]);
  });
  it("chooses once on manual takeover even if another menu opens", async () => {
    const another = { ...menu, names: ["focus", "build", "speed", "dash"] };
    const { run, session, events } = menuRig([menu, menu, another]);
    expect(await run("我来操作，你随便挑一个")).toMatchObject({
      status: "completed",
      steps: 1,
    });
    expect(session.mode).toBe("directed");
    expect(events).toEqual(["hold_key 2 90"]);
  });
  it("declines unverified choices and cannot transform a selection into movement", async () => {
    const active = { surface: "interactive", scene: "active", axis: "left" };
    for (const plans of [
      [menu, menu, menu],
      [active],
      [{ ...menu, free: false }],
    ]) {
      const { run, events } = menuRig(plans);
      const expected = plans.length === 3 ? 1 : 0;
      expect((await run("我来操作，你选一项"))?.status).toBe("paused");
      expect(events).toEqual(Array(expected).fill("hold_key 2 90"));
    }
  });
  it("continues a delegated goal after a steering request and distinct foreground choices", async () => {
    const next = { ...menu, names: ["focus", "build", "speed", "dash"] };
    const { io, events, run, session } = menuRig([
      menu,
      menu,
      next,
      next,
      { surface: "interactive", scene: "active", axis: "right", ms: 250 },
    ]);
    const stream = io.model.streamFast;
    let first = true;
    io.model.streamFast = async function* (...args) {
      if (first) {
        first = false;
        session.interrupt();
        return;
      }
      yield* stream(...args);
    };
    expect((await run("你自己玩"))?.status).toBe("superseded");
    await run("往左走");
    expect(events).toEqual([
      "hold_key left 550",
      "hold_key 2 90",
      "hold_key 2 90",
      "hold_key right 250",
    ]);
  });
  it("verifies a free in-run menu across frames and resumes movement", async () => {
    const { events, run } = menuRig([
      menu,
      menu,
      { surface: "interactive", scene: "active", axis: "left", ms: 230 },
    ]);
    await run("开始玩");
    expect(events).toEqual(["hold_key 2 90", "hold_key left 230"]);
  });
  it("permits one fresh Slow check on missing evidence but never overrides a contrary foreground", async () => {
    for (const missing of [true, false]) {
      const { run, io, events } = menuRig([
        menu,
        missing
          ? { surface: "interactive", scene: "unknown" }
          : { scene: "dialog" },
        { scene: "ended" },
      ]);
      const slow = vi.fn(async () => ({
        content: JSON.stringify(menu),
        elapsedMs: 1,
      }));
      io.model.completeSlow = slow;
      await run("自己玩");
      expect(slow).toHaveBeenCalledTimes(missing ? 1 : 0);
      expect(events).toEqual(missing ? ["hold_key 2 90"] : []);
    }
  });
  it("abandons an expired choice during verification and observes the replacement instead of asking Slow about an old panel", async () => {
    const { run, io, events } = menuRig([]);
    const latest = io.frames.latest;
    let replaced = false,
      reads = 0;
    io.frames.latest = () =>
      replaced
        ? {
            ...latest()!,
            companionSeq: latest()!.companionSeq + 3,
            jpeg: scene(4, 16).jpeg,
          }
        : latest();
    io.model.streamFast = async function* () {
      reads++;
      if (reads === 1) yield JSON.stringify(menu);
      else if (reads === 2) {
        replaced = true;
        yield "invalid";
      } else yield '{"scene":"ended"}';
    };
    const slow = vi.spyOn(io.model, "completeSlow");
    const r = await run("自己玩");
    expect(r?.reason).toBe("control_ended");
    expect(slow).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(reads).toBe(3);
  });
  it.each(["unchanged", "replaced", "veto", "other owner"])(
    "observes an obstruction without input until an independently confirmed replacement: %s",
    async (kind) => {
      const { run, io, events, change } = menuRig([
        activeScene,
        { scene: "dialog" },
        activeScene,
        kind === "veto" ? { scene: "dialog" } : activeScene,
        { scene: "ended" },
      ]);
      let reads = 0;
      const next = io.frames.waitFresh;
      const latest = io.frames.latest;
      let replacement: LiveFrame | undefined;
      io.frames.latest = () => replacement ?? latest();
      io.frames.waitFresh = async (...args) => {
        const r = await next(...args);
        if (++reads === 1 && kind === "other owner") change();
        if (kind === "unchanged") return r;
        const old = replacement ?? r.frame!;
        replacement = { ...scene(old.companionSeq + 1), ts: old.ts + 1 };
        if (reads === 1) expect(events).toEqual(["hold_key left 230"]);
        return { frame: replacement, fresh: true };
      };
      const outcome = await run("自己玩");
      if (kind === "other owner")
        expect(outcome?.reason).toBe("control_target_changed");
      expect(events).toEqual(
        Array(kind === "replaced" ? 2 : 1).fill("hold_key left 230"),
      );
    },
  );
  it("keeps authority through successive distinct temporary choices", async () => {
    const options = Array.from({ length: 5 }, (_, i) => ({
      ...menu,
      names: menu.names.map((n) => n + i),
    }));
    const { events, run } = menuRig([
      ...options.flatMap((m) => [m, m]),
      activeScene,
      { scene: "ended" },
    ]);
    await run("自己玩");
    expect(events).toEqual([
      ...Array(5).fill("hold_key 2 90"),
      "hold_key left 230",
    ]);
  });
  it("allows back-to-back rewards only for confirmed distinct menus", async () => {
    const next = { ...menu, names: ["dash", "speed", "power", "luck"] };
    const reordered = { ...menu, names: [...menu.names].reverse() };
    const typo = { ...menu, names: ["dash", "speed", "shield", "heal!"] };
    for (const [a, b, count] of [
      [next, next, 2],
      [next, menu, 1],
      [reordered, reordered, 1],
      [typo, typo, 1],
    ] as const) {
      const { events, run } = menuRig([menu, menu, a, b]);
      await run("自己玩");
      expect(events).toEqual(Array(count).fill("hold_key 2 90"));
    }
  });
  it.each(["expired", "stalled"])(
    "drops a verified choice when the post-decode frame is %s",
    async (kind) => {
      const { io, run, events } = menuRig([menu, menu, { scene: "ended" }]);
      const latest = io.frames.latest;
      const wait = io.frames.waitFresh;
      let reads = 0;
      io.frames.waitFresh = async (...args) => {
        if (++reads !== 2) return wait(...args);
        const old = latest()!;
        if (kind === "stalled") return { frame: old, fresh: false };
        const next = { ...scene(old.companionSeq + 1, 15), ts: old.ts + 1 };
        io.frames.latest = () => next;
        return { frame: next, fresh: true };
      };
      await run("自己玩");
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(events).toEqual([]);
    },
  );
  it("treats a dialog during verification as a veto until it is observably gone", async () => {
    const { io, run, events } = menuRig([
      activeScene,
      menu,
      { scene: "dialog" },
      activeScene,
      activeScene,
      { scene: "ended" },
    ]);
    const latest = io.frames.latest;
    const wait = io.frames.waitFresh;
    let reads = 0;
    let dismissed = false;
    io.frames.latest = () => {
      const before = latest()!;
      return dismissed
        ? { ...before, jpeg: scene(before.seq, 27).jpeg }
        : before;
    };
    io.frames.waitFresh = async (...args) => {
      if (++reads === 2) {
        expect(events).toEqual(["hold_key left 230"]);
        dismissed = true;
      }
      return wait(...args);
    };
    await run("自己玩");
    expect(dismissed).toBe(true);
    expect(events).toEqual(["hold_key left 230", "hold_key left 230"]);
  });
  it("requires an independent matching pair after inconsistent option sets", async () => {
    const short = { ...menu, options: "123", names: menu.names.slice(0, 3) };
    const stable = menuRig([
      menu,
      short,
      menu,
      menu,
      activeScene,
      { scene: "ended" },
    ]);
    await stable.run("自己玩");
    expect(stable.events).toEqual(["hold_key 2 90", "hold_key left 230"]);
    const recovered = menuRig([
      short,
      menu,
      menu,
      activeScene,
      { scene: "ended" },
    ]);
    await recovered.run("自己玩");
    expect(recovered.events).toEqual(["hold_key 2 90", "hold_key left 230"]);
    const conflict = menuRig([menu, short, menu, short]);
    expect(await conflict.run("自己玩")).toMatchObject({
      reason: "control_selection_unverified",
    });
    expect(conflict.events).toEqual([]);
    const veto = menuRig([menu, { ...short, free: false }, menu, menu]);
    await veto.run("自己玩");
    expect(veto.events).toEqual([]);
  });
  it("does not accept a different window after reviewing a destination", async () => {
    const { session, io, events } = rig();
    io.scope = async (_frame, _signal, expected) =>
      expected === "reviewed" ? undefined : "replacement";
    const route = session.steps(
      "直接开始玩",
      io.frames.latest(),
      io,
      new AbortController().signal,
      "reviewed",
    );
    expect(await route.next()).toMatchObject({
      done: true,
      value: { status: "paused", reason: "control_target_changed" },
    });
    expect(events).toEqual([]);
  });
  it("requires the same selected option and hotkey across two images even after a verification retry", async () => {
    const changed = { ...menu, names: ["dash", "power", "shield", "heal"] };
    const conflict = menuRig([menu, changed, menu, changed]);
    expect(await conflict.run("自己玩")).toMatchObject({
      reason: "control_selection_unverified",
    });
    expect(conflict.events).toEqual([]);
    const differentChoice = { ...menu, choice: "1" };
    const stable = menuRig([differentChoice, changed]);
    await stable.run("自己玩");
    expect(stable.events).toEqual(["hold_key 1 90"]);
  });
  it("does not double-submit or trust changed, ambiguous, paid or malformed choices", async () => {
    const repeated = menuRig([menu, menu, menu, menu]);
    await repeated.run("自己玩");
    expect(repeated.events).toEqual(["hold_key 2 90"]);
    for (const unsafe of [
      { options: "12" },
      { choice: ["2"] },
      { names: ["one"] },
      { names: undefined },
      { choice: "5" },
      { free: false },
      { price: 1 },
      { options: "112" },
      { key: "x" },
      { axis: "up" },
    ]) {
      const { run, events } = menuRig([menu, { ...menu, ...unsafe }]);
      await run("自己玩");
      expect(events).toEqual([]);
    }
    const missing = menuRig([menu, menu]);
    missing.io.frames.waitFresh = async () => ({ fresh: false });
    expect(await missing.run("自己玩")).toMatchObject({
      reason: "control_no_feedback",
    });
    expect(missing.events).toEqual([]);
    const focus = menuRig([menu, menu]);
    focus.io.frames.waitFresh = async () => {
      focus.change();
      return { fresh: true };
    };
    await focus.run("自己玩");
    expect(focus.events).toEqual([]);
  });
  it("only relocates an unbound capture and revalidates the original window before inference", async () => {
    for (const valid of [true, false]) {
      const { run, io, events } = rig();
      const other = { ...scene(2), activeDisplayId: 3 };
      io.scope = async (f) =>
        f.activeDisplayId === 3 ? (valid ? "bound" : "different") : undefined;
      io.locate = async () => ({ frame: other, scope: "bound" });
      io.frames.latest = () => other;
      io.model.streamFast = async function* () {
        events.push("observed");
        yield '{"status":"stop"}';
      };
      await run("自己玩");
      expect(events).toEqual(valid ? ["observed"] : []);
    }
  });
  it("checks the sign and viewport only when proving a scroll", () => {
    const rect = [-256, 0, 256, 144] as const;
    const a = { ...scene(1), activeDisplayRect: rect };
    const b = { ...scene(2, 0, 36), activeDisplayRect: rect };
    const c = { ...scene(3, 0, 0), activeDisplayRect: rect };
    expect(estimateTranslation(a, b, "down", rect)).toBe("progress");
    expect(estimateTranslation(a, b, "up", rect)).toBe("unconfirmed");
    expect(estimateTranslation(b, c, "up", rect)).toBe("progress");
    expect(estimateTranslation(a, b, "down", [-256, 0, 20, 144])).toBe(
      "unconfirmed",
    );
    expect(estimateTranslation(a, c, "down", rect)).toBe("unconfirmed");
  });
  it("distinguishes broad translation from a static frame", () => {
    const a = scene(1),
      b = scene(2, 12);
    expect(estimateTranslation(a, b, "left")).toBe("progress");
    expect(
      estimateTranslation(a, { ...b, frameGen: 77 }, "left"),
    ).toBeUndefined();
    expect(
      estimateTranslation(a, { ...b, capturePid: 17 }, "left"),
    ).toBeUndefined();
    expect(estimateTranslation(a, { ...a, companionSeq: 3 }, "right")).toBe(
      "unconfirmed",
    );
    expect(
      estimateTranslation(a, { ...b, secureInput: true }, "left"),
    ).toBeUndefined();
  });
  it("lets a slow identity scan finish without reusing it for geometry or rolling back focus", async () => {
    const meta = (seq: number) =>
      ({
        seq,
        frame_gen: 2,
        display_id: 2,
        capture_pid: 42,
        frontmost_bundle_id: "app",
      }) as MediaFrameMetaData;
    const ax = (seq: number) =>
      ({
        frame_seq: seq,
        table_id: "t" + seq,
        target_pid: 42,
        target_bundle_id: "app",
        truncated: false,
        elements: [
          {
            n: 1,
            name: "A",
            role: "AXWindow",
            window_id: 42,
            actions: [],
            bounds: [0, 0, 256, 144],
          },
        ],
      }) as AxElementsData;
    const executor = new CompanionExecutor({
      getMode: () => "drive",
      transport: {
        isClientConnected: true,
        sendJson() {
          return true;
        },
      },
    });
    const signal = new AbortController().signal;
    try {
      executor.onFrameMeta(meta(1));
      const binding = new DecisionCascade(
        () =>
          executor.latestAxElements
            ? { meta: executor.latestFrameMeta!, ax: executor.latestAxElements }
            : undefined,
        undefined,
        (...p) => executor.alignNavigationFrame(...p),
      );
      const bindingWait = binding.controlScope(scene(1), signal);
      for (let seq = 2; seq <= 8; seq++) executor.onFrameMeta(meta(seq));
      executor.onAxElements(ax(1));
      const scope = await bindingWait;
      expect(scope).toBeTruthy();
      expect(binding.currentControlScope(scene(8), scope)).toBeUndefined();
      const editing = ax(8);
      executor.onAxElements({
        ...editing,
        elements: [
          ...editing.elements,
          {
            ...editing.elements[0]!,
            role: "AXTextField",
            n: 2,
            is_focused_editable: true,
          },
        ],
      });
      executor.onAxElements(ax(7));
      expect(executor.latestAxElements?.frame_seq).toBe(8);
      expect(binding.currentControlScope(scene(1), scope)).toBeUndefined();
    } finally {
      executor.dispose();
    }
  });
  it.each([
    "same",
    "owner",
    "editing",
    "dialog",
    "incomplete",
    "unknown",
    "display",
    "stale",
  ])(
    "uses earlier AX only to constrain a new live scan: %s",
    async (scenario) => {
      const f = scene(2);
      const win = {
        n: 1,
        role: "AXWindow",
        name: "window",
        actions: [],
        bounds: [0, 0, 256, 144] as const,
        window_id: scenario === "unknown" ? undefined : 42,
      };
      let meta = {
        seq: 2,
        frame_gen: 2,
        display_id: 2,
        capture_pid: 42,
        frontmost_bundle_id: "app",
      } as MediaFrameMetaData;
      let ax = {
        target_pid: 42,
        target_bundle_id: "app",
        table_id: "earlier",
        truncated: false,
        frame_seq: 1,
        elements: [win],
      } as AxElementsData;
      const c = new DecisionCascade(
        () => ({ meta, ax }),
        undefined,
        async () => {
          meta = {
            ...meta,
            seq: 4,
            display_id: scenario === "display" ? 1 : 2,
          };
          ax = {
            ...ax,
            frame_seq: scenario === "stale" ? 1 : 3,
            table_id: "fresh",
            truncated: scenario === "incomplete",
            elements: [
              {
                ...win,
                window_id: scenario === "owner" ? 99 : win.window_id,
                is_focused_editable: scenario === "editing",
                in_dialog: scenario === "dialog",
              },
            ],
          };
        },
      );
      expect(c.controlReference(f)).toBeUndefined();
      expect(c.currentControlScope(f)).toBeUndefined();
      const bound = await c.controlScope(f, new AbortController().signal);
      if (scenario === "same") {
        expect(bound).toBeTruthy();
        expect(c.controlReference(f)).toEqual({ table_id: "fresh", index: 1 });
      } else expect(bound).toBeUndefined();
    },
  );
  it("checks owner, focused field and window identity for ongoing control", async () => {
    const meta = {
      seq: 2,
      frame_gen: 2,
      display_id: 2,
      capture_pid: 42,
      frontmost_bundle_id: "app",
    } as MediaFrameMetaData;
    let ax = {
      target_pid: 42,
      target_bundle_id: "app",
      truncated: false,
      frame_seq: 2,
      table_id: "test",
      elements: [
        {
          n: 1,
          name: "A",
          role: "AXWindow",
          actions: [],
          bounds: [0, 0, 256, 144] as const,
        },
      ],
    } as AxElementsData;
    const c = new DecisionCascade(() => ({ meta, ax })),
      s = new AbortController().signal;
    const bound = await c.controlScope(scene(2), s);
    expect(bound).toBeTruthy();
    const ahead = new DecisionCascade(() => ({
      meta: { ...meta, seq: 3 },
      ax,
    }));
    expect(ahead.controlAnchor(scene(2))).toBe(bound);
    expect(ahead.canRefreshControl(scene(2), bound!)).toBe(true);
    expect(ahead.canRefreshControl(scene(2), "different")).toBe(false);
    expect(ahead.controlAnchor(scene(3))).toBeUndefined();
    expect(await ahead.controlScope(scene(2), s)).toBeUndefined();
    expect(await ahead.controlScope(scene(2), s, bound)).toBe(bound);
    expect(await ahead.controlScope(scene(2), s, "new window")).toBeUndefined();
    expect(await ahead.controlScope(scene(3), s, bound)).toBeUndefined();
    const delayed = new DecisionCascade(() => ({
      meta: { ...meta, seq: 12 },
      ax: { ...ax, elements: [{ ...ax.elements[0]!, window_id: 80 }] },
    }));
    const identity = await delayed.controlScope(scene(2), s);
    expect(identity).toBeTruthy();
    expect(delayed.controlReference(scene(2))).toEqual({
      table_id: "test",
      index: 1,
    });
    expect(await delayed.controlScope(scene(2), s, bound)).toBeUndefined();
    expect(await delayed.controlScope(scene(12), s, identity)).toBeUndefined();
    const remote = [256, 0, 256, 144] as const;
    const cross = new DecisionCascade(() => ({
      meta: { ...meta, active_display_rect: remote },
      ax,
    }));
    const cursor = {
      ...scene(2),
      activeDisplayRect: remote,
      displays: [
        { display_id: 2, rect: remote, scale: 1 },
        { display_id: 3, rect: [0, 0, 256, 144] as const, scale: 1 },
      ],
    };
    expect(await cross.controlScope(cursor, s)).toBeUndefined();
    expect(cross.controlDestination(cursor)?.display).toBe(3);
    expect(
      cross.controlDestination({ ...cursor, displays: [] }),
    ).toBeUndefined();
    expect(
      cross.controlDestination({ ...cursor, secureInput: true }),
    ).toBeUndefined();
    ax = {
      ...ax,
      elements: [
        ...ax.elements,
        { ...ax.elements[0]!, role: "AXTextField", is_focused_editable: true },
      ],
    };
    expect(c.currentControlScope(scene(2), bound)).toBeUndefined();
    expect(c.controlAnchor(scene(2))).toBeUndefined();
    expect(ahead.canRefreshControl(scene(2), bound!)).toBe(false);
    expect(await c.controlScope(scene(2), s)).toBeUndefined();
    expect(await c.controlScope(scene(3), s)).toBeUndefined();
  });
  it("emits one PID-bound native timed hold and rejects a switched capture", async () => {
    const payloads: ComputerCommandsData[] = [];
    const executor: CompanionExecutor = new CompanionExecutor({
      getMode: () => "drive",
      supportsTimedHold: () => true,
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const p = data as unknown as ComputerCommandsData;
            payloads.push(p);
            queueMicrotask(() =>
              executor.onCommandResult({ cmd_id: p.cmd_id, ok: true }),
            );
          }
          return true;
        },
      },
    });
    const f = scene(1),
      signal = new AbortController().signal;
    const cmd = {
      kind: "gui" as const,
      raw: "hold_key a 550",
      verb: "hold_key",
      ownerPid: 42,
      controlWindow: { table_id: "native", index: 1 },
      args: { key: "a", ms: 550 },
    };
    const meta = {
      seq: 1,
      capture_pid: 42,
      display_id: 2,
      frame_gen: 2,
    } as MediaFrameMetaData;
    try {
      executor.beginTask();
      executor.onFrameMeta(meta);
      expect((await executor.execute(cmd, f, signal)).ok).toBe(true);
      expect(payloads[0]).toMatchObject({
        input_capture_pid: 42,
        cmds: [
          { verb: "hold", args: ["a", 550], control_window: cmd.controlWindow },
        ],
      });
      executor.onFrameMeta({ ...meta, capture_pid: 43 });
      expect((await executor.execute(cmd, f, signal)).ok).toBe(false);
      expect(payloads).toHaveLength(1);
    } finally {
      await executor.endTask();
      executor.dispose();
    }
  });
});

it("preempts an in-flight autonomous plan on a voice correction through LiveLoop", async () => {
  const { io, events } = rig();
  let armed!: () => void;
  const started = new Promise<void>((resolve) => {
    armed = resolve;
  });
  let prompts = 0;
  io.model.streamFast = async function* (_messages, signal) {
    if (++prompts === 1) {
      armed();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield '{"surface":"interactive","scene":"active","axis":"left","ms":250}';
    } else yield '{"status":"stop"}';
  };
  const cascade = new DecisionCascade(() => {
    const f = io.frames.latest()!;
    return {
      meta: {
        seq: f.seq,
        frame_gen: f.frameGen,
        display_id: 2,
        capture_pid: 42,
        frontmost_bundle_id: "app",
      } as MediaFrameMetaData,
      ax: {
        target_pid: 42,
        target_bundle_id: "app",
        frame_seq: f.companionSeq,
        table_id: "t" + f.seq,
        truncated: false,
        elements: [
          {
            n: 1,
            role: "AXWindow",
            name: "private",
            actions: [],
            bounds: [0, 0, 256, 144],
          },
        ],
      },
    };
  });
  const loop = new LiveLoop({
    os: "macos",
    model: io.model,
    cascade,
    frames: io.frames,
    executor: {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command, f, s) {
        expect(command.ownerPid).toBe(42);
        return io.execute(command, f!, 1, s, "surface1");
      },
    },
  });
  try {
    expect(
      await loop.submitTask("自己玩", "text", undefined, 99),
    ).toMatchObject({ status: "paused", reason: "control_target_changed" });
    expect(events).toEqual([]);
    expect(loop.handlesControlPartial("往下")).toBe(true);
    expect(loop.handlesControlPartial("往下滚动一点")).toBe(false);
    expect(loop.handlesControlPartial("往右移动窗口")).toBe(false);
    expect(controlRequest("往下滚动一点", true)).toBeUndefined();
    const old = loop.submitTask("用WASD自己玩", "voice");
    await started;
    const latest = loop.submitTask("往右走", "voice");
    expect((await old).status).toBe("superseded");
    expect((await latest).status).toBe("paused");
    expect(events).toEqual(["hold_key d 550"]);
    expect(prompts).toBe(2);
    await loop.submitTask("听我指挥", "voice");
    await loop.submitTask("左", "voice");
    expect(events).toEqual(["hold_key d 550", "hold_key a 550"]);
    expect(prompts).toBe(2);
    const off = loop.on((e) => {
      if (e.type === "command.dispatched") void loop.stop("user_takeover");
    });
    await loop.submitTask("往右走", "voice");
    off();
    expect(loop.manualOverride).toBe(true);
    expect((await loop.submitPartial("打开日历")).status).toBe("noop");
    expect(events).toEqual(["hold_key d 550", "hold_key a 550"]);
    await loop.submitTask("听我指挥", "voice");
    expect(loop.manualOverride).toBe(false);
    await loop.stop();
    expect(loop.controlActive).toBe(false);
  } finally {
    await loop.close();
  }
});

describe("control authority across final speech and fresh frames", () => {
  it("keeps delegation below WAIT/ACT/STOP and out of a pending query", () => {
    const router = new LiveTriggerRouter({});
    const commit = vi.fn(),
      score = vi.fn();
    router.routeFinal("搜索一下", () => "one", score, commit);
    router.onSpeechHold();
    router.onUtteranceStart();
    router.routeFinal("请你自己自由地移动", () => "one", score, commit);
    router.routeFinal("我接管", () => "one", score, commit);
    expect(commit.mock.calls.map(([s]) => s.kind)).toEqual([
      "WAIT",
      "ACT",
      "STOP",
    ]);
    expect(commit.mock.calls[1]?.[0].text).toBe("请你自己自由地移动");
    expect(score).not.toHaveBeenCalled();
  });
  it("parses repeated short gestures and complete handoff clauses only", () => {
    expect(controlIntent("向右移动一点向右移动一点")).toMatchObject({
      directions: ["right"],
      ms: 220,
    });
    expect(controlIntent("你自己开始移动，自己走动吧")).toEqual({
      kind: "auto",
    });
    for (const s of [
      "自己选择一个",
      "自己慢慢移动窗口",
      "输入自己自由移动",
      "别自己慢慢走动",
      "自己随意走位吗",
      "如果你自己随意移动",
      "你自己来回走动，发消息",
      "向右走一点再删除",
    ])
      expect(controlIntent(s, true)).toBeUndefined();
  });
  it("only sends a closed cue to JEV and keeps planning after a confirmed segment", async () => {
    const { run, io, events } = rig();
    io.score = vi.fn(async (q) => {
      expect(q.state).toEqual({ app: "连续控制", goal: "你自己自由移动" });
      return { choice: "auto", probabilities: { auto: 0.95, plan: 0.05 } };
    });
    await run("请你自己开始自由地移动吧");
    expect(io.score).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["fast", "hold_key left 350", "fast"]);
    await run("向右走");
    expect(io.score).toHaveBeenCalledTimes(1);
  });
  it("falls back through constrained Fast and Slow without allowing text to execute", async () => {
    const { run, io, events } = rig();
    io.score = async () => ({
      choice: "auto",
      probabilities: { auto: 1, plan: 1 },
    });
    io.model.streamFast = async function* (messages) {
      if (typeof messages[1]?.content === "string") {
        events.push("fast cue");
        yield "hold_key a 900";
      } else {
        events.push("vision");
        yield '{"scene":"inactive"}';
      }
    };
    io.model.completeSlow = async () => {
      events.push("slow cue");
      return { content: "auto", elapsedMs: 1 };
    };
    await run("你自己随意移动");
    expect(events).toEqual(["fast cue", "slow cue", "vision"]);
  });
  it.each(["reject", "interrupt", "window"])(
    "denies a %s during an ambiguous handoff",
    async (kind) => {
      const { run, io, events, change, session } = rig();
      io.score = async () => {
        if (kind === "interrupt") session.yieldControl();
        if (kind === "window") change();
        return kind === "reject"
          ? { choice: "plan", probabilities: { auto: 0, plan: 1 } }
          : { choice: "auto", probabilities: { auto: 1, plan: 0 } };
      };
      const result = await run("自己灵活走动");
      expect(result?.status).toBe(
        kind === "interrupt" ? "superseded" : "paused",
      );
      expect(events).toEqual([]);
      expect(session.mode).not.toBe("autonomous");
    },
  );
  it("preserves the autonomous deadline across a spoken correction", async () => {
    const { run, io, session, events } = rig();
    let now = io.frames.latest()!.ts;
    io.now = () => now;
    io.model.streamFast = async function* () {
      session.interrupt();
      yield '{"status":"wait"}';
    };
    await run("自己移动");
    now += 89970;
    const latest = io.frames.latest;
    io.frames.latest = () => ({ ...latest()!, ts: now });
    const result = await drive(
      session,
      "向左走",
      io.frames.latest(),
      io,
      new AbortController().signal,
    );
    expect(result?.reason).toBe("control_budget");
    expect(events).toEqual([]);
  });
  it.each([
    "same",
    "window",
    "generation",
    "screen",
    "pid",
    "secure",
    "age",
    "geometry",
    "lost",
    "unanchored",
  ])(
    "requires the original identity and a fresh pair after a %s capture race",
    async (kind) => {
      const { run, io, events } = rig();
      const next = scene(2);
      if (kind === "generation") next.frameGen++;
      if (kind === "screen") next.activeDisplayId = 4;
      if (kind === "pid") next.capturePid = 333;
      if (kind === "secure") next.secureInput = true;
      if (kind === "age") next.ts -= 2500;
      if (kind === "geometry") next.width++;
      io.anchor = () => (kind === "unanchored" ? undefined : "A");
      io.canRefresh = () => true;
      io.frames.latest = () => next;
      io.scope = async (f) =>
        f.seq === 1 || kind === "lost"
          ? undefined
          : kind === "window"
            ? "B"
            : "A";
      const result = await run("向左移动");
      if (kind === "same") expect(events).toEqual(["hold_key left 550"]);
      else {
        expect(events).toEqual([]);
        expect(result?.status).toBe("paused");
      }
    },
  );
  it("does not let an old control session follow a new frame generation", async () => {
    const { run, io, events } = rig();
    await run("听我指挥");
    io.frames.latest()!.frameGen++;
    expect((await run("向上走"))?.reason).toBe("control_target_changed");
    expect(events).toEqual([]);
  });
  it("gates an explicit entry on two fresh observations and rechecks the scene after the click", async () => {
    const { run, io, events } = rig();
    const first = io.frames.latest()!;
    let current = first;
    const start =
      '{"surface":"interactive","scene":"entry","free":true,"label":"Start","x":500,"y":450}';
    io.entryPoint = (_f, x, y) => [x * 1000, y * 1000];
    io.frames.latest = () => current;
    io.frames.waitFresh = async () => {
      current = {
        ...current,
        companionSeq: current.companionSeq + 1,
        ts: Date.now(),
      };
      return { frame: current, fresh: true };
    };
    io.model.streamFast = async function* () {
      events.push("visual");
      yield !events.includes("click")
        ? start
        : events.includes("hold_key")
          ? '{"scene":"ended"}'
          : '{"surface":"interactive","scene":"active","axis":"left"}';
    };
    io.execute = async (command) => {
      events.push(command.verb);
      if (command.verb === "click")
        expect(command.args).toMatchObject({ x: 500, y: 450 });
      current = scene(current.companionSeq + 1, events.length * 8);
      return {
        ok: true,
        command,
        startedAt: current.ts,
        finishedAt: current.ts,
      };
    };
    await run("请直接开始玩吧");
    expect(events).toEqual([
      "visual",
      "visual",
      "click",
      "visual",
      "hold_key",
      "visual",
    ]);
  });
  it.each([
    "implicit",
    "paid",
    "shifted",
    "label",
    "bounds",
    "stale",
    "changed",
  ])("refuses an %s entry proposal", async (kind) => {
    const { run, io, events } = rig();
    let current = io.frames.latest()!;
    io.entryPoint = () => (kind === "bounds" ? undefined : [130, 80]);
    io.frames.latest = () => current;
    io.frames.waitFresh = async () => {
      if (kind !== "stale")
        current =
          kind === "changed" ? scene(2, 40) : { ...current, companionSeq: 2 };
      return { frame: current, fresh: true };
    };
    let n = 0;
    io.model.streamFast = async function* () {
      n++;
      yield JSON.stringify({
        surface: "interactive",
        scene: "entry",
        free: kind !== "paid",
        label: kind === "label" ? "Buy" : "Start",
        x: 500,
        y: kind === "shifted" && n === 2 ? 600 : 450,
      });
    };
    expect(
      (await run(kind === "implicit" ? "自己移动" : "开始玩"))?.status,
    ).toBe("paused");
    expect(events).toEqual([]);
    expect(stablePoint(scene(1), scene(2, 40), 0.5, 0.45)).toBe(false);
  });
});

it.each(["switch", "front", "wrong", "prepared", "lost"])(
  "binds the destination of a spoken compound before control (%s)",
  async (mode) => {
    const { io, events } = rig();
    const frame = (seq: number, app: string) => ({
      ...scene(seq),
      frontmostApp: app,
      capturePid: app === "Google Chrome" ? 44 : 42,
    });
    let latest = frame(
      1,
      mode === "front" || mode === "prepared" ? "Google Chrome" : "Finder",
    );
    const cascade = new DecisionCascade(
      () => ({
        meta: {
          seq: latest.seq,
          frame_gen: 2,
          display_id: 2,
          capture_pid: latest.capturePid,
          frontmost_bundle_id: "app",
        } as MediaFrameMetaData,
        ax: {
          target_pid: latest.capturePid,
          target_bundle_id: "app",
          frame_seq: latest.companionSeq,
          table_id: "t" + latest.seq,
          truncated: false,
          elements: [
            {
              n: 1,
              role: "AXWindow",
              name: "private",
              actions: [],
              bounds: [0, 0, 256, 144],
            },
          ],
        },
      }),
      async () => {
        events.push("jev");
        return { choice: "auto", probabilities: { auto: 1, plan: 0 } };
      },
    );
    const loop = new LiveLoop({
      os: "macos",
      model: io.model,
      cascade,
      frames: {
        latest: () => latest,
        capture: async () => latest,
        waitFresh: async () => ({ frame: latest, fresh: false }),
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(command) {
          events.push(command.verb);
          if (command.verb === "open_app")
            latest = frame(2, mode === "wrong" ? "Notes" : "Google Chrome");
          else {
            expect(command.ownerPid).toBe(44);
            latest = frame(3, "Finder");
          }
          return {
            command,
            ok: true,
            startedAt: latest.ts,
            finishedAt: latest.ts,
          };
        },
      },
    });
    try {
      loop.on((e) => {
        if (e.type === "task.progress") events.push(e.phase);
      });
      const prepared =
        mode === "prepared" || mode === "lost"
          ? { app: "Google Chrome", rest: "开始操控这个模拟", corrected: false }
          : undefined;
      if (prepared)
        loop.recordInstantCommand("打开浏览器", {
          verb: "open_app",
          kind: "gui",
          args: { app: prepared.app },
          raw: "open_app Chrome",
        });
      await loop.submitTask(
        "打开Chrome然后开始操控这个模拟",
        "voice",
        prepared,
      );
      expect(events).toEqual(
        mode === "lost"
          ? []
          : mode === "wrong"
            ? ["jev", "open_app"]
            : [
                "jev",
                ...(mode === "switch" ? ["open_app"] : []),
                "autonomous",
                "fast",
                "hold_key",
              ],
      );
    } finally {
      await loop.close();
    }
  },
);

it.each(["noise", "takeover", "focus", "cancel", "lost", "stale"])(
  "revalidates a pending autonomous plan on %s",
  async (kind) => {
    const { session, io, run, events, change } = rig();
    let frame = io.frames.latest()!;
    io.frames.latest = () => frame;
    io.frames.waitFresh = async () => ({ frame, fresh: false });
    const score = vi.fn(async () => ({
      choice: "auto",
      probabilities: { auto: 1, plan: 0 },
    }));
    io.score = score;
    let paused!: () => void;
    const ready = new Promise<void>((r) => (paused = r));
    let calls = 0;
    io.model.streamFast = async function* () {
      if (++calls === 1) {
        session.suspendForSpeech();
        session.suspendForSpeech();
        paused();
        yield '{"surface":"interactive","scene":"active","axis":"left","ms":300}';
      } else if (calls === 2)
        yield '{"surface":"interactive","scene":"active","axis":"right","ms":300}';
      else yield '{"scene":"ended"}';
    };
    const task = run("你自己操控这个模拟");
    await ready;
    expect(events).toEqual([]);
    if (kind === "takeover") session.yieldControl();
    if (kind === "cancel") session.interrupt();
    if (kind === "focus") change();
    if (kind !== "stale") frame = scene(frame.seq + 1);
    session.resolveSpeech(kind !== "lost");
    session.resolveSpeech(true);
    await task;
    if (kind === "lost") expect(session.mode).toBe("directed");
    expect(events).toEqual(kind === "noise" ? ["hold_key right 300"] : []);
    expect(score).toHaveBeenCalledTimes(1);
  },
);

it("revokes autonomy if a speech hold never resolves", async () => {
  vi.useFakeTimers();
  try {
    const { session, run, io, events } = rig();
    io.model.streamFast = async function* () {
      session.suspendForSpeech();
      yield '{"surface":"interactive","scene":"active","axis":"left","ms":300}';
    };
    const task = run("自己玩");
    await vi.advanceTimersByTimeAsync(2501);
    session.resolveSpeech(true);
    expect((await task)?.reason).toBe("control_interrupted");
    expect(session.mode).toBe("directed");
    expect(events).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["progress", "stop", "speech", "private", "transition", "owner"])(
  "pipelines only a bound observation, never a second outstanding input: %s",
  async (scenario) => {
    vi.useFakeTimers();
    try {
      const { session, io, events, run } = rig();
      let latest = io.frames.latest()!;
      io.frames.latest = () => latest;
      io.anchor = (frame) =>
        scenario === "owner" && frame.seq === 2 ? "foreign" : "surface1";
      io.model.streamPreview = async function* () {
        events.push("preview");
        yield '{"surface":"interactive","scene":"active","axis":"up","ms":200}';
      };
      let inFlight = 0,
        peak = 0;
      io.execute = async (command) => {
        const startedAt = Date.now();
        inFlight++;
        peak = Math.max(peak, inFlight);
        events.push(command.raw);
        if (command.args.key === "left") {
          await new Promise((r) => setTimeout(r, 100));
          latest = { ...scene(2, 8), secureInput: scenario === "private" };
          await new Promise((r) => setTimeout(r, 140));
          if (scenario === "stop") session.interrupt();
          if (scenario === "speech") session.suspendForSpeech();
          await new Promise((r) => setTimeout(r, 110));
          latest = scene(3, 8);
          if (scenario === "transition") latest = scene(3, 20);
          if (scenario === "speech") session.resolveSpeech(true);
        } else latest = scene(4, 8, 8);
        inFlight--;
        return { ok: true, startedAt, finishedAt: latest.ts, command };
      };
      const done = run("自己玩");
      await vi.advanceTimersByTimeAsync(1200);
      await done;
      expect(peak).toBe(1);
      expect(events.includes("preview")).toBe(
        !["owner", "private"].includes(scenario),
      );
      expect(events.includes("hold_key up 200")).toBe(scenario === "progress");
      expect(session.pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([150, 1100])(
  "distinguishes rapid capture churn from successive scene replacements, %dms apart",
  async (interval) => {
    const { io, run, events } = rig();
    const original = io.frames.latest()!;
    let seen = original,
      reads = 0;
    io.now = () => seen.ts;
    io.frames.latest = () => seen;
    io.model.streamFast = async function* () {
      if (++reads <= 3) {
        seen = {
          ...scene(1 + reads, (reads % 2) * 16),
          ts: original.ts + reads * interval,
        };
        yield '{"scene":"active","surface":"interactive","axis":"up","ms":200}';
      } else yield '{"scene":"ended"}';
    };
    const result = await run("自己玩");
    expect(events).toEqual([]);
    expect(result?.reason).toBe(
      interval < 500 ? "control_scene_changed" : "control_ended",
    );
  },
);
