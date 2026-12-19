import { describe, expect, it } from "vitest";
import {
  DisplayFrameFence,
  FakeModelAdapter,
  FrameRing,
  LineParser,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  StreamingCommandEmitter,
  type InkDrawData,
  type StreamingCommandUpdate,
  type StreamingEmitterContext,
} from "../packages/core/src/index.js";

const guide: StreamingEmitterContext = {
  mode: "guide",
  allowLiveTyping: false,
  protectedApp: false,
  secureInput: false,
  hasHeldModifiers: false,
  batchSeq: 7,
  inputCaptureMonotonicMs: 5000,
};

describe("Streaming guide previews", () => {
  it("waits for the entire target and maps it against the observed display", () => {
    const frame = new MultiDisplayComposition();
    frame.updateFromMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 2,
      width: 1080,
      height: 720,
      scale: 2,
      active_display_rect: [-1620, 100, 1620, 1080],
      displays: [],
      cursor: { x: -600, y: 350 },
    });
    const ctx: StreamingEmitterContext = {
      ...guide,
      toGlobalPoint: (x, y) => frame.toGlobalPoint(x, y, "pixels"),
    };
    const parser = new LineParser({
      coordinateSpace: "pixels",
      maxWidth: frame.pixelWidth,
      maxHeight: frame.pixelHeight,
    });
    const emitter = new StreamingCommandEmitter(parser);
    for (const chunk of ["point 8", "10 4", "3", "5"]) {
      expect(emitter.pushChunk(chunk, ctx).updates).toEqual([]);
      expect(parser.push(chunk)).toEqual([]);
    }
    const start = emitter.pushChunk(' "Sea', ctx);
    expect(start.updates).toMatchObject([
      {
        op: "begin",
        points: [[-405, 752.5]],
        batch_seq: 7,
        input_capture_monotonic_ms: 5000,
      },
      { op: "delta", append: "Sea" },
    ]);
    const id = start.updates[0]!.command_id;
    expect(emitter.pushChunk('rch"', ctx).updates).toMatchObject([
      { op: "delta", command_id: id, append: "rch" },
    ]);
    expect(emitter.pushChunk("\r\n", ctx).updates).toMatchObject([
      { op: "cancelled", command_id: id },
    ]);
    expect(emitter.hasActiveStream).toBe(false);
    expect(parser.push(' "Search"\r\n')).toMatchObject([
      { ok: true, command: { targetPoint: [810, 435], text: "Search" } },
    ]);
  });

  it("keeps only the checked guide annotation after a streamed command", async () => {
    const composition = new MultiDisplayComposition();
    const previews: StreamingCommandUpdate[] = [];
    const marks: InkDrawData[] = [];
    const planner = new PlannerLoop({
      composition,
      fence: new DisplayFrameFence(composition),
      frameRing: new FrameRing(),
      safetyGate: new SafetyGate(),
      model: new FakeModelAdapter({
        chunkSize: 4,
        scriptedLines: ['point 810 435 "Search"', 'done "Shown"'],
      }),
      sink: {
        sendCommands(data) {
          expect(data.cmds).toEqual([]);
          previews.push(...(data.stream_updates ?? []));
        },
        sendInkDraw(mark) {
          marks.push(mark);
        },
        sendInkClear() {},
        sendLabelUpdated() {},
        sendConfirmRequest() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendSay() {},
      },
    });
    const result = await planner.runTurn({
      mode: "guide",
      coordinateSpace: "pixels",
      userText: "Show the search field.",
    });
    expect(result.ok).toBe(true);
    expect(previews[0]).toMatchObject({ op: "begin", points: [[810, 435]] });
    expect(previews.at(-1)).toMatchObject({
      op: "cancelled",
      command_id: previews[0]!.command_id,
    });
    expect(previews.some((update) => update.op === "ready")).toBe(false);
    expect(marks).toMatchObject([
      { shape: "label", rect: [810, 435, 1, 1], text: "Search" },
    ]);
  });

  it("validates step and arrow geometry before emitting a preview", () => {
    const ctx: StreamingEmitterContext = {
      ...guide,
      toGlobalPoint: (x, y) => ({ x: x * 2, y: y / 2 }),
    };
    const emitter = new StreamingCommandEmitter(new LineParser());
    expect(emitter.pushChunk("step 2 100 22.", ctx).updates).toEqual([]);
    expect(emitter.pushChunk('5 "Go', ctx).updates).toMatchObject([
      { op: "begin", points: [[200, 11.25]], append: "2. " },
      { op: "delta", append: "Go" },
    ]);
    expect(emitter.pushChunk('"\narrow 1 2 3 4', ctx).updates).toMatchObject([
      { op: "cancelled" },
    ]);
    expect(emitter.pushChunk('0 "Here', ctx).updates).toMatchObject([
      {
        op: "begin",
        points: [
          [2, 1],
          [6, 20],
        ],
      },
      { op: "delta", append: "Here" },
    ]);
    expect(emitter.flush(ctx).updates).toMatchObject([{ op: "cancelled" }]);
    expect(emitter.cancelActive(ctx)).toEqual([]);
  });

  it("leaves complete lines and element references for normal checked dispatch", () => {
    const emitter = new StreamingCommandEmitter(new LineParser());
    for (const chunk of [
      'point 1 2 "Here"\nlabel 3 4 "Next"\n',
      'label #2 "Search',
      '"\npoint 123 1001 "Offscreen',
      '"\ncircle 12 25 -1 "Invalid',
      '"\ntype "ordinary text',
    ]) {
      expect(emitter.pushChunk(chunk, guide).updates).toEqual([]);
    }
  });

  it("sends complete Unicode characters when the model splits a label", () => {
    const emitter = new StreamingCommandEmitter();
    const start = emitter.pushChunk('circle 100 200 12 "Pin \uD83D', guide);
    expect(start.updates).toMatchObject([
      { op: "begin", points: [[100, 200]] },
      { op: "delta", append: "Pin " },
    ]);
    expect(emitter.pushChunk('\uDCCD"', guide).updates).toMatchObject([
      { op: "delta", append: "📍" },
    ]);
    expect(emitter.flush(guide).updates).toMatchObject([{ op: "cancelled" }]);
  });

  it("withdraws previews when screen access is restricted", () => {
    for (const restricted of [
      { ...guide, protectedApp: true },
      { ...guide, secureInput: true },
      { ...guide, mode: "dry-run" as const },
    ]) {
      const emitter = new StreamingCommandEmitter();
      const start = emitter.pushChunk('label 10 20 "Look', guide);
      expect(start.updates[0]).toMatchObject({
        op: "begin",
        command_type: "label",
        points: [[10, 20]],
      });
      expect(emitter.pushChunk(" here", restricted).updates).toMatchObject([
        { op: "cancelled", command_id: start.updates[0]!.command_id },
      ]);
      expect(emitter.pushChunk(' again"', guide).updates).toEqual([]);
      expect(
        emitter.pushChunk('\npoint 10 20 "Next', restricted).updates,
      ).toEqual([]);
    }
  });
});

