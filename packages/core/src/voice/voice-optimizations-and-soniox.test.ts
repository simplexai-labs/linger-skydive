import { createHash } from "node:crypto";
import net from "node:net";
import { describe, expect, it } from "vitest";

import { encodeWebSocketFrame, OPCODE_TEXT } from "../transport/rfc6455.js";
import {
  DEFAULT_GEMINI_LIVE_INSTRUCTIONS,
  GeminiLiveVoiceProvider,
  type GeminiGatedActionLineEvent,
  type GeminiLiveSocket,
} from "./gemini-live-provider.js";
import { SKYDIVE_LOOPBACK_WS_TEST_TOKEN } from "./realtime-provider.js";
import { SILERO_VAD_WINDOW_SAMPLES, SileroVAD } from "./silero-vad.js";
import { SonioxRealtimeSttAdapter } from "./soniox-stt-adapter.js";
import {
  encodePcm16ToWav,
  OpenAiCompatibleSttAdapter,
} from "./stt-adapter.js";
import { isAmbientBackchannelOrNonCommand } from "./voice-intent-router.js";
import {
  MIN_VOICED_UTTERANCE_MS,
  VoiceSessionController,
} from "./voice-session.js";

function computeAccept(key: string): string {
  return createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
}

describe("Ambient backchannel & off-mic chatter filter", () => {
  it.each([
    ["\u55ef", true],
    ["\u55ef\u55ef", true],
    ["\u54e6", true],
    ["\u54c8\u54c8\u54c8", true],
    ["\u597d\u7684\u3002", true],
    ["\u8c22\u8c22", true],
    ["\u6ca1\u4e8b", true],
    ["uh", true],
    ["hmm...", true],
    ["yeah okay", true],
    ["thanks!", true],
    ["...", true],
  ])("ignores ambient/backchannel utterance: %s", (text, active) => {
    expect(isAmbientBackchannelOrNonCommand(text, active)).toBe(true);
  });

  it.each([
    "\u6253\u5f00\u8ba1\u7b97\u5668",
    "\u505c\u6b62",
    "\u5f80\u4e0b\u6ed1",
    "\u628a\u65e5\u5386\u62d6\u5230\u53f3\u8fb9",
    "open Calculator",
    "click Save",
    "stop",
    "scroll down",
  ])("preserves real user command: %s", (text) => {
    expect(isAmbientBackchannelOrNonCommand(text, true)).toBe(false);
    expect(isAmbientBackchannelOrNonCommand(text, false)).toBe(false);
  });
});

