import { describe, expect, it } from "vitest";
import {
  BINARY_HEADER_BYTES,
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  BINARY_KIND_TTS_PCM16,
  MAX_JPEG_BYTES,
  PROTECTED_MAC_BUNDLE_IDS,
  ProtocolValidationError,
  decodeBinaryFrame,
  encodeBinaryFrame,
  isProtectedBundleId,
  parseEnvelopeJson,
  validateCompanionMessage,
  validateHostMessage,
} from "../packages/core/src/protocol/index.js";

describe("protocol binary & envelope codecs", () => {
  it("keeps confirm pauses separate from clicks, streams and Guardian approvals", () => {
    const pause = {
      verb: "confirm",
      line: "confirm 10000 100,200 : click",
      args: [10000, 100, 200, "click"],
      target: { x: -120, y: 250, space: "points" },
    };
    const cancel = {
      verb: "confirm",
      line: "confirm cancel",
      args: ["cancel"],
    };
    const envelope = { type: "computer.commands", id: "pause", seq: 1, ts: 1 };
    const data = { cmd_id: "c", mode: "drive", frame_seq: 1, frame_gen: 2 };
    function validate(extra: object) {
      return validateHostMessage({ ...envelope, data: { ...data, ...extra } });
    }
    for (const item of [pause, cancel]) {
      expect(validate({ cmds: [item] }).type).toBe("computer.commands");
      expect(validate({ cmds: [item], stream_updates: [] }).type).toBe(
        "computer.commands",
      );
    }
    for (const extra of [
      { cmds: [{ ...pause, args: [10001, 100, 200, "click"] }] },
      { cmds: [{ ...pause, args: [100, -1, 200, "click"] }] },
      { cmds: [{ ...pause, args: [100, 100, 32769, "click"] }] },
      { cmds: [{ ...pause, args: [100, 100, 200, "click\npress"] }] },
      { cmds: [{ ...pause, target: undefined }] },
      { cmds: [{ ...cancel, target: pause.target }] },
      { cmds: [pause], check_id: "approval" },
      { cmds: [{ ...pause, verb: "CONFIRM" }], check_id: "approval" },
      { cmds: [pause, { verb: "click", args: [100, 200] }] },
      { cmds: [], stream_updates: [{ op: "ready", command: pause }] },
    ]) {
      expect(() => validate(extra)).toThrow(ProtocolValidationError);
    }
    expect(() =>
      validateHostMessage({
        ...envelope,
        type: "confirm.request",
        data: {
          ...data,
          command: pause,
          check_id: "approval",
          confirm_id: "approval",
          countdown_s: 30,
          summary: "Delete",
        },
      }),
    ).toThrow(ProtocolValidationError);
  });

  it("encodes and decodes 13-byte >BdI binary frames for all kinds", () => {
    const ts = 1765814400.125;
    for (const kind of [
      BINARY_KIND_JPEG,
      BINARY_KIND_MIC_PCM16,
      BINARY_KIND_TTS_PCM16,
    ] as const) {
      const payload = new Uint8Array([1, 2, 3, 4, 5]);
      const encoded = encodeBinaryFrame(kind, ts, 42, payload);
      expect(encoded.byteLength).toBe(BINARY_HEADER_BYTES + payload.byteLength);

      const view = Buffer.from(encoded);
      expect(view.readUInt8(0)).toBe(kind);
      expect(view.readDoubleBE(1)).toBeCloseTo(ts, 6);
      expect(view.readUInt32BE(9)).toBe(42);

      const decoded = decodeBinaryFrame(encoded);
      expect(decoded.kind).toBe(kind);
      expect(decoded.ts).toBeCloseTo(ts, 6);
      expect(decoded.seq).toBe(42);
      expect(Array.from(decoded.payload)).toEqual([1, 2, 3, 4, 5]);
    }
  });

  it("rejects truncated, invalid-kind, and oversized JPEG binary frames", () => {
    expect(() => decodeBinaryFrame(new Uint8Array(12))).toThrow(
      ProtocolValidationError,
    );

    const badKind = Buffer.alloc(14);
    badKind.writeUInt8(99, 0);
    badKind.writeDoubleBE(1, 1);
    badKind.writeUInt32BE(1, 9);
    expect(() => decodeBinaryFrame(badKind)).toThrow(ProtocolValidationError);

    const oversized = new Uint8Array(MAX_JPEG_BYTES + 1);
    expect(() => encodeBinaryFrame(BINARY_KIND_JPEG, 1, 1, oversized)).toThrow(
      ProtocolValidationError,
    );
  });

  it("validates companion messages and strips AXSecureTextField fail-closed", () => {
    const raw = {
      type: "ax.elements",
      id: "msg-1",
      seq: 2,
      ts: 123456,
      data: {
        table_id: "t-1",
        frame_seq: 10,
        target_bundle_id: "com.example.app",
        target_pid: 99,
        truncated: false,
        elements: [
          {
            n: 1,
            role: "AXButton",
            name: "Save",
            bounds: [10, 20, 80, 30],
            actions: ["AXPress"],
          },
          {
            n: 2,
            role: "AXSecureTextField",
            name: "Password",
            value: "top-secret",
            bounds: [10, 60, 180, 30],
            actions: [],
          },
        ],
      },
    };

    const validated = validateCompanionMessage(raw);
    expect(validated.type).toBe("ax.elements");
    if (validated.type === "ax.elements") {
      expect(validated.data.elements).toHaveLength(1);
      expect(validated.data.elements[0]?.role).toBe("AXButton");
    }
  });

  it("validates host messages and rejects extra envelope keys or unknown types", () => {
    const valid = validateHostMessage({
      type: "session.created",
      id: "srv-1",
      seq: 1,
      ts: 1000,
      data: {
        session_id: "s-1",
        mode: "dry-run",
        capabilities: ["vision"],
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
      },
    });
    expect(valid.type).toBe("session.created");

    expect(() =>
      parseEnvelopeJson(
        JSON.stringify({
          type: "say",
          id: "1",
          seq: 1,
          ts: 1,
          extra: true,
          data: { text: "hi", speak: false },
        }),
      ),
    ).toThrow(ProtocolValidationError);

    expect(() =>
      validateHostMessage({
        type: "unknown.event",
        id: "1",
        seq: 1,
        ts: 1,
        data: {},
      }),
    ).toThrow(ProtocolValidationError);
  });

  it("matches protected macOS bundle IDs case-insensitively", () => {
    expect(isProtectedBundleId("com.apple.keychainaccess")).toBe(true);
    expect(isProtectedBundleId("COM.APPLE.SystemPreferences")).toBe(true);
    expect(isProtectedBundleId("com.apple.SecurityAgent")).toBe(true);
    expect(isProtectedBundleId("com.apple.UserNotificationCenter")).toBe(true);
    expect(isProtectedBundleId("com.apple.TextEdit")).toBe(false);
    expect(isProtectedBundleId(undefined)).toBe(false);
  });
});

