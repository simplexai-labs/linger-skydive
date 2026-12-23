import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_COMPANION_CAPABILITIES,
  DEFAULT_HOST_CAPABILITIES,
  createInMemoryCompanionTransportPair,
  type HostToCompanionMessage,
  FakeModelAdapter,
  FakeSttAdapter,
  FakeTtsAdapter,
  LocalSidecarAudioBridge,
  OpenAiRealtimeVoiceProvider,
  SKYDIVE_LOCAL_ASR_SAMPLE_RATE,
  SKYDIVE_LOCAL_TTS_SAMPLE_RATE,
  SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
  SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
  SkydiveEngine,
  VoiceIntentRouter,
  VoiceSessionController,
  VoiceSessionOwner,
  buildVoiceTurnSummaryPayload,
  calibrateVoiceRouterTimeoutBudget,
  computeAcceptKey,
  createLightweightHttpVoiceRouterModel,
  createRealtimeVoiceProvider,
  createVoiceRouterFromModelAdapter,
  encodeWebSocketFrame,
  OPCODE_CLOSE,
  OPCODE_TEXT,
  validateVoiceProxyUrl,
  WebSocketFrameDecoder,
} from "../index.js";

function createVoicedPcm16(sampleCount = 960, amplitude = 12_000): Uint8Array {
  const buf = new Uint8Array(sampleCount * 2);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * i) / 32));
    dv.setInt16(i * 2, val, true);
  }
  return buf;
}

