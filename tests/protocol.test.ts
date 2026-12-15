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
