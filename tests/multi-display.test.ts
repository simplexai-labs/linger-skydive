import { expect, it, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  LiveSkydiveHost,
  MultiDisplayComposition,
  SkydiveControlClient,
  buildFencedPlannerPrompt,
  formatAxElementLine,
  resolutionNote,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

it("executes switch_display over UDS as an active-display 1:1 peek and projects clicks accurately onto negative-origin Retina secondary displays", async () => {
  let step = 0;
  const engine = new LiveSkydiveHost({
    settings: {
      mode: "drive",
      provider: "fake",
      coordinateSpace: "norm1000",
    },
    modelAdapter: new FakeModelAdapter({
      scriptedLines(input) {
        if (input.purpose === "answer_only") {
          return ['{"goal_met":true,"keep_running":false,"next_plan":""}'];
        }
        step += 1;
        return step === 1
          ? ["switch_display 2"]
          : ["click 500 500", 'done "Clicked secondary display center"'];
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
        height: 900,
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
            msg.type === "session.created" && msg.data.single_display === true,
        ),
      ).toBe(true),
    );

    client.sendJson("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1440,
      height: 900,
      scale: 1,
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
      other_display_windows: [
        { display_id: 2, app: "Calculator", title: "Calculator" },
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
    const result = await engine.runTurn(
      "Click center of Calculator on Display 2",
    );
    expect(result.ok, result.error).toBe(true);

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

    const cmdMsg = messages.find((msg) => msg.type === "computer.commands");
    expect(cmdMsg?.type).toBe("computer.commands");
    if (cmdMsg?.type === "computer.commands") {
      expect(cmdMsg.data.cmds[0]?.target).toEqual({
        x: -400,
        y: 125,
        display: 2,
        space: "points",
      });
    }
  } finally {
    await client.close();
    await engine.stop("shutdown");
  }
});

const negativeRetinaActive: MediaFrameMetaData = {
  seq: 1,
  frame_gen: 1,
  display_id: 2,
  width: 1120,
  height: 900,
  scale: 2,
  active_display_rect: [-800, -100, 800, 450],
  displays: [
    { display_id: 2, rect: [-800, -100, 800, 450], scale: 2, is_active: true },
    { display_id: 3, rect: [0, 0, 1440, 900], scale: 1, is_active: false },
  ],
  other_display_windows: [{ display_id: 3, app: "Notes", title: "Scratchpad" }],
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
  "maps 1:1 active-display coordinates across negative origins and mixed 2x/1x scales in %s",
  (coordinateSpace) => {
    const frameMeta = negativeRetinaActive;
    const composition = new MultiDisplayComposition();
    composition.updateFromMeta(frameMeta);
    const [x, y] = coordinateSpace === "pixels" ? [560, 450] : [500, 500];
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

    // Right/bottom edge of negative display (-800..-1, -100..349) never spills onto display #3 (0..1440).
    const maxEdge = coordinateSpace === "pixels" ? [1120, 900] : [1000, 1000];
    const edgePt = composition.toGlobalPoint(
      maxEdge[0]!,
      maxEdge[1]!,
      coordinateSpace,
    );
    expect(edgePt.x).toBeLessThanOrEqual(-1);
    expect(edgePt.y).toBeLessThanOrEqual(349);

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
      frameMeta,
      coordinateSpace,
      mode: "drive",
      axElements: undefined,
      turnId: "test",
      userText: "click Next",
    }).user;
    expect(prompt).toContain(`Cursor at: ${x} ${y}`);

    const note = resolutionNote(
      {
        seq: frameMeta.seq,
        width: frameMeta.width,
        height: frameMeta.height,
        activeDisplayId: frameMeta.display_id,
        displays: frameMeta.displays,
        otherDisplayWindows: frameMeta.other_display_windows,
      },
      coordinateSpace,
    );
    expect(note).toContain('Display #3 shows Notes ("Scratchpad")');
    expect(note).toContain("switch_display");
  },
);
