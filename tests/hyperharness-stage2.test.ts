import net from "node:net";
import { describe, expect, it } from "vitest";
import {
  AXTreeDiffer,
  BINARY_KIND_JPEG,
  BINARY_KIND_ROI_JPEG,
  FakeModelAdapter,
  LineParser,
  MAX_CONSECUTIVE_AX_DELTAS,
  OPCODE_CLOSE,
  OPCODE_TEXT,
  SafetyGate,
  SkydiveControlClient,
  SkydiveEngine,
  WebSocketFrameDecoder,
  XaiRealtimeVoiceSession,
  buildFencedPlannerPrompt,
  computeAcceptKey,
  encodeCloseFrame,
  encodeWebSocketFrame,
  formatAxElementLine,
  parseHttpUpgradeRequest,
  resolveTier0Command,
  type AxElementEntry,
  type AxElementsData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerTurnInput,
  type SkydiveEnvelope,
} from "../packages/core/src/index.js";

function makeFrameMeta(
  seq: number,
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1440,
    height: 900,
    scale: 2,
    active_display_rect: [0, 0, 1440, 900],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1440, 900],
        scale: 2,
        is_active: true,
        is_primary: true,
      },
    ],
    frontmost_bundle_id: "com.example.App",
    frontmost_app: "ExampleApp",
    cursor: { x: 400, y: 300 },
    ...overrides,
  };
}

