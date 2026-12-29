import { describe, expect, it } from "vitest";
import { LiveSkydiveHost } from "../live/host.js";
import { FakeModelAdapter } from "../models/adapters.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_ROI_JPEG,
  DEFAULT_COMPANION_CAPABILITIES,
  DEFAULT_HOST_CAPABILITIES,
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_PROTOCOL_VERSION,
  negotiateSkydiveCapabilities,
  parseEnvelopeJson,
  validateCompanionMessage,
  validateHostMessage,
  type CapturePowerData,
  type HostToCompanionMessage,
} from "../protocol/index.js";
import { createInMemoryCompanionTransportPair } from "./companion-transport.js";

function makeTinyJpeg(): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
}

function sendFrameToHost(
  client: ReturnType<
    ReturnType<
      typeof createInMemoryCompanionTransportPair
    >["createCompanionClient"]
  >,
  seq: number,
  requestId?: string,
  exclusionEpoch?: number,
  frameGen = 1,
): void {
  const ts = Date.now();
  client.sendEnvelope("media.frame.meta", {
    seq,
    exclusion_epoch: exclusionEpoch,
    frame_gen: frameGen,
    display_id: 1,
    width: 1280,
    height: 800,
    scale: 2,
    active_display_rect: [0, 0, 1280, 800],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1280, 800],
        scale: 2,
        is_active: true,
      },
    ],
    cursor: { x: 240, y: 180 },
    frontmost_bundle_id: "com.apple.TextEdit",
    frontmost_app: "TextEdit",
    secure_input: false,
    capture_monotonic_ms: seq * 50,
    capture_ntp_ms: ts,
    ...(requestId !== undefined ? { request_id: requestId } : {}),
  });
  client.sendBinary(BINARY_KIND_JPEG, ts, seq, makeTinyJpeg());
}

