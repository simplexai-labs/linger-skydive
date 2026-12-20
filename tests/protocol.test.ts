import { describe, expect, it } from "vitest";
import {
  BINARY_HEADER_BYTES,
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  BINARY_KIND_ROI_JPEG,
  BINARY_KIND_TTS_PCM16,
  DEFAULT_COMPANION_CAPABILITIES,
  DEFAULT_HOST_CAPABILITIES,
  DesktopActuatorLeaseManager,
  MAX_JPEG_BYTES,
  PROTECTED_MAC_BUNDLE_IDS,
  ProtocolValidationError,
  SKYDIVE_COMPANION_BUNDLE_ID,
  SKYDIVE_HOST_BUNDLE_ID,
  SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH,
  SKYDIVE_PROTOCOL_GOLDEN_FIXTURES,
  SKYDIVE_PROTOCOL_VERSION_STRING,
  SKYDIVE_TCC_OWNERSHIP_MATRIX,
  decodeBinaryFrame,
  encodeBinaryFrame,
  isProtectedBundleId,
  negotiateSkydiveCapabilities,
  parseEnvelopeJson,
  validateCompanionMessage,
  validateHostMessage,
  validateTccInfoPlistCoverage,
  validateTccOwnershipContract,
} from "../packages/core/src/protocol/index.js";