describe("Streaming stroke previews", () => {
  it.each(["ink pen", "ink marker", "polyline"])(
    "appends complete point pairs once for %s",
    (tool) => {
      const emitter = new StreamingCommandEmitter();
      const ctx = {
        ...guide,
        toGlobalPoint: (x: number, y: number) => ({ x: x - 200, y: y / 2 }),
      };
      expect(emitter.pushChunk(tool + " 10 20 30 4", ctx).updates).toEqual([]);
      const first = emitter.pushChunk("0 50", ctx).updates;
      expect(first).toMatchObject([
        {
          op: "begin",
          points: [
            [-190, 10],
            [-170, 20],
          ],
        },
      ]);
      expect(emitter.pushChunk(" 60 70 8", ctx).updates).toMatchObject([
        { op: "delta", command_id: first[0]!.command_id, points: [[-150, 30]] },
      ]);
      expect(emitter.pushChunk("0\n", ctx).updates).toMatchObject([
        { op: "cancelled", command_id: first[0]!.command_id },
      ]);
    },
  );
  it("withdraws a stroke at an invalid or thumbnail coordinate", () => {
    const emitter = new StreamingCommandEmitter();
    const ctx = {
      ...guide,
      toGlobalPoint: (x: number, y: number) => ({ x, y: y < 700 ? y : NaN }),
    };
    const first = emitter.pushChunk("ink pen3 10 10 30 60 ", ctx).updates;
    expect(emitter.pushChunk("50 800 ", ctx).updates).toMatchObject([
      { op: "cancelled", command_id: first[0]!.command_id },
    ]);
    expect(emitter.pushChunk("20 50 ", ctx).updates).toEqual([]);
  });
});
