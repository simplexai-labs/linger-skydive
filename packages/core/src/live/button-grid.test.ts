import jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import { betweenButtons } from "./button-grid.js";
import {
  buttonGrid,
  conditionalRoiSkipReason,
  isRoiEligibleGoal,
} from "./frames.js";
import { parseLiveCommand } from "./grammar.js";
import { ObservationStore } from "./observation-store.js";
import { LiveLoop } from "./loop.js";
import type { LiveFrame } from "./types.js";

function keypad(origins = [48], pitch = 30, rows = 5): LiveFrame {
  const width = 400,
    height = 300;
  const data = Buffer.alloc(width * height * 4, 30);
  const radius = Math.floor(pitch * 0.41);
  for (const offset of origins)
    for (let row = 0; row < rows; row++)
      for (let col = 0; col < 4; col++)
        for (let dy = -radius; dy <= radius; dy++)
          for (let dx = -radius; dx <= radius; dx++) {
            if (
              dx * dx + dy * dy > radius * radius ||
              (Math.abs(dx) <= 1 && Math.abs(dy) < 5)
            )
              continue;
            const p =
              ((60 + pitch * row + dy) * width + offset + pitch * col + dx) * 4;
            data.fill(150, p, p + 4);
          }
  return {
    seq: 1,
    companionSeq: 1,
    ts: 1000,
    frameGen: 1,
    width,
    height,
    sourceWidth: 3200,
    sourceHeight: 2400,
    jpeg: jpeg.encode({ width, height, data }, 90).data,
    frontmostApp: "Calculator",
  };
}

describe("visual button grid", () => {
  it("only opts into button targeting on explicit command metadata", () => {
    expect(parseLiveCommand("click 200 350")?.control).toBeUndefined();
    expect(parseLiveCommand("click 200 350 control=button")?.control).toBe(
      "button",
    );
    expect(parseLiveCommand("click 200 350 control=point")?.control).toBe(
      "point",
    );
    expect(parseLiveCommand('type "control=motion"')?.control).toBeUndefined();
    expect(
      parseLiveCommand("click 2 3 control=point control=button"),
    ).toBeUndefined();
    expect(parseLiveCommand("hold_key d 80 control=button")).toBeUndefined();
    expect(
      conditionalRoiSkipReason({
        command: parseLiveCommand("click 200 350")!,
        frame: keypad(),
        measuredButton: true,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
      }),
    ).toBe("measured_button");
  });
  it("preserves a standalone year label", () => {
    expect(isRoiEligibleGoal("Click 2025")).toBe(true);
  });
  it("measures translated and scaled buttons in both command spaces", () => {
    const frame = keypad([133], 36);
    const grid = buttonGrid(frame, "pixels")!;
    expect(grid).toMatchObject({
      columns: [133, 169, 205, 241],
      rows: [60, 96, 132, 168, 204],
    });
    expect(betweenButtons(grid, 151, 96)).toBe(true);
    expect(betweenButtons(grid, 169, 114)).toBe(true);
    expect(betweenButtons(grid, 169, 96)).toBe(false);
    expect(betweenButtons(grid, 151, 10)).toBe(false);
    expect(
      buttonGrid({ ...keypad(), frontmostApp: "计算器" }, "norm1000"),
    ).toMatchObject({
      columns: [120, 195, 270, 345],
      rows: [200, 300, 400, 500, 600],
    });
  });

  it("abstains when the board or frame is ambiguous or private", () => {
    const f = keypad();
    for (const frame of [
      keypad([48, 250]),
      keypad([], 30),
      keypad([48], 30, 2),
      { ...f, secureInput: true },
      { ...f, width: 500 },
      { ...f, jpeg: new Uint8Array() },
    ])
      expect(buttonGrid(frame, "pixels")).toBeUndefined();
  });
});

async function run(
  lines: string[],
  app = "Calculator",
  remote = false,
  change?: "shift" | "reset",
  goal = "在计算器里面按784。",
  image = keypad(),
  axHit = false,
) {
  let current = { ...image, frontmostApp: app };
  const observations = new ObservationStore();
  const record = (pid: number) =>
    observations.record(current, {
      seq: current.seq,
      frame_gen: 1,
      display_id: 1,
      width: 400,
      height: 300,
      scale: 1,
      active_display_rect: [0, 0, 400, 300],
      displays: [],
      cursor: { x: 0, y: 0 },
      capture_pid: pid,
    });
  record(1);
  const sent: string[] = [],
    prompts: string[] = [];
  let crops = 0;
  const loop = new LiveLoop({
    observations,
    hasHighConfidenceAxHit: () => axHit,
    getCoordinateSpace: () => "norm1000",
    isRemoteEndpoint: remote,
    params: { maxStepsPerTask: 4, postActionSettleMs: 0, reflectMode: "smart" },
    frames: {
      latest: () => current,
      capture: async () => current,
      waitFresh: async () => {
        current = {
          ...current,
          seq: current.seq + 1,
          companionSeq: current.companionSeq + 1,
          ts: Date.now(),
        };
        record(1);
        return { frame: current, fresh: true };
      },
    },
    inspectRoi: async () => {
      crops++;
      return {
        jpeg: current.jpeg,
        width: current.width,
        height: current.height,
        source: "companion_inspect",
      };
    },
    executor: {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command) {
        sent.push(command.raw);
        return { ok: true, command, startedAt: 1000, finishedAt: 1010 };
      },
    },
    model: {
      async *streamFast(messages) {
        const content = messages.at(-1)?.content;
        prompts.push(
          Array.isArray(content)
            ? content.map((p) => (p.type === "text" ? p.text : "")).join("")
            : String(content),
        );
        if (change && prompts.length === 1) {
          current = {
            ...current,
            jpeg: keypad([120]).jpeg,
            seq: 2,
            companionSeq: 2,
            ts: Date.now(),
          };
          record(change === "shift" ? 1 : 2);
        }
        yield (lines.shift() ?? 'done "finished"') + "\n";
      },
      async completeSlow() {
        return {
          content: '{"goal_met":false,"keep_running":false}',
          elapsedMs: 10,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131072;
      },
    },
  });
  try {
    await loop.submitTask(goal);
    return { sent, prompts, crops };
  } finally {
    await loop.close();
  }
}

