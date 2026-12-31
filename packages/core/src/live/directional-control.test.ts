import { describe, expect, it } from "vitest";
import jpeg from "jpeg-js";
import {
  computeMotionKinematics,
  LiveFrameStore,
  readJpegDimensions,
} from "./frames.js";
import { movementNote } from "./directional-control.js";
import { ObservationStore } from "./observation-store.js";
import { LiveLoop } from "./loop.js";
import type { LiveFrame, LiveCommand } from "./types.js";

// Independent virtual clock. Shortening a hold cannot reduce model latency.
async function play(
  goal: string,
  lines: string[],
  delay = 2300,
  vision?: "normalized" | "encoded" | "pixels" | "remote",
  dynamic?: "moving" | "still" | "reset",
) {
  let time = 1_700_000_000_000;
  let seq = 0;
  const observations = new ObservationStore(() => time);
  const store = new LiveFrameStore();
  const widths: number[] = [];
  const width = vision ? 1152 : 320;
  const height = vision ? 648 : 180;
  const makeFrame = (): LiveFrame => {
    const pixels = Buffer.alloc(width * height * 4, 60);
    const left = 30 + (seq++ % 5) * 12;
    for (let y = 100; y < 116; ++y)
      pixels.fill(240, (width * y + left) * 4, (width * y + left + 16) * 4);
    const result = {
      jpeg: jpeg.encode({ width, height, data: pixels }, 80).data,
      width,
      height,
      ts: time,
      seq,
      companionSeq: seq,
      frameGen: 1,
    };
    const grid = Buffer.alloc(64 * 36, 30);
    grid[20 * 64 + (dynamic === "still" ? 20 : 20 + seq)] = 180;
    const meta = {
      luma_grid_64x36_b64: grid.toString("base64"),
      capture_pid: dynamic === "reset" && seq > 1 ? 2 : 1,
      seq,
      frame_gen: 1,
      width,
      height,
      scale: 1,
      display_id: 1,
      active_display_rect: [0, 0, width, height] as const,
      displays: [],
      cursor: { x: 0, y: 0 },
    };
    const selected = dynamic
      ? store.ingestCompanionFrame(meta, result.jpeg).frame
      : result;
    selected.ts = time;
    observations.record(selected, meta);
    return selected;
  };
  let current = makeFrame();
  const actions: LiveCommand[] = [];
  const prompts: string[] = [];
  const gaps: number[] = [];
  let previous: number | undefined;
  const loop = new LiveLoop({
    clock: () => time,
    observations,
    getCoordinateSpace: () => (vision === "pixels" ? "pixels" : "norm1000"),
    isRemoteEndpoint: vision === "remote",
    sleep: async (ms) => {
      time += ms;
    },
    params: { postActionSettleMs: 180 },
    frames: {
      capture: async () => current,
      latest: () => current,
      waitFresh: async () => {
        if (dynamic) {
          makeFrame();
          time += 150;
          makeFrame();
          time += 150;
        }
        time += 32;
        current = makeFrame();
        return { fresh: true, frame: current };
      },
    },
    executor: {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command, basis) {
        expect(basis).toBe(current);
        const startedAt = time;
        if (previous) gaps.push(startedAt - previous);
        actions.push(command);
        time += Number(command.args.ms ?? 0) + 36;
        previous = time;
        return { command, ok: true, startedAt, finishedAt: time };
      },
    },
    model: {
      isVisionFramePreencoded: () => vision === "encoded",
      async *streamFast(messages) {
        const line = lines[prompts.length] ?? 'done "finished"';
        const content = messages.at(-1)?.content;
        if (Array.isArray(content))
          for (const item of content) {
            if (item.type === "image_url") {
              const buf = Buffer.from(
                item.image_url.url.split(",")[1]!,
                "base64",
              );
              widths.push(readJpegDimensions(buf)?.width ?? 0);
            }
          }
        prompts.push(JSON.stringify(messages.at(-1)).split("data:image")[0]!);
        time += delay;
        yield line + "\n";
      },
      async completeSlow() {
        return {
          content: '{"goal_met":true,"keep_running":false}',
          elapsedMs: 1,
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
    return { widths, gaps, prompts, actions: actions.map((a) => a.raw) };
  } finally {
    await loop.close();
  }
}

describe("timed game movement", () => {
  it("uses measured decision time and preserves the model’s hold durations", async () => {
    const trace = await play("玩这个游戏，跳起来踩敌人", [
      "hold_key d+w 1000",
      "hold_key w+d 1100",
      "hold_key d+w 1200",
    ]);
    expect(trace.gaps).toEqual([2332, 2332]);
    expect(trace.prompts[1]).toContain("2300ms");
    expect(trace.prompts[1]).not.toContain("Prefer short holds");
    expect(trace.actions).toEqual([
      "hold_key d+w 1000",
      "hold_key w+d 1100",
      "hold_key d+w 1200",
    ]);
    expect(trace.prompts[2]).toContain("hold_key w+d 1100");
    expect(trace.prompts[2]).toContain("d=2100 w=2100");
  });
  it("keeps the full jump when changing direction", async () => {
    const trace = await play("Play a platformer", [
      "hold_key right+up 900",
      "hold_key up+left 1000",
    ]);
    expect(trace.actions).toEqual([
      "hold_key right+up 900",
      "hold_key up+left 1000",
    ]);
  });
  it("does not count a long hold itself as prediction latency", async () => {
    const trace = await play(
      "Play a platformer",
      ["hold_key right+up 1100", "hold_key up 150"],
      230,
    );
    expect(trace.prompts[1]).toContain("230ms");
    expect(trace.gaps).toEqual([262]);
  });
  it.each(["normalized", "encoded", "pixels", "remote"] as const)(
    "only reduces slow unencoded local gameplay in normalized space (%s)",
    async (vision) => {
      const trace = await play(
        "Play a platformer",
        ["hold_key d 100 control=motion", "hold_key w 150"],
        1700,
        vision,
      );
      expect(trace.widths.slice(0, 2)).toEqual([
        1152,
        vision === "normalized" ? 896 : 1152,
      ]);
      expect(trace.actions).toEqual([
        "hold_key d 100 control=motion",
        "hold_key w 150",
      ]);
    },
  );
  it.each([
    ["Navigate a list", 2332],
    ["玩棋盘游戏", 2332],
    ["Play a platformer, repeat twice", 2512],
    ["玩游戏，跳跃时按住一秒", 2332],
  ] as const)("keeps the original hold under %s", async (goal, gap) => {
    const trace = await play(goal, ["hold_key d+w 1000", "hold_key d+w 1000"]);
    expect(trace.actions).toEqual(["hold_key d+w 1000", "hold_key d+w 1000"]);
    expect(trace.gaps).toEqual([gap]);
  });
});

it("tracks opposing sub-threshold edges through the selected capture only", () => {
  const store = new ObservationStore();
  const frames = new LiveFrameStore();
  const next = (seq: number, col: number, pid = 1) => {
    const grid = Buffer.alloc(64 * 36, 40);
    if (col >= 0) grid[20 * 64 + col] = 160;
    const meta = {
      seq,
      frame_gen: 1,
      display_id: 1,
      width: 640,
      height: 360,
      scale: 1,
      active_display_rect: [0, 0, 640, 360] as const,
      displays: [],
      cursor: { x: 0, y: 0 },
      capture_pid: pid,
      luma_grid_64x36_b64: grid.toString("base64"),
    };
    const { frame } = frames.ingestCompanionFrame(meta, Buffer.from([seq]));
    frame.ts = seq * 400;
    store.record(frame, meta);
    return frame;
  };
  const a = next(1, 25),
    b = next(2, 24),
    c = next(3, 23),
    d = next(4, -1);
  const lane = store.motionThrough(c);
  expect(lane).toEqual([a, b, c]);
  expect(computeMotionKinematics(lane)).toBeUndefined();
  expect(
    computeMotionKinematics(lane, {
      coordinateSpace: "pixels",
      leadTimeMs: 400,
      smallTargets: true,
    })?.tracked[0],
  ).toMatchObject({ cx: 235, vx: -25, leadX: 225 });
  expect(
    computeMotionKinematics([c, d], { smallTargets: true }),
  ).toBeUndefined();
  next(5, 27, 2);
  expect(store.motionThrough(c)).toEqual([]);
});

// The 64x36 native grid samples a 1344x756 image every 21 pixels.
// Sweep all horizontal phases and four heights, including a missed row.
function slowTrack(x: number, y: number, dx: number) {
  const source = new LiveFrameStore();
  const observations = new ObservationStore();
  let last: LiveFrame | undefined;
  for (let i = 0; i <= 10; i++) {
    const grid = Buffer.alloc(64 * 36, 220);
    const left = x + dx * i;
    for (let row = 0; row < 36; row++) {
      const sy = row * 21 + 10;
      if (sy < y || sy >= y + 16) continue;
      for (let col = 0; col < 64; col++) {
        const sx = col * 21 + 10;
        if (sx >= left && sx < left + 17) grid[row * 64 + col] = 50;
      }
    }
    const meta = {
      seq: i + 1,
      frame_gen: 1,
      display_id: 1,
      width: 1344,
      height: 756,
      scale: 1,
      active_display_rect: [0, 0, 1344, 756] as const,
      displays: [],
      cursor: { x: 0, y: 0 },
      luma_grid_64x36_b64: grid.toString("base64"),
    };
    last = source.ingestCompanionFrame(meta, Buffer.from([i + 1])).frame;
    last.ts = 1000 + 150 * i;
    observations.record(last, meta);
  }
  return observations.motionThrough(last!);
}

it.each([-4, 4])(
  "finds horizontal drift across aliased samples with step %i",
  (dx) => {
    let detected = 0;
    for (const y of [420, 426, 432, 438]) {
      for (let x = 350; x < 371; x++) {
        const frames = slowTrack(x, y, dx);
        expect(frames).toHaveLength(11);
        expect(
          computeMotionKinematics(frames.slice(-5), { smallTargets: true })
            ?.tracked.length ?? 0,
        ).toBe(0);
        const message = movementNote(frames, "pixels", 2300);
        if (message?.includes("averaged")) {
          detected++;
          expect(message).toContain(`vx=${Math.sign(dx) * 28}/s`);
          expect(message).not.toContain("lead@");
        }
      }
    }
    expect(detected).toBe(45);
  },
);

it("does not infer slow motion from a static, reversing or revoked sample", () => {
  const frames = slowTrack(355, 420, 4);
  expect(movementNote(frames, "pixels")).toContain("averaged");
  expect(movementNote(slowTrack(355, 420, 0), "pixels")).toBeUndefined();
  expect(
    movementNote(
      frames.map((f, i) => (i === 2 ? { ...f, secureInput: true } : f)),
      "pixels",
    ),
  ).toBeUndefined();
  const reversing = frames.map((f, i) => ({
    ...f,
    jpeg: frames[Math.min(i, 10 - i)]!.jpeg,
  }));
  expect(movementNote(reversing, "pixels") ?? "").not.toContain("averaged");
});

it.each(["moving", "still", "reset"] as const)(
  "uses only same-scope, observed directional motion in an unfamiliar task (%s)",
  async (dynamic) => {
    const trace = await play(
      "Termina el recorrido",
      ["hold_key d+s 100", "hold_key d 80"],
      200,
      undefined,
      dynamic,
    );
    expect(trace.prompts[1]?.includes("Track:")).toBe(dynamic === "moving");
    expect(trace.prompts[1]).not.toContain("perpendicular");
    expect(trace.actions).toEqual(["hold_key d+s 100", "hold_key d 80"]);
  },
);

it("leaves the same vector in either key order under model control", async () => {
  const trace = await play("Steer the marker along the track", [
    "hold_key down+left 900",
    "hold_key left+down 1200",
    "hold_key left+up 1100",
  ]);
  expect(trace.actions).toEqual([
    "hold_key down+left 900",
    "hold_key left+down 1200",
    "hold_key left+up 1100",
  ]);
});
it("works with a single repeated direction", async () => {
  const trace = await play("用方向键控制小车前进", [
    "hold_key left 1200",
    "hold_key left 900",
  ]);
  expect(trace.actions).toEqual(["hold_key left 1200", "hold_key left 900"]);
});

it("reviews a repeated route despite unrelated background changes", async () => {
  const lines = [..."awdsawdsaw"].map((key) => `hold_key ${key} 200`);
  for (const goal of ["Termina el recorrido", "继续走位吃经验"]) {
    const trace = await play(goal, lines, 650);
    expect(trace.actions).toEqual(lines.slice(0, 8));
  }
});

it("reviews the same chord across key order and duration changes", async () => {
  const lines = [
    "hold_key d+w 900",
    "hold_key w+d 1100",
    "hold_key d+w 1200",
    "hold_key w+d 1050",
  ];
  const trace = await play("Termina el recorrido", lines, 650);
  expect(trace.prompts[2]).toContain("Same direction");
  expect(trace.actions).toEqual(lines.slice(0, 3));
});

it("reports recent input without prescribing a route or inferring displacement", async () => {
  const lines = [..."awdsaw"].map((key) => `hold_key ${key} 200`);
  const trace = await play("继续走位吃经验", lines, 650);
  expect(trace.actions).toEqual(lines);
  expect(trace.prompts[4]).toContain("a=200 d=200 s=200 w=200");
  expect(trace.prompts[5]).toContain("a=400 d=200 s=200 w=200");
  for (const prompt of trace.prompts) {
    expect(prompt).not.toMatch(
      /Prefer short holds|on descent|align vertically/,
    );
  }
});

it("discards prior hold totals after a capture reset", async () => {
  const trace = await play(
    "Steer the marker",
    ["hold_key left 135", "hold_key up 210", "hold_key right 100"],
    350,
    undefined,
    "reset",
  );
  expect(trace.prompts[2]).not.toContain("left=135");
});

it("measures vertical drift as well as horizontal drift", () => {
  const source = new LiveFrameStore();
  const frames = Array.from({ length: 11 }, (_, i) => {
    const grid = Buffer.alloc(64 * 36, 30);
    grid[(3 + Math.floor(i / 5)) * 64 + 17] = 180;
    const { frame } = source.ingestCompanionFrame(
      {
        seq: i + 1,
        frame_gen: 1,
        width: 1344,
        height: 756,
        display_id: 1,
        scale: 1,
        active_display_rect: [0, 0, 1344, 756],
        displays: [],
        cursor: { x: 0, y: 0 },
        luma_grid_64x36_b64: grid.toString("base64"),
      },
      Buffer.from([i + 1]),
    );
    frame.ts = 1000 + i * 150;
    return frame;
  });
  expect(movementNote(frames, "pixels")).toContain("vy=28/s");
});

it("uses the native capture timeline for delivery bursts without mixing clocks", () => {
  const source = new LiveFrameStore();
  const observations = new ObservationStore();
  const publish = (seq: number, native = true) => {
    const grid = Buffer.alloc(64 * 36, 30);
    grid[12 * 64 + seq + 10] = 180;
    const meta = {
      seq,
      frame_gen: 1,
      width: 640,
      height: 360,
      display_id: 1,
      scale: 1,
      active_display_rect: [0, 0, 640, 360] as const,
      displays: [],
      cursor: { x: 0, y: 0 },
      luma_grid_64x36_b64: grid.toString("base64"),
      ...(native ? { capture_monotonic_ms: seq * 400 } : {}),
    };
    const { frame } = source.ingestCompanionFrame(meta, Buffer.from([seq]));
    frame.ts = 1700000000000 + seq;
    observations.record(frame, meta);
    return frame;
  };
  const a = publish(1),
    b = publish(2),
    c = publish(3);
  const lane = observations.motionThrough(c);
  expect(lane).toEqual([a, b, c]);
  expect(movementNote(lane, "pixels")).toContain("vx=+25/s");
  expect(c.ts).toBe(1700000000003);
  const legacy = publish(4, false);
  expect(observations.motionThrough(legacy)).toEqual([legacy]);
});
