import { describe, expect, it } from "vitest";
import { TaskProgress } from "./task-progress.js";
import { InputFeedback } from "./action-session.js";
import { parseLiveCommand } from "./grammar.js";
describe("operation boundaries and task ownership", () => {
  it.each([
    ["搜索卡比兽点开第一个结果", "搜索卡比兽", "点开第一个结果"],
    ["请在里面筛选蓝色，然后选择第三行", "在里面筛选蓝色", "选择第三行"],
    ["填写海风然后点击预览", "填写海风", "点击预览"],
    [
      "search for wild birds then open the second result",
      "search for wild birds",
      "open the second result",
    ],
  ])("retains a second operation in %s", (raw, head, tail) => {
    const p = new TaskProgress(raw, 7);
    expect(p.current).toBe(head);
    expect(p.advance()).toBe(false);
    p.record(true, true);
    expect(p.canFinish(7, false)).toBe(false);
    expect(p.advance()).toBe(true);
    expect(p.current).toBe(tail);
    expect(p.canFinish(7, false)).toBe(false);
    p.record(true, true);
    expect(p.canFinish(7, false)).toBe(false);
    p.confirm(8);
    expect(p.awaitingResult).toBe(true);
    p.confirm(7);
    expect(p.canFinish(7, false)).toBe(true);
    expect(p.canFinish(8, false)).toBe(false);
    expect(p.canFinish(7, true)).toBe(false);
  });
  it.each([
    "搜索如何打开第一个窗口",
    "输入“天空然后选择第二项”",
    "搜索打开第一项",
    "搜索清单不要点击第一行",
    "搜索词点开资料",
  ])("declines to force uncertain text: %s", (raw) => {
    const p = new TaskProgress(raw, 0);
    expect(p.current).toBeUndefined();
    expect(p.original).toBe(raw);
  });
  it("does not unlock delivery on unrelated animation", () => {
    const f = new InputFeedback(),
      cmd = parseLiveCommand('type "example"')!;
    f.recordDelivery(cmd);
    f.record(cmd, "unchanged");
    f.record(parseLiveCommand("click 300 200")!, "changed");
    expect(f.allows(cmd)).toBe(false);
    expect(f.allows(parseLiveCommand("key_up right")!)).toBe(true);
  });
});

it("cannot resubmit an operand by changing input primitives", () => {
  const f = new InputFeedback();
  f.sealSubmission();
  for (const raw of [
    "press return",
    "press enter",
    'type "test"',
    'open_url "https://example.org"',
  ])
    expect(f.allows(parseLiveCommand(raw)!)).toBe(false);
  expect(f.allows(parseLiveCommand("key_up enter")!)).toBe(true);
  expect(f.allows(parseLiveCommand("click 200 100")!)).toBe(true);
});

it("keeps unsupported operations intact for the planner instead of waiting forever for a missing receipt", () => {
  const text = "筛选蓝色然后选择第三行";
  const goal = new TaskProgress(text, 0, () => false);
  expect(goal.pending).toBe(false);
  expect(goal.original).toBe(text);
  expect(goal.current).toBeUndefined();
});
