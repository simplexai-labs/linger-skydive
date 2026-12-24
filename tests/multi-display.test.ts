import { expect, it, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  LiveSkydiveHost,
  MultiDisplayComposition,
  SkydiveControlClient,
  buildFencedPlannerPrompt,
  formatAxElementLine,
  thumbnailAt,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

it.each(["right", "bottom"] as const)(
  "intercepts clicks inside the %s secondary display thumbnail as official peek (computer.inspect.request) over UDS",
  async (side) => {
    const right = side === "right";
    const clickLine = right ? "click 1520 168" : "click 800 950";
    const engine = new LiveSkydiveHost({
      settings: {
        mode: "drive",
        provider: "fake",
        singleDisplay: true,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          return input.purpose === "answer_only"
            ? ['{"task_completed":true,"should_continue":false,"next_action_plan":""}']
            : [clickLine, 'done "Switched display"'];
        },
      }),
    });
    engine.setProactiveWatchEnabled(false);
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["vision", "ink", "settings"],
    });
    const messages: HostToCompanionMessage[] = [];
    client.on("message", (msg) => {
      messages.push(msg);
      if (msg.type === "computer.commands") {
        client.sendJson("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
        });
      } else if (
        msg.type === "computer.inspect.request" &&
        msg.data.peek_display_id === 2
      ) {
        client.sendJson("media.frame.meta", {
          seq: 2,
          frame_gen: 2,
          display_id: 2,
          width: 1600,
          height: 1000,
          scale: 2,
          active_display_rect: [-800, -100, 800, 450],
          displays: [
            {
              display_id: 1,
              scale: 1,
              rect: [0, 0, 1440, 900],
              is_active: false,
            },
            {
              display_id: 2,
              scale: 2,
              rect: [-800, -100, 800, 450],
              is_active: true,
            },
          ],
          cursor: { x: 200, y: 400 },
          tile_budget_tier: "standard",
          capture_monotonic_ms: 200,
          request_id: msg.data.request_id,
        });
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          2,
          new Uint8Array([0xff, 0xd8, 2]),
        );
      }
    });

    try {
      await client.connect(true);
      await vi.waitFor(() =>
        expect(
          messages.some(
            (msg) =>
              msg.type === "session.created" &&
              msg.data.single_display === true,
          ),
        ).toBe(true),
      );
      expect(engine.updateSetting("singleDisplay", "false").ok).toBe(true);
      await vi.waitFor(() =>
        expect(
          messages.some(
            (msg) =>
              msg.type === "settings.response" &&
              msg.data.single_display === false,
          ),
        ).toBe(true),
      );

      client.sendJson("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1600,
        height: 1000,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [
          {
            display_id: 1,
            scale: 1,
            rect: [0, 0, 1440, 900],
            is_active: true,
          },
          {
            display_id: 2,
            scale: 2,
            rect: [-800, -100, 800, 450],
            is_active: false,
          },
        ],
        tiles: right
          ? [
              { display_id: 1, pixel_rect: [0, 0, 1440, 1000] },
              { display_id: 2, pixel_rect: [1470, 140, 100, 56] },
            ]
          : [
              { display_id: 1, pixel_rect: [0, 0, 1600, 900] },
              { display_id: 2, pixel_rect: [740, 910, 120, 80] },
            ],
        cursor: { x: 200, y: 400 },
        tile_budget_tier: "standard",
        capture_monotonic_ms: 100,
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        1,
        new Uint8Array([0xff, 0xd8, 1]),
      );

      await vi.waitFor(() =>
        expect(engine.frameRing.latestComplete()?.seq).toBe(1),
      );
      const result = await engine.runTurn("Click secondary display");
      expect(result.ok, result.error).toBe(true);

      expect(messages.some((msg) => msg.type === "computer.commands")).toBe(
        false,
      );
      const inspectReq = messages.find(
        (msg) => msg.type === "computer.inspect.request",
      );
      expect(inspectReq?.type).toBe("computer.inspect.request");
      if (inspectReq?.type === "computer.inspect.request") {
        expect(inspectReq.data).toMatchObject({
          tier: "standard",
          peek_display_id: 2,
          source_frame_gen: 1,
        });
      }
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  },
);