it("withholds a gap and uses only the model's corrected click, never a guessed neighbor", async () => {
  const result = await run(["click 158 300", "click 270 400 control=button"]);
  expect(result.crops).toBe(0);
  expect(result.prompts[1]).toContain("X=[120,195,270,345]");
  expect(result.prompts[1]).toContain("between buttons");
  expect(result.sent).toEqual(["click 270 400 control=button"]);
});

it("does not dispatch repeated ambiguous clicks", async () => {
  const result = await run(["click 158 300", "click 158 300", "click 158 300"]);
  expect(result.sent).toEqual([]);
  expect(result.prompts).toHaveLength(2);
});

it.each([
  ["网页", "依次点击红色和蓝色按钮"],
  ["Dialer", "Enter 9071 in the dialer"],
  ["Studio", "Tap the green and red tiles in order"],
  ["Simulator", "在控制台里按348。"],
])(
  "uses geometry across %s without an application allowlist",
  async (app, goal) => {
    const result = await run(
      ["click 158 300", "click 195 300 control=button"],
      app,
      false,
      undefined,
      goal,
    );
    expect(result.prompts[1]).toContain("button centers");
    expect(result.crops).toBe(0);
    expect(result.sent).toEqual(["click 195 300 control=button"]);
  },
);

it("retains normal remote handling", async () => {
  const result = await run(["click 158 300"], "Calculator", true);
  expect(result.prompts[0]).not.toContain("button centers");
});
it("does not override trusted control hits", async () => {
  const result = await run(
    ["click 158 300"],
    "Dialer",
    false,
    undefined,
    "Press 723",
    keypad(),
    true,
  );
  expect(result.sent).toEqual(["click 158 300"]);
});

it("checks the actual click even without recognized task words", async () => {
  const original = { ...keypad(), sourceWidth: 400, sourceHeight: 300 };
  const result = await run(
    ["click 158 300", "click 195 300 control=button"],
    "Demo",
    false,
    undefined,
    "Elige el azul",
    original,
  );
  expect(result.prompts[0]).not.toContain("button centers");
  expect(result.sent).toEqual(["click 195 300 control=button"]);
});
it("does not block an explicitly requested gap", async () => {
  const original = { ...keypad(), sourceWidth: 400, sourceHeight: 300 };
  const result = await run(
    ["click 158 300 control=point"],
    "Design",
    false,
    undefined,
    "Click in the gap",
    original,
  );
  expect(result.sent).toEqual(["click 158 300 control=point"]);
});
it("does not provide a grid hint on an ordinary text field", async () => {
  const result = await run(
    ["click 158 300"],
    "Editor",
    false,
    undefined,
    "Enter 1234 in Notes",
    keypad([]),
  );
  expect(result.prompts[0]).not.toContain("button centers");
  expect(result.crops).toBeGreaterThan(0);
});
it("keeps a single numeric target eligible for a crop even with a grid", async () => {
  const result = await run(
    ["click 120 200"],
    "Calendar",
    false,
    undefined,
    "Click 2025",
  );
  expect(result.crops).toBeGreaterThan(0);
});

it("measures a rectangular 3 by 3 palette in a different app", () => {
  const data = Buffer.alloc(400 * 300 * 4, 40);
  for (const x of [60, 130, 200])
    for (const y of [60, 100, 140])
      for (let row = y - 15; row <= y + 15; row++)
        data.fill(180, (row * 400 + x - 30) * 4, (row * 400 + x + 31) * 4);
  const frame = {
    ...keypad(),
    frontmostApp: "Palette",
    jpeg: jpeg.encode({ width: 400, height: 300, data }, 95).data,
  };
  const grid = buttonGrid(frame, "pixels")!;
  expect(grid).toMatchObject({ columns: [60, 130, 200], rows: [60, 100, 140] });
  expect(betweenButtons(grid, 95, 100)).toBe(true);
  expect(betweenButtons(grid, 85, 100)).toBe(false);
});

it("measures the newer image again when the keypad shifts", async () => {
  const result = await run(
    ["click 158 300", "click 300 400 control=button"],
    "Calculator",
    false,
    "shift",
  );
  expect(result.prompts[1]).toContain("X=[300,375,450,525]");
  expect(result.sent).toEqual(["click 300 400 control=button"]);
});

it("does not retry across a capture process change", async () => {
  const result = await run(
    ["click 158 300", "click 300 400 control=button"],
    "Calculator",
    false,
    "reset",
  );
  expect(result.prompts).toHaveLength(1);
  expect(result.sent).toEqual([]);
});
