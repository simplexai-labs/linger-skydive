import { describe, expect, it, vi } from "vitest";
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
        selected_text: "private selection",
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
      expect(validated.data.selected_text).toBeUndefined();
    }
    expect(() =>
      validateCompanionMessage({
        ...raw,
        data: { ...raw.data, selected_text: 1 },
      }),
    ).toThrow(ProtocolValidationError);
  });

  it("requires a session-bound actuator lease and a valid epoch", () => {
    const envelope = { id: "msg", seq: 1, ts: 1, type: "session.lease" };
    const data = {
      session_id: "session",
      lease_id: "lease",
      owner: "skydive",
      epoch: 2,
      expires_at_ms: 1234,
    };
    expect(validateHostMessage({ ...envelope, data }).data).toEqual(data);
    for (const invalid of [
      { session_id: undefined },
      { session_id: "" },
      { lease_id: "" },
      { owner: "" },
      { epoch: -1 },
      { epoch: 0.2 },
      { epoch: Number.MAX_SAFE_INTEGER + 1 },
      { expires_at_ms: -1 },
      { expires_at_ms: Infinity },
    ]) {
      expect(() =>
        validateHostMessage({ ...envelope, data: { ...data, ...invalid } }),
      ).toThrow(ProtocolValidationError);
    }
  });

  it("validates window exclusions in initial, settings, and live updates", () => {
    const envelope = { id: "msg", seq: 1, ts: 1 };
    const messages = (ids: number[]) => [
      {
        type: "session.created",
        data: {
          session_id: "session",
          mode: "drive",
          capabilities: [],
          protected_bundle_ids: [],
          excluded_window_ids: ids,
        },
      },
      {
        type: "settings.response",
        data: {
          request_id: "req",
          excluded_window_ids: ids,
        },
      },
      { type: "ui.excluded_windows", data: { window_ids: ids } },
    ];
    for (const msg of messages([1, 0xffffffff])) {
      expect(validateHostMessage({ ...envelope, ...msg }).data).toEqual(
        msg.data,
      );
    }
    for (const id of [-1, 0x100000000, 1.1]) {
      for (const msg of messages([id])) {
        expect(() => validateHostMessage({ ...envelope, ...msg })).toThrow(
          ProtocolValidationError,
        );
      }
    }
  });

  it("retains Guardian IDs and physical Tab alongside v1.1 confirmation bindings", () => {
    const envelope = { id: "msg", seq: 1, ts: 1 };
    const ids = {
      confirm_id: "approval",
      check_id: "check",
      cmd_id: "cmd",
      session_id: "session",
      turn_id: "turn",
      action_id: "action",
    };
    const request = {
      ...ids,
      command: { verb: "click", line: "click 1 2", args: [1, 2] },
      mode: "drive",
      frame_gen: 1,
      frame_seq: 27,
      input_capture_pid: 42,
      target_bundle_id: "com.example.app",
      summary: "Approve",
      countdown_s: 5,
      expires_at_ms: 1234,
    };
    const response = { ...ids, approved: true, source: "tab" };
    const send = (extra = {}) =>
      validateHostMessage({
        ...envelope,
        type: "confirm.request",
        data: { ...request, ...extra },
      });
    const receive = (extra = {}) =>
      validateCompanionMessage({
        ...envelope,
        type: "confirm.response",
        data: { ...response, ...extra },
      });
    expect(send().data).toEqual(request);
    expect(receive().data).toEqual(response);
    expect(
      receive({ approved: false, source: "cancel", code: "stale_context" })
        .data,
    ).toMatchObject({ approved: false, code: "stale_context" });
    expect(() => receive({ code: "stale_context" })).toThrow(
      ProtocolValidationError,
    );
    expect(() =>
      receive({ approved: false, source: "cancel", code: "unknown" }),
    ).toThrow(ProtocolValidationError);
    for (const invalid of [
      { check_id: undefined },
      { cmd_id: "" },
      { session_id: undefined },
      { turn_id: "" },
      { action_id: undefined },
    ]) {
      expect(() => send(invalid)).toThrow(ProtocolValidationError);
      expect(() => receive(invalid)).toThrow(ProtocolValidationError);
    }
    for (const invalid of [
      { input_capture_pid: 0 },
      { frame_seq: undefined },
      { frame_seq: -1 },
      { frame_seq: 1.5 },
      { target_patch_hash: "ffffffffffffffff" },
      { target_bundle_id: "" },
      { expires_at_ms: 0 },
      { expires_at_ms: undefined },
      { command: undefined },
      { frame_gen: undefined },
      { mode: undefined },
    ]) {
      expect(() => send(invalid)).toThrow(ProtocolValidationError);
    }
    for (const source of [undefined, "cancel", "button"]) {
      expect(() => receive({ source })).toThrow(ProtocolValidationError);
    }
    expect(receive({ source: "cancel", approved: false }).data).toMatchObject({
      approved: false,
    });
  });

  it("validates interruption revisions even for correlated future nacks", () => {
    const receive = (interruption_revision: number) =>
      validateCompanionMessage({
        id: "msg",
        seq: 1,
        ts: 1,
        type: "computer.input.nack",
        data: {
          reason: "future_reason",
          held_released: [],
          interruption_revision,
          lease_epoch: 2,
          cmd_id: "cmd",
        },
      });
    expect(receive(7).data).toMatchObject({
      reason: "unknown_future_reason",
      raw_reason: "future_reason",
      interruption_revision: 7,
      lease_epoch: 2,
      cmd_id: "cmd",
    });
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => receive(invalid)).toThrow(ProtocolValidationError);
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
    expect(v11.supportsPlaybackGeneration).toBe(true);
    expect(v11.negotiated).toEqual(
      expect.arrayContaining([
        "timed_key_hold",
        "speech_hold_v2",
        "safety_guardian_v1",
        "guardian_patch_v1",
        "click_pacing_v1",
        "launcher_history_v1",
      ]),
    );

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

  it("re-arms an early active lease timer without expiring before the deadline", () => {
    vi.useFakeTimers();
    let clock = 0;
    const releases: string[] = [];
    const leases = new DesktopActuatorLeaseManager({
      now: () => clock,
      defaultTtlMs: 500,
      enableExpiryTimer: true,
      onLeaseReleased: (ev) => releases.push(ev.reason),
    });
    try {
      expect(leases.acquire({ owner: "skydive" }).ok).toBe(true);
      clock = 499.8;
      vi.advanceTimersByTime(500);
      expect(releases).toEqual([]);
      clock = 500.8;
      vi.advanceTimersByTime(1);
      expect(releases).toEqual(["ttl_expired"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      leases.dispose();
      vi.useRealTimers();
    }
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

describe("Display navigation and annotation payloads", () => {
  const envelope = { id: "test", ts: 1, seq: 1 };
  const active = { display_id: 2, pixel_rect: [0, 0, 1000, 500] };
  const other = { display_id: 3, pixel_rect: [360, 510, 180, 80] };
  const frame = (tiles: unknown[], visual_labels?: unknown[]) =>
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
        visual_labels,
      },
    });
  it("keeps legacy OCR data readable but rejects incomplete hit evidence", () => {
    const label = {
      text: "Details",
      bounds: [5, 6, 24, 16],
      ax_actionable: true,
    };
    const hit = {
      pid: 12,
      role: "AXButton",
      name: "Details",
      bounds: [0, 0, 32, 30],
      actions: ["AXPress"],
      enabled: true,
      is_default: false,
      is_cancel: false,
      in_dialog: false,
      shortcut: "",
    };
    const read = (ax_target: unknown) =>
      frame([active, other], [{ ...label, ax_target }]);
    expect(read(undefined).type).toBe("media.frame.meta");
    expect(read(hit).type).toBe("media.frame.meta");
    for (const key of Object.keys(hit))
      expect(() => read({ ...hit, [key]: undefined }), key).toThrow();
    for (const state of [
      { pid: 0 },
      { bounds: [0, 0, 0, 0] },
      { enabled: "true" },
      { in_dialog: null },
      { actions: "AXPress" },
    ]) {
      expect(() => read({ ...hit, ...state })).toThrow();
    }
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

  it("validates privacy.suppressed companion pause/resume envelopes", () => {
    const paused = validateCompanionMessage({
      ...envelope,
      type: "privacy.suppressed",
      data: { active: true, reason: "privacy_suppressed" },
    });
    expect(paused.type).toBe("privacy.suppressed");
    if (paused.type === "privacy.suppressed") {
      expect(paused.data.active).toBe(true);
      expect(paused.data.reason).toBe("privacy_suppressed");
    }
    const resumed = validateCompanionMessage({
      ...envelope,
      type: "privacy.suppressed",
      data: { active: false },
    });
    expect(resumed.type).toBe("privacy.suppressed");
    expect(() =>
      validateCompanionMessage({
        ...envelope,
        type: "privacy.suppressed",
        data: { active: "yes" },
      }),
    ).toThrow(ProtocolValidationError);
  });
});
