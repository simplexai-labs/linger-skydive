import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { RejectedClickMemory } from "../packages/core/src/live/cycle.js";
import { parseLiveCommand } from "../packages/core/src/live/grammar.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveFreshFrameResult,
  LiveModel,
  LiveSlowCompletion,
} from "../packages/core/src/live/types.js";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};

function createTestJpeg(width: number, height: number, seed = 19): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i + seed) & 0xff;
    rgba[i * 4 + 1] = ((i >> 2) + seed * 3) & 0xff;
    rgba[i * 4 + 2] = ((i >> 5) + seed * 7) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  const encoded = jpegJs.encode({ width, height, data: rgba }, 75);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeDownscaledFrame(opts?: {
  readonly seq?: number;
  readonly frontmostApp?: string;
  readonly activeDisplayId?: number;
  readonly width?: number;
  readonly height?: number;
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly ts?: number;
}): LiveFrame {
  const width = opts?.width ?? 1280;
  const height = opts?.height ?? 720;
  return {
    seq: opts?.seq ?? 1,
    ts: opts?.ts ?? 1_000,
    jpeg: createTestJpeg(160, 90, 29),
    width,
    height,
    companionSeq: opts?.seq ?? 1,
    frameGen: 1,
    sourceWidth: opts?.sourceWidth ?? 3840,
    sourceHeight: opts?.sourceHeight ?? 2160,
    ...(opts?.frontmostApp !== undefined
      ? { frontmostApp: opts.frontmostApp }
      : {}),
    ...(opts?.activeDisplayId !== undefined
      ? { activeDisplayId: opts.activeDisplayId }
      : {}),
  };
}

