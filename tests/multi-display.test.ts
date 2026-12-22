import { expect, it, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  InstantCommandMatcher,
  MultiDisplayComposition,
  buildFencedPlannerPrompt,
  formatAxElementLine,
  resolveTier0Command,
  thumbnailAt,
  SkydiveControlClient,
  SkydiveEngine,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

it.each(["right", "bottom"])(
  "switches through the %s strip and draws on the other display through the control socket",
  async (side) => {
    const right = side === "right";
    const observed: number[] = [];
    const engine = new SkydiveEngine({
      settings: {
        mode: "guide",
        provider: "fake",
        coordinateSpace: "norm1000",
        singleDisplay: true,
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        chunkSize: 4,
        scriptedLines(input) {
          observed.push(input.frameMeta!.display_id);
          return input.turnNumber === 1
            ? [right ? "move 950 168" : "move 500 950", "click 500 950"]
            : [
                right
                  ? "ink pen3 90 100 270 300 450 500 #287AFF"
                  : "ink pen3 100 90 300 270 500 450 #287AFF",
                "ink selection 80 70 520 70 520 470 80 470",
                "ink selection copy",
                right
                  ? "ink selection paste 675 500"
                  : "ink selection paste 750 450",
                "ink selection off",
                "ink bg on #FFFFFF",
                "ink bg off",
                "done",
              ];
        },
      }),
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["safety_guardian_v1", "ink"],
    });
    const messages: HostToCompanionMessage[] = [];
    function publish(id: number, request?: string) {
      const rect: MediaFrameMetaData["active_display_rect"] =
        id === 1 ? [0, 0, 1440, 900] : [-800, -100, 800, 450];
      client.sendJson("media.frame.meta", {
        seq: id,
        frame_gen: id,
        display_id: id,
        request_id: request,
        width: 1600,
        height: 1000,
        scale: 2,
        active_display_rect: rect,
        displays: [
          {
            display_id: 1,
            scale: 1,
            rect: [0, 0, 1440, 900],
            is_active: id === 1,
          },
          {
            display_id: 2,
            scale: 2,
            rect: [-800, -100, 800, 450],
            is_active: id === 2,
          },
        ],
        tiles: right
          ? [
              { display_id: id, pixel_rect: [0, 0, 1440, 1000] },
              { display_id: 3 - id, pixel_rect: [1470, 140, 100, 56] },
            ]
          : [
              { display_id: id, pixel_rect: [0, 0, 1600, 900] },
              { display_id: 3 - id, pixel_rect: [740, 910, 120, 80] },
            ],
        cursor: { x: 200, y: 400 },
        tile_budget_tier: "standard",
        capture_monotonic_ms: 100 * id,
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        id,
        new Uint8Array([0xff, 0xd8, id]),
      );
    }
    client.on("message", (msg) => {
      messages.push(msg);
      if (
        msg.type === "computer.inspect.request" &&
        msg.data.peek_display_id === 2
      )
        publish(2, msg.data.request_id);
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
      publish(1);
      await vi.waitFor(() =>
        expect(engine.frameRing.latestComplete()?.seq).toBe(1),
      );
      const result = await engine.runTurn("Annotate the secondary display", {
        requiresVision: true,
        maxTurns: 2,
      });
      expect(result.ok, result.error).toBe(true);
      await vi.waitFor(() =>
        expect(
          messages.find((msg) => msg.type === "ink.draw")?.data,
        ).toMatchObject({
          shape: "ink",
          tool: "pen3",
          color: "#287AFF",
          points: [
            [-720, -55],
            [-560, 35],
            [-400, 125],
          ],
          clip: [-800, -100, 800, 450],
        }),
      );
      await vi.waitFor(() =>
        expect(messages.filter((msg) => msg.type === "ink.draw")).toHaveLength(
          7,
        ),
      );
      const draws = messages.filter((msg) => msg.type === "ink.draw");
      expect(draws.slice(1).map((msg) => msg.data.gesture)).toEqual([
        undefined,
        "copy",
        "paste",
        "off",
        "on",
        "off",
      ]);
      expect(draws[3]?.data.points).toEqual([[-200, 125]]);
      expect(draws[5]?.data.color).toBe("#FFFFFF");
      expect(observed).toEqual([1, 2]);
      expect(
        messages.filter((msg) => msg.type === "computer.inspect.request"),
      ).toHaveLength(1);
      for (const msg of messages)
        if (msg.type === "computer.commands")
          expect(msg.data.cmds).toHaveLength(0);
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
    expect(
      new InstantCommandMatcher().match("click", { frameMeta, coordinateSpace })
        ?.lines[0],
    ).toBe(`click ${x} ${y} left`);
    const options = {
      frameMeta,
      coordinateSpace,
      mode: "drive",
      axElements: undefined,
    } as const;
    expect(
      resolveTier0Command({ ...options, userText: "click Next" })?.lines[0],
    ).toBe(`click ${x} ${y} left`);
    expect(
      resolveTier0Command({ ...options, userText: "click Other" }),
    ).toBeUndefined();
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
