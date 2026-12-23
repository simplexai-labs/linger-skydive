import { describe, expect, it } from "vitest";
import { requestedKeyHold } from "../packages/core/src/engine/timed-key.js";

describe("explicit timed key requests", () => {
  it.each([
    [
      "在当前 2048 游戏中，按住向左方向键 500 毫秒后松开。只移动这一次。",
      "left",
      500,
    ],
    ["长按向右键 1 秒，只按一次。", "right", 1000],
    ["按住空格半秒再松开。", "space", 500],
    ["按住上方向键1.5秒", "up", 1500],
    ["长按 A 键 750 毫秒", "a", 750],
    ["Hold the space bar for half a second, then release it.", "space", 500],
    ["按住空格一秒后松开", "space", 1000],
    ["hold x for 500ms", "x", 500],
    ["Hold w for 0.75 seconds", "w", 750],
  ] as const)("accepts %s", (request, key, ms) => {
    expect(requestedKeyHold(request)).toEqual({ key, ms });
  });
  it.each([
    "不要按住空格半秒",
    "按住鼠标左键两秒",
    "按住向左方向键 500 毫秒后松开。接着向右。",
    "按住向空格键 500 毫秒后松开。",
    "按住向左方向键 500 毫秒后松开。只移动两次。",
    "按住W直到到达终点",
    "hold cmd+tab for 1 second",
    "hold d for 0 ms",
    "hold a for 11 seconds",
    "hold a for 200 ms and hold d for 1 second",
    "hold w for 1 second then click the button",
  ])("rejects %s", (request) =>
    expect(requestedKeyHold(request)).toBeUndefined(),
  );
});
