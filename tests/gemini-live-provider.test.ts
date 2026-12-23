import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
  SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
  SafetyGate,
  int16ToBytesLE,
  type SkydiveMode,
} from "../packages/core/src/index.js";
import {
  GEMINI_LIVE_DEFAULT_WS_URL,
  GeminiLiveVoiceProvider,
  buildGeminiLiveWebSocketUrl,
  type GeminiGatedActionLineEvent,
  type GeminiLiveSocket,
  type GeminiLiveSocketConnectParams,
} from "../packages/core/src/voice/gemini-live-provider.js";

class MockGeminiSocket extends EventEmitter implements GeminiLiveSocket {
  isOpen = true;
  readonly sentRaw: string[] = [];
  readonly sentJson: Record<string, unknown>[] = [];
  closeCode: number | undefined;
  aborted = false;

  sendText(data: string): void {
    if (!this.isOpen) {
      throw new Error("socket_closed");
    }
    this.sentRaw.push(data);
    this.sentJson.push(JSON.parse(data) as Record<string, unknown>);
  }

  emitServerJson(payload: Record<string, unknown>): void {
    this.emit("text", JSON.stringify(payload));
  }

  simulateDrop(code = 1006, reason = "network_drop"): void {
    this.isOpen = false;
    this.emit("close", { code, reason });
  }

  async close(code = 1000): Promise<void> {
    this.isOpen = false;
    this.closeCode = code;
    this.emit("close", { code });
  }

  abort(): void {
    this.isOpen = false;
    this.aborted = true;
  }
}

function makeSinePcm16(
  durationMs: number,
  sampleRate: number,
  amplitude = 10_000,
): Uint8Array {
  const count = Math.floor((sampleRate * durationMs) / 1000);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.round(
      amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate),
    );
  }
  return int16ToBytesLE(samples);
}