const rightStrip: MediaFrameMetaData = {
  seq: 1,
  frame_gen: 1,
  display_id: 2,
  width: 1120,
  height: 900,
  scale: 2,
  active_display_rect: [-800, -100, 800, 450],
  displays: [
    { display_id: 2, rect: [-800, -100, 800, 450], scale: 2, is_active: true },
    { display_id: 3, rect: [0, 0, 1440, 900], scale: 1 },
  ],
  tiles: [
    { display_id: 2, pixel_rect: [0, 0, 1008, 900] },
    { display_id: 3, pixel_rect: [1014, 140, 100, 56] },
  ],
  cursor: { x: -400, y: 125 },
  capture_pid: 42,
  visual_labels: [
    {
      text: "Next",
      bounds: [-410, 115, 20, 20],
      ax_actionable: true,
      ax_target: {
        pid: 42,
        role: "AXButton",
        name: "Next",
        bounds: [-410, 115, 20, 20],
        actions: ["AXPress"],
        enabled: true,
        is_default: false,
        is_cancel: false,
        in_dialog: false,
        shortcut: "",
      },
    },
    { text: "Other", bounds: [20, 115, 20, 20], ax_actionable: true },
  ],
};

it.each(["pixels", "norm1000"] as const)(
  "keeps cursor, labels and commands on the large view in %s",
  (coordinateSpace) => {
    const frameMeta = rightStrip;
    const composition = new MultiDisplayComposition();
    composition.updateFromMeta(frameMeta);
    const [x, y] = coordinateSpace === "pixels" ? [504, 450] : [450, 500];
    expect(composition.fromGlobalPoint(-400, 125, coordinateSpace)).toEqual([
      x,
      y,
    ]);
    expect(composition.toGlobalPoint(x, y, coordinateSpace)).toEqual({
      x: -400,
      y: 125,
      displayId: 2,
    });
    expect(composition.toGlobalRect(0, 0, x, y, coordinateSpace)).toMatchObject(
      { width: 400, height: 225 },
    );
    expect(thumbnailAt(frameMeta, x, y, coordinateSpace)).toBeUndefined();
    const edge = composition.fromGlobalPoint(-0.01, 349.99, coordinateSpace);
    expect(thumbnailAt(frameMeta, ...edge, coordinateSpace)).toBeUndefined();
    const point: [number, number] =
      coordinateSpace === "pixels" ? [1064, 168] : [950, 187];
    expect(thumbnailAt(frameMeta, point[0], point[1], coordinateSpace)).toBe(3);
    expect(thumbnailAt(frameMeta, point[0], 56, coordinateSpace)).toBe(0);
    const options = {
      frameMeta,
      coordinateSpace,
      mode: "drive",
      axElements: undefined,
    } as const;
    expect(
      formatAxElementLine(
        {
          n: 1,
          name: "Next",
          role: "AXButton",
          actions: ["AXPress"],
          bounds: [-410, 115, 20, 20],
        },
        frameMeta,
        coordinateSpace,
      ),
    ).toContain(`@${x},${y}`);
    const prompt = buildFencedPlannerPrompt({
      ...options,
      turnId: "test",
      userText: "click Next",
    }).user;
    expect(prompt).toContain(`Cursor at: ${x} ${y}`);
    expect(prompt).toContain(
      `Right thumbnails may be stale or gray: 3 at ${point.join(" ")}`,
    );
    const single = { ...frameMeta, tiles: undefined };
    composition.updateFromMeta(single);
    expect(composition.fromGlobalPoint(-400, 125, coordinateSpace)).toEqual(
      coordinateSpace === "pixels" ? [560, 450] : [500, 500],
    );
    expect(
      thumbnailAt(single, point[0], point[1], coordinateSpace),
    ).toBeUndefined();
  },
);

it("only offers centers that resolve back to the listed display", () => {
  const frameMeta: MediaFrameMetaData = {
    ...rightStrip,
    width: 4096,
    tiles: [
      { display_id: 2, pixel_rect: [0, 0, 3984, 900] },
      { display_id: 3, pixel_rect: [4040, 55, 1, 1] },
    ],
  };
  const prompt = (coordinateSpace: "pixels" | "norm1000") =>
    buildFencedPlannerPrompt({
      turnId: "small-slot",
      userText: "Find another display",
      mode: "drive",
      frameMeta,
      coordinateSpace,
    }).user;
  expect(prompt("pixels")).toContain("3 at 4040 55");
  expect(prompt("norm1000")).not.toContain("3 at ");
});