describe("SonioxRealtimeSttAdapter", () => {
  it("streams PCM16 over WebSocket and returns finalized tokens", async () => {
    let seenAuth = "";
    const server = net.createServer((socket) => {
      let upgraded = false;
      let buf: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const headerEnd = buf.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const headers = buf.subarray(0, headerEnd).toString("utf8");
          const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(headers);
          const authMatch = /authorization:\s*([^\r\n]+)/i.exec(headers);
          seenAuth = authMatch?.[1]?.trim() ?? "";
          upgraded = true;
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\n" +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              `Sec-WebSocket-Accept: ${computeAccept(keyMatch![1]!.trim())}\r\n\r\n`,
          );
          setTimeout(() => {
            const payload = JSON.stringify({
              tokens: [
                { text: "\u6253\u5f00", is_final: true },
                { text: "\u8ba1\u7b97\u5668", is_final: true },
              ],
              finished: true,
            });
            socket.write(
              encodeWebSocketFrame(
                OPCODE_TEXT,
                Buffer.from(payload, "utf8"),
                false,
              ),
            );
          }, 15);
        }
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const adapter = new SonioxRealtimeSttAdapter({
        apiKey: "test-soniox-key",
        webSocketUrl: `ws://127.0.0.1:${port}/transcribe-websocket`,
        allowInsecureLoopbackWsForTesting: true,
      });
      const wav = encodePcm16ToWav(new Uint8Array(640), 16_000, 1);
      const res = await adapter.transcribe(wav);
      expect(seenAuth).toBe("Bearer test-soniox-key");
      expect(res.text).toBe("\u6253\u5f00\u8ba1\u7b97\u5668");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("VoiceSessionController onNoSpeech release guard", () => {
  const makeToneChunk = (amplitude: number, ms = 40, sampleRate = 24_000) => {
    const samples = Math.floor((sampleRate * ms) / 1000);
    const out = new Uint8Array(samples * 2);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < samples; i += 1) {
      dv.setInt16(i * 2, Math.round(amplitude * Math.sin(i * 0.2)), true);
    }
    return out;
  };

  it("fires onNoSpeech('too_short') when a brief noise burst triggers VAD start then ends below minVoicedMs", () => {
    const onsets: number[] = [];
    const noSpeech: string[] = [];
    const transcripts: string[] = [];
    const ctrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      minVoicedMs: 300,
      sttAdapter: {
        id: "test",
        transcribe: async () => ({ text: "should not run", durationMs: 100 }),
      },
      vadOptions: { startMs: 80, hangoverMs: 120, speculativePauseMs: 0 },
      getUserMode: () => "drive",
      isMicSuppressed: () => false,
      isAgentBusy: () => true,
      onSendAudioClear: () => {},
      onTranscript: (t) => transcripts.push(t),
      onSpeechOnset: (seq) => onsets.push(seq),
      onNoSpeech: (reason) => noSpeech.push(reason),
      onStopRequested: () => {},
    });
    ctrl.handleAudioStart(24_000, false);
    let seq = 1;
    // 120ms loud burst (>= 80ms startMs, < 300ms minVoicedMs)
    for (let i = 0; i < 3; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    // 200ms silence (>= 120ms hangoverMs)
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    expect(onsets.length).toBeGreaterThan(0);
    expect(transcripts).toEqual([]);
    expect(noSpeech).toEqual(["too_short"]);
    ctrl.dispose();
  });

  it("fires onNoSpeech('empty_transcript') when STT returns empty or punctuation-only text", async () => {
    const noSpeech: string[] = [];
    const transcripts: string[] = [];
    const ctrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      minVoicedMs: 120,
      sttAdapter: {
        id: "test",
        transcribe: async () => ({ text: "\u3002", durationMs: 100 }),
      },
      vadOptions: { startMs: 80, hangoverMs: 120, speculativePauseMs: 0 },
      getUserMode: () => "drive",
      isMicSuppressed: () => false,
      isAgentBusy: () => true,
      onSendAudioClear: () => {},
      onTranscript: (t) => transcripts.push(t),
      onNoSpeech: (reason) => noSpeech.push(reason),
      onStopRequested: () => {},
    });
    ctrl.handleAudioStart(24_000, false);
    let seq = 1;
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(transcripts).toEqual([]);
    expect(noSpeech).toEqual(["empty_transcript"]);
    ctrl.dispose();
  });

  it("enforces Silero -50dBFS near-field gate, 150ms short utterances, non-destructive speechResumed/pause/echo flushes, 2-partial stop confirmation, SenseVoice tag/Kana filtering, hands-free 25s limit safety, and Gemini Live grammar parity", async () => {
    expect(MIN_VOICED_UTTERANCE_MS).toBe(150);

    // 1. SileroVAD -50 dBFS near-field gate blocks -58 dBFS hum even if neural prob=0.92
    const alwaysHighModel = {
      predict: () => 0.92,
      reset: () => {},
    };
    const vad = new SileroVAD(alwaysHighModel, {
      sampleRate: 16_000,
      startMs: 60,
    });
    const humWindow = new Uint8Array(SILERO_VAD_WINDOW_SAMPLES * 4 * 2);
    const humDv = new DataView(humWindow.buffer);
    for (let i = 0; i < SILERO_VAD_WINDOW_SAMPLES * 4; i += 1) {
      humDv.setInt16(i * 2, i % 2 === 0 ? 40 : -40, true); // ~ -58 dBFS < -50 dBFS
    }
    const humEvents = await vad.pushAsync(humWindow);
    expect(humEvents).toEqual([]);
    expect(vad.isActive).toBe(false);
    vad.close();

    // 2. OpenAiCompatibleSttAdapter strips <|...|> tags and enforces timeout
    const stt = new OpenAiCompatibleSttAdapter({
      baseUrl: "http://127.0.0.1:18101/v1",
      loopbackOnly: true,
      fetchFn: async (_url, init) => {
        expect(init?.signal).toBeDefined();
        return new Response(
          JSON.stringify({ text: "<|zh|><|HAPPY|><|BGM|> 打开日历 " }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    });
    const sttOut = await stt.transcribe(
      encodePcm16ToWav(new Uint8Array(640), 16_000, 1),
    );
    expect(sttOut.text).toBe("打开日历");

    // 3. VoiceSessionController: idempotent handleAudioStart, handleSpeechResumed preserves committed #inFlightStt,
    //    2-partial stop confirmation, Kana/Hangul BGM noise filtering + final_discarded log, and pre-TTS flush.
    const infoLogs: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const transcripts: string[] = [];
    const stops: string[] = [];
    const errors: string[] = [];
    const onsets: number[] = [];
    let echoGated = false;
    let releaseFirstStt: (() => void) | undefined;
    const queuedResults = [
      "<|zh|><|NEUTRAL|>停",
      "<|BGM|>えー",
      "打开计算器",
    ];

    const ctrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      useNeuralVad: false,
      speculativePrefetchEnabled: false,
      vadOptions: { startMs: 80, hangoverMs: 120, speculativePauseMs: 0 },
      logger: {
        info: (event, fields) => infoLogs.push({ event, fields }),
        warn: () => {},
        error: () => {},
      },
      sttAdapter: {
        id: "queue-stt",
        async transcribe(_wav, opts) {
          const next = queuedResults.shift() ?? "";
          if (next.includes("停")) {
            await new Promise<void>((resolve, reject) => {
              releaseFirstStt = resolve;
              opts?.signal?.addEventListener("abort", () =>
                reject(new Error("aborted")),
              );
            });
          }
          return { text: next, durationMs: 10 };
        },
      },
      isAgentBusy: () => true,
      isAgentSpeaking: () => false,
      isSpeakerEchoGated: () => echoGated,
      onSendAudioClear: () => {},
      onSpeechOnset: (seq) => onsets.push(seq),
      onTranscript: (t) => transcripts.push(t),
      onStopRequested: (r) => stops.push(r),
      onVoiceError: (c) => errors.push(c),
    });

    ctrl.handleAudioStart(24_000, false);
    const initialGen = ctrl.generation;
    let seq = 1;
    // 160ms speech (>= 150ms MIN_VOICED_UTTERANCE_MS, < old 240ms!)
    for (let i = 0; i < 4; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    // Duplicate handleAudioStart mid-utterance in hands-free mode is idempotent (must NOT wipe VAD!)
    ctrl.handleAudioStart(24_000, false);
    expect(ctrl.isVadActive).toBe(true);
    for (let i = 0; i < 4; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    expect(ctrl.hasInFlightStt).toBe(true);

    // handleSpeechResumed MUST NOT abort committed final #inFlightStt or bump #generation!
    ctrl.handleSpeechResumed();
    expect(ctrl.generation).toBe(initialGen);
    releaseFirstStt?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(stops).toEqual(["user_stop"]);

    // 2-char Kana BGM hallucination "<|BGM|>えー" is filtered and logged via skydive.voice.final_discarded
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    for (let i = 0; i < 4; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(transcripts).toEqual([]);
    expect(
      infoLogs.some(
        (l) =>
          l.event === "skydive.voice.final_discarded" &&
          l.fields?.reason === "non_cjk_latin_short_noise",
      ),
    ).toBe(true);

    // Pre-TTS speech flush: user speaks 200ms, then TTS starts (echoGated -> true) -> flushes & transcribes!
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    echoGated = true;
    ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq);
    await new Promise((r) => setTimeout(r, 20));
    expect(transcripts).toEqual(["打开计算器"]);
    echoGated = false;

    // 2-partial stop confirmation: Partial #1 "算了" returns false; Partial #2 "算了，点右边那个" resets;
    // two consecutive "停止" partials trigger stop!
    stops.length = 0;
    expect(ctrl.handleStopPartial("算了")).toBe(false);
    expect(stops).toEqual([]);
    expect(ctrl.handleStopPartial("算了，点右边那个")).toBe(false);
    expect(ctrl.handleStopPartial("停止")).toBe(false);
    expect(ctrl.handleStopPartial("停止")).toBe(true);
    expect(stops).toEqual(["user_stop"]);
    expect(errors).toEqual([]);
    ctrl.dispose();

    // 4. Speech onset fires even when sttAdapter is undefined (Windows/native STT) + hands-free limit doesn't stop task
    const nativeOnsets: number[] = [];
    const limitStops: string[] = [];
    const limitErrors: string[] = [];
    const limitCtrl = new VoiceSessionController({
      voiceMode: "local-live",
      fallbackTrack: "native",
      handsFree: true,
      useNeuralVad: false,
      vadOptions: { startMs: 40, hangoverMs: 200, maxUtteranceS: 0.16 },
      sttAdapter: {
        id: "limit-stt",
        async transcribe() {
          return { text: "unused", durationMs: 5 };
        },
      },
      isAgentBusy: () => true,
      isAgentSpeaking: () => false,
      onSendAudioClear: () => {},
      onSpeechOnset: (s) => nativeOnsets.push(s),
      onTranscript: () => {},
      onStopRequested: (r) => limitStops.push(r),
      onVoiceError: (e) => limitErrors.push(e),
    });
    limitCtrl.handleAudioStart(24_000, false);
    for (let i = 0; i < 6; i += 1) {
      limitCtrl.handleMicPcm16(makeToneChunk(8000, 40), i + 1);
    }
    expect(nativeOnsets.length).toBeGreaterThan(0);
    expect(limitErrors).toEqual(["voice_request_too_long"]);
    expect(limitStops).toEqual([]);
    expect(limitCtrl.isRecording).toBe(true);
    limitCtrl.dispose();

    // 5. GeminiLiveVoiceProvider instructions & live grammar support (open_app, open_url, double_click, noop, pen, clear)
    expect(DEFAULT_GEMINI_LIVE_INSTRUCTIONS).toContain('open_app "name"');
    expect(DEFAULT_GEMINI_LIVE_INSTRUCTIONS).toContain("0..1000");

    let wsTextListener: ((data: string) => void) | undefined;
    const mockGemWs: GeminiLiveSocket = {
      isOpen: true,
      sendText() {},
      on(evt: string, cb: (arg: never) => void) {
        if (evt === "text") wsTextListener = cb as (data: string) => void;
        return mockGemWs;
      },
      async close() {},
      abort() {},
    };
    const gatedEvents: GeminiGatedActionLineEvent[] = [];
    const gemProvider = new GeminiLiveVoiceProvider(
      {
        apiKey: "gem-key",
        webSocketUrl: "ws://127.0.0.1:19888/gem",
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        socketFactory: async () => mockGemWs,
      },
      {
        sessionId: "s-gem",
        generation: 1,
        getUserMode: () => "drive",
        onAudioDelta: () => {},
        onSpeechStarted: () => {},
        onTranscript: () => {},
        onAssistantText: () => {},
        onStopRequested: () => {},
        onError: () => {},
        onModelActionLine: (evt) => {
          gatedEvents.push(evt);
        },
      },
    );
    await gemProvider.connect();
    wsTextListener?.(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              {
                text: [
                  'open_app "Calculator"',
                  'open_url "https://github.com"',
                  "double_click 420 310",
                  "pen 100 100 200 200 color=sky",
                  "noop",
                  "clear",
                ].join("\n"),
              },
            ],
          },
          turnComplete: true,
        },
      }),
    );
    await gemProvider.waitForActionQueue();
    expect(gatedEvents).toHaveLength(6);
    expect(gatedEvents.every((e) => e.parsed.ok && e.allowed)).toBe(true);
    expect(gatedEvents.map((e) => e.rawLine)).toEqual([
      'open_app "Calculator"',
      'open_url "https://github.com"',
      "double_click 420 310",
      "pen 100 100 200 200 color=sky",
      "noop",
      "clear",
    ]);
    await gemProvider.close();
  });
});
