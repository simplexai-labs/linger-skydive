import { describe, expect, it } from "vitest";
import { DecisionCascade, type JevQuestion } from "./decision-cascade.js";
import { destinationRequest, routeIntent } from "./intent-route.js";
import { LiveLoop } from "./loop.js";
import type { LiveFrame } from "./types.js";

function vote(q: JevQuestion) {
  return {
    choice: "open",
    probabilities: Object.fromEntries(
      Object.keys(q.criteria).map((id) => [id, Number(id === "open")]),
    ),
  };
}

async function replay(
  goal: string,
  options: {
    foreground?: string;
    outputs?: string[];
    reject?: boolean;
    secure?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const votes: JevQuestion[] = [];
  let n = 0;
  let frame: LiveFrame = {
    seq: 1,
    companionSeq: 1,
    frameGen: 1,
    capturePid: 42,
    activeDisplayId: 1,
    activeDisplayRect: [0, 0, 1000, 600],
    frontmostApp: "Finder",
    width: 1000,
    height: 600,
    ts: Date.now(),
    jpeg: Uint8Array.of(91, 4, 61, 3),
  };
  const loop = new LiveLoop({
    os: "macos",
    params: { fastTurnMaxActions: 1, maxStepsPerTask: 4 },
    cascade: new DecisionCascade(
      () => undefined,
      async (q) => {
        calls.push("jev");
        votes.push(q);
        return vote(q);
      },
    ),
    frames: {
      latest: () => frame,
      capture: async () => frame,
      waitFresh: async () => ({ frame, fresh: true }),
    },
    model: {
      async *streamFast() {
        calls.push("fast");
        yield options.outputs?.[n++] ??
          'say "好的，正在打开。"\ndone "acknowledged opening"\n';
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
        const now = Date.now();
        if (command.verb === "type")
          frame = {
            ...frame,
            seq: 2,
            companionSeq: 2,
            ts: now,
            jpeg: Uint8Array.of(91, 8, 63, 4),
          };
        if (command.verb === "open_app" && options.foreground)
          frame = {
            ...frame,
            seq: 2,
            companionSeq: 2,
            capturePid: 55,
            ts: now,
            frontmostApp: options.foreground,
            secureInput: options.secure,
          };
        return {
          command,
          ok: !options.reject,
          startedAt: now,
          finishedAt: now,
        };
      },
    },
  });
  try {
    return { result: await loop.submitTask(goal, "voice"), calls, votes };
  } finally {
    await loop.close();
  }
}
describe("desktop routing and final evidence", () => {
  it.each([
    ["你帮我打开chrome呀。", "Google Chrome"],
    ["然后你打开日历。", "Calendar"],
  ])("verifies a known launch without AX: %s", async (goal, foreground) => {
    const { result, calls } = await replay(goal, { foreground });
    expect(calls).toEqual(["open_app"]);
    expect(result.status).toBe("completed");
  });
  it("uses the masked vote to activate an allowlisted app without invoking vision", async () => {
    const { calls, result, votes } = await replay("帮我把日历调出来", {
      foreground: "Calendar",
    });
    expect(calls).toEqual(["jev", "open_app"]);
    expect(JSON.stringify(votes)).not.toContain("日历");
    expect(result.status).toBe("completed");
  });
  it.each([
    {},
    { foreground: "Notes" },
    { foreground: "Google Chrome", reject: true },
    { foreground: "Google Chrome", secure: true },
  ])(
    "never repeats or accepts a launch without the right frontmost owner %j",
    async (options) => {
      const { calls, result } = await replay("打开Chrome", options);
      expect(calls).toEqual(["open_app"]);
      expect(result.status).toBe("paused");
    },
  );
  it.each([
    "然后你打开宝可梦拯救者这个游戏。",
    "帮我打开宝可梦拯救者这游戏，直接开始玩。",
    "请调出项目天蓝色",
  ])(
    "cannot finish an operation on say + done or a false review: %s",
    async (goal) => {
      const { calls, result, votes } = await replay(goal);
      expect(calls.slice(0, 2)).toEqual(["jev", "fast"]);
      expect(calls.filter((c) => c === "jev")).toHaveLength(1);
      expect(JSON.stringify(votes)).not.toMatch(/宝可梦|天蓝色/);
      expect(calls.filter((c) => c === "fast")).toHaveLength(2);
      expect(result).toMatchObject({
        status: "paused",
        reason: "action_unconfirmed",
      });
    },
  );
  it("does not let a later click resubmit the same value after Enter", async () => {
    const { result, calls } = await replay("你快给我搜索皮卡丘。", {
      outputs: [
        'type "皮卡丘"\n',
        "press enter\nclick 100 100\n",
        "click 100 100\n",
      ],
    });
    expect(calls.filter((c) => ["type", "press", "click"].includes(c))).toEqual(
      ["type", "press"],
    );
    expect(result.status).not.toBe("completed");
  });
  it("leaves conversational replies on the fast path", async () => {
    const { result, calls } = await replay("怎么打开浏览器？");
    expect(calls).toEqual(["fast", "say"]);
    expect(result.status).toBe("completed");
  });
  it("keeps the requested value private and does not treat opening the browser as a submission", async () => {
    const { result, calls, votes } = await replay("在浏览器里搜索皮卡丘。", {
      foreground: "Google Chrome",
    });
    expect(calls[0]).toBe("open_app");
    expect(votes).toEqual([]);
    expect(result.reason).toBe("search_unconfirmed");
  });
  it("does not count a rejected command or an overlay as a successful launch", async () => {
    for (const cmd of ["click 21 23", "circle 200 300 40"]) {
      const { result } = await replay("打开风车", {
        outputs: [cmd + "\ndone ok\n"],
        reject: cmd.startsWith("click"),
      });
      expect(result.status).not.toBe("completed");
    }
  });
  it("requires an affirmative delegation independent of the model", async () => {
    for (const raw of [
      "不要打开风车，直接开始玩",
      "搜索风车然后开始玩",
      "打开‘风车，开始玩’",
      "打开风车，不要开始玩",
      "打开风车，然后开始玩吗？",
      "打开风车，输入开始玩",
    ]) {
      expect(destinationRequest(raw)?.delegate).toBeUndefined();
    }
    const vote = await routeIntent(
      "帮我打开训练，直接开始玩",
      undefined,
      new AbortController().signal,
    );
    expect(vote).toMatchObject({ delegate: "直接开始玩", via: "visual" });
  });
});
