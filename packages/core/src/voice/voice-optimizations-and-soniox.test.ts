import { createHash } from "node:crypto";
import net from "node:net";
import { describe, expect, it } from "vitest";

import { encodeWebSocketFrame, OPCODE_TEXT } from "../transport/rfc6455.js";
import {
  DEFAULT_GEMINI_LIVE_INSTRUCTIONS,
  GeminiLiveVoiceProvider,
  liveCommandToParsedOutcome,
  splitKeyCombo,
  type GeminiGatedActionLineEvent,
  type GeminiLiveSocket,
} from "./gemini-live-provider.js";
import { LiveSkydiveHost } from "../live/host.js";
import {
  BINARY_KIND_MIC_PCM16,
  type HostToCompanionMessage,
  type SkydiveMode,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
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

  it("rejects out-of-order late STT completions, updates hasInFlightStt before callbacks, preserves recording on pause-drain restart, and promotes pendingSpec without duplicate STT calls", async () => {
    // A. Out-of-order STT completion rejection + hasInFlightStt cleared before callbacks
    const infoLogs: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const transcripts: string[] = [];
    const inFlightDuringTranscript: boolean[] = [];
    const inFlightDuringNoSpeech: boolean[] = [];
    let callNum = 0;
    let resolveFirst!: (val: { text: string; durationMs: number }) => void;
    let firstSignalAborted = false;

    const ctrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      useNeuralVad: false,
      speculativePrefetchEnabled: false,
      vadOptions: { startMs: 40, hangoverMs: 80, speculativePauseMs: 0 },
      logger: {
        info: (event, fields) => infoLogs.push({ event, fields }),
        warn: () => {},
        error: () => {},
      },
      sttAdapter: {
        id: "ooo-stt",
        async transcribe(_wav, opts) {
          callNum += 1;
          if (callNum === 1) {
            opts?.signal?.addEventListener("abort", () => {
              firstSignalAborted = true;
            });
            // Intentionally ignore signal rejection so we also verify the monotonic seq guard!
            return new Promise((resolve) => {
              resolveFirst = resolve;
            });
          }
          if (callNum === 2) {
            return { text: "打开日历", durationMs: 10 };
          }
          return { text: "。", durationMs: 5 };
        },
      },
      isAgentBusy: () => false,
      onSpeculativeTranscript: () => {},
      onSendAudioClear: () => {},
      onTranscript: (t) => {
        inFlightDuringTranscript.push(ctrl.hasInFlightStt);
        transcripts.push(t);
      },
      onNoSpeech: () => {
        inFlightDuringNoSpeech.push(ctrl.hasInFlightStt);
      },
      onStopRequested: () => {},
    });

    ctrl.handleAudioStart(24_000, false);
    let seq = 1;
    // Utterance 1 (160ms tone + 120ms silence) -> callNum 1 (slow)
    for (let i = 0; i < 4; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    for (let i = 0; i < 3; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    expect(callNum).toBe(1);
    expect(ctrl.hasInFlightStt).toBe(true);

    // Utterance 2 (160ms tone + 120ms silence) -> callNum 2 (resolves immediately!)
    for (let i = 0; i < 4; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    for (let i = 0; i < 3; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    await new Promise((r) => setTimeout(r, 20));

    // Utterance 2 dispatched, aborted Utterance 1's controller BEFORE onTranscript, so hasInFlightStt was false!
    expect(transcripts).toEqual(["打开日历"]);
    expect(firstSignalAborted).toBe(true);
    expect(inFlightDuringTranscript).toEqual([false]);

    // Late resolution of Utterance 1 MUST be discarded as superseded_by_newer_utterance!
    resolveFirst({ text: "打开计算器", durationMs: 500 });
    await new Promise((r) => setTimeout(r, 20));
    expect(transcripts).toEqual(["打开日历"]);
    expect(
      infoLogs.some(
        (l) =>
          l.event === "skydive.voice.final_discarded" &&
          l.fields?.reason === "superseded_by_newer_utterance",
      ),
    ).toBe(true);

    // Utterance 3 (empty punctuation transcript) -> hasInFlightStt is false inside onNoSpeech!
    for (let i = 0; i < 4; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    for (let i = 0; i < 3; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(inFlightDuringNoSpeech).toEqual([false]);
    ctrl.dispose();

    // B. pendingSpec promotion + "empty" prefetch avoids duplicate HTTP STT POST
    let specCalls = 0;
    let releasePromotedSpec!: () => void;
    const specTranscripts: string[] = [];
    const specNoSpeech: string[] = [];
    const specResponses = ["打开备忘录", "<|BGM|>"];

    const specCtrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      useNeuralVad: false,
      speculativePrefetchEnabled: true,
      slidingWindowPartialSttMs: 10_000, // isolate pause-based speculative prefetch
      vadOptions: {
        startMs: 40,
        speculativePauseMs: 80,
        hangoverMs: 160,
      },
      sttAdapter: {
        id: "spec-promote-stt",
        async transcribe(_wav, opts) {
          specCalls += 1;
          const reply = specResponses.shift() ?? "";
          if (specCalls === 1) {
            await new Promise<void>((resolve, reject) => {
              releasePromotedSpec = resolve;
              opts?.signal?.addEventListener("abort", () =>
                reject(new Error("aborted")),
              );
            });
          }
          return { text: reply, durationMs: 10 };
        },
      },
      isAgentBusy: () => false,
      onSpeculativeTranscript: () => {},
      onSendAudioClear: () => {},
      onTranscript: (t) => specTranscripts.push(t),
      onNoSpeech: (r) => specNoSpeech.push(r),
      onStopRequested: () => {},
    });

    specCtrl.handleAudioStart(24_000, false);
    seq = 1;
    for (let i = 0; i < 4; i += 1) {
      specCtrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    // 80ms silence triggers speculative_pause (#1)
    for (let i = 0; i < 2; i += 1) {
      specCtrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    expect(specCalls).toBe(1);
    // Another 80ms silence triggers VAD end -> promotes in-flight speculative STT!
    for (let i = 0; i < 2; i += 1) {
      specCtrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    expect(specCtrl.hasInFlightStt).toBe(true);
    // handleSpeechResumed MUST NOT abort the promoted final STT!
    specCtrl.handleSpeechResumed();
    releasePromotedSpec();
    await new Promise((r) => setTimeout(r, 20));
    expect(specCalls).toBe(1);
    expect(specTranscripts).toEqual(["打开备忘录"]);

    // Second utterance: pause prefetch resolves to "<|BGM|>" ("empty") -> VAD end MUST NOT re-POST!
    for (let i = 0; i < 4; i += 1) {
      specCtrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    for (let i = 0; i < 2; i += 1) {
      specCtrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(specCalls).toBe(2);
    for (let i = 0; i < 2; i += 1) {
      specCtrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(specCalls).toBe(2); // zero duplicate HTTP STT POST!
    expect(specNoSpeech).toEqual(["empty_transcript"]);
    specCtrl.dispose();

    // C. #audioStartEpoch pause-drain guard: handleAudioStart during async flushActiveUtteranceOnPause
    let releasePredict!: () => void;
    let blockNextPredict = false;
    const asyncCtrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      neuralVadFactory: () => ({
        async predict() {
          if (blockNextPredict) {
            await new Promise<void>((r) => {
              releasePredict = r;
            });
          }
          return 0.05;
        },
        reset() {},
      }),
      sttAdapter: {
        id: "pause-drain-stt",
        async transcribe() {
          return { text: "ok", durationMs: 5 };
        },
      },
      isAgentBusy: () => false,
      onSpeculativeTranscript: () => {},
      onSendAudioClear: () => {},
      onTranscript: () => {},
      onStopRequested: () => {},
    });
    await asyncCtrl.waitForVadIdle();
    asyncCtrl.handleAudioStart(24_000, false);
    blockNextPredict = true;
    asyncCtrl.handleMicPcm16(makeToneChunk(8000, 40), 1);
    await new Promise((r) => setTimeout(r, 5));
    const pausePromise = asyncCtrl.flushActiveUtteranceOnPause();
    // Restart audio BEFORE async VAD queue finishes draining
    asyncCtrl.handleAudioStart(24_000, false);
    blockNextPredict = false;
    releasePredict();
    await pausePromise;
    expect(asyncCtrl.isRecording).toBe(true);
    asyncCtrl.dispose();
  });

  it("blocks uncolored circle in Guide mode on Gemini Live, validates ellipse/circle/box bounds, handles literal + keys, and permits Guide-mode switch_display", async () => {
    // 1. splitKeyCombo literal "+" handling & empty rejection
    expect(splitKeyCombo("+")).toEqual(["+"]);
    expect(splitKeyCombo("cmd++")).toEqual(["cmd", "+"]);
    expect(splitKeyCombo("ctrl + shift + +")).toEqual(["ctrl", "shift", "+"]);
    expect(() => splitKeyCombo("   ")).toThrow("key combo must not be empty");
    expect(() => splitKeyCombo("cmd+")).toThrow(/Malformed key combo/);

    // 2. Direct liveCommandToParsedOutcome dimension & perimeter checks
    const badBox = liveCommandToParsedOutcome({
      verb: "box",
      kind: "overlay",
      args: { x: 100, y: 100, w: 0, h: 200, color: "sky" },
      raw: "box 100 100 0 200 color=sky",
    });
    expect(badBox.ok).toBe(false);
    if (!badBox.ok) expect(badBox.code).toBe("COORDINATE_OUT_OF_RANGE");

    // 3. GeminiLiveVoiceProvider end-to-end SafetyGate + dual-parser parity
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

    let currentMode: SkydiveMode = "guide";
    const events: GeminiGatedActionLineEvent[] = [];
    const gemProvider = new GeminiLiveVoiceProvider(
      {
        apiKey: "gem-key",
        webSocketUrl: "ws://127.0.0.1:19889/gem",
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        socketFactory: async () => mockGemWs,
      },
      {
        sessionId: "s-gem-parity",
        generation: 1,
        getUserMode: () => currentMode,
        onAudioDelta: () => {},
        onSpeechStarted: () => {},
        onTranscript: () => {},
        onAssistantText: () => {},
        onStopRequested: () => {},
        onError: () => {},
        onModelActionLine: (evt) => {
          events.push(evt);
        },
      },
    );
    await gemProvider.connect();

    // In Guide mode: uncolored 3-arg `circle 500 500 80` is GUI acting -> MUST BE BLOCKED!
    // Colored `circle 500 500 80 color=sky` and `switch_display next` -> MUST BE ALLOWED!
    wsTextListener?.(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              {
                text: [
                  "circle 500 500 80",
                  "circle 500 500 80 color=sky",
                  "switch_display next",
                ].join("\n"),
              },
            ],
          },
          turnComplete: true,
        },
      }),
    );
    await gemProvider.waitForActionQueue();
    expect(events).toHaveLength(3);
    expect(events[0]!.parsed.ok).toBe(true);
    if (events[0]!.parsed.ok) {
      expect(events[0]!.parsed.command.category).toBe("acting");
    }
    expect(events[0]!.allowed).toBe(false);
    expect(events[0]!.blockedReason).toBe("guide_mode_acting_denied");
    expect(events[1]!.allowed).toBe(true);
    expect(events[2]!.allowed).toBe(true);

    // Switch to Drive mode: test `press "+"`, `hotkey "cmd++"`, valid `ellipse 500 500 80 40`,
    // and out-of-bounds `ellipse 950 500 80 40` / `circle 30 500 80`!
    events.length = 0;
    currentMode = "drive";
    wsTextListener?.(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              {
                text: [
                  'press "+"',
                  'hotkey "cmd++"',
                  "ellipse 500 500 80 40",
                  "ellipse 950 500 80 40",
                  "circle 30 500 80",
                ].join("\n"),
              },
            ],
          },
          turnComplete: true,
        },
      }),
    );
    await gemProvider.waitForActionQueue();
    expect(events).toHaveLength(5);
    expect(events[0]!.parsed.ok && events[0]!.parsed.command.keys).toEqual([
      "+",
    ]);
    expect(events[0]!.allowed).toBe(true);
    expect(events[1]!.parsed.ok && events[1]!.parsed.command.keys).toEqual([
      "cmd",
      "+",
    ]);
    expect(events[1]!.allowed).toBe(true);
    expect(events[2]!.parsed.ok).toBe(true);
    expect(events[2]!.allowed).toBe(true);
    expect(events[3]!.parsed.ok).toBe(false);
    expect(events[3]!.blockedReason).toBe("COORDINATE_OUT_OF_RANGE");
    expect(events[4]!.parsed.ok).toBe(false);
    expect(events[4]!.blockedReason).toBe("COORDINATE_OUT_OF_RANGE");
    await gemProvider.close();

    // 4. LiveSkydiveHost: Guide-mode executeDirectActionLine permits switch_display while blocking click
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: { mode: "guide", voiceMode: "off" },
    });
    await host.start();
    const blockedClick = await host.executeDirectActionLine("click 500 500");
    expect(blockedClick).toEqual({
      ok: false,
      verb: "click",
      error: "guide_mode_readonly",
    });
    const switchRes = await host.executeDirectActionLine("switch_display next");
    expect(switchRes.error).not.toBe("guide_mode_readonly");
    expect(switchRes.verb).toBe("switch_display");
    await host.stop("shutdown");
  });

  it("keeps speech_hold_v2 epoch synced on server-hands-free speech_onset while held, interrupts cloud realtime on single-Escape without escPaused, and stops session-wide stale_lease_epoch", async () => {
    // 1. Server hands-free speech_hold_v2 epoch sync when host speech hold is ALREADY true
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    let releaseStt!: () => void;
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: {
        mode: "drive",
        voiceMode: "local-live",
        speculativeVoicePrefetch: false,
      },
      neuralVadFactory: false,
      sttAdapter: {
        id: "hold-sync-stt",
        async transcribe() {
          await new Promise<void>((r) => {
            releaseStt = r;
          });
          return { text: "嗯", durationMs: 20 }; // ambient backchannel -> triage "drop"
        },
      },
      liveModel: {
        get lastTtftMs() {
          return 5;
        },
        get lastUsage() {
          return undefined;
        },
        async *streamFast() {
          await new Promise((r) => setTimeout(r, 200));
          yield 'done "ok"\n';
        },
        async completeSlow() {
          return { content: "{}", elapsedMs: 5 };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });

    await host.start();
    const companion = createCompanionClient();
    const holdMsgs: Array<{
      readonly hold_epoch: number;
      readonly held: boolean;
      readonly speech_seq?: number;
    }> = [];
    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.hold") {
        holdMsgs.push(msg.data);
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 4242,
      capabilities: ["protocol.v1.1", "speech_hold_v2", "mic_control"],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });

    // Start an active Drive task so host is busy (enabling barge-in -> #holdForSpeech)
    const turnPromise = host.runTurn("keep watching");
    await new Promise((r) => setTimeout(r, 15));

    companion.sendEnvelope("input.audio.start", {
      sample_rate: 24_000,
      commit: false,
      until_release: false,
    });
    let seq = 1;
    for (let i = 0; i < 4; i += 1) {
      companion.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        seq++,
        makeToneChunk(9000, 40),
      );
    }
    // Track U3: host Silero barge-in activates TS-side speech gate without locking companion via computer.hold(true).
    expect(holdMsgs.some((h) => h.held === true)).toBe(false);

    // Companion RMS speech_onset arrives while host.#speechHeld is ALREADY true:
    // MUST immediately acknowledge held:false WITHOUT incrementing/desyncing active hold_epoch / capEpoch!
    companion.sendEnvelope("voice.speech_onset", {
      seq: 99,
      monotonic_ms: 1200,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(holdMsgs.length).toBeGreaterThanOrEqual(1);
    const activeHoldEpoch = holdMsgs.at(-1)!.hold_epoch;
    expect(holdMsgs.at(-1)).toEqual({
      hold_epoch: activeHoldEpoch,
      held: false,
      speech_seq: 99,
    });

    companion.sendEnvelope("voice.speech_onset", {
      seq: 100,
      monotonic_ms: 1250,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(holdMsgs.at(-1)).toEqual({
      hold_epoch: activeHoldEpoch,
      held: false,
      speech_seq: 100,
    });

    // End utterance -> STT in flight; finish STT with backchannel ("drop") -> releases TS speech gate cleanly!
    for (let i = 0; i < 12; i += 1) {
      companion.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        seq++,
        makeToneChunk(0, 40),
      );
    }
    await new Promise((r) => setTimeout(r, 10));
    releaseStt();
    await new Promise((r) => setTimeout(r, 20));

    // Single-Escape via audio.clear(reason="escape") in server hands-free mode keeps escPaused === false!
    companion.sendEnvelope("audio.clear", { reason: "escape" });
    await turnPromise.catch(() => undefined);
    expect(host.triggerRouter.isEscPaused).toBe(false);

    // Command-scoped stale_lease_epoch (cmd_id present) is ignored by host loop,
    // whereas session-wide stale_lease_epoch (cmd_id undefined) stops active loop!
    const turn2 = host.runTurn("second task");
    await new Promise((r) => setTimeout(r, 15));
    companion.sendEnvelope("computer.input.nack", {
      cmd_id: "cmd-stale-1",
      reason: "stale_lease_epoch",
      scope: "command",
      held_released: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(host.isRunning).toBe(true);

    companion.sendEnvelope("computer.input.nack", {
      reason: "stale_lease_epoch",
      scope: "session",
      held_released: [],
    });
    const res2 = await turn2;
    expect(res2.cancelledReason).toBe("nack:stale_lease_epoch");

    await host.stop("shutdown");
  });
});