describe("GeminiLiveVoiceProvider", () => {
  it("validates WebSocket URLs, API key headers/query params, and proxy URLs safely", () => {
    const defaultUrl = buildGeminiLiveWebSocketUrl({
      apiKey: "test-key-123",
    });
    expect(defaultUrl).toBe(GEMINI_LIVE_DEFAULT_WS_URL);
    expect(defaultUrl).not.toContain("test-key-123");

    const withQuery = buildGeminiLiveWebSocketUrl({
      apiKey: "test-key-123",
      includeApiKeyQueryParam: true,
    });
    expect(withQuery).toBe(`${GEMINI_LIVE_DEFAULT_WS_URL}?key=test-key-123`);

    // Plaintext non-loopback ws:// is rejected.
    expect(() =>
      buildGeminiLiveWebSocketUrl({
        apiKey: "test-key-123",
        webSocketUrl: "ws://generativelanguage.googleapis.com/ws/test",
      }),
    ).toThrow("gemini_disallowed_endpoint");

    // Loopback ws:// requires the unforgeable loopback test token.
    expect(() =>
      buildGeminiLiveWebSocketUrl({
        apiKey: "test-key-123",
        webSocketUrl: "ws://127.0.0.1:9999/ws",
      }),
    ).toThrow("gemini_disallowed_endpoint");

    expect(
      buildGeminiLiveWebSocketUrl({
        apiKey: "test-key-123",
        webSocketUrl: "ws://127.0.0.1:9999/ws",
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
      }),
    ).toBe("ws://127.0.0.1:9999/ws");

    // Untrusted non-loopback proxy is rejected by validateVoiceProxyUrl.
    expect(
      () =>
        new GeminiLiveVoiceProvider(
          {
            apiKey: "test-key-123",
            proxyUrl: "http://proxy.evil.example:8080",
          },
          {
            sessionId: "s1",
            generation: 1,
            getUserMode: () => "drive",
            onAudioDelta: () => {},
            onSpeechStarted: () => {},
            onTranscript: () => {},
            onAssistantText: () => {},
            onStopRequested: () => {},
            onError: () => {},
            onModelActionLine: () => {},
          },
        ),
    ).toThrow("realtime_invalid_proxy_url");

    // Trusted system proxy token allows corporate proxy URL.
    expect(
      () =>
        new GeminiLiveVoiceProvider(
          {
            apiKey: "test-key-123",
            proxyUrl: "http://proxy.corp.internal:8080",
            trustedSystemProxyToken: SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
          },
          {
            sessionId: "s1",
            generation: 1,
            getUserMode: () => "drive",
            onAudioDelta: () => {},
            onSpeechStarted: () => {},
            onTranscript: () => {},
            onAssistantText: () => {},
            onStopRequested: () => {},
            onError: () => {},
            onModelActionLine: () => {},
          },
        ),
    ).not.toThrow();
  });

  it("sends setup with contextWindowCompression + sessionResumption and persists handle across reconnects", async () => {
    const sockets: MockGeminiSocket[] = [];
    const connectParams: GeminiLiveSocketConnectParams[] = [];
    const handles: string[] = [];

    const provider = new GeminiLiveVoiceProvider(
      {
        apiKey: "gemini-secret-key",
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        voice: "Aoede",
        instructions: "Be concise.",
        proxyUrl: "http://127.0.0.1:8888",
        reconnectBaseDelayMs: 10,
        maxReconnectAttempts: 2,
        socketFactory: async (params) => {
          connectParams.push(params);
          const sock = new MockGeminiSocket();
          sockets.push(sock);
          return sock;
        },
      },
      {
        sessionId: "s-resume",
        generation: 1,
        getUserMode: () => "drive",
        onAudioDelta: () => {},
        onSpeechStarted: () => {},
        onTranscript: () => {},
        onAssistantText: () => {},
        onStopRequested: () => {},
        onError: () => {},
        onModelActionLine: () => {},
        onSessionResumptionHandle: (handle) => {
          handles.push(handle);
        },
      },
    );

    await provider.connect();
    expect(sockets).toHaveLength(1);
    expect(connectParams[0]?.headers["x-goog-api-key"]).toBe(
      "gemini-secret-key",
    );
    expect(connectParams[0]?.proxyUrl).toBe("http://127.0.0.1:8888");

    const firstSetup = sockets[0]?.sentJson[0]?.setup as Record<
      string,
      unknown
    >;
    expect(firstSetup).toBeDefined();
    expect(firstSetup.model).toBe(
      "models/gemini-2.5-flash-native-audio-preview-12-2025",
    );
    expect(firstSetup.inputAudioTranscription).toEqual({});
    expect(firstSetup.contextWindowCompression).toEqual({
      slidingWindow: {},
    });
    expect(firstSetup.sessionResumption).toEqual({});
    expect(firstSetup.systemInstruction).toEqual({
      parts: [{ text: "Be concise." }],
    });

    // Non-resumable update must NOT overwrite handle.
    sockets[0]?.emitServerJson({
      sessionResumptionUpdate: {
        resumable: false,
        newHandle: "ignored-handle",
      },
    });
    expect(provider.sessionResumptionHandle).toBeUndefined();

    // Resumable update persists handle.
    sockets[0]?.emitServerJson({
      sessionResumptionUpdate: {
        resumable: true,
        newHandle: "resume-token-v1",
      },
    });
    expect(provider.sessionResumptionHandle).toBe("resume-token-v1");
    expect(handles).toEqual(["resume-token-v1"]);

    // Unexpected disconnect triggers reconnect with persisted handle.
    sockets[0]?.simulateDrop(1006, "transient_drop");
    await vi.waitFor(() => {
      expect(sockets.length).toBe(2);
    });

    const secondSetup = sockets[1]?.sentJson[0]?.setup as Record<
      string,
      unknown
    >;
    expect(secondSetup.sessionResumption).toEqual({
      handle: "resume-token-v1",
    });

    await provider.close();
  });

  it("streams 16 kHz PCM16 audio, throttled JPEG video (750 ms min / 3 s heartbeat), and clientContent turns", async () => {
    let nowMs = 1_000;
    const sock = new MockGeminiSocket();
    const provider = new GeminiLiveVoiceProvider(
      {
        apiKey: "key-media",
        now: () => nowMs,
        socketFactory: async () => sock,
      },
      {
        sessionId: "s-media",
        generation: 1,
        getUserMode: () => "drive",
        onAudioDelta: () => {},
        onSpeechStarted: () => {},
        onTranscript: () => {},
        onAssistantText: () => {},
        onStopRequested: () => {},
        onError: () => {},
        onModelActionLine: () => {},
      },
    );

    await provider.connect();
    sock.sentJson.length = 0;

    // 24 kHz companion mic input (100 ms) is downsampled and sent as 16 kHz PCM16.
    const pcm24k = makeSinePcm16(100, 24_000);
    provider.sendMicPcm16(pcm24k);
    provider.handleAudioEnd(true);

    const audioFrames = sock.sentJson.filter(
      (msg) =>
        typeof msg.realtimeInput === "object" &&
        msg.realtimeInput !== null &&
        "audio" in msg.realtimeInput,
    );
    expect(audioFrames.length).toBeGreaterThanOrEqual(2);
    for (const frame of audioFrames) {
      const audio = (
        frame.realtimeInput as { audio: { mimeType: string; data: string } }
      ).audio;
      expect(audio.mimeType).toBe("audio/pcm;rate=16000");
      expect(Buffer.from(audio.data, "base64").byteLength).toBeGreaterThan(0);
    }

    const endFrame = sock.sentJson.at(-1);
    expect(endFrame).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });

    // Video frame throttling: first frame goes through immediately.
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    expect(provider.sendVideoFrame(fakeJpeg, { lumaDiffRatio: 0.1 })).toBe(
      true,
    );

    // Within 750 ms min interval -> throttled even with high diff.
    nowMs += 400;
    expect(provider.sendVideoFrame(fakeJpeg, { lumaDiffRatio: 0.5 })).toBe(
      false,
    );

    // After 750 ms, low diff below threshold -> skipped.
    nowMs += 400; // total elapsed 800 ms
    expect(provider.sendVideoFrame(fakeJpeg, { lumaDiffRatio: 0.002 })).toBe(
      false,
    );

    // After 750 ms with significant diff -> sent.
    expect(provider.sendVideoFrame(fakeJpeg, { lumaDiffRatio: 0.05 })).toBe(
      true,
    );

    // Static screen (diff === 0) allowed at 3,000 ms heartbeat.
    nowMs += 3_000;
    expect(provider.sendVideoFrame(fakeJpeg, { lumaDiffRatio: 0 })).toBe(true);

    const videoFrames = sock.sentJson.filter(
      (msg) =>
        typeof msg.realtimeInput === "object" &&
        msg.realtimeInput !== null &&
        "video" in msg.realtimeInput,
    );
    expect(videoFrames).toHaveLength(3);
    const firstVideo = (
      videoFrames[0]!.realtimeInput as {
        video: { mimeType: string; data: string };
      }
    ).video;
    expect(firstVideo.mimeType).toBe("image/jpeg");
    expect(Buffer.from(firstVideo.data, "base64")).toEqual(
      Buffer.from(fakeJpeg),
    );

    // Closed-loop multi-step GUI continuation turn.
    expect(
      provider.sendClientTurn("Action succeeded, continue next step", {
        jpeg: fakeJpeg,
      }),
    ).toBe(true);
    const turnMsg = sock.sentJson.at(-1) as {
      clientContent: {
        turns: Array<{ role: string; parts: Record<string, unknown>[] }>;
        turnComplete: boolean;
      };
    };
    expect(turnMsg.clientContent.turnComplete).toBe(true);
    expect(turnMsg.clientContent.turns[0]?.role).toBe("user");
    expect(turnMsg.clientContent.turns[0]?.parts[0]).toEqual({
      text: "Action succeeded, continue next step",
    });
    expect(turnMsg.clientContent.turns[0]?.parts[1]).toEqual({
      inlineData: {
        mimeType: "image/jpeg",
        data: Buffer.from(fakeJpeg).toString("base64"),
      },
    });

    await provider.close();
  });

  it("buffers inputTranscription, handles interrupted barge-in, and enforces SafetyGate on every action line", async () => {
    const sock = new MockGeminiSocket();
    let mode: SkydiveMode = "drive";
    const transcripts: Array<{ text: string; isFinal: boolean }> = [];
    const gatedEvents: GeminiGatedActionLineEvent[] = [];
    const approvedVerbs: string[] = [];
    const assistantTexts: string[] = [];
    const audioDeltas: Uint8Array[] = [];
    let speechStartedCount = 0;
    let interruptedCount = 0;
    let turnCompleteCount = 0;

    const safetyGate = new SafetyGate();
    const assessSpy = vi.spyOn(safetyGate, "assess");

    const provider = new GeminiLiveVoiceProvider(
      {
        apiKey: "key-safety",
        socketFactory: async () => sock,
      },
      {
        sessionId: "s-safety",
        generation: 1,
        safetyGate,
        getUserMode: () => mode,
        onAudioDelta: (pcm) => {
          audioDeltas.push(pcm);
        },
        onSpeechStarted: () => {
          speechStartedCount += 1;
        },
        onTranscript: (text, isFinal) => {
          transcripts.push({ text, isFinal });
        },
        onAssistantText: (text) => {
          assistantTexts.push(text);
        },
        onStopRequested: () => {},
        onError: () => {},
        onModelActionLine: (event) => {
          gatedEvents.push(event);
        },
        onApprovedActionLine: (cmd) => {
          approvedVerbs.push(cmd.verb);
        },
        onInterrupted: () => {
          interruptedCount += 1;
        },
        onTurnComplete: () => {
          turnCompleteCount += 1;
        },
      },
    );

    await provider.connect();

    // 1) Incremental inputTranscription buffering -> finalized cleanly.
    sock.emitServerJson({
      serverContent: {
        inputTranscription: { text: "Open ", finished: false },
      },
    });
    sock.emitServerJson({
      serverContent: {
        inputTranscription: { text: "my notes", finished: true },
      },
    });

    expect(speechStartedCount).toBe(1);
    expect(transcripts).toEqual([
      { text: "Open", isFinal: false },
      { text: "Open my notes", isFinal: true },
    ]);

    // 2) Model streams audio + safe and unsafe action lines.
    const replyAudio = makeSinePcm16(20, 24_000);
    sock.emitServerJson({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: Buffer.from(replyAudio).toString("base64"),
              },
            },
            {
              text: 'say "Opening safely"\nmove 200 300\ntype "rm -rf /"\nopen "file:///etc/passwd"\n',
            },
          ],
        },
        turnComplete: true,
      },
    });

    await provider.waitForActionQueue();

    expect(audioDeltas).toHaveLength(1);
    expect(turnCompleteCount).toBe(1);
    expect(assistantTexts).toHaveLength(1);

    // Every parsed command MUST have passed through SafetyGate.assess!
    expect(assessSpy).toHaveBeenCalledTimes(4);

    // Safe lines (`say`, `move`) are allowed; dangerous lines (`rm -rf /`, `file://`) are blocked!
    const sayEvent = gatedEvents.find((e) => e.rawLine.startsWith("say "));
    const moveEvent = gatedEvents.find((e) => e.rawLine.startsWith("move "));
    const rmEvent = gatedEvents.find((e) => e.rawLine.includes("rm -rf /"));
    const fileUrlEvent = gatedEvents.find((e) =>
      e.rawLine.includes("file:///etc/passwd"),
    );

    expect(sayEvent?.allowed).toBe(true);
    expect(sayEvent?.verdict?.outcome).toBe("allow");
    expect(moveEvent?.allowed).toBe(true);
    expect(moveEvent?.verdict?.outcome).toBe("allow");

    expect(rmEvent?.allowed).toBe(false);
    expect(rmEvent?.verdict?.outcome).toBe("block");

    expect(fileUrlEvent?.allowed).toBe(false);
    expect(fileUrlEvent?.verdict?.outcome).toBe("block");

    expect(approvedVerbs).toEqual(["say", "move"]);

    // 3) In guide mode, SafetyGate MUST block acting commands like `click`.
    mode = "guide";
    gatedEvents.length = 0;
    approvedVerbs.length = 0;

    sock.emitServerJson({
      serverContent: {
        modelTurn: {
          parts: [{ text: "click 100 100\n" }],
        },
        turnComplete: true,
      },
    });
    await provider.waitForActionQueue();
    expect(gatedEvents[0]?.allowed).toBe(false);
    expect(gatedEvents[0]?.verdict?.outcome).toBe("block");
    expect(gatedEvents[0]?.verdict?.reason).toBe("guide_mode_acting_denied");
    expect(approvedVerbs).toEqual([]);

    // 4) Barge-in via `serverContent.interrupted` resets active response and drops partial fragments.
    mode = "drive";
    gatedEvents.length = 0;
    sock.emitServerJson({
      serverContent: {
        modelTurn: {
          parts: [{ text: "click 500 " }], // incomplete line fragment
        },
      },
    });
    expect(provider.hasActiveResponse).toBe(true);

    sock.emitServerJson({
      serverContent: {
        interrupted: true,
      },
    });
    expect(provider.hasActiveResponse).toBe(false);
    expect(interruptedCount).toBe(1);

    // Subsequent turnComplete must NOT flush the discarded fragment from before interrupt.
    sock.emitServerJson({
      serverContent: {
        turnComplete: true,
      },
    });
    await provider.waitForActionQueue();
    expect(gatedEvents).toHaveLength(0);

    await provider.close();
  });
});