describe("Display navigation and annotation payloads", () => {
  const envelope = { id: "test", ts: 1, seq: 1 };
  const active = { display_id: 2, pixel_rect: [0, 0, 1000, 500] };
  const other = { display_id: 3, pixel_rect: [360, 510, 180, 80] };
  const frame = (tiles: unknown[]) =>
    validateCompanionMessage({
      ...envelope,
      type: "media.frame.meta",
      data: {
        seq: 2,
        frame_gen: 1,
        display_id: 2,
        width: 1000,
        height: 600,
        scale: 1,
        active_display_rect: [0, 0, 1000, 500],
        cursor: { x: 20, y: 40 },
        displays: [{ display_id: 2 }, { display_id: 3 }, { display_id: 4 }],
        tiles,
      },
    });
  it("rejects a thumbnail that overlaps the primary image, escapes the frame or repeats an id", () => {
    expect(frame([active, other]).type).toBe("media.frame.meta");
    expect(
      frame([active, { ...other, pixel_rect: [360.5, 510, 180, 80] }]).type,
    ).toBe("media.frame.meta");
    for (const bad of [
      [active, { ...other, pixel_rect: [360, 490, 180, 80] }],
      [active, { ...other, pixel_rect: [960, 510, 180, 80] }],
      [active, other, { ...other, display_id: 4 }],
      [active, { ...other, display_id: 2 }],
      [active, { ...other, display_id: 99 }],
      [other, active],
    ]) {
      expect(() => frame(bad)).toThrow(ProtocolValidationError);
    }
  });

  it("accepts ordered right-strip targets and rejects overlap or an ambiguous working view", () => {
    const main = { display_id: 2, pixel_rect: [0, 0, 888, 600] };
    const first = { display_id: 3, pixel_rect: [894, 12, 100, 80] };
    const last = { display_id: 4, pixel_rect: [900, 232, 88, 96] };
    expect(frame([main, first, last]).type).toBe("media.frame.meta");
    for (const bad of [
      [main, { ...first, pixel_rect: [887, 12, 100, 80] }],
      [main, first, { ...last, pixel_rect: [894, 91, 100, 80] }],
      [main, last, first],
      [{ ...main, pixel_rect: [0, 0, 888, 588] }, first],
      [{ ...main, pixel_rect: [0, 0, Number.NaN, 600] }, first],
    ]) {
      expect(() => frame(bad)).toThrow(ProtocolValidationError);
    }
  });

  it("binds a peek to one source generation and a standard-tier frame", () => {
    const peek = (extra: Record<string, unknown>) =>
      validateHostMessage({
        ...envelope,
        type: "computer.inspect.request",
        data: {
          request_id: "peek-2",
          tier: "standard",
          peek_display_id: 3,
          source_frame_gen: 1,
          ...extra,
        },
      });
    expect(peek({}).type).toBe("computer.inspect.request");
    expect(() => peek({ source_frame_gen: undefined })).toThrow(
      ProtocolValidationError,
    );
    expect(() => peek({ tier: "inspect" })).toThrow(ProtocolValidationError);
    expect(() => peek({ ax_frame_seq: 8 })).toThrow(ProtocolValidationError);
  });

  it("requires a valid tool, bounded points and a valid annotation clip", () => {
    const ink = (extra: Record<string, unknown>) =>
      validateHostMessage({
        ...envelope,
        type: "ink.draw",
        data: {
          shape: "ink",
          tool: "pen2",
          rect: [-300, 20, 1, 1],
          points: [
            [-300, 20],
            [-250, 70],
          ],
          clip: [-640, 0, 640, 480],
          ttl_ms: 7000,
          ...extra,
        },
      });
    expect(ink({}).type).toBe("ink.draw");
    expect(() => ink({ tool: "pen9" })).toThrow(ProtocolValidationError);
    expect(() => ink({ points: [[0, 0], [120]] })).toThrow(
      ProtocolValidationError,
    );
    expect(() => ink({ points: Array(257).fill([0, 0]) })).toThrow(
      ProtocolValidationError,
    );
    expect(() => ink({ clip: [12] })).toThrow(ProtocolValidationError);
  });
});