class MutableFrameSource implements LiveFrameSource {
  #frame: LiveFrame;
  constructor(initial: LiveFrame) {
    this.#frame = initial;
  }
  setFrame(frame: LiveFrame): void {
    this.#frame = frame;
  }
  latest(): LiveFrame {
    return this.#frame;
  }
  async waitFresh(): Promise<LiveFreshFrameResult> {
    return { frame: this.#frame, fresh: true };
  }
  async capture(): Promise<LiveFrame> {
    return this.#frame;
  }
}

function createRecordingExecutor(
  clock: () => number,
  dispatched: LiveCommand[],
): LiveExecutor {
  return {
    beginTask() {},
    async execute(command: LiveCommand): Promise<LiveActionResult> {
      const now = clock();
      dispatched.push(command);
      return {
        command,
        ok: true,
        startedAt: now,
        finishedAt: now + 5,
      };
    },
  };
}

function extractLastUserText(messages: readonly ChatMessage[]): string {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return "";
  if (typeof lastUser.content === "string") return lastUser.content;
  return lastUser.content
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n");
}

describe("LiveLoop ROI veto, recovery ROI, and rejected-click memory", () => {
  it.each([
    { first: "click 200 100", replay: "click 200 100" },
    { first: "move 200 100\nclick 200 100", replay: "click 200 100" },
    { first: "right_click 200 100", replay: "click 200 100 right" },
    { first: "click 200 100 right", replay: "right_click 200 100" },
  ])(
    "keeps progressing through two suppressed menu replays after $first",
    async ({ first, replay }) => {
      let now = 1000;
      const clock = () => now;
      const dispatched: LiveCommand[] = [];
      const recorder = createRecordingExecutor(clock, dispatched);
      const lines = [
        first,
        replay,
        "click 400 250",
        "click 400 250",
        "click 700 450",
      ];
      const slow: string[] = [];
      const frame = (seq: number) => ({
        ...makeDownscaledFrame({
          seq,
          ts: now,
          frontmostApp: "Browser",
          sourceWidth: 1280,
          sourceHeight: 720,
        }),
        jpeg: createTestJpeg(160, 90, seq * 29),
      });
      const frames = new MutableFrameSource(frame(1));
      let clicks = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            yield (lines.shift() ?? 'done "selected"') + "\n";
          },
          async completeSlow(messages) {
            slow.push(extractLastUserText(messages));
            const done = lines.length === 0;
            return {
              content: JSON.stringify({
                goal_met: done,
                keep_running: !done,
                next_plan: done ? "" : "Choose the next visible menu item",
                user_reply: "",
                progress_made: true,
              }),
              elapsedMs: 10,
            };
          },
        },
        executor: {
          ...recorder,
          async execute(...args) {
            const result = await recorder.execute(...args);
            if (result.command.verb === "move") return result;
            now += 100;
            frames.setFrame(frame(++clicks + 1));
            return clicks === 1 ? { ...result, menuOpened: true } : result;
          },
        },
        frames,
        clock,
        sleep: async () => {},
        getCoordinateSpace: () => "norm1000",
        params: {
          fastBurstMaxSteps: 6,
          postActionSettleMs: 0,
          maxConsecutiveStalledBursts: 2,
        },
      });
      try {
        const task = await loop.submitTask(
          "Open the nested bookmark in the browser",
        );
        expect(
          dispatched.filter((c) => c.verb !== "move").map((c) => c.args.x),
        ).toEqual([200, 400, 700]);
        expect(slow[0]).toContain("menu opened");
        expect(slow[1]).toContain("menu item");
        expect(slow.join(" ")).not.toContain("Stall budget: 1/2");
        expect(task.status).toBe("completed");
      } finally {
        await loop.close();
      }
    },
  );

  it.each([
    { goal: "Open the nested menu item", menu: true, clicks: [835, 841] },
    {
      goal: "Open the menu with a queued stale command",
      menu: true,
      queued: true,
      clicks: [835, 841],
    },
    {
      goal: "Revisit an expired menu position",
      menu: true,
      expired: true,
      clicks: [835, 838, 841],
    },
    {
      goal: "Open the link in the submenu",
      menu: true,
      selection: true,
      clicks: [835, 867, 738],
    },
    {
      goal: "Open the link in a hover submenu",
      menu: true,
      selection: true,
      hover: true,
      clicks: [835, 867, 738],
    },
    {
      goal: "Click twice then select the item",
      menu: true,
      clicks: [835, 838, 841],
    },
    { goal: "Step through the wizard", menu: false, clicks: [835, 838, 841] },
  ])(
    "handles a near-repeat after a click — $goal",
    async ({ goal, menu, clicks, selection, hover, queued, expired }) => {
      const dispatched: LiveCommand[] = [];
      const fast: string[] = [];
      const slow: string[] = [];
      const lines = selection
        ? ["click 835 89", "click 867 205", "click 738 243", "click 738 243"]
        : ["click 835 89", "click 838 95", "click 841 130"];
      if (hover) lines.splice(1, 0, "move 867 205");
      if (queued) lines[0] += "\nclick 838 95";
      if (expired) lines.splice(1, 0, "wait 500");
      let now = 1_000;
      const clock = () => now;
      const recorder = createRecordingExecutor(clock, dispatched);
      const loop = new LiveLoop({
        model: {
          async *streamFast(messages) {
            fast.push(extractLastUserText(messages));
            if (expired && fast.length === 2) now += 11_000;
            yield (lines.shift() ?? 'done "selected"') + "\n";
          },
          async completeSlow(messages) {
            slow.push(extractLastUserText(messages));
            const done = lines.length === 0;
            return {
              content: JSON.stringify({
                goal_met: done,
                keep_running: !done,
                next_plan: done ? "" : "Select the item at 841 130",
                user_reply: "",
                progress_made: true,
              }),
              elapsedMs: 10,
            };
          },
        },
        executor: {
          ...recorder,
          async execute(...args) {
            const result = await recorder.execute(...args);
            return menu && dispatched.length <= (selection && !hover ? 2 : 1)
              ? { ...result, menuOpened: true }
              : result;
          },
        },
        frames: new MutableFrameSource(
          makeDownscaledFrame({
            frontmostApp: "Browser",
            activeDisplayId: 1,
            sourceWidth: 1280,
            sourceHeight: 720,
          }),
        ),
        clock,
        sleep: async () => {},
        getCoordinateSpace: () => "norm1000",
        params: { fastBurstMaxSteps: 6, postActionSettleMs: 0 },
      });
      try {
        const task = await loop.submitTask(goal);
        expect(
          dispatched.filter((c) => c.verb === "click").map((c) => c.args.x),
        ).toEqual(clicks);
        if (selection) {
          expect(fast[hover ? 4 : 3]).toContain("menu item");
          expect(slow[0]).toContain("menu item");
          expect(task.status).toBe("completed");
        } else if (clicks.length === 2) {
          expect(fast[1]).toContain("menu opened");
          expect(slow[0]).toContain("menu opened");
          expect(task.status).toBe("completed");
        }
      } finally {
        await loop.close();
      }
    },
  );

  it("vetoes zoomout_tight_rejected and blocks retrying the vetoed coordinate across tasks", async () => {
    let now = 10_000;
    const clock = () => now;
    const dispatched: LiveCommand[] = [];
    const slowPrompts: string[] = [];
    const fastPrompts: string[] = [];
    const frame = makeDownscaledFrame({
      frontmostApp: "Google Chrome",
      activeDisplayId: 1,
      ts: now,
    });

    // Task 1: coarse click 879 71 -> Stage-2 Hop1 noop, Hop2 wide click, Hop3 tight noop -> VETOED (0 clicks).
    // Task 2: model repeats click 879 71 -> hard-blocked before OS dispatch; then clicks 835 90 -> succeeds.
    const scriptedFast = [
      // Task 1 turn 1 + 3 ROI hops:
      "click 879 71\n",
      "noop\n",
      "click 700 500\n",
      "noop\n",
      // Task 2 turn 1 (repeats rejected 879 71 -> blocked pre-ROI, 0 OS clicks):
      "click 879 71\n",
      // Task 2 turn 2 (after Slow redirects to 835 90; recovery ROI runs 2 hops):
      'click 835 90\ndone "opened working folder"\n',
      "click 505 500\n",
      "click 500 500\n",
    ];
    let fastIdx = 0;
    let slowIdx = 0;
    const model: LiveModel = {
      async *streamFast(messages) {
        const idx = fastIdx++;
        fastPrompts.push(extractLastUserText(messages));
        yield scriptedFast[idx] ?? 'done "done"\n';
      },
      async completeSlow(messages): Promise<LiveSlowCompletion> {
        const idx = slowIdx++;
        slowPrompts.push(extractLastUserText(messages));
        if (idx === 0) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: false,
              next_plan: "",
              user_reply: "Could not confirm working folder at that spot.",
            }),
            elapsedMs: 10,
          };
        }
        if (idx === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Click the working folder at 835 90 instead.",
              user_reply: "",
              progress_made: false,
            }),
            elapsedMs: 10,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
            progress_made: true,
          }),
          elapsedMs: 10,
        };
      },
    };

    const loop = new LiveLoop({
      model,
      executor: createRecordingExecutor(clock, dispatched),
      frames: new MutableFrameSource(frame),
      clock,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        fastBurstMaxSteps: 2,
      },
    });
    try {
      const task1 = await loop.submitTask("Click working folder");
      expect(task1.status).toBe("paused");
      expect(
        dispatched.filter((c) => c.kind === "gui"),
        "zoomout_tight_rejected must never blindly click coarse",
      ).toHaveLength(0);
      expect(slowPrompts[0]).toContain("zoomout_tight_rejected");

      now += 2_000;
      const task2 = await loop.submitTask("Click working folder");
      expect(task2.status).toBe("completed");
      // Task 2 Turn 1 prompt must include the cross-task avoidance warning.
      expect(fastPrompts[4]).toContain("(879, 71)");
      expect(slowPrompts[1]).toContain("Blocked repeat click at (879, 71)");
      // Only the genuinely different recovery coordinate (around 835, 90) was clicked.
      const guiClicks = dispatched.filter((c) => c.verb === "click");
      expect(guiClicks).toHaveLength(1);
      expect(Number(guiClicks[0]?.args.x)).toBeLessThan(860);
      expect(Number(guiClicks[0]?.args.y)).toBeGreaterThan(80);
    } finally {
      await loop.close();
    }
  });

  it("vetoes recenter_rejected_noop when Hop 1 drifted off coarse, but keeps fallback when Hop 1 agreed dead-center", async () => {
    const runCase = async (hop1Line: string) => {
      const now = 20_000;
      const dispatched: LiveCommand[] = [];
      const scripted = ['click 550 500\ndone "clicked"\n', hop1Line, "noop\n"];
      let idx = 0;
      const model: LiveModel = {
        async *streamFast() {
          yield scripted[idx++] ?? 'done "done"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 5,
          };
        },
      };
      const loop = new LiveLoop({
        model,
        executor: createRecordingExecutor(() => now, dispatched),
        frames: new MutableFrameSource(makeDownscaledFrame({ ts: now })),
        clock: () => now,
        sleep: async () => {},
        getCoordinateSpace: () => "norm1000",
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 20,
        },
      });
      try {
        await loop.submitTask("Click the chat input box");
        return dispatched.filter((c) => c.kind === "gui");
      } finally {
        await loop.close();
      }
    };

    // Dead-center Hop 1 agreement (c1 ~ 0.01 <= tauAgree) followed by blank-interior Hop 2 noop
    // keeps safe coarse fallback (matches Feishu wide blank chat input box).
    const deadCenterGui = await runCase("click 505 500\n");
    expect(deadCenterGui).toHaveLength(1);
    expect(deadCenterGui[0]?.args.x).toBe(550);
    expect(deadCenterGui[0]?.args.y).toBe(500);

    // Drifted Hop 1 (c1 >> tauAgree) followed by Hop 2 explicit noop vetoes the coarse click.
    const driftedGui = await runCase("click 760 500\n");
    expect(driftedGui).toHaveLength(0);
  });

  it("unlocks 1:1 ROI recovery and blocks repeating a click reverted by press Escape", async () => {
    const now = 30_000;
    const clock = () => now;
    const dispatched: LiveCommand[] = [];
    let inspectCalls = 0;
    const frame = makeDownscaledFrame({
      frontmostApp: "Google Chrome",
      activeDisplayId: 1,
      ts: now,
    });
    const executor = createRecordingExecutor(clock, dispatched);

    // Turn 1: clicks 500 500 (unclamped; ROI accepts -> misclick lands).
    // Turn 2: presses Escape (records 500 500 as escape_rollback & unlocks recovery ROI).
    // Turn 3: model tries clicking 500 500 again -> blocked with 0 OS clicks!
    // Turn 4: after Slow, model clicks working folder at 350 400 -> recovery ROI runs despite prior GUI actions!
    const scriptedFast = [
      // Turn 1 + 2 ROI hops (accepts 500 500):
      "click 500 500\n",
      "click 500 500\n",
      "click 500 500\n",
      // Turn 2 (dismiss popup):
      "press Escape\n",
      // Turn 3 (repeats reverted 500 500 -> hard-blocked pre-ROI!):
      "click 500 500\n",
      // Turn 4 (recovery click at 350 400 + 2 ROI hops):
      'click 350 400\ndone "opened working"\n',
      "click 520 500\n",
      "click 500 500\n",
    ];
    let fastIdx = 0;
    let slowIdx = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield scriptedFast[fastIdx++] ?? 'done "done"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        const idx = slowIdx++;
        if (idx === 0) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Click the working folder at 350 400.",
              user_reply: "",
              progress_made: false,
            }),
            elapsedMs: 5,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
            progress_made: true,
          }),
          elapsedMs: 5,
        };
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames: new MutableFrameSource(frame),
      clock,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      inspectRoi: async (_frame, rect) => {
        inspectCalls += 1;
        return {
          jpeg: createTestJpeg(128, 128, 53),
          width: 512,
          height: 512,
          actualRect: rect,
          source: "companion_inspect",
        };
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        fastBurstMaxSteps: 4,
      },
    });
    try {
      const done = await loop.submitTask("Click working folder");
      expect(done.status).toBe("completed");
      const clicks = dispatched.filter((c) => c.verb === "click");
      // 500 500 clicked ONCE (Turn 1), NEVER repeated on Turn 3, then 350 400 refined & clicked on Turn 4.
      expect(clicks).toHaveLength(2);
      expect(Number(clicks[0]?.args.x)).toBeGreaterThanOrEqual(495);
      expect(Number(clicks[0]?.args.x)).toBeLessThanOrEqual(505);
      expect(Number(clicks[1]?.args.x)).toBeGreaterThan(345);
      expect(Number(clicks[1]?.args.x)).toBeLessThan(380);
      // 2 ROI hops on Turn 1 + 2 recovery ROI hops on Turn 4 = 4 total (not skipped by prior_task_actions).
      expect(inspectCalls).toBe(4);
    } finally {
      await loop.close();
    }
  });

  it("promotes prior click on user correction utterance, isolates by app/display, and respects explicitRepeat and clearMemory", async () => {
    let now = 40_000;
    const clock = () => now;
    const dispatched: LiveCommand[] = [];
    const frames = new MutableFrameSource(
      makeDownscaledFrame({
        seq: 1,
        frontmostApp: "Google Chrome",
        activeDisplayId: 1,
        width: 1280,
        height: 720,
        sourceWidth: 1280,
        sourceHeight: 720,
        ts: now,
      }),
    );

    const scriptedFast = [
      // Task 1: clicks 879 71 cleanly (1:1 non-downscaled frame)
      'click 879 71\ndone "clicked"\n',
      // Task 2 (Chinese correction utterance): repeats 879 71 twice -> blocked twice -> stuck:action_cycle with 0 OS clicks
      "click 879 71\n",
      "click 879 71\n",
      // Task 3 (different app "Feishu"): click 879 71 is NOT blocked
      'click 879 71\ndone "clicked in feishu"\n',
      // Task 4 (back in Chrome, explicit repeat): click 879 71 is NOT blocked
      'click 879 71\ndone "clicked again"\n',
      // Task 5 (after clearMemory in Chrome): click 879 71 is NOT blocked
      'click 879 71\ndone "clicked after clear"\n',
    ];

    let fastIdx = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield scriptedFast[fastIdx++] ?? 'done "done"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        const current = fastIdx;
        // During Task 2 (blocked clicks at idx 2 and 3), Slow keeps trying so stall budget triggers stuck:action_cycle.
        if (current === 2 || current === 3) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Try clicking again.",
              user_reply: "",
              progress_made: false,
            }),
            elapsedMs: 5,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
            progress_made: true,
          }),
          elapsedMs: 5,
        };
      },
    };

    const loop = new LiveLoop({
      model,
      executor: createRecordingExecutor(clock, dispatched),
      frames,
      clock,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        maxConsecutiveStalledBursts: 2,
      },
    });
    try {
      const t1 = await loop.submitTask("打开working文件夹");
      expect(t1.status).toBe("completed");
      expect(dispatched).toHaveLength(1);

      now += 3_000;
      const t2 = await loop.submitTask("不是啊，点开working文件夹。");
      expect(t2.status).toBe("stuck");
      expect(t2.reason).toBe("stuck:action_cycle");
      // Neither of Task 2's repeat attempts touched the OS!
      expect(dispatched).toHaveLength(1);

      now += 1_000;
      frames.setFrame(
        makeDownscaledFrame({
          seq: 2,
          frontmostApp: "Feishu",
          activeDisplayId: 1,
          width: 1280,
          height: 720,
          sourceWidth: 1280,
          sourceHeight: 720,
          ts: now,
        }),
      );
      const t3 = await loop.submitTask("Click button");
      expect(t3.status).toBe("completed");
      expect(dispatched).toHaveLength(2);

      now += 1_000;
      frames.setFrame(
        makeDownscaledFrame({
          seq: 3,
          frontmostApp: "Google Chrome",
          activeDisplayId: 1,
          width: 1280,
          height: 720,
          sourceWidth: 1280,
          sourceHeight: 720,
          ts: now,
        }),
      );
      const t4 = await loop.submitTask("Click again");
      expect(t4.status).toBe("completed");
      expect(dispatched).toHaveLength(3);

      loop.clearMemory();
      now += 1_000;
      const t5 = await loop.submitTask("打开working文件夹");
      expect(t5.status).toBe("completed");
      expect(dispatched).toHaveLength(4);
    } finally {
      await loop.close();
    }
  });

  it("does not override multi-step prerequisite Slow plans with global-goal ROI during recovery", async () => {
    const now = 50_000;
    const dispatched: LiveCommand[] = [];
    let inspectCalls = 0;
    const frame = makeDownscaledFrame({
      frontmostApp: "Google Chrome",
      activeDisplayId: 1,
      ts: now,
    });
    // Turn 1: click 879 71 -> Stage-2 ROI vetoes (zoomout_noop) -> allowRecoveryRoi = true.
    // Slow returns a multi-step prerequisite plan ("1) Click bookmark overflow >> at 950 70. 2) Click working folder.").
    // Turn 2: Fast clicks prerequisite 950 70 -> ROI MUST be skipped (active_plan), click executes cleanly!
    const scriptedFast = [
      "click 879 71\n",
      "noop\n",
      "noop\n",
      'click 950 70\ndone "clicked prerequisite"\n',
    ];
    let fastIdx = 0;
    let slowIdx = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield scriptedFast[fastIdx++] ?? 'done "done"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        const idx = slowIdx++;
        if (idx === 0) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan:
                "1) Click bookmark overflow button >> at 950 70. 2) Click the working folder inside the overflow menu.",
              user_reply: "",
              progress_made: false,
            }),
            elapsedMs: 5,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
            progress_made: true,
          }),
          elapsedMs: 5,
        };
      },
    };
    const loop = new LiveLoop({
      model,
      executor: createRecordingExecutor(() => now, dispatched),
      frames: new MutableFrameSource(frame),
      clock: () => now,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      inspectRoi: async (_f, rect) => {
        inspectCalls += 1;
        return {
          jpeg: createTestJpeg(128, 128, 61),
          width: 512,
          height: 512,
          actualRect: rect,
          source: "companion_inspect",
        };
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
      },
    });
    try {
      const done = await loop.submitTask("Click working folder");
      expect(done.status).toBe("completed");
      // Only the 2 Turn-1 ROI hops ran; Turn 2 prerequisite click skipped ROI due to multi-step active_plan.
      expect(inspectCalls).toBe(2);
      const clicks = dispatched.filter((c) => c.verb === "click");
      expect(clicks).toHaveLength(1);
      expect(clicks[0]?.args.x).toBe(950);
      expect(clicks[0]?.args.y).toBe(70);
    } finally {
      await loop.close();
    }
  });

  it("discards a conflicting planExactControl proposal instead of failing with control_effect_unconfirmed", async () => {
    let now = 60_000;
    const clock = () => now;
    const dispatched: LiveCommand[] = [];
    const discarded: LiveCommand[] = [];
    const frame = makeDownscaledFrame({
      frontmostApp: "Google Chrome",
      activeDisplayId: 1,
      width: 1280,
      height: 720,
      sourceWidth: 1280,
      sourceHeight: 720,
      ts: now,
    });
    const frames = new MutableFrameSource(frame);
    let enableExactControl = false;
    const exactCmd = parseLiveCommand("click 500 300")!;
    const baseExecutor = createRecordingExecutor(clock, dispatched);
    const executor: LiveExecutor = {
      ...baseExecutor,
      planExactControl() {
        if (!enableExactControl) return undefined;
        return {
          command: exactCmd,
          waitForPostAx: async () => {},
          confirmed: () => true,
        };
      },
      discardLocalCommand(cmd) {
        discarded.push(cmd);
      },
    };
    const fastPrompts: string[] = [];
    const scriptedFast = [
      // Task 1: click 500 300 -> press Escape -> records (500, 300) as escape_rollback.
      "click 500 300\n",
      'press Escape\ndone "dismissed"\n',
      // Task 2: exact control proposal at 500 300 is discarded; Fast receives warning and clicks 700 300.
      'click 700 300\ndone "clicked real button"\n',
    ];
    let fastIdx = 0;
    const model: LiveModel = {
      async *streamFast(messages) {
        fastPrompts.push(extractLastUserText(messages));
        yield scriptedFast[fastIdx++] ?? 'done "done"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
            progress_made: true,
          }),
          elapsedMs: 5,
        };
      },
    };
    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        fastBurstMaxSteps: 3,
      },
    });
    try {
      const t1 = await loop.submitTask("Click button");
      expect(t1.status).toBe("completed");

      now += 1_000;
      frames.setFrame({ ...frame, seq: 2, companionSeq: 2, ts: now });
      enableExactControl = true;
      const t2 = await loop.submitTask("Click working button");
      expect(t2.status).toBe("completed");
      expect(discarded).toHaveLength(1);
      expect(discarded[0]?.raw).toBe("click 500 300");
      expect(fastPrompts[2]).toContain("(500, 300)");
      const clicks = dispatched.filter((c) => c.verb === "click");
      expect(clicks.map((c) => [c.args.x, c.args.y])).toEqual([
        [500, 300],
        [700, 300],
      ]);
    } finally {
      await loop.close();
    }
  });

  it("deduplicates the two right-click spellings without blocking other buttons", () => {
    const mem = new RejectedClickMemory();
    const scope = { coordSpace: "norm1000", x: 500, y: 300 } as const;
    const right = { ...scope, verb: "right_click" } as const;
    const alias = { ...scope, verb: "click", button: "right" } as const;
    mem.record(right, "escape_rollback", 1);
    expect(mem.findMatch(alias, 2)?.recordedAt).toBe(1);
    mem.record(alias, "user_correction", 3);
    expect(mem.active(scope, 4)).toHaveLength(1);
    expect(mem.findMatch(right, 4)?.recordedAt).toBe(3);
    expect(mem.findMatch({ ...scope, verb: "click" }, 4)).toBeUndefined();
    expect(
      mem.findMatch({ ...scope, verb: "double_click" }, 4),
    ).toBeUndefined();
  });

  it("clears lastStepSingleClick on rejectedClickBlocked, discriminates click verbs, and scopes amendActiveTask by app/display", async () => {
    // 1) Unit check on RejectedClickMemory verb/button rules & unified radius:
    const mem = new RejectedClickMemory();
    mem.record(
      {
        x: 500,
        y: 300,
        verb: "click",
        coordSpace: "norm1000",
        app: "Finder",
        displayId: 1,
      },
      "escape_rollback",
      1_000,
    );
    // Same verb + button blocked:
    expect(
      mem.findMatch(
        {
          x: 505,
          y: 302,
          verb: "click",
          coordSpace: "norm1000",
          app: "Finder",
          displayId: 1,
        },
        2_000,
      )?.reason,
    ).toBe("escape_rollback");
    // Switching to double_click or right_click at the same target is allowed after escape_rollback:
    expect(
      mem.findMatch(
        {
          x: 500,
          y: 300,
          verb: "double_click",
          coordSpace: "norm1000",
          app: "Finder",
          displayId: 1,
        },
        2_000,
      ),
    ).toBeUndefined();
    expect(
      mem.findMatch(
        {
          x: 500,
          y: 300,
          verb: "right_click",
          coordSpace: "norm1000",
          app: "Finder",
          displayId: 1,
        },
        2_000,
      ),
    ).toBeUndefined();
    // Whereas roi_veto proves the target is absent at that spot, blocking all pointer verbs there:
    mem.record(
      {
        x: 879,
        y: 71,
        verb: "click",
        coordSpace: "norm1000",
        app: "Google Chrome",
        displayId: 1,
      },
      "roi_veto",
      2_500,
    );
    expect(
      mem.findMatch(
        {
          x: 879,
          y: 71,
          verb: "double_click",
          coordSpace: "norm1000",
          app: "Google Chrome",
          displayId: 1,
        },
        3_000,
      )?.reason,
    ).toBe("roi_veto");

    // 2) LiveLoop check: an earlier valid click (300, 400) is NOT blacklisted when a later step
    //    hits rejectedClickBlocked on a different point (879, 71).
    let now = 70_000;
    const clock = () => now;
    const dispatched: LiveCommand[] = [];
    const frames = new MutableFrameSource(
      makeDownscaledFrame({
        seq: 1,
        frontmostApp: "Google Chrome",
        activeDisplayId: 1,
        width: 1280,
        height: 720,
        sourceWidth: 1280,
        sourceHeight: 720,
        ts: now,
      }),
    );
    const scriptedFast = [
      // Task 1: click 879 71 -> press Escape -> blacklists (879, 71).
      "click 879 71\n",
      'press Escape\ndone "closed"\n',
      // Task 2: Step 1 clicks valid (300, 400); Step 2 & 3 try blacklisted (879, 71) -> stuck:action_cycle.
      "click 300 400\n",
      "click 879 71\n",
      "click 879 71\n",
      // Task 3: clicking valid (300, 400) must NOT be blocked!
      'click 300 400\ndone "ok"\n',
    ];
    let fastIdx = 0;
    let slowIdx = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield scriptedFast[fastIdx++] ?? 'done "done"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        const idx = slowIdx++;
        if (idx === 1 || idx === 2) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Retry clicking 879 71.",
              user_reply: "",
              progress_made: false,
            }),
            elapsedMs: 5,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
            progress_made: true,
          }),
          elapsedMs: 5,
        };
      },
    };
    const loop = new LiveLoop({
      model,
      executor: createRecordingExecutor(clock, dispatched),
      frames,
      clock,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        fastBurstMaxSteps: 3,
        maxConsecutiveStalledBursts: 2,
      },
    });
    try {
      const t1 = await loop.submitTask("Open folder");
      expect(t1.status).toBe("completed");

      now += 1_000;
      const t2 = await loop.submitTask("Open working folder");
      expect(t2.status).toBe("stuck");
      expect(t2.reason).toBe("stuck:action_cycle");

      // Valid click (300, 400) from Task 2 Step 1 was NOT mistakenly blacklisted.
      now += 1_000;
      const t3 = await loop.submitTask("Click item");
      expect(t3.status).toBe("completed");
      const validClicks = dispatched.filter(
        (c) => c.verb === "click" && c.args.x === 300 && c.args.y === 400,
      );
      expect(validClicks).toHaveLength(2);
    } finally {
      await loop.close();
    }

    // 3) amendActiveTask after switching apps does NOT blacklist the previous app's click.
    let now3 = 80_000;
    const dispatched3: LiveCommand[] = [];
    const frames3 = new MutableFrameSource(
      makeDownscaledFrame({
        seq: 1,
        frontmostApp: "Google Chrome",
        activeDisplayId: 1,
        width: 1280,
        height: 720,
        sourceWidth: 1280,
        sourceHeight: 720,
        ts: now3,
      }),
    );
    let fast3Idx = 0;
    let releaseTask2Step1: (() => void) | undefined;
    const task2Step1Started = new Promise<void>((resolve) => {
      releaseTask2Step1 = resolve;
    });
    let allowTask2Finish: (() => void) | undefined;
    const task2Gate = new Promise<void>((resolve) => {
      allowTask2Finish = resolve;
    });
    const loop3 = new LiveLoop({
      model: {
        async *streamFast() {
          const idx = fast3Idx++;
          if (idx === 0) {
            yield 'click 420 220\ndone "clicked in chrome"\n';
            return;
          }
          if (idx === 1) {
            releaseTask2Step1?.();
            await task2Gate;
            yield 'done "switched app"\n';
            return;
          }
          yield 'click 420 220\ndone "clicked again in chrome"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
              progress_made: true,
            }),
            elapsedMs: 5,
          };
        },
      },
      executor: createRecordingExecutor(() => now3, dispatched3),
      frames: frames3,
      clock: () => now3,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
      },
    });
    try {
      await loop3.submitTask("Click link in Chrome");
      now3 += 2_000;
      frames3.setFrame(
        makeDownscaledFrame({
          seq: 2,
          frontmostApp: "Feishu",
          activeDisplayId: 1,
          width: 1280,
          height: 720,
          sourceWidth: 1280,
          sourceHeight: 720,
          ts: now3,
        }),
      );
      const pendingFeishuTask = loop3.submitTask("Open chat");
      await task2Step1Started;
      expect(loop3.amendActiveTask("wrong one, not that", now3)).toBe(true);
      allowTask2Finish?.();
      await pendingFeishuTask;

      // Returning to Chrome: (420, 220) was NOT blacklisted by the Feishu amendment.
      now3 += 1_000;
      frames3.setFrame(
        makeDownscaledFrame({
          seq: 3,
          frontmostApp: "Google Chrome",
          activeDisplayId: 1,
          width: 1280,
          height: 720,
          sourceWidth: 1280,
          sourceHeight: 720,
          ts: now3,
        }),
      );
      const tBack = await loop3.submitTask("Click link in Chrome");
      expect(tBack.status).toBe("completed");
      expect(
        dispatched3.filter((c) => c.verb === "click" && c.args.x === 420),
      ).toHaveLength(2);
    } finally {
      await loop3.close();
    }
  });
});
