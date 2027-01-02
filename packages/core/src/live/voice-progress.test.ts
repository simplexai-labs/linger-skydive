import { describe, expect, it } from "vitest";
import { followUpKind, VoiceProgress } from "./voice-progress.js";
import type { LiveActionResult, LiveTaskStatus } from "./types.js";

function setup() {
  const p = new VoiceProgress();
  const taskId = "test-click";
  const command = {
    kind: "gui" as const,
    verb: "click",
    raw: "click 1 2",
    args: { x: 1, y: 2 },
  };
  p.observe(
    { type: "task.started", taskId, kind: "task", text: "点击 Play" },
    0,
  );
  p.observe(
    {
      type: "slow_decision",
      taskId,
      step: 1,
      elapsedMs: 1,
      decision: {
        taskCompleted: false,
        shouldContinue: true,
        nextActionPlan: "找到并点击 Play",
      },
    },
    1,
  );
  p.observe({ type: "command.dispatched", taskId, command, step: 1 }, 2);
  const result = (fields: Partial<LiveActionResult> = {}) =>
    p.observe(
      {
        type: "command.result",
        taskId,
        result: { command, ok: true, startedAt: 2, finishedAt: 3, ...fields },
      },
      3,
    );
  const finish = (status: LiveTaskStatus) =>
    p.observe(
      {
        type: "task.completed",
        taskId,
        kind: "task",
        steps: 1,
        totalMs: 4,
        status,
        cacheHitRatio: 0,
      },
      4,
    );
  return { p, command, result, finish };
}

describe("read-only task progress", () => {
  it.each(["paused", "cancelled", "failed"] as const)(
    "distinguishes a %s turn from a live failed action",
    (status) => {
      const { p, result, finish } = setup();
      result({ ok: false, error: "cancelled" });
      expect(p.input("重试", 3, [], "", false).task_ended).toBeUndefined();
      finish(status);
      expect(p.input("重试", 5, [], "", false).task_ended).toBe(true);
      expect(p.input("重试", 31000, [], "", false).task_ended).toBeUndefined();
    },
  );
  it("reports an observed AX button and a failed click separately, even after done", () => {
    const { p, command, result, finish } = setup();
    expect(p.answer(2, false)).toBeUndefined();
    p.observeReceipt(command, "failed", "Play");
    result({ ok: false, error: "cancelled" });
    finish("completed");
    const answer = p.answer(5, false);
    expect(answer).toContain("Play");
    expect(answer).toContain("点击没有成功");
    expect(p.answer(6, false)).toBe(answer);
    expect(p.answer(7, true)).toBeUndefined();
    expect(p.answer(31000, false)).toBeUndefined();
  });
  it("explains a recent stall without guessing an unnamed target or reviving a stopped task", () => {
    const { p, result } = setup();
    result({ landing: [1, 2] });
    p.observe(
      {
        type: "task.completed",
        taskId: "test-click",
        kind: "task",
        status: "stuck",
        stuckSignal: "action_cycle",
        reason: "stuck:action_cycle",
        steps: 3,
        totalMs: 4,
        cacheHitRatio: 0,
      },
      4,
    );
    expect(p.answer(5, false)).toMatch(/重复操作.*已停止/);
    expect(p.answer(6, true)).toBeUndefined();
    expect(p.answer(31000, false)).toBeUndefined();
  });
  it("explains a rejected input without treating a model error as a receipt", () => {
    for (const hadGuiAttempt of [true, false]) {
      const { p } = setup();
      p.observe(
        {
          type: "task.completed",
          kind: "task",
          taskId: "test-click",
          status: "failed",
          reason: "stale_context",
          steps: 2,
          totalMs: 4,
          cacheHitRatio: 0,
          hadGuiAttempt,
        },
        4,
      );
      if (hadGuiAttempt) {
        expect(p.answer(5, false)).toMatch(/页面刚刚发生变化.*先停下来/);
        expect(p.answer(5, false)).not.toContain("焦点");
        expect(p.answer(5, false)).not.toContain("无法确认");
      } else expect(p.answer(5, false)).toBeUndefined();
    }
  });
  it("reports only the named click, never completion of the goal", () => {
    const { p, command, result, finish } = setup();
    p.observeReceipt(command, "ok", "Play");
    result();
    expect(p.answer(3, false)).toBe("已点击「Play」。");
    finish("completed");
    expect(p.answer(4, false)).toBe("已点击「Play」。");
  });
  it("does not repeat a previous receipt during a new action or after stop", () => {
    const { p, command, result, finish } = setup();
    p.observeReceipt(command, "ok", "Play");
    result();
    p.observe(
      {
        type: "command.dispatched",
        taskId: "test-click",
        command: { ...command },
        step: 2,
      },
      4,
    );
    expect(p.answer(4, false)).toBeUndefined();
    finish("cancelled");
    expect(p.answer(5, false)).toBeUndefined();
  });
  it.each(["paused", "cancelled", "failed", "completed"] as const)(
    "does not turn a %s status alone into a reply",
    (status) => {
      const { p, finish } = setup();
      finish(status);
      expect(p.answer(5, false)).toBeUndefined();
    },
  );
  it("does not infer a target or completion from coordinates, intent or a plan", () => {
    const { p, result, finish } = setup();
    result({ landing: [1, 2] });
    expect(p.answer(3, false)).toBeUndefined();
    finish("completed");
    expect(p.answer(4, false)).toBeUndefined();
  });
  it.each([
    "preempted:visual_change",
    "effect_unknown",
    "command_result_timeout",
  ])("does not treat %s as executed", (error) => {
    const { p, result } = setup();
    result({ error, ok: true, preempted: error.startsWith("preempted") });
    expect(p.answer(4, false)).toBeUndefined();
  });
  it("never elevates a skipped/unknown companion receipt to a successful click", () => {
    const { p, command, result } = setup();
    p.observeReceipt(command, "unknown");
    result({ ok: true });
    expect(p.answer(4, false)).toBeUndefined();
  });
  it("invalidates stale receipts on correction, replacement and stop", () => {
    const { p, command, result, finish } = setup();
    p.observeReceipt(command, "failed", "Play");
    p.update("选右边那个", true);
    result();
    expect(p.answer(3, false)).toBeUndefined();
    finish("cancelled");
    expect(p.answer(4, false)).toBeUndefined();
    p.observe(
      { type: "task.started", taskId: "next", kind: "task", text: "打开日历" },
      5,
    );
    result();
    expect(p.input("现在呢", 6, [], "", false)).toMatchObject({
      goal: "打开日历",
      status: "running",
      last_result: "",
    });
  });

  it("classifies explicit click targets containing strategy words as target rather than explain", () => {
    expect(followUpKind("点击策略设置")).toBe("target");
    expect(followUpKind("你现在的策略是什么？")).toBe("explain");
  });
});