function makeAx(
  tableId: string,
  frameSeq: number,
  elements: readonly AxElementEntry[],
  overrides: Partial<AxElementsData> = {},
): AxElementsData {
  return {
    table_id: tableId,
    chain_id: "chain-1",
    frame_seq: frameSeq,
    target_bundle_id: "com.example.App",
    target_pid: 1234,
    truncated: false,
    elements,
    ...overrides,
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Stage 2 10x HyperHarness (P0.1-P0.8 & P1.1-P1.10)", () => {
  it("P0.3: AXTreeDiffer emits compact deltas up to MAX_CONSECUTIVE_AX_DELTAS=8 and forces keyframes on chain change, app switch, compaction, or ID role mismatch", () => {
    const differ = new AXTreeDiffer();
    const meta = makeFrameMeta(1);
    const baseEl: AxElementEntry = {
      n: 1,
      role: "AXButton",
      name: "Play",
      bounds: [100, 100, 80, 30],
      actions: ["AXPress"],
      ax_identifier: "btn.play",
    };

    // Initial keyframe.
    const r0 = differ.render({
      ax: makeAx("t0", 1, [baseEl]),
      frameMeta: meta,
      space: "pixels",
      maxElements: 140,
      formatLine: formatAxElementLine,
      stableIdsCapable: true,
    });
    expect(r0.isDelta).toBe(false);
    expect(r0.keyframeReason).toBe("initial");
    expect(r0.body).toContain('#1 AXButton "Play"');

    // Steps 1..8 produce compact deltas (+ / ~ / -).
    for (let i = 1; i <= MAX_CONSECUTIVE_AX_DELTAS; i += 1) {
      const next = differ.render({
        ax: makeAx("t" + i, i + 1, [
          baseEl,
          {
            n: i + 1,
            role: "AXStaticText",
            name: `Score ${i}`,
            bounds: [200, 100, 80, 20],
            actions: [],
          },
        ]),
        frameMeta: makeFrameMeta(i + 1),
        space: "pixels",
        maxElements: 140,
        formatLine: formatAxElementLine,
        stableIdsCapable: true,
      });
      expect(next.isDelta).toBe(true);
      expect(next.body).toContain(`+ #${i + 1}`);
      if (i > 1) {
        expect(next.body).toContain(`- #${i}`);
      }
    }

    // Step 9 hits MAX_CONSECUTIVE_AX_DELTAS -> forced keyframe.
    const r9 = differ.render({
      ax: makeAx("t9", 10, [baseEl]),
      frameMeta: makeFrameMeta(10),
      space: "pixels",
      maxElements: 140,
      formatLine: formatAxElementLine,
      stableIdsCapable: true,
    });
    expect(r9.isDelta).toBe(false);
    expect(r9.keyframeReason).toBe("max_deltas");

    // Defensive P0.3 guard: if an existing ID changes role/ax_identifier inside
    // the same chain, force full keyframe immediately.
    const rMismatch = differ.render({
      ax: makeAx("t10", 11, [
        {
          ...baseEl,
          name: "Delete All",
          ax_identifier: "btn.delete",
        },
      ]),
      frameMeta: makeFrameMeta(11),
      space: "pixels",
      maxElements: 140,
      formatLine: formatAxElementLine,
      stableIdsCapable: true,
    });
    expect(rMismatch.isDelta).toBe(false);
    expect(rMismatch.keyframeReason).toBe("id_identity_mismatch");

    // App switch forces keyframe.
    const rAppSwitch = differ.render({
      ax: makeAx("t11", 12, [baseEl], {
        target_bundle_id: "com.apple.Notes",
        target_pid: 5678,
      }),
      frameMeta: makeFrameMeta(12),
      space: "pixels",
      maxElements: 140,
      formatLine: formatAxElementLine,
      stableIdsCapable: true,
    });
    expect(rAppSwitch.isDelta).toBe(false);
    expect(rAppSwitch.keyframeReason).toBe("app_switched");

    // Without capability, never emits deltas.
    const rNoCap = differ.render({
      ax: makeAx("t12", 13, [baseEl]),
      frameMeta: makeFrameMeta(13),
      space: "pixels",
      maxElements: 140,
      formatLine: formatAxElementLine,
      stableIdsCapable: false,
    });
    expect(rNoCap.isDelta).toBe(false);
    expect(rNoCap.keyframeReason).toBe("no_stable_chain");
  });

  it("P0.6: Tier-0 resolves low-risk unique AX/OCR hits, escalates localized default/dialog/shortcut controls to Tier-1, and SafetyGate risky-label LRU raises risk monotonically across renumbering", async () => {
    const meta = makeFrameMeta(1, {
      capture_pid: 1234,
      visual_labels: [
        {
          text: "Play as guest",
          bounds: [500, 400, 140, 40],
          ax_actionable: true,
          ax_target: {
            pid: 1234,
            role: "AXButton",
            name: "Play as guest",
            bounds: [500, 400, 140, 40],
            actions: ["AXPress"],
            enabled: true,
            is_default: false,
            is_cancel: false,
            in_dialog: false,
            shortcut: "",
          },
        },
        {
          text: "Unverified Banner",
          bounds: [500, 100, 140, 30],
          ax_actionable: false,
        },
      ],
    });
    const ax = makeAx("t1", 1, [
      {
        n: 3,
        role: "AXButton",
        name: "Preferences",
        bounds: [100, 100, 100, 30],
        actions: ["AXPress"],
        ax_identifier: "btn.prefs",
      },
      {
        // Keep this name outside the Guardian vocabulary to isolate the
        // default button and Cmd+Return shortcut checks.
        n: 4,
        role: "AXButton",
        name: "\u4e0b\u4e00\u6b65",
        bounds: [300, 100, 80, 30],
        actions: ["AXPress"],
        is_default: true,
        shortcut: "cmd+return",
      },
      {
        n: 5,
        role: "AXButton",
        name: "Continue",
        bounds: [300, 200, 90, 30],
        actions: ["AXPress"],
        in_dialog: true,
      },
    ]);

    // Low-risk unique AX control resolves locally in Tier-0.
    const okAx = resolveTier0Command({
      userText: 'click "Preferences"',
      mode: "drive",
      coordinateSpace: "pixels",
      frameMeta: meta,
      axElements: ax,
    });
    expect(okAx?.source).toBe("tier0_ax");
    expect(okAx?.lines[0]).toBe("press #3");

    // The current-frame hit includes enabled, dialog and shortcut evidence.
    const okOcr = resolveTier0Command({
      userText: 'click "Play as guest"',
      mode: "drive",
      coordinateSpace: "pixels",
      frameMeta: meta,
      axElements: ax,
    });
    expect(okOcr?.source).toBe("tier0_ocr");
    expect(okOcr?.lines[0]).toMatch(/^click \d+ \d+ left$/);

    // OCR labels have real extents. Do not reduce a long label to a fixed
    // radius or turn a requested highlight into a circle.
    for (const [action, shape] of [
      ["circle", "circle"],
      ["highlight", "highlight"],
    ]) {
      const plan = resolveTier0Command({
        userText: action + ' "Play as guest"',
        mode: "guide",
        coordinateSpace: "pixels",
        frameMeta: meta,
        axElements: undefined,
      });
      const parser = new LineParser({
        coordinateSpace: "pixels",
        maxWidth: 1440,
        maxHeight: 900,
      });
      const line = parser.push(plan?.lines[0] + "\n")[0];
      expect(line).toMatchObject({
        ok: true,
        command: {
          verb: shape,
          rect: [500, 400, 140, 40],
          text: "Play as guest",
        },
      });
    }

    // Unverified OCR hit (`ax_actionable: false`) MUST escalate.
    expect(
      resolveTier0Command({
        userText: 'click "Unverified Banner"',
        mode: "drive",
        coordinateSpace: "pixels",
        frameMeta: meta,
        axElements: ax,
      }),
    ).toBeUndefined();

    // A localized default button must escalate to Tier-1.
    expect(
      resolveTier0Command({
        userText: 'click "\u4e0b\u4e00\u6b65"',
        mode: "drive",
        coordinateSpace: "pixels",
        frameMeta: meta,
        axElements: ax,
      }),
    ).toBeUndefined();

    // Dialog button (`in_dialog: true`) MUST escalate to Tier-1.
    expect(
      resolveTier0Command({
        userText: 'click "Continue"',
        mode: "drive",
        coordinateSpace: "pixels",
        frameMeta: meta,
        axElements: ax,
      }),
    ).toBeUndefined();

    // Historical risky-label LRU: once FastDecider marks an element risky,
    // SafetyGate remembers it across tree renumberings and monotonically raises risk!
    let fastDeciderScore = 0.85;
    const gate = new SafetyGate({
      fastDecider: {
        decide: async () => ({
          score0to4: Math.round(fastDeciderScore * 4),
          risk: fastDeciderScore,
          source: "model",
          reason: "model_flagged_localized_continue",
        }),
      },
    });
    const parser = new LineParser();
    const pressEl7 = parser.parseLine("press #7");
    expect(pressEl7.ok).toBe(true);
    if (!pressEl7.ok) return;

    const localizedContinue: AxElementEntry = {
      n: 7,
      role: "AXButton",
      name: "\u7ee7\u7eed",
      bounds: [300, 100, 80, 30],
      actions: ["AXPress"],
      ax_identifier: "mail.continue",
    };
    const v1 = await gate.assess(pressEl7.command, {
      mode: "drive",
      frontmostBundleId: "com.apple.mail",
      targetElement: localizedContinue,
    });
    expect(v1.outcome).toBe("confirm");
    expect(v1.rule).toBe("rule4_fast_decider");

    // Now the tree renumbers the element to #19 and FastDecider would return low risk:
    // SafetyGate's risky-label memory MUST still enforce `confirm`!
    fastDeciderScore = 0.1;
    const pressEl19 = parser.parseLine("press #19");
    expect(pressEl19.ok).toBe(true);
    if (!pressEl19.ok) return;
    const renumberedContinue: AxElementEntry = { ...localizedContinue, n: 19 };
    const v2 = await gate.assess(pressEl19.command, {
      mode: "drive",
      frontmostBundleId: "com.apple.mail",
      targetElement: renumberedContinue,
    });
    expect(v2.outcome).toBe("confirm");
    expect(v2.reason).toBe("high_risk_element_memory");
  });

  it("P0.4 & P1.10: accepts local done ONLY for confirmed open/set_value/menu on single-action step 1; keeps verification turn for click, multi-step, or missing post_state; gates new verbs on capabilities", async () => {
    const seenInputs: PlannerTurnInput[] = [];
    let scriptStep = 0;
    const model: ModelAdapter = {
      id: "stage2-scripted",
      provider: "fake",
      model: "stage2-v1",
      supportsVision: true,
      async *planStream(input: PlannerTurnInput): AsyncIterable<string> {
        seenInputs.push(input);
        scriptStep += 1;
        if (input.userText === "Open Calculator") {
          yield 'open "Calculator"\n';
          yield 'done "Opened Calculator"\n';
        } else if (input.userText === "Click button") {
          if (scriptStep === 1) {
            yield "click 100 100 left\n";
            yield 'done "Clicked"\n';
          } else {
            yield 'done "Verified click"\n';
          }
        } else if (input.userText === "Use menu") {
          if (scriptStep === 1) {
            yield 'menu "File > New"\n';
            yield 'done "Created new"\n';
          } else {
            yield 'done "Fallback after unsupported verb"\n';
          }
        }
      },
    };

    const engine = new SkydiveEngine({
      modelAdapter: model,
      awaitCommandResults: true,
      settings: {
        mode: "drive",
        instantCommandsEnabled: false,
      },
      settleTimeoutMs: 80,
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["post_state", "roi_frame", "ax_delta_stable_ids", "menu"],
    });
    const receivedCommands: Array<{ cmdId: string; verb: string }> = [];
    client.on("message", (msg: SkydiveEnvelope) => {
      if (msg.type === "computer.commands") {
        const d = msg.data as {
          cmd_id: string;
          cmds: Array<{ verb: string }>;
        };
        const verb = d.cmds[0]?.verb ?? "";
        receivedCommands.push({ cmdId: d.cmd_id, verb });
        if (verb === "open") {
          client.sendJson("computer.command.results", {
            cmd_id: d.cmd_id,
            ok: true,
            post_state: { app_activated: "com.apple.calculator" },
          });
        } else if (verb === "click") {
          client.sendJson("computer.command.results", {
            cmd_id: d.cmd_id,
            ok: true,
            post_state: { focus_changed: true },
          });
          client.sendJson("media.frame.meta", makeFrameMeta(2));
          client.sendBinary(
            BINARY_KIND_JPEG,
            Date.now(),
            2,
            new Uint8Array(512).fill(2),
          );
        } else if (verb === "menu") {
          client.sendJson("computer.command.results", {
            cmd_id: d.cmd_id,
            ok: true,
            post_state: { menu_invoked: true },
          });
        }
      }
    });
    await client.connect();
    await waitFor(() => engine.getStatus().companionConnected);

    try {
      const jpeg = new Uint8Array(512).fill(1);
      const roiJpeg = new Uint8Array(256).fill(9);
      client.sendJson(
        "media.frame.meta",
        makeFrameMeta(1, { roi_rect: [200, 150, 320, 240] }),
      );
      client.sendBinary(BINARY_KIND_JPEG, Date.now(), 1, jpeg);
      client.sendBinary(BINARY_KIND_ROI_JPEG, Date.now(), 1, roiJpeg);
      await waitFor(
        () => engine.frameRing.latestComplete()?.roiJpeg !== undefined,
      );

      // 1. Confirmed single-action `open` with matching `post_state.app_activated`
      // completes in 1 VLM turn (0 extra verification turn!) + receives Foveated ROI.
      scriptStep = 0;
      const openRes = await engine.runTurn("Open Calculator", {
        requiresVision: true,
        maxTurns: 4,
        singleActionConfirmed: true,
      });
      expect(openRes.ok).toBe(true);
      expect(openRes.telemetry?.turnsUsed).toBe(1);
      expect(openRes.doneSummary).toBe("Opened Calculator");
      expect(seenInputs[0]?.roiJpeg?.byteLength).toBe(256);
      expect(seenInputs[0]?.roiRect).toEqual([200, 150, 320, 240]);

      // 2. `click` is NEVER eligible for local done acceptance -> forces 2nd verification turn!
      scriptStep = 0;
      const clickRes = await engine.runTurn("Click button", {
        requiresVision: true,
        maxTurns: 4,
        singleActionConfirmed: true,
      });
      expect(clickRes.ok).toBe(true);
      expect(clickRes.telemetry?.turnsUsed).toBe(2);

      // 3. Confirmed `menu` on capability-advertised companion completes in 1 turn!
      scriptStep = 0;
      const menuRes = await engine.runTurn("Use menu", {
        requiresVision: true,
        maxTurns: 4,
        singleActionConfirmed: true,
      });
      expect(menuRes.ok).toBe(true);
      expect(menuRes.telemetry?.turnsUsed).toBe(1);
      expect(receivedCommands.some((c) => c.verb === "menu")).toBe(true);

      // 4. Immutable constant `system` prompt across empty vs non-empty AX lists.
      const pEmpty = buildFencedPlannerPrompt({
        turnId: "t1",
        userText: "Test",
        mode: "drive",
        coordinateSpace: "pixels",
      });
      const pWithAx = buildFencedPlannerPrompt({
        turnId: "t2",
        userText: "Test",
        mode: "drive",
        coordinateSpace: "pixels",
        axElements: makeAx("ta", 1, [
          {
            n: 1,
            role: "AXButton",
            name: "OK",
            bounds: [10, 10, 40, 20],
            actions: ["AXPress"],
          },
        ]),
      });
      expect(pEmpty.system).toBe(pWithAx.system);
      expect(pEmpty.user).toContain(
        "No accessibility element refs (like #3) are available",
      );
      expect(pEmpty.user).toContain("never emit #3 or any #ref");
      expect(pWithAx.user).not.toContain(
        "No accessibility element refs (like #3) are available",
      );
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("P1.1 & P1.2: Speech Hold sends computer.hold with hold_epoch and discards stale pending lines + replans after >800ms hold", async () => {
    let virtualNow = 1_000;
    let modelCalls = 0;
    const model: ModelAdapter = {
      id: "hold-test-model",
      provider: "fake",
      model: "hold-v1",
      supportsVision: true,
      async *planStream(): AsyncIterable<string> {
        modelCalls += 1;
        if (modelCalls === 1) {
          yield "move 100 100\n";
          yield "move 200 200\n";
        } else {
          yield 'done "Replanned after stale hold"\n';
        }
      },
    };

    const engine = new SkydiveEngine({
      modelAdapter: model,
      awaitCommandResults: true,
      nowMs: () => virtualNow,
      settings: { mode: "drive", instantCommandsEnabled: false },
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["hold_epoch"],
    });
    const holdMessages: Array<{ hold_epoch: number; held: boolean }> = [];
    const dispatchedLines: string[] = [];
    let releaseFirstCmd!: () => void;

    client.on("message", (msg: SkydiveEnvelope) => {
      if (msg.type === "computer.hold") {
        holdMessages.push(msg.data as { hold_epoch: number; held: boolean });
      } else if (msg.type === "computer.commands") {
        const d = msg.data as { cmd_id: string; cmds: Array<{ line: string }> };
        dispatchedLines.push(d.cmds[0]?.line ?? "");
        if (dispatchedLines.length === 1) {
          releaseFirstCmd = () => {
            client.sendJson("computer.command.results", {
              cmd_id: d.cmd_id,
              ok: true,
            });
          };
        } else {
          client.sendJson("computer.command.results", {
            cmd_id: d.cmd_id,
            ok: true,
          });
        }
      }
    });
    await client.connect();
    await waitFor(() => engine.getStatus().companionConnected);

    try {
      const turnPromise = engine.runTurn("Two moves", {
        requiresVision: false,
        maxTurns: 3,
      });
      await waitFor(() => dispatchedLines.length === 1);

      // Engage Speech Hold -> Swift receives computer.hold { hold_epoch: 1, held: true }.
      expect(engine.planner.holdExecution("speech_onset")).toBe(true);
      await waitFor(() => holdMessages.length === 1);
      expect(holdMessages[0]).toEqual({ hold_epoch: 1, held: true });

      // Finish command 1 while held; command 2 stays queued.
      releaseFirstCmd();
      await new Promise((r) => setTimeout(r, 25));
      expect(dispatchedLines).toEqual(["move 100 100"]);

      // Hold lasts 950ms (> 800ms stale threshold) -> releaseHold discards command 2
      // and forces a fresh replan turn!
      virtualNow += 950;
      engine.planner.releaseHold();
      await waitFor(() => holdMessages.length === 2);
      expect(holdMessages[1]).toEqual({ hold_epoch: 1, held: false });

      const result = await turnPromise;
      expect(result.ok).toBe(true);
      expect(result.doneSummary).toBe("Replanned after stale hold");
      // Stale command 2 ("move 200 200") MUST NOT have run!
      expect(dispatchedLines).toEqual(["move 100 100"]);
      expect(modelCalls).toBe(2);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("P1.4: XaiRealtimeVoiceSession queues follow-up response.create until active response.done and emits at most one function_call_output per call_id", async () => {
    const receivedJson: Array<Record<string, unknown>> = [];
    let activeSocket: net.Socket | undefined;
    const server = net.createServer((socket) => {
      activeSocket = socket;
      let upgraded = false;
      let headBuf = Buffer.alloc(0);
      const decoder = new WebSocketFrameDecoder({ requireMasked: true });
      socket.on("data", (chunk: Buffer) => {
        if (!upgraded) {
          headBuf = Buffer.concat([headBuf, chunk]);
          const head = parseHttpUpgradeRequest(headBuf);
          if (!head) return;
          const accept = computeAcceptKey(
            head.headers["sec-websocket-key"] ?? "",
          );
          socket.write(
            [
              "HTTP/1.1 101 Switching Protocols",
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Accept: ${accept}`,
              "",
              "",
            ].join("\r\n"),
          );
          upgraded = true;
          if (head.remainder.byteLength > 0) handleFrames(head.remainder);
          return;
        }
        handleFrames(chunk);
      });
      function handleFrames(buf: Buffer): void {
        for (const f of decoder.push(buf)) {
          if (f.opcode === OPCODE_TEXT) {
            const parsed = JSON.parse(f.payload.toString("utf8")) as Record<
              string,
              unknown
            >;
            receivedJson.push(parsed);
            if (parsed.type === "session.update") {
              socket.write(
                encodeWebSocketFrame(
                  OPCODE_TEXT,
                  Buffer.from(JSON.stringify({ type: "session.updated" })),
                  false,
                ),
              );
            }
          } else if (f.opcode === OPCODE_CLOSE) {
            socket.end(encodeCloseFrame(1000, "", false));
          }
        }
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    const sendEvt = (evt: Record<string, unknown>): void => {
      activeSocket?.write(
        encodeWebSocketFrame(
          OPCODE_TEXT,
          Buffer.from(JSON.stringify(evt)),
          false,
        ),
      );
    };

    const session = new XaiRealtimeVoiceSession({
      sessionId: "s-p14",
      generation: 1,
      apiKey: "xai-test",
      webSocketUrl: `ws://127.0.0.1:${port}/v1/realtime`,
      allowInsecureLoopbackWsForTesting: true,
      getUserMode: () => "drive",
      onAudioDelta: () => undefined,
      onExecuteTurn: async () => ({
        turnId: "t-fast",
        ok: true,
        records: [],
        parseErrors: [],
      }),
      onStopRequested: () => undefined,
    });

    try {
      await session.connect();
      sendEvt({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-1",
        transcript: "Open Calculator",
      });
      sendEvt({ type: "response.created", response: { id: "resp-active" } });
      sendEvt({
        type: "response.function_call_arguments.done",
        response_id: "resp-active",
        call_id: "call-1",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "Open Calculator",
          user_requested_action: true,
        }),
      });

      // Tool finishes immediately while `resp-active` has NOT sent `response.done` yet!
      await waitFor(() =>
        receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-1",
        ),
      );
      await new Promise((r) => setTimeout(r, 25));

      // `response.create` MUST be held back until `response.done` arrives!
      expect(receivedJson.some((m) => m.type === "response.create")).toBe(
        false,
      );

      // Now `response.done` arrives -> queued `response.create` flushes immediately!
      sendEvt({
        type: "response.done",
        response: { id: "resp-active", status: "completed" },
      });
      await waitFor(() =>
        receivedJson.some((m) => m.type === "response.create"),
      );
      expect(
        receivedJson.filter((m) => m.type === "response.create"),
      ).toHaveLength(1);
    } finally {
      await session.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("P1.10: LineParser parses menu, set_value, select, scroll_to cleanly and PlannerLoop blocks them when companion lacks capability", async () => {
    const parser = new LineParser();
    expect(parser.parseLine('menu "File > New Window"')).toMatchObject({
      ok: true,
      command: { verb: "menu", text: "File > New Window" },
    });
    expect(parser.parseLine('set_value #4 "hello"')).toMatchObject({
      ok: true,
      command: { verb: "set_value", elementIndex: 4, text: "hello" },
    });
    expect(parser.parseLine("select #9")).toMatchObject({
      ok: true,
      command: { verb: "select", elementIndex: 9 },
    });
    expect(parser.parseLine("scroll_to #12")).toMatchObject({
      ok: true,
      command: { verb: "scroll_to", elementIndex: 12 },
    });

    // Companion advertises NO `menu` capability -> PlannerLoop must never send it!
    const engine = new SkydiveEngine({
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ['menu "File > New"'],
      }),
      settings: { mode: "drive", instantCommandsEnabled: false },
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: [],
    });
    const sentVerbs: string[] = [];
    client.on("message", (m: SkydiveEnvelope) => {
      if (m.type === "computer.commands") {
        const d = m.data as { cmds: Array<{ verb: string }> };
        for (const c of d.cmds) sentVerbs.push(c.verb);
      }
    });
    await client.connect();
    await waitFor(() => engine.getStatus().companionConnected);
    try {
      const res = await engine.runTurn("Use menu", {
        requiresVision: false,
        maxTurns: 1,
      });
      expect(res.ok).toBe(false);
      expect(sentVerbs).toEqual([]);
    } finally {
      await client.close();
      await engine.stop();
    }
  });
});

describe("AX delta limits", () => {
  it("replaces an oversized delta with a bounded summary and restarts from a complete snapshot", () => {
    const differ = new AXTreeDiffer();
    const render = (seq: number, start: number) =>
      differ.render({
        ax: makeAx(
          "table-" + seq,
          seq,
          Array.from({ length: 100 }, (_, offset) => ({
            n: start + offset,
            role: "AXButton",
            name: "Current " + (start + offset) + " " + "x".repeat(80),
            bounds: [10, offset, 100, 40] as const,
            actions: ["AXPress"],
          })),
        ),
        frameMeta: makeFrameMeta(seq),
        space: "pixels",
        maxElements: 140,
        formatLine: formatAxElementLine,
        stableIdsCapable: true,
      });
    expect(render(1, 1).keyframeReason).toBe("initial");
    const summary = render(2, 101);
    expect(summary.keyframeReason).toBe("delta_budget");
    expect(summary.isDelta).toBe(false);
    expect(summary.body).toContain("100 inserted, 0 updated, 100 removed");
    expect(summary.body).toContain("#101 AXButton");
    expect(summary.body).not.toContain("#1 AXButton");
    expect(summary.body.length).toBeLessThanOrEqual(8192);
    const complete = render(3, 101);
    expect(complete.isDelta).toBe(false);
    expect(complete.body).toContain("#200 AXButton");
  });
});
