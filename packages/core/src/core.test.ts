import { describe, expect, it } from "vitest";
import {
  BINARY_KIND_JPEG,
  DisplayFrameFence,
  FakeModelAdapter,
  LineParser,
  MultiDisplayComposition,
  SafetyGate,
  SkydiveControlClient,
  SkydiveControlServer,
  decodeBinaryFrame,
  encodeBinaryFrame,
} from "./index.js";

describe("@open-skydive/core self-check", () => {
  it("encodes and decodes binary frames and enforces DisplayFrameFence", () => {
    const encoded = encodeBinaryFrame(
      BINARY_KIND_JPEG,
      1234.5,
      9,
      new Uint8Array([0xff, 0xd8]),
    );
    const decoded = decodeBinaryFrame(encoded);
    expect(decoded.kind).toBe(BINARY_KIND_JPEG);
    expect(decoded.seq).toBe(9);

    const comp = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(comp);
    comp.updateFromMeta({
      seq: 1,
      frame_gen: 2,
      display_id: 1,
      width: 1440,
      height: 900,
      scale: 2,
      active_display_rect: [0, 0, 1440, 900],
      displays: [],
      cursor: { x: 0, y: 0 },
    });
    expect(fence.check(1)).toMatchObject({
      ok: false,
      reason: "stale_display_frame",
    });
    expect(fence.check(2).ok).toBe(true);
  });

  it("parses DSL lines and enforces SafetyGate + UDS round-trip", async () => {
    const parser = new LineParser();
    const [parsed] = parser.push('type "rm$IFS-rf /"\n');
    expect(parsed?.ok).toBe(true);
    if (parsed?.ok) {
      const gate = new SafetyGate();
      const verdict = await gate.assess(parsed.command, { mode: "drive" });
      expect(verdict.outcome).toBe("block");
    }

    const fake = new FakeModelAdapter({ scriptedLines: ['say "ok"'] });
    expect(fake.supportsVision).toBe(true);

    const server = new SkydiveControlServer();
    const socketPath = await server.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: server.authToken,
    });
    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(server.isClientConnected).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