describe("C3A: SkydiveCompanionTransport freeze, Protocol v1.0/v1.1 compat, and coordinated idle capture drain/hibernate [D4-08]", () => {
  it("runs SkydiveEngine end-to-end over non-UDS SkydiveCompanionTransport and enforces auth/single-client security", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "named-pipe://./pipe/skydive-test-c3a",
    });

    const engine = new LiveSkydiveHost({
      transport: pair.hostTransport,
      settings: {
        mode: "dry-run",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          return input.purpose === "slow_json"
            ? [
                '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
              ]
            : ["move 300 200", 'done "Transport check passed"'];
        },
      }),
    });

    const endpoint = await engine.start();
    expect(endpoint).toBe("named-pipe://./pipe/skydive-test-c3a");
    expect(engine.transport).toBe(pair.hostTransport);
    expect(() => engine.server).toThrow(/\.transport/);

    // 1. Bad token client is rejected with 4003
    const badClient = pair.createCompanionClient();
    let badClosedCode = 0;
    badClient.on("close", (info: { code: number }) => {
      badClosedCode = info.code;
    });
    badClient.connect();
    badClient.sendEnvelope("auth", {
      token: "0".repeat(64),
      app_version: "0.1.0",
      pid: 1234,
      protocol_version: SKYDIVE_PROTOCOL_VERSION,
      capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
    });
    expect(badClosedCode).toBe(4003);
    expect(engine.getStatus().companionConnected).toBe(false);

    // 2. Valid client authenticates and receives session.created
    const client = pair.createCompanionClient();
    const hostMessages: HostToCompanionMessage[] = [];
    client.on("message", (msg: HostToCompanionMessage) => {
      hostMessages.push(msg);
      if (msg.type === "computer.commands") {
        client.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          applied_at: Date.now(),
          status: "succeeded",
          code: "ok",
        });
      }
    });
    client.connect();
    client.sendEnvelope("auth", {
      token: engine.authToken,
      app_version: "1.1.0",
      pid: 4321,
      protocol_version: SKYDIVE_PROTOCOL_VERSION,
      protocol_minor: 1,
      capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
    });

    expect(engine.getStatus().companionConnected).toBe(true);
    expect(hostMessages.some((m) => m.type === "session.created")).toBe(true);

    // 3. Concurrent second client is rejected with 4009
    const rogueSecond = pair.createCompanionClient();
    let secondClosedCode = 0;
    rogueSecond.on("close", (info: { code: number }) => {
      secondClosedCode = info.code;
    });
    rogueSecond.connect();
    await new Promise((r) => setTimeout(r, 10));
    expect(secondClosedCode).toBe(4009);

    // 4. Push initial frame and run a complete turn over the abstract transport
    sendFrameToHost(client, 1);
    const turn = await engine.runTurn("Move cursor in dry-run");
    expect(turn.ok).toBe(true);
    expect(turn.doneSummary).toBe("Transport check passed");

    await engine.stop("shutdown");
    expect(pair.hostTransport.isClientConnected).toBe(false);
  });

  it("preserves full backward compatibility with Protocol v1.0 legacy companions alongside v1.1 envelopes", async () => {
    const legacyV10Caps = [
      "mic_control",
      "playback_state",
      "turn_cancel",
      "post_state",
    ];
    const negotiatedV10 = negotiateSkydiveCapabilities(
      DEFAULT_HOST_CAPABILITIES,
      legacyV10Caps,
    );
    expect(negotiatedV10.protocolV11).toBe(false);
    expect(negotiatedV10.supportsCaptureIdleHibernate).toBe(false);
    expect(negotiatedV10.supportsPlaybackGeneration).toBe(false);
    expect(negotiatedV10.supportsAtomicSettler).toBe(false);

    // Validate v1.0 unversioned companion messages (no `v`, no `protocol_minor`, no `playback_gen`, no `settled_frame_seq`, no `correlation_id`)
    const v10Auth = validateCompanionMessage(
      parseEnvelopeJson(
        JSON.stringify({
          type: "auth",
          id: "v10-1",
          seq: 1,
          ts: 1_700_000_000_000,
          data: {
            token: "a".repeat(64),
            app_version: "0.1.0",
            pid: 999,
            protocol_version: 1,
            capabilities: legacyV10Caps,
          },
        }),
      ),
    );
    expect(v10Auth.type).toBe("auth");

    const v10CmdResult = validateCompanionMessage({
      type: "computer.command.results",
      id: "v10-2",
      seq: 2,
      ts: 1_700_000_000_010,
      data: {
        cmd_id: "cmd-legacy-1",
        ok: true,
        applied_at: 1_700_000_000_010,
      },
    });
    expect(v10CmdResult.type).toBe("computer.command.results");

    const v10Nack = validateCompanionMessage({
      type: "computer.input.nack",
      id: "v10-3",
      seq: 3,
      ts: 1_700_000_000_020,
      data: {
        reason: "user_takeover",
        held_released: ["shift"],
      },
    });
    expect(v10Nack.type).toBe("computer.input.nack");

    const v10Playback = validateCompanionMessage({
      type: "audio.playback_state",
      id: "v10-4",
      seq: 4,
      ts: 1_700_000_000_030,
      data: {
        playing: true,
        route: "speaker",
        tail_ms: 450,
      },
    });
    expect(v10Playback.type).toBe("audio.playback_state");

    // Validate v1.1 host capture.power & companion capture.state envelopes
    const v11Power = validateHostMessage({
      v: "1.1",
      type: "capture.power",
      id: "srv-88",
      seq: 88,
      ts: 1_700_000_000_040,
      data: {
        state: "hibernate",
        reason: "capsule_hidden",
        drain_timeout_ms: 1200,
      },
    });
    expect(v11Power.type).toBe("capture.power");

    const v11State = validateCompanionMessage({
      v: "1.1",
      type: "capture.state",
      id: "cmp-89",
      seq: 89,
      ts: 1_700_000_000_050,
      data: {
        state: "hibernated",
        generation: 3,
        drained_commands: 1,
        drained_inspects: 2,
        reason: "capsule_hidden",
      },
    });
    expect(v11State.type).toBe("capture.state");
    const refresh = (frame_gen: number) =>
      validateCompanionMessage({
        ...v11State,
        data: {
          ...v11State.data,
          state: "active",
          reason: "wake_refresh",
          frame_gen,
        },
      });
    expect(refresh(12).data).toMatchObject({ generation: 3, frame_gen: 12 });
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => refresh(invalid)).toThrow();
    }

    // Also verify a legacy v1.0 companion connected to SkydiveEngine receives v: "1.0" outbound envelopes,
    // does NOT receive capture.power, and host truthfully reports hibernated: false [Round-1 P1-2, P1-3]
    const pair = createInMemoryCompanionTransportPair();
    const engine = new LiveSkydiveHost({ transport: pair.hostTransport });
    await engine.start();
    const legacyClient = pair.createCompanionClient();
    const receivedByLegacy: HostToCompanionMessage[] = [];
    legacyClient.on("message", (m: HostToCompanionMessage) => {
      receivedByLegacy.push(m);
    });
    legacyClient.connect();
    legacyClient.sendEnvelope("auth", {
      token: engine.authToken,
      app_version: "0.1.0",
      pid: 777,
      protocol_version: 1,
      capabilities: legacyV10Caps,
    });
    expect(receivedByLegacy.length).toBeGreaterThan(0);
    for (const outbound of receivedByLegacy) {
      expect(outbound.v).toBe("1.0");
    }
    const res = await engine.drainAndHibernateCapture("capsule_hidden", 200);
    expect(res.hibernated).toBe(false);
    expect(res.companionAcked).toBe(false);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");
    expect(receivedByLegacy.some((m) => m.type === "capture.power")).toBe(
      false,
    );
    await engine.stop("shutdown");
  });

  it("drains in-flight command receipts and ROI/frame waiters before hibernating SCStream, aborts on mid-drain wake, coordinates WindowShare, and never hangs on timeout", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const engine = new LiveSkydiveHost({
      transport: pair.hostTransport,
      captureDrainTimeoutMs: 1_200,
      settings: {
        mode: "drive",
        instantCommandsEnabled: false,
      },
    });
    await engine.start();

    const client = pair.createCompanionClient();
    const capturePowerCommands: CapturePowerData[] = [];
    let pendingCmdId: string | undefined;
    let autoAckHibernate = true;
    let companionGen = 0;

    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        pendingCmdId = msg.data.cmd_id;
      } else if (msg.type === "capture.power") {
        capturePowerCommands.push(msg.data);
        if (msg.data.state === "hibernate" && autoAckHibernate) {
          companionGen += 1;
          client.sendEnvelope(
            "capture.state",
            {
              state: "hibernated",
              generation: companionGen,
              drained_commands: 1,
              drained_inspects: 1,
              reason: msg.data.reason,
              ...(msg.data.request_id !== undefined
                ? { request_id: msg.data.request_id }
                : {}),
            },
            { v: "1.1" },
          );
        } else if (msg.data.state === "active") {
          companionGen += 1;
          client.sendEnvelope(
            "capture.state",
            {
              state: "active",
              generation: companionGen,
              drained_commands: 0,
              drained_inspects: 0,
              reason: msg.data.reason,
              ...(msg.data.request_id !== undefined
                ? { request_id: msg.data.request_id }
                : {}),
            },
            { v: "1.1" },
          );
        }
      }
    });

    client.connect();
    client.sendEnvelope(
      "auth",
      {
        token: engine.authToken,
        app_version: "1.1.0",
        pid: 8888,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
      },
      { v: "1.1" },
    );
    client.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    sendFrameToHost(client, 1);

    // 1. Start a Drive turn whose command receipt AND an ROI frame waiter are both in-flight!
    engine.setModelAdapter(
      new FakeModelAdapter({
        scriptedLines(input) {
          return input.purpose === "slow_json"
            ? [
                '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
              ]
            : ["move 420 310", 'done "Moved cleanly"'];
        },
      }),
    );
    const turnPromise = engine.runTurn("Move pointer", {
      mode: "drive",
      requiresVision: false,
    });

    // Wait until companion receives `computer.commands`
    const waitCmdDeadline = performance.now() + 2_000;
    while (!pendingCmdId && performance.now() < waitCmdDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(pendingCmdId).toBeDefined();

    // Also register a live ROI frame waiter on FrameRing!
    const roiAbort = new AbortController();
    const roiWaitPromise = engine.frameRing.waitForRoiFrame(
      (f) => f.seq === 2,
      1_000,
      roiAbort.signal,
    );
    expect(engine.frameRing.pendingWaiterCount).toBe(1);

    // Request drain-and-hibernate while both command receipt and ROI waiter are still in-flight!
    const hibernatePromise = engine.drainAndHibernateCapture(
      "capsule_hidden",
      1_200,
    );
    await new Promise((r) => setTimeout(r, 40));

    // Must NOT have sent capture.power: hibernate yet while command + ROI are still in-flight!
    expect(
      capturePowerCommands.filter((c) => c.state === "hibernate"),
    ).toHaveLength(0);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("draining");

    // Complete the in-flight command receipt first; ROI waiter is still pending!
    client.sendEnvelope(
      "computer.command.results",
      {
        cmd_id: pendingCmdId!,
        ok: true,
        applied_at: Date.now(),
        status: "succeeded",
        code: "ok",
        post_state: { settled_frame_seq: 1 },
      },
      { v: "1.1" },
    );
    const turnRes = await turnPromise;
    expect(turnRes.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 25));
    expect(
      capturePowerCommands.filter((c) => c.state === "hibernate"),
    ).toHaveLength(0);

    // Now deliver the in-flight ROI frame (seq=2)!
    const roiTs = Date.now();
    client.sendEnvelope("media.frame.meta", {
      seq: 2,
      frame_gen: 1,
      display_id: 1,
      width: 320,
      height: 320,
      scale: 2,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 1280, 800],
          scale: 2,
          is_active: true,
        },
      ],
      cursor: { x: 420, y: 310 },
      secure_input: false,
      roi_rect: [300, 200, 160, 160],
      roi_native_1x: true,
    });
    client.sendBinary(BINARY_KIND_ROI_JPEG, roiTs, 2, makeTinyJpeg());

    const resolvedRoi = await roiWaitPromise;
    expect(resolvedRoi?.seq).toBe(2);

    const hibOutcome = await hibernatePromise;
    expect(hibOutcome.drainedHost).toBe(true);
    expect(hibOutcome.hibernated).toBe(true);
    expect(hibOutcome.companionAcked).toBe(true);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    expect(engine.frameRing.size).toBe(0);
    sendFrameToHost(client, 3, undefined, 0);
    expect(engine.frameRing.size).toBe(0);
    // 2. Opening capsule wakes capture immediately (`capture.power: active`)
    engine.open({ x: 300, y: 120, diameter: 36 }, false);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");
    expect(capturePowerCommands.at(-1)?.state).toBe("active");

    // A voice delegation can arrive before the first post-wake sample.
    const observedFrames: number[] = [];
    engine.setModelAdapter({
      id: "capture-test",
      model: "capture-test",
      provider: "fake",
      supportsVision: true,
      async *planStream(input) {
        if (input.frameJpeg) {
          observedFrames.push(input.frameJpeg.byteLength);
        }
        yield input.purpose === "slow_json"
          ? '{"goal_met":true,"keep_running":false}\n'
          : 'done "verified"\n';
      },
    });
    const afterWake = engine.runTurn("Inspect the new screen", {
      mode: "guide",
      requiresVision: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    sendFrameToHost(client, 4, undefined, 0);
    expect(engine.frameRing.size).toBe(0);
    expect(observedFrames).toEqual([]);
    sendFrameToHost(client, 5, undefined, 1, 2);
    expect(engine.frameRing.latestComplete()?.seq).toBe(5);
    expect((await afterWake).ok).toBe(true);
    expect(observedFrames.length).toBeGreaterThan(0);

    // 3. Mid-drain wake race: start draining with a pending frame waiter, then call engine.open() mid-drain!
    const midAbort = new AbortController();
    const midWaiter = engine.frameRing.waitForFrame(
      (f) => f.seq === 999,
      400,
      midAbort.signal,
    );
    // Put launcher into closed state without auto-drain side race, then start explicit drain
    const midDrain = (async () => {
      engine.hide();
      // Open capsule 20ms later while midWaiter is still draining!
      await new Promise((r) => setTimeout(r, 20));
      engine.open({ x: 300, y: 120, diameter: 36 }, false);
    })();
    await midDrain;
    midAbort.abort();
    await midWaiter;
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");

    // 4. LingerWindowShare.app coordination: when hidden & idle, notifyWindowShareCaptureState(true)
    //    drains and hibernates immediately; when visible, it does not interrupt active Skydive!
    expect(engine.notifyWindowShareCaptureState(true)).toBeUndefined();
    engine.hide();
    const wsHibernate = await engine.notifyWindowShareCaptureState(true);
    expect(wsHibernate?.hibernated).toBe(true);
    expect(engine.getCapturePowerSnapshot().windowShareActive).toBe(true);

    // 5. Stale request_id & bounded timeout guarantee:
    //    - A delayed capture.state carrying an old request_id MUST NOT satisfy a newer hibernate request [P1-4].
    //    - When companion times out without acking capture.state, host reverts truthfully to active and re-syncs active [P1-3].
    engine.open({ x: 300, y: 120, diameter: 36 }, false);
    autoAckHibernate = false;
    const noAckStart = performance.now();
    engine.hide();
    const pendingStalled = engine.drainAndHibernateCapture(
      "stalled_companion_test",
      80,
    );
    await new Promise((r) => setTimeout(r, 15));
    // Inject both a wrong-request_id AND an omitted-request_id delayed capture.state: BOTH must be ignored!
    client.sendEnvelope(
      "capture.state",
      {
        state: "hibernated",
        generation: companionGen + 1,
        drained_commands: 0,
        drained_inspects: 0,
        request_id: "hib-stale-wrong-id",
      },
      { v: "1.1" },
    );
    client.sendEnvelope(
      "capture.state",
      {
        state: "hibernated",
        generation: companionGen + 2,
        drained_commands: 0,
        drained_inspects: 0,
      },
      { v: "1.1" },
    );
    const noAckOutcome = await pendingStalled;
    const elapsedMs = performance.now() - noAckStart;
    expect(noAckOutcome.hibernated).toBe(false);
    expect(noAckOutcome.companionAcked).toBe(false);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");
    expect(capturePowerCommands.at(-1)?.state).toBe("active");
    expect(elapsedMs).toBeLessThan(1_000);

    // 6. Direct hostTransport.close() emits disconnected and cancels pending hibernate waiter immediately [P1-8, P2-3]
    const disconnectDrainStart = performance.now();
    const disconnectDrainPromise = engine.drainAndHibernateCapture(
      "close_transport_mid_wait",
      5_000,
    );
    await new Promise((r) => setTimeout(r, 15));
    await pair.hostTransport.close();
    const disconnectOutcome = await disconnectDrainPromise;
    expect(disconnectOutcome.hibernated).toBe(false);
    expect(performance.now() - disconnectDrainStart).toBeLessThan(500);
    expect(engine.getStatus().companionConnected).toBe(false);

    expect(PROTECTED_MAC_BUNDLE_IDS.length).toBeGreaterThan(0);
    await engine.stop("shutdown");
  });

  it("hibernates immediately on hidden boot when idleCaptureHibernateMs > 0, wakes on capsule visible, and supports live timeout updates (WHI-2006)", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const engine = new LiveSkydiveHost({
      transport: pair.hostTransport,
      idleCaptureHibernateMs: 120,
      captureDrainTimeoutMs: 500,
      settings: { mode: "drive" },
    });
    await engine.start();

    const client = pair.createCompanionClient();
    const capturePowerCommands: CapturePowerData[] = [];
    let companionGen = 0;

    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "capture.power") {
        capturePowerCommands.push(msg.data);
        companionGen += 1;
        client.sendEnvelope(
          "capture.state",
          {
            state: msg.data.state === "hibernate" ? "hibernated" : "active",
            generation: companionGen,
            drained_commands: 0,
            drained_inspects: 0,
            reason: msg.data.reason,
            ...(msg.data.request_id !== undefined
              ? { request_id: msg.data.request_id }
              : {}),
          },
          { v: "1.1" },
        );
      }
    });

    client.connect();
    client.sendEnvelope(
      "auth",
      {
        token: engine.authToken,
        app_version: "1.1.0",
        pid: 9999,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
      },
      { v: "1.1" },
    );

    // Boot while hidden & idle must hibernate immediately (idle_boot) instead of running capture 24/7.
    await new Promise((r) => setTimeout(r, 40));
    expect(capturePowerCommands).toHaveLength(1);
    expect(capturePowerCommands[0]?.state).toBe("hibernate");
    expect(capturePowerCommands[0]?.reason).toBe("idle_boot");
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    // Repeated hidden launcher.state must not spuriously re-hibernate or wake while already hibernated.
    client.sendEnvelope(
      "launcher.state",
      { visible: false, working: false, state: "idle", settings_ready: true },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 160));
    expect(capturePowerCommands).toHaveLength(1);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    // Showing capsule wakes capture immediately.
    client.sendEnvelope(
      "launcher.state",
      { visible: true, working: false, state: "idle", settings_ready: true },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(capturePowerCommands.at(-1)?.state).toBe("active");
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");

    // Hiding capsule hibernates again.
    client.sendEnvelope(
      "launcher.state",
      { visible: false, working: false, state: "idle", settings_ready: true },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(capturePowerCommands.at(-1)?.state).toBe("hibernate");
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    await engine.stop("shutdown");

    // Verify dynamic setIdleCaptureHibernateMs(ms) arms idle hibernate on an active hidden host.
    const pair2 = createInMemoryCompanionTransportPair();
    const engine2 = new LiveSkydiveHost({
      transport: pair2.hostTransport,
      idleCaptureHibernateMs: 0,
      captureDrainTimeoutMs: 500,
      settings: { mode: "drive" },
    });
    await engine2.start();
    const client2 = pair2.createCompanionClient();
    const cmds2: CapturePowerData[] = [];
    let gen2 = 0;
    client2.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "capture.power") {
        cmds2.push(msg.data);
        gen2 += 1;
        client2.sendEnvelope(
          "capture.state",
          {
            state: msg.data.state === "hibernate" ? "hibernated" : "active",
            generation: gen2,
            drained_commands: 0,
            drained_inspects: 0,
            reason: msg.data.reason,
            ...(msg.data.request_id !== undefined
              ? { request_id: msg.data.request_id }
              : {}),
          },
          { v: "1.1" },
        );
      }
    });
    client2.connect();
    client2.sendEnvelope(
      "auth",
      {
        token: engine2.authToken,
        app_version: "1.1.0",
        pid: 10000,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
      },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(cmds2.at(-1)?.state).toBe("active");
    expect(engine2.getCapturePowerSnapshot().hostState).toBe("active");

    engine2.setIdleCaptureHibernateMs(60);
    await new Promise((r) => setTimeout(r, 140));
    expect(cmds2.at(-1)?.state).toBe("hibernate");
    expect(cmds2.at(-1)?.reason).toBe("idle_config_updated");
    expect(engine2.getCapturePowerSnapshot().hostState).toBe("hibernated");

    await engine2.stop("shutdown");
  });

  it("hibernates visible idle capsule after timeout, ignores repeated idle launcher.state, handles fast refusal, and wakes on mic/text/speech (WHI-2014)", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const engine = new LiveSkydiveHost({
      transport: pair.hostTransport,
      idleCaptureHibernateMs: 80,
      captureDrainTimeoutMs: 500,
      settings: { mode: "drive", instantCommandsEnabled: false },
      modelAdapter: new FakeModelAdapter({
        scriptedLines() {
          return ['done "Hello!"'];
        },
      }),
    });
    await engine.start();

    const client = pair.createCompanionClient();
    const capturePowerCommands: CapturePowerData[] = [];
    const inspectRequests: unknown[] = [];
    let companionGen = 0;
    let frameSeq = 0;
    let refuseNextHibernate = false;

    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.inspect.request") {
        inspectRequests.push(msg.data);
        sendFrameToHost(client, ++frameSeq, msg.data.request_id);
      }
      if (msg.type === "capture.power") {
        capturePowerCommands.push(msg.data);
        companionGen += 1;
        if (msg.data.state === "hibernate" && refuseNextHibernate) {
          refuseNextHibernate = false;
          client.sendEnvelope(
            "capture.state",
            {
              state: "active",
              generation: companionGen,
              drained_commands: 0,
              drained_inspects: 0,
              reason: "hibernate_refused",
              ...(msg.data.request_id !== undefined
                ? { request_id: msg.data.request_id }
                : {}),
            },
            { v: "1.1" },
          );
          return;
        }
        client.sendEnvelope(
          "capture.state",
          {
            state: msg.data.state === "hibernate" ? "hibernated" : "active",
            generation: companionGen,
            drained_commands: 0,
            drained_inspects: 0,
            reason: msg.data.reason,
            ...(msg.data.request_id !== undefined
              ? { request_id: msg.data.request_id }
              : {}),
          },
          { v: "1.1" },
        );
      }
    });

    client.connect();
    client.sendEnvelope(
      "auth",
      {
        token: engine.authToken,
        app_version: "1.1.0",
        pid: 10001,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
      },
      { v: "1.1" },
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    // 1. Opening capsule wakes capture, then staying visible+idle > 80ms hibernates with allow_when_visible=true.
    client.sendEnvelope(
      "launcher.state",
      { visible: true, working: false, state: "idle", settings_ready: true },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");

    await new Promise((r) => setTimeout(r, 120));
    const visibleHib = capturePowerCommands.at(-1);
    expect(visibleHib?.state).toBe("hibernate");
    expect(visibleHib?.reason).toBe("idle_visible");
    expect(visibleHib?.allow_when_visible).toBe(true);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    // 2. Repeated visible idle launcher.state must NOT spuriously wake the hibernated stream.
    const countBefore = capturePowerCommands.length;
    client.sendEnvelope(
      "launcher.state",
      { visible: true, working: false, state: "idle", settings_ready: true },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(capturePowerCommands.length).toBe(countBefore);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    // 3. Starting mic immediately wakes capture and requests a fresh inspect frame, and keeps it awake while listening.
    const inspectBeforeMic = inspectRequests.length;
    client.sendEnvelope("mic.state", { state: "listening" }, { v: "1.1" });
    await new Promise((r) => setTimeout(r, 110));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");
    expect(inspectRequests.length).toBeGreaterThan(inspectBeforeMic);

    // 4. Stopping mic re-arms visible-idle timer -> hibernates again after 80ms.
    client.sendEnvelope("mic.state", { state: "off" }, { v: "1.1" });
    await new Promise((r) => setTimeout(r, 130));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    // 5. Speech onset wakes capture; fast refusal settles immediately without waiting for drain/ack timeout.
    client.sendEnvelope("voice.speech_onset", { seq: 1 }, { v: "1.1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");

    refuseNextHibernate = true;
    const t0 = performance.now();
    const res = await engine.drainAndHibernateCapture("idle_visible", 1_000, {
      allowWhenVisible: true,
    });
    expect(res.hibernated).toBe(false);
    expect(performance.now() - t0).toBeLessThan(400);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");

    // 6. Suppressed/echo-gated speech_onset must NOT wake a hibernated stream.
    client.sendEnvelope("mic.state", { state: "off" }, { v: "1.1" });
    await new Promise((r) => setTimeout(r, 130));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");
    const countBeforeMutedOnset = capturePowerCommands.length;
    client.sendEnvelope("mic.state", { state: "muted" }, { v: "1.1" });
    client.sendEnvelope("voice.speech_onset", { seq: 2 }, { v: "1.1" });
    await new Promise((r) => setTimeout(r, 30));
    expect(capturePowerCommands.length).toBe(countBeforeMutedOnset);
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    // 7. After a turn finishes while capsule remains visible (with no companion launcher.state echo),
    //    host still re-arms idle_visible hibernation automatically (WHI-2014 P1-5).
    client.sendEnvelope("mic.state", { state: "off" }, { v: "1.1" });
    const turnResult = await engine.runTurn("say hello");
    expect(turnResult.turnId).toBeTruthy();
    await new Promise((r) => setTimeout(r, 150));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");
    expect(capturePowerCommands.at(-1)?.reason).toBe("idle_visible");

    await engine.stop("shutdown");
  });

  it("never sends allow_when_visible hibernation to legacy companions lacking capture.idle_visible_v1 (rolling upgrade)", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const engine = new LiveSkydiveHost({
      transport: pair.hostTransport,
      idleCaptureHibernateMs: 60,
      captureDrainTimeoutMs: 500,
      settings: { mode: "drive" },
    });
    await engine.start();

    const client = pair.createCompanionClient();
    const capturePowerCommands: CapturePowerData[] = [];
    let gen = 0;
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "capture.power") {
        capturePowerCommands.push(msg.data);
        gen += 1;
        client.sendEnvelope(
          "capture.state",
          {
            state: msg.data.state === "hibernate" ? "hibernated" : "active",
            generation: gen,
            drained_commands: 0,
            drained_inspects: 0,
            reason: msg.data.reason,
            ...(msg.data.request_id !== undefined
              ? { request_id: msg.data.request_id }
              : {}),
          },
          { v: "1.1" },
        );
      }
    });

    client.connect();
    // Legacy companion advertises capture.idle_hibernate but NOT capture.idle_visible_v1.
    client.sendEnvelope(
      "auth",
      {
        token: engine.authToken,
        app_version: "0.3.5",
        pid: 10002,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: DEFAULT_COMPANION_CAPABILITIES.filter(
          (c) => c !== "capture.idle_visible_v1",
        ),
      },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("hibernated");

    client.sendEnvelope(
      "launcher.state",
      { visible: true, working: false, state: "idle", settings_ready: true },
      { v: "1.1" },
    );
    await new Promise((r) => setTimeout(r, 140));
    expect(engine.getCapturePowerSnapshot().hostState).toBe("active");
    expect(
      capturePowerCommands.some((c) => c.allow_when_visible === true),
    ).toBe(false);

    await engine.stop("shutdown");
  });
});