describe("protocol binary & envelope codecs", () => {
  it("encodes and decodes 13-byte >BdI binary frames for all kinds", () => {
    const ts = 1765814400.125;
    for (const kind of [
      BINARY_KIND_JPEG,
      BINARY_KIND_MIC_PCM16,
      BINARY_KIND_TTS_PCM16,
      BINARY_KIND_ROI_JPEG,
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

  it("validates host messages, tolerates unknown future envelope fields, and rejects malformed v1.1 fields or unknown types", () => {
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

    const tolerated = parseEnvelopeJson(
      JSON.stringify({
        type: "say",
        id: "1",
        seq: 1,
        ts: 1,
        v: "1.2",
        correlation_id: "turn-9",
        future_trace_flag: true,
        data: { text: "hi", speak: false, future_voice_hint: "calm" },
      }),
    );
    expect(tolerated.v).toBe("1.2");
    expect(tolerated.correlation_id).toBe("turn-9");
    expect("future_trace_flag" in tolerated).toBe(false);

    expect(() =>
      parseEnvelopeJson(
        JSON.stringify({
          type: "say",
          id: "1",
          seq: 1,
          ts: 1,
          v: 123,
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

  it("round-trips Protocol v1.0/v1.1 golden fixtures and preserves future safety NACK reasons [D3-01]", () => {
    expect(SKYDIVE_PROTOCOL_VERSION_STRING).toBe("1.1");

    const legacySession = validateHostMessage(
      parseEnvelopeJson(
        SKYDIVE_PROTOCOL_GOLDEN_FIXTURES.v10LegacySessionCreatedJson,
      ),
    );
    expect(legacySession.type).toBe("session.created");

    const extResults = validateCompanionMessage(
      parseEnvelopeJson(
        SKYDIVE_PROTOCOL_GOLDEN_FIXTURES.v11ExtendedCommandResultsWithUnknownFieldsJson,
      ),
    );
    expect(extResults.type).toBe("computer.command.results");
    expect(extResults.v).toBe("1.1");
    expect(extResults.correlation_id).toBe("cmd-42");
    if (extResults.type === "computer.command.results") {
      expect(extResults.data.lease_epoch).toBe(3);
      expect(extResults.data.post_state?.settled_frame_seq).toBe(19);
    }

    const futureNack = validateCompanionMessage(
      parseEnvelopeJson(
        SKYDIVE_PROTOCOL_GOLDEN_FIXTURES.v11CorrelatedNackWithFutureReasonJson,
      ),
    );
    expect(futureNack.type).toBe("computer.input.nack");
    if (futureNack.type === "computer.input.nack") {
      expect(futureNack.data.reason).toBe("unknown_future_reason");
      expect(futureNack.data.raw_reason).toBe("future_v12_guard_reason");
      expect(futureNack.data.cmd_id).toBe("cmd-43");
      expect(futureNack.data.lease_epoch).toBe(3);
    }

    const roiSpec = SKYDIVE_PROTOCOL_GOLDEN_FIXTURES.roiJpegBinaryFrameSpec;
    const roiBytes = encodeBinaryFrame(
      roiSpec.kind,
      roiSpec.ts,
      roiSpec.seq,
      new Uint8Array(roiSpec.payloadBytes),
    );
    const decodedRoi = decodeBinaryFrame(roiBytes);
    expect(decodedRoi.kind).toBe(BINARY_KIND_ROI_JPEG);
    expect(decodedRoi.seq).toBe(0x00010203);
    expect(Array.from(decodedRoi.payload)).toEqual([0xff, 0xd8, 0xff, 0xd9]);
  });

  it("negotiates host/companion capabilities deterministically and locks single companion bundle path [D3-01, D4-05]", () => {
    expect(SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH).toBe(
      "Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive",
    );
    expect(SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH).not.toContain(
      "Contents/Helpers",
    );

    const v11 = negotiateSkydiveCapabilities(
      DEFAULT_HOST_CAPABILITIES,
      DEFAULT_COMPANION_CAPABILITIES,
    );
    expect(v11.protocolV11).toBe(true);
    expect(v11.supportsRoiJpeg).toBe(true);
    expect(v11.supportsNative1xRoi).toBe(true);
    expect(v11.supportsAtomicSettler).toBe(true);
    expect(v11.supportsCorrelatedNack).toBe(true);
    expect(v11.supportsFdToken).toBe(true);
    expect(v11.supportsActuatorLeaseEpoch).toBe(true);
    // Deferred Phase 2 capabilities are NOT advertised before their implementation commits land.
    expect(v11.supportsPlaybackGeneration).toBe(false);

    // Explicit capability tokens negotiate cleanly once enabled.
    const futureEnabled = negotiateSkydiveCapabilities(
      [
        ...DEFAULT_HOST_CAPABILITIES,
        "settler.atomic_frame_seq",
        "nack.correlated",
        "lease.actuator_epoch",
        "audio.playback_gen",
      ],
      [
        ...DEFAULT_COMPANION_CAPABILITIES,
        "settler.atomic_frame_seq",
        "nack.correlated",
        "lease.actuator_epoch",
        "audio.playback_gen",
      ],
    );
    expect(futureEnabled.supportsAtomicSettler).toBe(true);
    expect(futureEnabled.supportsCorrelatedNack).toBe(true);
    expect(futureEnabled.supportsActuatorLeaseEpoch).toBe(true);
    expect(futureEnabled.supportsPlaybackGeneration).toBe(true);

    const v10Legacy = negotiateSkydiveCapabilities(DEFAULT_HOST_CAPABILITIES, [
      "post_state",
      "mic_control",
    ]);
    expect(v10Legacy.protocolV11).toBe(false);
    expect(v10Legacy.supportsAtomicSettler).toBe(false);
    expect(v10Legacy.supportsActuatorLeaseEpoch).toBe(false);
  });

  it("rejects incompatible major protocol_version, non-safe-int lease_epoch, bare unknown_future_reason, and partial confirm bindings", () => {
    expect(() =>
      validateCompanionMessage({
        type: "auth",
        id: "a1",
        seq: 1,
        ts: 1,
        data: {
          token: "tok",
          protocol_version: 2,
          app_version: "0.1.0",
          pid: 100,
        },
      }),
    ).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_PROTOCOL_VERSION" }),
    );

    expect(() =>
      validateCompanionMessage({
        type: "auth",
        id: "a2",
        seq: 1,
        ts: 1,
        data: {
          token: "tok",
          protocol_version: 1.5,
          app_version: "0.1.0",
          pid: 100,
        },
      }),
    ).toThrow(ProtocolValidationError);

    expect(() =>
      validateHostMessage({
        type: "computer.commands",
        id: "c1",
        seq: 1,
        ts: 1,
        data: {
          cmd_id: "cmd-1",
          mode: "drive",
          frame_seq: 1,
          frame_gen: 1,
          lease_epoch: 1e100,
          cmds: [],
        },
      }),
    ).toThrow(ProtocolValidationError);

    expect(() =>
      validateCompanionMessage({
        type: "computer.input.nack",
        id: "n1",
        seq: 1,
        ts: 1,
        data: {
          reason: "unknown_future_reason",
          held_released: [],
        },
      }),
    ).toThrow(ProtocolValidationError);

    expect(() =>
      validateHostMessage({
        type: "confirm.request",
        id: "cf1",
        seq: 1,
        ts: 1,
        data: {
          confirm_id: "cfm-1",
          cmd_id: "cmd-1",
          summary: "Delete file",
          countdown_s: 30,
          action_id: "",
        },
      }),
    ).toThrow(ProtocolValidationError);

    expect(() =>
      validateCompanionMessage({
        type: "confirm.response",
        id: "cf2",
        seq: 1,
        ts: 1,
        data: {
          confirm_id: "cfm-1",
          approved: true,
          action_id: "act-1",
        },
      }),
    ).toThrow(ProtocolValidationError);
  });

  it("enforces frozen TCC ownership matrix and Info.plist usage coverage [D1-06]", () => {
    expect(
      SKYDIVE_TCC_OWNERSHIP_MATRIX.screen_recording.responsibleParentBundleId,
    ).toBe(SKYDIVE_HOST_BUNDLE_ID);
    expect(SKYDIVE_TCC_OWNERSHIP_MATRIX.apple_events.companionBundleId).toBe(
      SKYDIVE_COMPANION_BUNDLE_ID,
    );

    const incomplete = validateTccInfoPlistCoverage(
      [
        "NSMicrophoneUsageDescription",
        "NSSpeechRecognitionUsageDescription",
        "NSAppleEventsUsageDescription",
      ],
      [
        "NSScreenCaptureUsageDescription",
        "NSMicrophoneUsageDescription",
        "NSSpeechRecognitionUsageDescription",
      ],
    );
    expect(incomplete.ok).toBe(false);
    expect(incomplete.missingOuterKeys).toEqual([
      "NSScreenCaptureUsageDescription",
    ]);
    expect(incomplete.missingCompanionKeys).toEqual([
      "NSAppleEventsUsageDescription",
    ]);

    const complete = validateTccInfoPlistCoverage(
      [
        "NSScreenCaptureUsageDescription",
        "NSMicrophoneUsageDescription",
        "NSSpeechRecognitionUsageDescription",
        "NSAppleEventsUsageDescription",
      ],
      [
        "NSScreenCaptureUsageDescription",
        "NSMicrophoneUsageDescription",
        "NSSpeechRecognitionUsageDescription",
        "NSAppleEventsUsageDescription",
      ],
    );
    expect(complete.ok).toBe(true);

    const badOwnership = validateTccOwnershipContract({
      outerBundleId: SKYDIVE_HOST_BUNDLE_ID,
      companionBundleId: SKYDIVE_COMPANION_BUNDLE_ID,
      outerTeamId: "TEAM_A",
      companionTeamId: "TEAM_B",
      spawnChain: "launch_services",
      outerInfoPlist: {
        NSScreenCaptureUsageDescription: "   ",
        NSMicrophoneUsageDescription: "ok",
        NSSpeechRecognitionUsageDescription: "ok",
        NSAppleEventsUsageDescription: "ok",
      },
      companionInfoPlist: {
        NSScreenCaptureUsageDescription: "ok",
        NSMicrophoneUsageDescription: "ok",
        NSSpeechRecognitionUsageDescription: "ok",
        NSAppleEventsUsageDescription: "ok",
      },
      companionEntitlements: {
        "com.apple.security.device.audio-input": true,
      },
    });
    expect(badOwnership.ok).toBe(false);
    expect(badOwnership.violations).toContain(
      "team_id_mismatch:TEAM_A!=TEAM_B",
    );
    expect(badOwnership.violations).toContain(
      "invalid_spawn_chain:launch_services",
    );
    expect(badOwnership.violations).toContain(
      "missing_outer_plist_key:NSScreenCaptureUsageDescription",
    );
    expect(badOwnership.violations).toContain(
      "missing_companion_entitlement:com.apple.security.automation.apple-events",
    );
  });

  it("blocks re-entrant acquire inside onLeaseReleased and actively expires idle leases via timer [D2-02]", async () => {
    let reentrantAttempt: unknown;
    const leases = new DesktopActuatorLeaseManager({
      defaultTtlMs: 500,
      enableExpiryTimer: true,
      onLeaseReleased: (ev) => {
        if (ev.reason === "preempted") {
          reentrantAttempt = leases.acquire({
            owner: "computer-daemon",
            preempt: true,
          });
        }
      },
    });

    try {
      const a = leases.acquire({ owner: "embedded-cua" });
      expect(a.ok).toBe(true);
      const b = leases.acquire({ owner: "skydive", preempt: true });
      expect(b.ok).toBe(true);
      if (!b.ok) throw new Error("expected b");

      expect(reentrantAttempt).toMatchObject({
        ok: false,
        code: "REENTRANT_ACQUIRE_FORBIDDEN",
      });
      // Committed lease `skydive` was NOT clobbered by the re-entrant callback!
      expect(leases.currentSnapshot()?.owner).toBe("skydive");
      expect(leases.currentSnapshot()?.epoch).toBe(b.lease.epoch);

      // Active TTL timer expires lease even when no caller calls validateEpoch/acquire.
      let expiredReason: string | undefined;
      leases.onRelease((ev) => {
        expiredReason = ev.reason;
      });
      await new Promise((r) => setTimeout(r, 560));
      expect(expiredReason).toBe("ttl_expired");
      expect(leases.currentSnapshot()).toBeUndefined();
    } finally {
      leases.dispose();
    }
  });

  it("enforces monotonic epochs, preemption release hooks, and TTL expiry on DesktopActuatorLeaseManager [D2-02]", () => {
    let clockMs = 1_000;
    const released: {
      readonly owner: string;
      readonly epoch: number;
      readonly reason: string;
    }[] = [];
    const leases = new DesktopActuatorLeaseManager({
      defaultTtlMs: 2_000,
      now: () => clockMs,
      onLeaseReleased: (ev) => {
        released.push({
          owner: ev.lease.owner,
          epoch: ev.lease.epoch,
          reason: ev.reason,
        });
      },
    });

    const first = leases.acquire({ owner: "embedded-cua" });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected first lease");
    expect(first.lease.epoch).toBe(1);

    // Non-preemptive competing actuator is rejected cleanly.
    const blocked = leases.acquire({ owner: "skydive", preempt: false });
    expect(blocked).toEqual({
      ok: false,
      code: "LEASE_HELD_BY_OTHER",
      holder: first.lease,
    });

    // Preemptive acquire bumps monotonic epoch and synchronously releases previous holder.
    clockMs = 1_500;
    const second = leases.acquire({ owner: "skydive", preempt: true });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected preempted lease");
    expect(second.lease.epoch).toBe(2);
    expect(released).toEqual([
      { owner: "embedded-cua", epoch: 1, reason: "preempted" },
    ]);

    // Stale epoch from previous holder fails closed.
    expect(leases.validateEpoch("embedded-cua", 1)).toEqual({
      ok: false,
      code: "OWNER_MISMATCH",
      currentEpoch: 2,
      activeOwner: "skydive",
    });
    expect(leases.validateEpoch("skydive", 1)).toEqual({
      ok: false,
      code: "STALE_LEASE_EPOCH",
      currentEpoch: 2,
      activeOwner: "skydive",
    });
    expect(leases.validateEpoch("skydive", 2).ok).toBe(true);

    // Heartbeat extends expiry; advancing past TTL expires and fires ttl_expired hook.
    clockMs = 2_500;
    expect(leases.heartbeat(second.lease.leaseId, 2).ok).toBe(true);
    clockMs = 4_600;
    expect(leases.validateEpoch("skydive", 2)).toEqual({
      ok: false,
      code: "LEASE_EXPIRED",
      currentEpoch: 2,
    });
    expect(released[1]).toEqual({
      owner: "skydive",
      epoch: 2,
      reason: "ttl_expired",
    });

    // Next lease never reuses expired epoch 2.
    const third = leases.acquire({ owner: "computer-daemon" });
    expect(third.ok).toBe(true);
    if (third.ok) {
      expect(third.lease.epoch).toBe(3);
      expect(leases.forceReleaseOwner("computer-daemon", "parent_died")).toBe(
        true,
      );
      expect(released[2]).toEqual({
        owner: "computer-daemon",
        epoch: 3,
        reason: "parent_died",
      });
    }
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