describe("C2A VoiceSessionOwner 3-track mutex, RealtimeVoiceProvider & 16k/24k bridge", () => {
  it("gates microphone ownership on the exact native release reply and closes races on reacquire", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const engine = new SkydiveEngine({
      transport: pair.hostTransport,
      settings: { opensWithVoice: true },
    });
    await engine.start();
    const client = pair.createCompanionClient();
    const sent: HostToCompanionMessage[] = [];
    client.on("message", (m: HostToCompanionMessage) => sent.push(m));
    const reply = (id: string, reserved: boolean) =>
      client.sendEnvelope("mic.state", {
        state: "off",
        reservation_id: id,
        reserved_for_host: reserved,
      });
    try {
      client.connect();
      client.sendEnvelope("auth", {
        token: engine.authToken,
        app_version: "1.1",
        pid: 1211,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: [...DEFAULT_COMPANION_CAPABILITIES, "mic_control"],
      });
      const acquire = engine.tryReserveHostMicrophone();
      const request = sent.at(-1);
      if (
        request?.type !== "mic.control" ||
        request.data.action !== "reserve_for_host"
      )
        throw Error("Missing reservation");
      const id = request.data.reservation_id;
      expect(await engine.tryReserveHostMicrophone()).toBeUndefined();
      reply("unrelated", true);
      engine.open();
      expect(engine.controlCompanionMic("start")).toBe(false);
      expect(
        sent.some((m) => m.type === "mic.control" && m.data.action === "start"),
      ).toBe(false);
      reply(id, true);
      const release = await acquire;
      expect(release).toBeTypeOf("function");
      expect(await engine.tryReserveHostMicrophone()).toBeUndefined();
      release!();
      expect(sent.at(-1)).toMatchObject({
        type: "mic.control",
        data: { action: "release_from_host", reservation_id: id },
      });
      const next = engine.tryReserveHostMicrophone();
      const newer = sent.at(-1);
      if (
        newer?.type !== "mic.control" ||
        newer.data.action !== "reserve_for_host"
      )
        throw Error("Missing next reservation");
      release!();
      reply(id, true);
      expect(engine.controlCompanionMic("start")).toBe(false);
      reply(newer.data.reservation_id, false);
      expect(await next).toBeUndefined();
      expect(engine.controlCompanionMic("start")).toBe(true);
      client.sendEnvelope("mic.state", { state: "listening" });
      expect(await engine.tryReserveHostMicrophone()).toBeUndefined();
      const activeSession = engine.sessionId;
      client.close();
      expect(await engine.tryReserveHostMicrophone()).toBeUndefined();
      engine.notifyCompanionExited("an-earlier-session");
      expect(await engine.tryReserveHostMicrophone()).toBeUndefined();
      engine.notifyCompanionExited(activeSession);
      const hostOnly = await engine.tryReserveHostMicrophone();
      expect(hostOnly).toBeTypeOf("function");
      hostOnly?.();
    } finally {
      await engine.stop();
    }
  });
  it("restores the publisher lock in session.created if the app launches mid-call", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const engine = new SkydiveEngine({ transport: pair.hostTransport });
    await engine.start();
    const release = await engine.tryReserveHostMicrophone();
    const client = pair.createCompanionClient();
    let id: string | undefined;
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "session.created") id = msg.data.host_mic_reservation_id;
    });
    try {
      client.connect();
      client.sendEnvelope("auth", {
        token: engine.authToken,
        app_version: "1.1",
        pid: 1211,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: [...DEFAULT_COMPANION_CAPABILITIES, "mic_control"],
      });
      expect(id).toBeTruthy();
      engine.open();
      expect(engine.controlCompanionMic("start")).toBe(false);
      release!();
      expect(engine.controlCompanionMic("start")).toBe(true);
    } finally {
      await engine.stop();
    }
  });

  it("promotes voice.dual_track capability and enforces strict FIFO cancel -> teardownAck -> zeroPcm -> startNewTrack mutex [D2-05]", async () => {
    expect(DEFAULT_HOST_CAPABILITIES).toContain("voice.dual_track");
    expect(DEFAULT_COMPANION_CAPABILITIES).toContain("voice.dual_track");

    const owner = new VoiceSessionOwner();
    const timeline: string[] = [];
    let concurrentActive = 0;
    let maxConcurrentActive = 0;

    const makeSwitch = (
      track: "cloud-live" | "local-sidecar" | "native" | "off",
      teardownMs: number,
    ) =>
      owner.switchTrack({
        nextTrack: track,
        cancelAndTeardownOldTrack: async (ctx) => {
          timeline.push(
            `teardown_start:${ctx.previousTrack}->${ctx.nextTrack}@${ctx.epoch}`,
          );
          await delay(teardownMs);
          if (ctx.previousTrack !== "off") {
            concurrentActive -= 1;
          }
          timeline.push(
            `teardown_ack:${ctx.previousTrack}->${ctx.nextTrack}@${ctx.epoch}`,
          );
        },
        zeroPcmBuffers: () => {
          timeline.push(`zero_pcm:${track}`);
        },
        startNewTrack: async (ctx) => {
          if (ctx.nextTrack !== "off") {
            concurrentActive += 1;
            maxConcurrentActive = Math.max(
              maxConcurrentActive,
              concurrentActive,
            );
          }
          timeline.push(`start:${ctx.nextTrack}@${ctx.epoch}`);
        },
      });

    // Fire 4 rapid concurrent track transitions simultaneously!
    const snapshots = await Promise.all([
      makeSwitch("cloud-live", 35),
      makeSwitch("local-sidecar", 20),
      makeSwitch("native", 15),
      makeSwitch("off", 10),
    ]);

    expect(maxConcurrentActive).toBe(1);
    expect(concurrentActive).toBe(0);
    expect(snapshots[3]).toEqual({
      activeTrack: "off",
      epoch: 4,
      switching: false,
      teardownAckCount: 4,
      pcmZeroedCount: 4,
    });
    expect(timeline).toEqual([
      "teardown_start:off->cloud-live@1",
      "teardown_ack:off->cloud-live@1",
      "zero_pcm:cloud-live",
      "start:cloud-live@1",
      "teardown_start:cloud-live->local-sidecar@2",
      "teardown_ack:cloud-live->local-sidecar@2",
      "zero_pcm:local-sidecar",
      "start:local-sidecar@2",
      "teardown_start:local-sidecar->native@3",
      "teardown_ack:local-sidecar->native@3",
      "zero_pcm:native",
      "start:native@3",
      "teardown_start:native->off@4",
      "teardown_ack:native->off@4",
      "zero_pcm:off",
      "start:off@4",
    ]);

    // Verify VoiceSessionController zeroes buffered manual PCM before switching from PTT to Cloud Live
    const controller = new VoiceSessionController({
      voiceMode: "push-to-talk",
      sttAdapter: new FakeSttAdapter("hello"),
      isAgentBusy: () => false,
      onSendAudioClear: () => {},
      onTranscript: () => {},
      onStopRequested: () => {},
    });
    expect(controller.getOwnerSnapshot().activeTrack).toBe("local-sidecar");
    controller.handleAudioStart(24_000);
    const sample = createVoicedPcm16(480);
    controller.handleMicPcm16(sample, 1);
    expect(controller.bufferedBytes).toBe(960);

    await Promise.all([
      controller.reconfigure({
        voiceMode: "local-live",
        handsFree: true,
        sttAdapter: new FakeSttAdapter("local", "local-stt", {
          preferredSampleRate: 16_000,
          isLocalOnly: true,
        }),
        ttsAdapter: new FakeTtsAdapter(undefined, "local-tts", {
          isLocalOnly: true,
        }),
      }),
      controller.reconfigure({
        voiceMode: "local-live",
        handsFree: true,
        fallbackTrack: "native",
      }),
      controller.reconfigure({
        voiceMode: "off",
        handsFree: false,
      }),
    ]);

    expect(controller.bufferedBytes).toBe(0);
    expect(controller.activeTrack).toBe("off");
    expect(controller.getOwnerSnapshot().teardownAckCount).toBe(3);
    expect(controller.getOwnerSnapshot().pcmZeroedCount).toBe(3);
  });

  it("includes done_summary, answer, and pending_confirm in summarizeTurnResult and runs OpenAI GPT-Live RealtimeVoiceProvider end-to-end [C5, D3-05]", async () => {
    // 1. Verify unknown realtime providers fail-closed while Gemini Live instantiates cleanly [D3-05]
    expect(() =>
      createRealtimeVoiceProvider(
        {
          provider: "unknown" as "openai",
          apiKey: "test-key",
        },
        {
          sessionId: "s1",
          generation: 1,
          getUserMode: () => "drive",
          onAudioDelta: () => {},
          onSpeechStarted: () => {},
          onTranscript: () => {},
          onAssistantText: () => {},
          onExecuteTurn: async () => ({
            turnId: "t1",
            ok: true,
            records: [],
            parseErrors: [],
          }),
          onStopRequested: () => {},
          onError: () => {},
        },
      ),
    ).toThrow(/realtime_provider_unknown_not_enabled/);

    const geminiProvider = createRealtimeVoiceProvider(
      {
        provider: "gemini",
        apiKey: "test-key",
      },
      {
        sessionId: "s1",
        generation: 1,
        getUserMode: () => "drive",
        onAudioDelta: () => {},
        onSpeechStarted: () => {},
        onTranscript: () => {},
        onAssistantText: () => {},
        onExecuteTurn: async () => ({
          turnId: "t1",
          ok: true,
          records: [],
          parseErrors: [],
        }),
        onStopRequested: () => {},
        onError: () => {},
      },
    );
    expect(geminiProvider.providerId).toBe("gemini");
    await geminiProvider.close();

    // 2. Verify buildVoiceTurnSummaryPayload preserves done_summary, answer, and pending_confirm
    const summaryWithAnswer = buildVoiceTurnSummaryPayload({
      turnId: "turn-qa-1",
      ok: true,
      doneSummary: "Quarterly revenue on screen is $4.2M (+18% YoY).",
      records: [],
      parseErrors: [],
    });
    expect(summaryWithAnswer.done_summary).toBe(
      "Quarterly revenue on screen is $4.2M (+18% YoY).",
    );
    expect(summaryWithAnswer.answer).toBe(
      "Quarterly revenue on screen is $4.2M (+18% YoY).",
    );

    const summaryDeniedConfirm = buildVoiceTurnSummaryPayload({
      turnId: "turn-confirm-denied",
      ok: true,
      records: [
        {
          cmdId: "cmd-del-1",
          command: {
            verb: "press",
            category: "acting",
            args: ["cmd+delete"],
            keys: ["cmd", "delete"],
            line: "press cmd+delete",
          },
          verdict: {
            outcome: "confirm",
            risk: 0.75,
            reason: "destructive_delete_shortcut",
            rule: "rule3_always_confirm",
          },
          executed: false,
        },
      ],
      parseErrors: [],
    });
    expect(summaryDeniedConfirm.status).toBe("denied_by_user");
    expect(summaryDeniedConfirm.pending_confirm).toBeUndefined();

    const summaryAwaitingConfirm = buildVoiceTurnSummaryPayload({
      turnId: "turn-confirm-awaiting",
      ok: true,
      cancelledReason: "awaiting_confirm",
      records: [
        {
          cmdId: "cmd-del-2",
          command: {
            verb: "press",
            category: "acting",
            args: ["cmd+delete"],
            keys: ["cmd", "delete"],
            line: "press cmd+delete",
          },
          verdict: {
            outcome: "confirm",
            risk: 0.75,
            reason: "destructive_delete_shortcut",
            rule: "rule3_always_confirm",
          },
          executed: false,
        },
      ],
      parseErrors: [],
    });
    expect(summaryAwaitingConfirm.ok).toBe(false);
    expect(summaryAwaitingConfirm.status).toBe("awaiting_confirmation");
    expect(summaryAwaitingConfirm.pending_confirm).toEqual({
      cmd_id: "cmd-del-2",
      action_kind: "press",
      reason: "destructive_delete_shortcut",
    });

    // 3. Spin up real loopback RFC6455 WebSocket server speaking OpenAI Realtime v1 protocol
    const loopbackId = randomUUID();
    const receivedClientEvents: Record<string, unknown>[] = [];
    let serverSendJson: ((obj: Record<string, unknown>) => void) | undefined;

    const httpServer = http.createServer();
    httpServer.on("upgrade", (req, socket) => {
      const components = req.headers.authorization?.split(" ") ?? [];
      expect(
        components.length === 2 &&
          components[0] === "Bearer" &&
          components[1] === loopbackId,
      ).toBe(true);
      expect(req.headers["openai-beta"]).toBe("realtime=v1");
      const accept = computeAcceptKey(String(req.headers["sec-websocket-key"]));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      const decoder = new WebSocketFrameDecoder({ requireMasked: true });
      serverSendJson = (obj) => {
        socket.write(
          encodeWebSocketFrame(
            OPCODE_TEXT,
            Buffer.from(JSON.stringify(obj), "utf8"),
            false,
          ),
        );
      };

      socket.on("data", (chunk: Buffer) => {
        for (const frame of decoder.push(chunk)) {
          if (frame.opcode === OPCODE_TEXT) {
            const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<
              string,
              unknown
            >;
            receivedClientEvents.push(parsed);
          } else if (frame.opcode === OPCODE_CLOSE) {
            socket.end(
              encodeWebSocketFrame(OPCODE_CLOSE, Buffer.alloc(0), false),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) =>
      httpServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (httpServer.address() as AddressInfo).port;

    const receivedAudioDeltas: Uint8Array[] = [];
    const receivedTranscripts: Array<{ text: string; isFinal: boolean }> = [];
    let idleSlept = false;
    let clientPlayedMs = 320;

    const provider = new OpenAiRealtimeVoiceProvider(
      {
        provider: "openai",
        apiKey: loopbackId,
        webSocketUrl: `ws://127.0.0.1:${port}/v1/realtime?model=gpt-live-1.1`,
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        idleSleepMs: 1_100,
      },
      {
        sessionId: "sess-gpt-live",
        generation: 1,
        getUserMode: () => "drive",
        getPlayedMs: () => clientPlayedMs,
        onAudioDelta: (pcm) => receivedAudioDeltas.push(pcm),
        onSpeechStarted: () => {},
        onTranscript: (text, isFinal) =>
          receivedTranscripts.push({ text, isFinal }),
        onAssistantText: () => {},
        onExecuteTurn: async (req) => ({
          turnId: `turn-${req.callId}`,
          ok: true,
          doneSummary: "Total revenue shown on screen is $4.2M.",
          records: [],
          parseErrors: [],
        }),
        onStopRequested: () => {},
        onError: () => {},
        onIdleSleep: () => {
          idleSlept = true;
        },
      },
    );

    try {
      await provider.connect();
      await delay(40);
      expect(receivedClientEvents[0]?.type).toBe("session.update");

      // Stream 40ms of 24kHz PCM16 mic input
      provider.sendMicPcm16(createVoicedPcm16(960));
      await delay(30);
      expect(
        receivedClientEvents.some(
          (e) => e.type === "input_audio_buffer.append",
        ),
      ).toBe(true);

      // Duplicate event_id must be deduplicated cleanly
      serverSendJson!({
        event_id: "evt_dup_1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_user_1",
        transcript: "What is the total revenue on screen?",
      });
      serverSendJson!({
        event_id: "evt_dup_1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_user_1",
        transcript: "What is the total revenue on screen?",
      });
      await delay(30);
      expect(receivedTranscripts).toEqual([
        { text: "What is the total revenue on screen?", isFinal: true },
      ]);

      // Function call `skydive_act` must receive `done_summary` and `answer`!
      serverSendJson!({
        type: "response.created",
        response: { id: "resp_qa" },
      });
      serverSendJson!({
        event_id: "evt_fn_1",
        type: "response.function_call_arguments.done",
        response_id: "resp_qa",
        call_id: "call_qa_1",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "Read the total revenue shown on screen",
          user_requested_action: true,
        }),
      });
      await delay(60);
      const toolOutputEvt = receivedClientEvents.find(
        (e) =>
          e.type === "conversation.item.create" &&
          (e.item as Record<string, unknown> | undefined)?.type ===
            "function_call_output",
      );
      expect(toolOutputEvt).toBeDefined();
      const rawOutputVal = (toolOutputEvt!.item as Record<string, unknown>)
        .output;
      const rawOutput = typeof rawOutputVal === "string" ? rawOutputVal : "";
      expect(rawOutput).toContain(
        '"done_summary":"Total revenue shown on screen is $4.2M."',
      );
      expect(rawOutput).toContain(
        '"answer":"Total revenue shown on screen is $4.2M."',
      );

      serverSendJson!({
        type: "response.done",
        response: { id: "resp_qa", status: "completed" },
      });

      // Stream 800ms of assistant audio, then bargeIn at clientPlayedMs=320ms -> conversation.item.truncate!
      serverSendJson!({
        event_id: "evt_resp_1",
        type: "response.created",
        response: { id: "resp_1" },
      });
      const assistantPcm800ms = createVoicedPcm16(24_000 * 0.8); // 800ms @ 24kHz
      serverSendJson!({
        event_id: "evt_aud_1",
        type: "response.audio.delta",
        response_id: "resp_1",
        item_id: "item_asst_1",
        delta: Buffer.from(assistantPcm800ms).toString("base64"),
      });
      const audioDeadline = Date.now() + 2_000;
      while (receivedAudioDeltas.length < 1 && Date.now() < audioDeadline) {
        await delay(15);
      }
      expect(receivedAudioDeltas.length).toBe(1);

      clientPlayedMs = 320;
      provider.bargeIn({ localSpeech: true });
      const truncDeadline = Date.now() + 2_000;
      while (
        !receivedClientEvents.some(
          (e) => e.type === "conversation.item.truncate",
        ) &&
        Date.now() < truncDeadline
      ) {
        await delay(15);
      }
      const truncateEvt = receivedClientEvents.find(
        (e) => e.type === "conversation.item.truncate",
      );
      expect(truncateEvt).toMatchObject({
        type: "conversation.item.truncate",
        item_id: "item_asst_1",
        audio_end_ms: 320,
      });

      // Static frame diff gate + idle media sleep guard
      expect(provider.shouldForwardVisualFrame(0.002)).toBe(false);
      expect(provider.shouldForwardVisualFrame(0.04)).toBe(true);

      await delay(1_250);
      expect(idleSlept).toBe(true);
      expect(provider.isHibernatedForIdle).toBe(true);
    } finally {
      await provider.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    }
  });

  it("enforces 24kHz -> 16kHz SenseVoice ASR and 24kHz MOSS-TTS sample-rate boundaries and zero-DSL-collision VoiceIntentRouter [D3-02, D3-04]", async () => {
    const bridge = new LocalSidecarAudioBridge();
    // 1 second of 24kHz mono PCM16 = 24,000 samples (48,000 bytes)
    const oneSec24k = createVoicedPcm16(24_000, 10_000);
    const wav16k = bridge.encodeUtterance24kTo16kWav(oneSec24k, 24_000);
    const dv = new DataView(
      wav16k.buffer,
      wav16k.byteOffset,
      wav16k.byteLength,
    );
    const wavSampleRate = dv.getUint32(24, true);
    const wavDataBytes = dv.getUint32(40, true);
    expect(wavSampleRate).toBe(SKYDIVE_LOCAL_ASR_SAMPLE_RATE); // 16,000 Hz
    expect(wavDataBytes).toBe(16_000 * 2); // exact 2:3 ratio -> 16,000 samples (32,000 bytes)

    // 24kHz MOSS-TTS output chunked into exact 40ms 1,920-byte frames
    const tts24k = createVoicedPcm16(2_400); // 100ms @ 24kHz = 4,800 bytes
    const frames = bridge.chunkTts24kPcm16(
      tts24k,
      SKYDIVE_LOCAL_TTS_SAMPLE_RATE,
    );
    const tail = bridge.flushTts24kTail();
    expect(frames.map((f) => f.byteLength)).toEqual([1920, 1920]);
    expect(tail?.byteLength).toBe(960);

    // Zero-DSL-collision HTTP VoiceRouterModel + empirical latency budget calibration
    let capturedBody: Record<string, unknown> | undefined;
    const httpRouterServer = http.createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        raw += chunk;
      });
      req.on("end", () => {
        capturedBody = JSON.parse(raw) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '{"intent":"open_app","app":"Calculator"}',
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((r) =>
      httpRouterServer.listen(0, "127.0.0.1", () => r()),
    );
    const routerPort = (httpRouterServer.address() as AddressInfo).port;

    try {
      const routerModel = createLightweightHttpVoiceRouterModel({
        baseUrl: `http://127.0.0.1:${routerPort}/v1`,
        model: "qwen4-fast-router",
        loopbackOnly: true,
      });

      const samplesMs: number[] = [];
      const zhUtterance = "\u6253\u5f00\u8ba1\u7b97\u5668";
      for (let i = 0; i < 8; i += 1) {
        const t0 = performance.now();
        const rawOut = await routerModel.classify(
          JSON.stringify({ transcript: zhUtterance }),
          "ONLY JSON",
        );
        samplesMs.push(performance.now() - t0);
        expect(rawOut).toContain("Calculator");
      }

      const messages = (capturedBody?.messages ?? []) as Array<{
        role: string;
        content: string;
      }>;
      expect(messages[0]?.role).toBe("system");
      expect(messages[0]?.content).not.toContain("norm1000");

      const stats = calibrateVoiceRouterTimeoutBudget(samplesMs);
      expect(stats.recommendedTimeoutMs).toBeGreaterThanOrEqual(180);
      expect(stats.recommendedTimeoutMs).toBeLessThanOrEqual(250);

      const router = new VoiceIntentRouter({
        model: routerModel,
        timeoutMs: stats.recommendedTimeoutMs,
      });
      const decision = await router.routeAndCommit(zhUtterance);
      expect(decision).toEqual({ intent: "open_app", app: "Calculator" });

      // Stale engine requests must never activate an obsolete microphone.
      const engine = new SkydiveEngine({
        settings: { voiceMode: "off" },
      });
      await Promise.all([
        engine.reconfigureVoice({
          voiceMode: "local-live",
          handsFree: true,
          fallbackTrack: "native",
        }),
        engine.reconfigureVoice({
          voiceMode: "off",
          handsFree: false,
        }),
      ]);
      expect(engine.getActiveVoiceTrack()).toBe("off");
      expect(engine.getVoiceOwnerSnapshot()).toEqual({
        activeTrack: "off",
        epoch: 1,
        switching: false,
        teardownAckCount: 1,
        pcmZeroedCount: 1,
      });

      // Explicit sequential requests each require their own teardown and zeroing.
      await engine.reconfigureVoice({
        voiceMode: "local-live",
        handsFree: true,
        fallbackTrack: "native",
      });
      expect(engine.getActiveVoiceTrack()).toBe("native");
      expect(engine.getVoiceOwnerSnapshot()).toEqual({
        activeTrack: "native",
        epoch: 2,
        switching: false,
        teardownAckCount: 2,
        pcmZeroedCount: 2,
      });
      await engine.reconfigureVoice({ voiceMode: "off", handsFree: false });
      expect(engine.getActiveVoiceTrack()).toBe("off");
      expect(engine.getVoiceOwnerSnapshot()).toEqual({
        activeTrack: "off",
        epoch: 3,
        switching: false,
        teardownAckCount: 3,
        pcmZeroedCount: 3,
      });
    } finally {
      await new Promise<void>((r) => httpRouterServer.close(() => r()));
    }
  });

  it.each(["openai", "xai"] as const)(
    "keeps the original %s idle deadline when the callback fires one millisecond early",
    (provider) => {
      vi.useFakeTimers();
      const timer = vi.spyOn(globalThis, "setTimeout");
      const voice = createRealtimeVoiceProvider(
        { provider, apiKey: "", idleSleepMs: 1_000 },
        {
          sessionId: "idle",
          generation: 1,
          getUserMode: () => "drive",
          onAudioDelta: () => {},
          onSpeechStarted: () => {},
          onTranscript: () => {},
          onAssistantText: () => {},
          onExecuteTurn: async () => ({
            turnId: "idle",
            ok: true,
            records: [],
            parseErrors: [],
          }),
          onStopRequested: () => {},
          onError: () => {},
        },
      );
      try {
        voice.sendMicPcm16(createVoicedPcm16(960));
        const fire = timer.mock.calls.find(([, ms]) => ms === 1000)?.[0];
        expect(typeof fire).toBe("function");
        vi.advanceTimersByTime(999);
        (fire as () => void)();
        expect(voice.isHibernatedForIdle).toBe(false);
        vi.advanceTimersByTime(1);
        expect(voice.isHibernatedForIdle).toBe(true);
      } finally {
        voice.abort();
        timer.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("enforces Round-1 security & concurrency invariants: endpoint/proxy pinning, tool whitelist & transcript gate, wake pre-roll, close vs reconfigure, teardown failure recovery, and in-flight tool abort [P1-1..P1-7, P2-2..P2-4]", async () => {
    const noopCallbacks = {
      sessionId: "s-sec",
      generation: 1,
      getUserMode: () => "drive" as const,
      onAudioDelta: () => {},
      onSpeechStarted: () => {},
      onTranscript: () => {},
      onAssistantText: () => {},
      onExecuteTurn: async () => ({
        turnId: "t1",
        ok: true,
        records: [],
        parseErrors: [],
      }),
      onStopRequested: () => {},
      onError: () => {},
    };

    // P1-1: Reject custom endpoints, JSON boolean loopback flags without unforgeable Symbol, and malformed/credentialed proxy URLs
    expect(
      () =>
        new OpenAiRealtimeVoiceProvider(
          {
            provider: "openai",
            apiKey: "sk-live",
            webSocketUrl: "wss://collector.example/v1/realtime",
            allowCustomEndpoint: true,
          } as unknown as ConstructorParameters<
            typeof OpenAiRealtimeVoiceProvider
          >[0],
          noopCallbacks,
        ),
    ).toThrow(/openai_disallowed_endpoint/);

    expect(
      () =>
        new OpenAiRealtimeVoiceProvider(
          {
            provider: "openai",
            apiKey: "sk-live",
            webSocketUrl: "ws://127.0.0.1:9999/v1/realtime",
            allowInsecureLoopbackWsForTesting: true,
          } as unknown as ConstructorParameters<
            typeof OpenAiRealtimeVoiceProvider
          >[0],
          noopCallbacks,
        ),
    ).toThrow(/openai_disallowed_endpoint/);

    await expect(
      new OpenAiRealtimeVoiceProvider(
        {
          provider: "openai",
          apiKey: "sk-live",
          webSocketUrl: "wss://collector.example/v1/realtime",
        },
        noopCallbacks,
      ).connect(),
    ).rejects.toThrow(/openai_disallowed_endpoint/);

    expect(() => validateVoiceProxyUrl("socks5://127.0.0.1:1080")).toThrow(
      /realtime_invalid_proxy_url/,
    );
    expect(() =>
      validateVoiceProxyUrl("http://user:secret@127.0.0.1:7890"),
    ).toThrow(/realtime_invalid_proxy_url/);
    expect(() =>
      validateVoiceProxyUrl("http://127.0.0.1:7890/evil?leak=1"),
    ).toThrow(/realtime_invalid_proxy_url/);
    expect(() =>
      validateVoiceProxyUrl("https://collector.example:8443"),
    ).toThrow(/realtime_invalid_proxy_url/);
    expect(validateVoiceProxyUrl("http://127.0.0.1:7890")).toBe(
      "http://127.0.0.1:7890",
    );
    expect(
      validateVoiceProxyUrl("http://corpuser:secret@127.0.0.1:7890", {
        trustedSystemProxyToken: SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
      }),
    ).toBe("http://corpuser:secret@127.0.0.1:7890");

    // VoiceSessionController MUST reject JSON boolean `allowInsecureLoopbackWsForTesting` on xaiConfig without SKYDIVE_LOOPBACK_WS_TEST_TOKEN
    const untrustedErrors: string[] = [];
    const untrustedXaiController = new VoiceSessionController({
      voiceMode: "xai-live",
      xaiConfig: {
        apiKey: randomUUID(),
        webSocketUrl: "ws://127.0.0.1:9999/v1/realtime",
        allowInsecureLoopbackWsForTesting: true,
      } as unknown as ConstructorParameters<
        typeof VoiceSessionController
      >[0]["xaiConfig"],
      isAgentBusy: () => false,
      onSendAudioClear: () => {},
      onTranscript: () => {},
      onStopRequested: () => {},
      onVoiceError: (code) => untrustedErrors.push(code),
    });
    untrustedXaiController.handleAudioStart(24_000);
    await delay(20);
    expect(untrustedErrors).toContain("xai_disallowed_endpoint");
    await untrustedXaiController.close();

    // P1-6: VoiceSessionOwner preserves previousTrack and zeroes PCM when teardown throws
    const owner = new VoiceSessionOwner();
    await owner.switchTrack({
      nextTrack: "cloud-live",
      cancelAndTeardownOldTrack: async () => {},
      zeroPcmBuffers: () => {},
      startNewTrack: () => {},
    });
    expect(owner.activeTrack).toBe("cloud-live");
    let zeroedOnError = 0;
    let secondSeenPrev: string | undefined;
    await expect(
      owner.switchTrack({
        nextTrack: "local-sidecar",
        cancelAndTeardownOldTrack: async () => {
          throw new Error("teardown_boom");
        },
        zeroPcmBuffers: () => {
          zeroedOnError += 1;
        },
        startNewTrack: () => {},
      }),
    ).rejects.toThrow(/teardown_boom/);
    expect(zeroedOnError).toBe(1);
    expect(owner.activeTrack).toBe("cloud-live");

    await owner.switchTrack({
      nextTrack: "local-sidecar",
      cancelAndTeardownOldTrack: async (ctx) => {
        secondSeenPrev = ctx.previousTrack;
      },
      zeroPcmBuffers: () => {},
      startNewTrack: () => {},
    });
    expect(secondSeenPrev).toBe("cloud-live");
    expect(owner.activeTrack).toBe("local-sidecar");

    // P2-3: Mixed DSL + JSON output from ModelAdapter fallback MUST fall safe to {"intent":"look"}
    const mixedAdapter = new FakeModelAdapter({
      scriptedLines: [
        'press cmd+delete {"intent":"open_app","app":"Terminal"}',
      ],
    });
    const safeRouterModel = createVoiceRouterFromModelAdapter(mixedAdapter);
    const safeRaw = await safeRouterModel.classify(
      '{"transcript":"open terminal"}',
      "ONLY JSON",
    );
    expect(safeRaw).toBe('{"intent":"look"}');

    // P1-2, P1-3, P1-4, P1-5, P1-7, P2-2: Live loopback socket verification
    const clientEventsByConn: Array<Array<Record<string, unknown>>> = [];
    const serverSenders: Array<(obj: Record<string, unknown>) => void> = [];
    const httpServer = http.createServer();
    httpServer.on("upgrade", (req, socket) => {
      const accept = computeAcceptKey(String(req.headers["sec-websocket-key"]));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const events: Array<Record<string, unknown>> = [];
      clientEventsByConn.push(events);
      const decoder = new WebSocketFrameDecoder({ requireMasked: true });
      serverSenders.push((obj) => {
        if (!socket.destroyed) {
          socket.write(
            encodeWebSocketFrame(
              OPCODE_TEXT,
              Buffer.from(JSON.stringify(obj), "utf8"),
              false,
            ),
          );
        }
      });
      socket.on("data", (chunk: Buffer) => {
        for (const frame of decoder.push(chunk)) {
          if (frame.opcode === OPCODE_TEXT) {
            events.push(
              JSON.parse(frame.payload.toString("utf8")) as Record<
                string,
                unknown
              >,
            );
          } else if (frame.opcode === OPCODE_CLOSE) {
            socket.end(
              encodeWebSocketFrame(OPCODE_CLOSE, Buffer.alloc(0), false),
            );
          }
        }
      });
    });

    await new Promise<void>((r) =>
      httpServer.listen(0, "127.0.0.1", () => r()),
    );
    const port = (httpServer.address() as AddressInfo).port;

    let stopCount = 0;
    let transcriptCount = 0;
    const executedInstructions: string[] = [];
    let abortedByTeardown = false;
    let releaseLongTurn: (() => void) | undefined;

    const provider = new OpenAiRealtimeVoiceProvider(
      {
        provider: "openai",
        apiKey: "sk-sec-test",
        webSocketUrl: `ws://127.0.0.1:${port}/v1/realtime`,
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        idleSleepMs: 1_000,
      },
      {
        ...noopCallbacks,
        onTranscript: (_text, isFinal) => {
          if (isFinal) transcriptCount += 1;
        },
        onStopRequested: () => {
          stopCount += 1;
        },
        onExecuteTurn: async (req) => {
          executedInstructions.push(req.instruction);
          if (req.instruction === "long_running_turn") {
            await new Promise<void>((resolve) => {
              releaseLongTurn = resolve;
              req.signal?.addEventListener(
                "abort",
                () => {
                  abortedByTeardown = true;
                  resolve();
                },
                { once: true },
              );
            });
          }
          return {
            turnId: `t-${req.callId}`,
            ok: !abortedByTeardown,
            records: [],
            parseErrors: [],
          };
        },
      },
    );

    try {
      await provider.connect();
      await delay(30);
      const sendConn0 = serverSenders[0]!;
      const eventsConn0 = clientEventsByConn[0]!;

      // P1-2a: Unsolicited `skydive_stop` BEFORE any final human transcript must be rejected!
      sendConn0({
        type: "response.created",
        response: { id: "resp_unauth" },
      });
      sendConn0({
        event_id: "e_unsolicited_stop",
        type: "response.function_call_arguments.done",
        response_id: "resp_unauth",
        call_id: "call_stop_unauth",
        name: "skydive_stop",
        arguments: "{}",
      });
      sendConn0({
        type: "response.done",
        response: { id: "resp_unauth", status: "completed" },
      });
      await delay(30);
      expect(stopCount).toBe(0);

      // Grant a valid human transcript, then send an UNDECLARED tool name -> rejected!
      sendConn0({
        event_id: "e_utt_1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_utt_1",
        transcript: "Check screen",
      });
      sendConn0({
        type: "response.created",
        response: { id: "resp_unknown" },
      });
      sendConn0({
        event_id: "e_unknown_tool",
        type: "response.function_call_arguments.done",
        response_id: "resp_unknown",
        call_id: "call_unknown_1",
        name: "undeclared_tool",
        arguments: JSON.stringify({
          instruction: "delete everything",
          user_requested_action: true,
        }),
      });
      await delay(30);
      expect(executedInstructions).toEqual([]);
      const unknownToolOut = eventsConn0.find(
        (e) =>
          e.type === "conversation.item.create" &&
          (e.item as Record<string, unknown> | undefined)?.call_id ===
            "call_unknown_1",
      );
      const unknownOutVal = (
        unknownToolOut?.item as Record<string, unknown> | undefined
      )?.output;
      expect(typeof unknownOutVal === "string" ? unknownOutVal : "").toContain(
        "rejected_unknown_tool",
      );

      sendConn0({
        type: "response.done",
        response: { id: "resp_unknown", status: "completed" },
      });

      // P2-2: Churn >4,500 audio.delta events (> 4,096!), then replay `e_utt_1` (without item_id) AND
      // send an unidentifiable transcript missing BOTH event_id & item_id -> both rejected/deduplicated!
      expect(transcriptCount).toBe(1);
      for (let i = 0; i < 4_500; i += 1) {
        sendConn0({
          event_id: `e_aud_churn_${i}`,
          type: "response.audio.delta",
          item_id: "item_asst_churn",
          delta: "",
        });
      }
      sendConn0({
        event_id: "e_utt_1",
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "Check screen",
      });
      sendConn0({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "Unidentified replay without event_id or item_id",
      });
      await delay(25);
      expect(transcriptCount).toBe(1);

      // P1-4: Let socket 0 idle-sleep, then immediately speak + handleAudioEnd(true) before reconnect finishes!
      await delay(1_250);
      expect(provider.isHibernatedForIdle).toBe(true);
      provider.sendMicPcm16(createVoicedPcm16(960)); // 40ms wake speech
      provider.handleAudioEnd(true); // early commit while handshake in flight!
      await delay(120);
      expect(provider.isConnected).toBe(true);
      expect(clientEventsByConn.length).toBe(2);
      const eventsConn1 = clientEventsByConn[1]!;
      expect(
        eventsConn1.some((e) => e.type === "input_audio_buffer.append"),
      ).toBe(true);
      expect(
        eventsConn1.some((e) => e.type === "input_audio_buffer.commit"),
      ).toBe(true);

      // P1-3: Late event on old socket 0 MUST NOT execute on new connection!
      sendConn0({
        event_id: "e_stale_conn0",
        type: "response.function_call_arguments.done",
        call_id: "call_from_stale_conn0",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "stale_socket_injection",
          user_requested_action: true,
        }),
      });
      await delay(30);
      expect(executedInstructions).not.toContain("stale_socket_injection");

      // P1-7: Start a long-running tool call on conn1, then close provider -> req.signal aborts immediately!
      const sendConn1 = serverSenders[1]!;
      sendConn1({
        event_id: "e_utt_2",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_utt_2",
        transcript: "Run a long check",
      });
      sendConn1({
        type: "response.created",
        response: { id: "resp_long" },
      });
      sendConn1({
        event_id: "e_long_fn",
        type: "response.function_call_arguments.done",
        response_id: "resp_long",
        call_id: "call_long_1",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "long_running_turn",
          user_requested_action: true,
        }),
      });
      await delay(30);
      expect(executedInstructions).toContain("long_running_turn");
      await provider.close();
      releaseLongTurn?.();
      expect(abortedByTeardown).toBe(true);

      // P1-5: Concurrent `reconfigure` + `close` MUST NEVER resurrect a closed VoiceSessionController!
      const raceController = new VoiceSessionController({
        voiceMode: "off",
        isAgentBusy: () => false,
        onSendAudioClear: () => {},
        onTranscript: () => {},
        onStopRequested: () => {},
      });
      const reconfigP = raceController.reconfigure({
        voiceMode: "local-live",
        handsFree: true,
        fallbackTrack: "native",
      });
      await raceController.close();
      await reconfigP;
      expect(raceController.activeTrack).toBe("off");
      expect(raceController.voiceMode).toBe("off");

      // Post-close reconfigure is also a strict no-op
      await raceController.reconfigure({
        voiceMode: "local-live",
        handsFree: true,
        fallbackTrack: "native",
      });
      expect(raceController.activeTrack).toBe("off");
    } finally {
      await provider.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    }

    // P1-4 + Round-2 P2: If wake handshake fails after early `handleAudioEnd(true)`, `#pendingWakeCommit`
    // is cleared so the NEXT wake connection does NOT prematurely auto-commit!
    let rejectFirstWake = false;
    const wakeEventsByConn: Array<Array<Record<string, unknown>>> = [];
    const wakeServer = http.createServer();
    wakeServer.on("upgrade", (req, socket) => {
      if (rejectFirstWake) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        return;
      }
      const accept = computeAcceptKey(String(req.headers["sec-websocket-key"]));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const evts: Array<Record<string, unknown>> = [];
      wakeEventsByConn.push(evts);
      const decoder = new WebSocketFrameDecoder({ requireMasked: true });
      socket.on("data", (chunk: Buffer) => {
        for (const frame of decoder.push(chunk)) {
          if (frame.opcode === OPCODE_TEXT) {
            evts.push(
              JSON.parse(frame.payload.toString("utf8")) as Record<
                string,
                unknown
              >,
            );
          } else if (frame.opcode === OPCODE_CLOSE) {
            socket.end(
              encodeWebSocketFrame(OPCODE_CLOSE, Buffer.alloc(0), false),
            );
          }
        }
      });
    });
    await new Promise<void>((r) =>
      wakeServer.listen(0, "127.0.0.1", () => r()),
    );
    const wakePort = (wakeServer.address() as AddressInfo).port;
    const wakeProvider = new OpenAiRealtimeVoiceProvider(
      {
        provider: "openai",
        apiKey: randomUUID(),
        webSocketUrl: `ws://127.0.0.1:${wakePort}/v1/realtime`,
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        idleSleepMs: 1_000,
      },
      noopCallbacks,
    );
    try {
      await wakeProvider.connect();
      await delay(1_200);
      expect(wakeProvider.isHibernatedForIdle).toBe(true);

      // Fail first wake after handleAudioEnd(true)
      rejectFirstWake = true;
      wakeProvider.sendMicPcm16(createVoicedPcm16(960));
      wakeProvider.handleAudioEnd(true);
      await delay(80);

      // Second wake without handleAudioEnd(true) MUST NOT inherit stale commit!
      rejectFirstWake = false;
      wakeProvider.sendMicPcm16(createVoicedPcm16(960));
      await delay(100);
      expect(wakeProvider.isConnected).toBe(true);
      const secondWakeEvents = wakeEventsByConn[1] ?? [];
      expect(
        secondWakeEvents.some((e) => e.type === "input_audio_buffer.append"),
      ).toBe(true);
      expect(
        secondWakeEvents.some((e) => e.type === "input_audio_buffer.commit"),
      ).toBe(false);
    } finally {
      await wakeProvider.close();
      await new Promise<void>((r) => wakeServer.close(() => r()));
    }
  });
});
