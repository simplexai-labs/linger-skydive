import { once } from "node:events";
import { describe, expect, it } from "vitest";
import {
  BINARY_KIND_JPEG,
  InstantCommandMatcher,
  SkydiveControlClient,
  SkydiveEngine,
  type ComputerCommandsData,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

function frame(seq: number, x: number, y: number): MediaFrameMetaData {
  return {
    seq,
    display_id: 1,
    frame_gen: 1,
    width: 800,
    height: 400,
    scale: 2,
    active_display_rect: [0, 0, 1600, 800],
    displays: [],
    cursor: { x, y },
    capture_monotonic_ms: seq * 100,
    capture_pid: 42,
    capture_bundle_id: "com.example.editor",
    frontmost_bundle_id: "com.example.editor",
  };
}

describe("Instant commands on submission", () => {
  it("uses the submitted cursor, rejects an off-screen click and preserves keyboard shortcuts", async () => {
    const engine = new SkydiveEngine({
      awaitCommandResults: true,
      settings: { mode: "drive", provider: "fake", coordinateSpace: "pixels" },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    const commands: ComputerCommandsData[] = [];
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type !== "computer.commands") return;
      commands.push(msg.data);
      client.sendJson("computer.command.results", {
        cmd_id: msg.data.cmd_id,
        ok: true,
      });
    });
    async function capture(meta: MediaFrameMetaData) {
      const received = once(engine, "frame");
      client.sendJson("media.frame.meta", meta);
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        meta.seq,
        new Uint8Array([meta.seq]),
      );
      await received;
    }
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      expect((await engine.runTurn("press tab")).ok).toBe(true);
      expect(commands[0]?.cmds[0]?.line).toBe("press tab");

      await capture(frame(1, 20, 40));
      const click = engine.runTurn("click", {
        submittedMonotonicMs: 150,
        targetPid: 42,
      });
      await capture(frame(2, 640, 320));
      expect(await click).toMatchObject({
        ok: true,
        telemetry: { instantFastPath: true },
      });
      expect(commands[1]).toMatchObject({
        frame_seq: 2,
        input_capture_pid: 42,
        input_capture_monotonic_ms: 200,
        cmds: [{ line: "click 320 160 left", target: { x: 640, y: 320 } }],
      });

      const lost = engine.runTurn("double click", {
        submittedMonotonicMs: 250,
        targetPid: 42,
      });
      await capture(frame(3, 1600, 300));
      expect(await lost).toMatchObject({
        ok: false,
        errorCode: "instant_target_unavailable",
      });
      expect(commands).toHaveLength(2);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("takes page size and scroll position from the new frame and advances repeat distance once", () => {
    const matcher = new InstantCommandMatcher();
    const page = matcher.prepare("page down", "pixels");
    expect(page?.resolveInstantLines?.(frame(1, 80, 160))?.[0]).toBe(
      "scroll 40 80 0 340",
    );
    const absent = matcher.prepare("scroll up", "pixels");
    expect(absent?.resolveInstantLines?.(undefined)).toBeUndefined();
    const half = matcher.prepare("a little more", "norm1000");
    expect(half?.resolveInstantLines?.(frame(2, 400, 400))?.[0]).toBe(
      "scroll 250 500 0 170",
    );
    const repeated = matcher.prepare("again", "pixels");
    expect(repeated?.resolveInstantLines?.(frame(3, 900, 500))?.[0]).toBe(
      "scroll 450 250 0 170",
    );
  });

  it("keeps the last visible cursor pixel on the selected display", () => {
    const matcher = new InstantCommandMatcher();
    const click = matcher.prepare("right click", "pixels");
    expect(click?.resolveInstantLines?.(frame(1, 1599, 799))?.[0]).toBe(
      "click 799 399 right",
    );
  });
});
