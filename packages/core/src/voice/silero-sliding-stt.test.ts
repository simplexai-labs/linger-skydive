import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import * as jpegCodec from "../live/jpeg-codec.js";
import { describe, expect, it } from "vitest";
import { LiveSkydiveHost } from "../live/host.js";
import {
  computePartialNetCharChange,
  LiveTriggerRouter,
} from "../live/triggers.js";
import type {
  ChatMessage,
  LiveModel,
  LiveSlowCompletion,
  Usage,
} from "../live/types.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
  type SkydiveLogger,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import {
  computeAcceptKey,
  encodeCloseFrame,
  encodeWebSocketFrame,
  OPCODE_BINARY,
  OPCODE_CLOSE,
  OPCODE_TEXT,
  parseHttpUpgradeRequest,
  WebSocketFrameDecoder,
} from "../transport/rfc6455.js";
import { SKYDIVE_LOOPBACK_WS_TEST_TOKEN } from "./realtime-provider.js";
import { int16ToBytesLE } from "./resampler.js";
import {
  SILERO_VAD_WINDOW_SAMPLES,
  SileroVAD,
  tryLoadSileroVadBinding,
  type NeuralVadModel,
} from "./silero-vad.js";
import type { SttAdapter } from "./stt-adapter.js";
import { VoiceSessionController } from "./voice-session.js";

function makeSinePcm16(
  durationMs: number,
  options: {
    readonly sampleRate?: number;
    readonly amplitude?: number;
    readonly freqHz?: number;
  } = {},
): Uint8Array {
  const sampleRate = options.sampleRate ?? 24_000;
  const amplitude = options.amplitude ?? 9_000;
  const freqHz = options.freqHz ?? 220;
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.round(
      amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate),
    );
  }
  return int16ToBytesLE(samples);
}

function makeSilencePcm16(durationMs: number, sampleRate = 24_000): Uint8Array {
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);
  return new Uint8Array(sampleCount * 2);
}

function slicePcmChunks(
  pcm: Uint8Array,
  chunkMs = 40,
  sampleRate = 24_000,
): Uint8Array[] {
  const bytesPerChunk = Math.floor((sampleRate * chunkMs) / 1000) * 2;
  const out: Uint8Array[] = [];
  for (let offset = 0; offset < pcm.byteLength; offset += bytesPerChunk) {
    const end = Math.min(pcm.byteLength, offset + bytesPerChunk);
    if (end - offset >= 2) {
      out.push(pcm.subarray(offset, end));
    }
  }
  return out;
}

function makeSolidJpeg(
  width = 320,
  height = 180,
  rgb: readonly [number, number, number] = [36, 44, 58],
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const idx = i * 4;
    rgba[idx] = rgb[0];
    rgba[idx + 1] = rgb[1];
    rgba[idx + 2] = rgb[2];
    rgba[idx + 3] = 255;
  }
  const encoded = jpegCodec.encode({ width, height, data: rgba }, 75);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeFrameMeta(seq: number): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 720,
    scale: 1,
    active_display_rect: [0, 0, 1280, 720],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1280, 720],
        scale: 1,
        is_active: true,
      },
    ],
    frontmost_bundle_id: "com.apple.Safari",
    frontmost_app: "Safari",
    capture_pid: 5150,
    capture_bundle_id: "com.apple.Safari",
    cursor: { x: 400, y: 300 },
    capture_monotonic_ms: Date.now(),
  };
}

function extractLastUserText(messages: ChatMessage[]): string {
  const last = [...messages].reverse().find((m) => m.role === "user");
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  return last.content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Spec §18: Periodic 650 ms Sliding-Window Partial STT & Silero Neural VAD", () => {
  it("Test 1: fires periodic ~650 ms sliding-window STT during 2.2s uninterrupted speech, aborts slow partials on supersession, throttles <4 char deltas, runs mid-speech speculative actions, and transcribes full 2.2s audio on end", async () => {
    const sampleRate = 24_000;
    const pcmBytesPerMs = (sampleRate * 2) / 1000; // 48 bytes/ms @ 24 kHz

    // Mock Silero neural VAD returning high speech probability on non-silent windows.
    const mockSileroModel: NeuralVadModel = {
      predict(window16k512: Int16Array): number {
        expect(window16k512.length).toBe(SILERO_VAD_WINDOW_SAMPLES);
        let energy = 0;
        for (let i = 0; i < window16k512.length; i += 1) {
          const s = window16k512[i] ?? 0;
          energy += s * s;
        }
        return energy > 0 ? 0.91 : 0.01;
      },
      reset() {},
    };

    interface RecordedSttCall {
      readonly callIndex: number;
      readonly wavBytes: number;
      readonly approxAudioMs: number;
      readonly signal?: AbortSignal;
      aborted: boolean;
    }

    const sttCalls: RecordedSttCall[] = [];
    let releaseSlowSecondCall: (() => void) | undefined;

    const sttAdapter: SttAdapter = {
      id: "sliding-test-stt",
      preferredSampleRate: sampleRate,
      async transcribe(wav, options) {
        const callIndex = sttCalls.length + 1;
        const pcmBytes = Math.max(0, wav.byteLength - 44);
        const record: RecordedSttCall = {
          callIndex,
          wavBytes: wav.byteLength,
          approxAudioMs: Math.round(pcmBytes / pcmBytesPerMs),
          signal: options?.signal,
          aborted: false,
        };
        sttCalls.push(record);
        options?.signal?.addEventListener(
          "abort",
          () => {
            record.aborted = true;
          },
          { once: true },
        );

        // Call 1 (~650 ms): resolves quickly with initial partial.
        if (callIndex === 1) {
          return { text: "scroll down the", durationMs: record.approxAudioMs };
        }
        // Call 2 (~1300 ms): intentionally slow so Call 3 (~1950 ms) aborts it via AbortSignal!
        if (callIndex === 2) {
          await new Promise<void>((resolve, reject) => {
            releaseSlowSecondCall = resolve;
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error("aborted_by_next_window")),
              { once: true },
            );
          });
          return {
            text: "scroll down the stale",
            durationMs: record.approxAudioMs,
          };
        }
        // Call 3 (~1950 ms): resolves with >= 4 char growth -> triggers 2nd speculative action.
        if (callIndex === 3) {
          return {
            text: "scroll down the settings page",
            durationMs: record.approxAudioMs,
          };
        }
        // Call 4 (final 2.2s full utterance): must contain the full 2.2s audio & trailing words!
        return {
          text: "scroll down the settings page and click Save",
          durationMs: record.approxAudioMs,
        };
      },
    };

    const fastPrompts: string[] = [];
    let lastUsage: Usage | undefined;
    const fakeLiveModel: LiveModel = {
      get lastTtftMs() {
        return 12;
      },
      get lastUsage() {
        return lastUsage;
      },
      async *streamFast(messages: ChatMessage[]): AsyncIterable<string> {
        const prompt = extractLastUserText(messages);
        fastPrompts.push(prompt);
        lastUsage = {
          promptTokens: 1200,
          cachedTokens: 900,
          completionTokens: 20,
        };
        if (prompt.includes("Trigger: partial speech")) {
          yield "scroll 400 300 0 180\n";
          return;
        }
        yield 'say "Saved settings"\n';
        yield 'done "Scrolled and clicked Save"\n';
      },
      completeSlow(): Promise<LiveSlowCompletion> {
        return Promise.resolve({
          content: JSON.stringify({
            task_completed: true,
            should_continue: false,
            next_action_plan: "done",
          }),
          elapsedMs: 10,
        });
      },
      prefill(): Promise<void> {
        return Promise.resolve();
      },
      detectMaxModelLen(): Promise<number | undefined> {
        return Promise.resolve(131_072);
      },
    };

    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: {
        mode: "drive",
        voiceMode: "local-live",
        speculativeVoicePrefetch: true,
      },
      sttAdapter,
      neuralVadFactory: () => mockSileroModel,
      liveModel: fakeLiveModel,
      params: {
        postActionSettleMs: 10,
        postActionFreshTimeoutMs: 50,
      },
    });

    expect(host.voice.vadBackend).toBe("silero");
    expect(host.getFullDuplexRuntimeSnapshot().vadBackend).toBe("silero");

    await host.start();
    const companion = createCompanionClient();
    const hostMessages: HostToCompanionMessage[] = [];
    companion.on("message", (msg: HostToCompanionMessage) => {
      hostMessages.push(msg);
      if (msg.type === "computer.commands") {
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 3131,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
        "mic_control",
        "turn_cancel",
      ],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    companion.sendEnvelope("media.frame.meta", makeFrameMeta(1));
    companion.sendBinary(BINARY_KIND_JPEG, Date.now(), 1, makeSolidJpeg());

    const finalTranscripts: string[] = [];
    host.on("voiceTranscript", (t: string) => finalTranscripts.push(t));

    // Begin streaming 1.2s (1,200 ms = 30 x 40 ms chunks) of uninterrupted voiced speech
    // at the 300 ms sliding-window partial STT cadence.
    companion.sendEnvelope("input.audio.start", {
      sample_rate: sampleRate,
      commit: false,
      until_release: false,
    });

    const continuous1200ms = slicePcmChunks(
      makeSinePcm16(1_200, { sampleRate, amplitude: 9_000, freqHz: 240 }),
      40,
      sampleRate,
    );
    expect(continuous1200ms).toHaveLength(30);

    let seq = 1;
    // Phase A: stream first 360 ms (9 x 40 ms chunks) -> crosses ~300 ms window #1.
    for (let i = 0; i < 9; i += 1) {
      companion.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        seq++,
        continuous1200ms[i]!,
      );
    }
    await host.voice.waitForVadIdle();
    await waitFor(() => sttCalls.length === 1);
    expect(sttCalls[0]!.approxAudioMs).toBeGreaterThanOrEqual(300);
    expect(sttCalls[0]!.approxAudioMs).toBeLessThanOrEqual(400);

    // Wait for speculative action #1 to run mid-speech in LiveTriggerRouter + LiveLoop!
    await waitFor(
      () => host.getFullDuplexRuntimeSnapshot().speculativePrefetches === 1,
    );
    await waitFor(() =>
      hostMessages.some(
        (m) =>
          m.type === "computer.commands" && m.data.cmds[0]?.verb === "scroll",
      ),
    );
    expect(finalTranscripts).toHaveLength(0);

    // Verify < 4 char net change throttling in LiveTriggerRouter during the same utterance:
    // "scroll down the" -> "scroll down the!" (0 chars) and "scroll down the p" (+2 chars < 4) are throttled!
    expect(
      computePartialNetCharChange("scroll down the", "scroll down the p"),
    ).toBe(2);
    const throttled1 =
      await host.triggerRouter.onPartialTranscript("scroll down the!");
    const throttled2 =
      await host.triggerRouter.onPartialTranscript("scroll down the p");
    expect(throttled1.action).toBe("throttled_delta");
    expect(throttled2.action).toBe("throttled_delta");
    expect(host.getFullDuplexRuntimeSnapshot().speculativePrefetches).toBe(1);

    // Phase B: stream up to 680 ms (chunks 9..16) -> crosses ~600 ms window #2 (stalls pending).
    for (let i = 9; i < 17; i += 1) {
      companion.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        seq++,
        continuous1200ms[i]!,
      );
    }
    await host.voice.waitForVadIdle();
    await waitFor(() => sttCalls.length === 2);
    expect(sttCalls[1]!.approxAudioMs).toBeGreaterThanOrEqual(600);
    expect(sttCalls[1]!.approxAudioMs).toBeLessThanOrEqual(720);
    expect(sttCalls[1]!.aborted).toBe(false);

    // Ensure speech_resumed does NOT abort an in-flight sliding-window partial STT (§18.1).
    host.voice.handleSpeechResumed();
    expect(sttCalls[1]!.aborted).toBe(false);

    // Phase C: stream up to 1,000 ms (chunks 17..24) -> crosses ~900 ms window #3,
    // immediately aborting slow window #2 via AbortSignal!
    for (let i = 17; i < 25; i += 1) {
      companion.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        seq++,
        continuous1200ms[i]!,
      );
    }
    await host.voice.waitForVadIdle();
    await waitFor(() => sttCalls.length === 3);
    expect(sttCalls[1]!.aborted).toBe(true);
    expect(sttCalls[1]!.signal?.aborted).toBe(true);
    releaseSlowSecondCall?.();

    expect(sttCalls[2]!.approxAudioMs).toBeGreaterThanOrEqual(900);
    expect(sttCalls[2]!.approxAudioMs).toBeLessThanOrEqual(1040);

    // Window #3 ("scroll down the settings page", +14 chars >= 4) triggers speculative run #2 mid-speech!
    await waitFor(
      () => host.getFullDuplexRuntimeSnapshot().speculativePrefetches === 2,
    );

    // Phase D: stream final 200 ms (chunks 25..29 -> 1.2s total) and end utterance ->
    // full-utterance finalization guard MUST see finalPcm.byteLength > window3.pcmByteLength
    // and transcribe the FULL 1.2s buffer!
    for (let i = 25; i < continuous1200ms.length; i += 1) {
      companion.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        seq++,
        continuous1200ms[i]!,
      );
    }
    await host.voice.waitForVadIdle();
    companion.sendEnvelope("input.audio.end", {
      sample_rate: sampleRate,
      commit: true,
    });

    await waitFor(() => finalTranscripts.length === 1);
    expect(sttCalls).toHaveLength(4);
    expect(sttCalls[3]!.wavBytes).toBeGreaterThan(sttCalls[2]!.wavBytes);
    expect(sttCalls[3]!.approxAudioMs).toBeGreaterThanOrEqual(1180);
    expect(finalTranscripts).toEqual([
      "scroll down the settings page and click Save",
    ]);

    // Wait for final task execution to complete cleanly.
    await waitFor(() =>
      fastPrompts.some((p) =>
        p.includes("scroll down the settings page and click Save"),
      ),
    );

    await host.stop("shutdown");
  });

  it("Test 2: Silero VAD ignores loud -20 dBFS mechanical keyboard clacks without barge-in, resamples 24 kHz -> 16 kHz 512-sample windows with anti-aliasing, and barges in + transcribes real speech", async () => {
    const sampleRate = 24_000;
    const seenWindowSizes: number[] = [];
    const seenWindowPeaks: number[] = [];
    let currentMockProb = 0.04;

    const mockSilero: NeuralVadModel = {
      predict(window16k512: Int16Array): Promise<number> {
        seenWindowSizes.push(window16k512.length);
        let peak = 0;
        for (let i = 0; i < window16k512.length; i += 1) {
          const abs = Math.abs(window16k512[i] ?? 0);
          if (abs > peak) peak = abs;
        }
        seenWindowPeaks.push(peak);
        return Promise.resolve(currentMockProb);
      },
      reset() {},
    };

    const audioClears: string[] = [];
    const utteranceStarts: number[] = [];
    const speechOnsets: number[] = [];
    const bargeIns: number[] = [];
    const transcripts: string[] = [];
    let sttInvocations = 0;
    let agentBusy = true;
    let agentSpeaking = true;

    const controller = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      neuralVadFactory: () => mockSilero,
      vadOptions: {
        sampleRate,
        minDb: -38,
        startMs: 90,
        speculativePauseMs: 360,
        hangoverMs: 520,
      },
      sttAdapter: {
        id: "keyboard-immunity-stt",
        preferredSampleRate: sampleRate,
        async transcribe(wav) {
          sttInvocations += 1;
          expect(wav.byteLength).toBeGreaterThan(44 + 10_000);
          return { text: "open Notes now", durationMs: 420 };
        },
      },
      isAgentBusy: () => agentBusy,
      isAgentSpeaking: () => agentSpeaking,
      onSendAudioClear: (reason) => audioClears.push(reason),
      onUtteranceStart: (seq) => utteranceStarts.push(seq),
      onSpeechOnset: (seq) => speechOnsets.push(seq),
      onBargeIn: () => bargeIns.push(1),
      onTranscript: (t) => transcripts.push(t),
      onStopRequested: () => {},
    });

    await controller.waitForVadIdle();
    expect(controller.vadBackend).toBe("silero");

    controller.handleAudioStart(sampleRate, false);

    // 1) Feed 480 ms of loud -20 dBFS (~3,277 amplitude, well above -30 dBFS echo-boosted threshold!)
    // transient mechanical-keyboard click bursts at 24 kHz while Silero returns prob = 0.04.
    currentMockProb = 0.04;
    const loudKeyboardClick24k = makeSinePcm16(480, {
      sampleRate,
      amplitude: 4_600, // ~ -17 dBFS (> -30 dBFS requiredBargeDb!)
      freqHz: 1_200,
    });
    let seq = 1;
    for (const chunk of slicePcmChunks(loudKeyboardClick24k, 40, sampleRate)) {
      controller.handleMicPcm16(chunk, seq++);
    }
    await controller.waitForVadIdle();

    // Every window sent to Silero MUST be resampled from 24 kHz -> 16 kHz in 512-sample blocks.
    expect(seenWindowSizes.length).toBeGreaterThanOrEqual(14);
    expect(seenWindowSizes.every((len) => len === 512)).toBe(true);

    // ZERO false start, ZERO false user_barge_in, ZERO STT calls!
    expect(controller.isVadActive).toBe(false);
    expect(utteranceStarts).toEqual([]);
    expect(speechOnsets).toEqual([]);
    expect(bargeIns).toEqual([]);
    expect(audioClears).toEqual([]);
    expect(sttInvocations).toBe(0);

    // Also verify 25-tap Blackman-windowed sinc anti-aliasing attenuates >9.5 kHz ultrasonic/key-click energy
    // before downsampling 24 kHz -> 16 kHz (> 40 dB attenuation at 10.5 kHz).
    const beforeHighFreqCount = seenWindowPeaks.length;
    const highFreq10k5 = makeSinePcm16(160, {
      sampleRate,
      amplitude: 10_000,
      freqHz: 10_500,
    });
    for (const chunk of slicePcmChunks(highFreq10k5, 40, sampleRate)) {
      controller.handleMicPcm16(chunk, seq++);
    }
    await controller.waitForVadIdle();
    const steadyHighFreqPeak = seenWindowPeaks.at(-1) ?? 10_000;
    expect(seenWindowPeaks.length).toBeGreaterThan(beforeHighFreqCount + 2);
    expect(steadyHighFreqPeak).toBeLessThan(300); // > 30 dB suppression of 10.5 kHz alias!

    // 2) Now feed real speech frames (amplitude 8,000 ~ -12 dBFS, Silero prob = 0.88, then hysteresis 0.42 >= 0.35),
    // followed by silence (prob = 0.02) -> MUST trigger start, user_barge_in, and full 24 kHz transcription!
    currentMockProb = 0.88;
    for (const chunk of slicePcmChunks(
      makeSinePcm16(240, { sampleRate, amplitude: 8_000, freqHz: 220 }),
      40,
      sampleRate,
    )) {
      controller.handleMicPcm16(chunk, seq++);
    }
    await controller.waitForVadIdle();

    // Hysteresis band: 0.42 is < 0.50 onset but >= 0.35 offset, so Silero stays active!
    currentMockProb = 0.42;
    for (const chunk of slicePcmChunks(
      makeSinePcm16(160, { sampleRate, amplitude: 8_000, freqHz: 220 }),
      40,
      sampleRate,
    )) {
      controller.handleMicPcm16(chunk, seq++);
    }
    await controller.waitForVadIdle();

    expect(controller.isVadActive).toBe(true);
    expect(utteranceStarts.length).toBe(1);
    expect(audioClears).toEqual(["user_barge_in"]);
    expect(speechOnsets.length).toBe(1);

    agentSpeaking = false;
    agentBusy = false;
    currentMockProb = 0.02;
    for (const chunk of slicePcmChunks(
      makeSilencePcm16(600, sampleRate),
      40,
      sampleRate,
    )) {
      controller.handleMicPcm16(chunk, seq++);
    }
    await controller.waitForVadIdle();
    await waitFor(() => transcripts.length === 1);

    expect(transcripts).toEqual(["open Notes now"]);
    // 400 ms voiced utterance crosses the 300 ms sliding partial window (1 partial + 1 final = 2).
    expect(sttInvocations).toBe(2);
    controller.dispose();
  });

  it("Test 3: falls back smoothly to EnergyVAD with warning logged on both load failure and mid-stream predict() rejection", async () => {
    const createRecordingLogger = () => {
      const warnings: Array<{
        readonly event: string;
        readonly data?: Record<string, unknown>;
      }> = [];
      const logger: SkydiveLogger = {
        info() {},
        warn(event, data) {
          warnings.push({ event, data });
        },
        error() {},
      };
      return { logger, warnings };
    };

    // 3a) Factory throws on load -> immediate EnergyVAD fallback + 1 warning.
    {
      const { logger, warnings } = createRecordingLogger();
      const transcripts: string[] = [];
      const ctrl = new VoiceSessionController({
        voiceMode: "local-live",
        handsFree: true,
        logger,
        neuralVadFactory: () => {
          throw new Error("dlopen_symbol_missing");
        },
        vadOptions: { startMs: 80, hangoverMs: 240, speculativePauseMs: 0 },
        sttAdapter: {
          id: "fallback-load-throw",
          async transcribe() {
            return { text: "recovered after load throw", durationMs: 200 };
          },
        },
        isAgentBusy: () => false,
        onSendAudioClear: () => {},
        onTranscript: (t) => transcripts.push(t),
        onStopRequested: () => {},
      });

      expect(ctrl.vadBackend).toBe("energy");
      expect(
        warnings.some((w) => w.event === "skydive.voice.silero_vad_fallback"),
      ).toBe(true);

      ctrl.handleAudioStart(24_000);
      let seq = 1;
      for (const chunk of slicePcmChunks(makeSinePcm16(360), 40)) {
        ctrl.handleMicPcm16(chunk, seq++);
      }
      for (const chunk of slicePcmChunks(makeSilencePcm16(320), 40)) {
        ctrl.handleMicPcm16(chunk, seq++);
      }
      await waitFor(() => transcripts.length === 1);
      expect(transcripts).toEqual(["recovered after load throw"]);
      ctrl.dispose();
    }

    // 3b) Factory returns undefined -> immediate EnergyVAD fallback + 1 warning.
    {
      const { logger, warnings } = createRecordingLogger();
      const ctrl = new VoiceSessionController({
        voiceMode: "local-live",
        handsFree: true,
        logger,
        neuralVadFactory: () => undefined,
        isAgentBusy: () => false,
        onSendAudioClear: () => {},
        onTranscript: () => {},
        onStopRequested: () => {},
      });
      expect(ctrl.vadBackend).toBe("energy");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.event).toBe("skydive.voice.silero_vad_fallback");
      ctrl.dispose();
    }

    // 3c) Mid-stream predict() rejection -> logs warning, switches vadBackend to "energy",
    // replays buffered pre-crash frames into EnergyVAD, and finishes transcribing the utterance!
    {
      const { logger, warnings } = createRecordingLogger();
      const transcripts: string[] = [];
      let predictCalls = 0;

      const flakyModel: NeuralVadModel = {
        predict(): Promise<number> {
          predictCalls += 1;
          // Call 1 is warmCheck(); calls 2..4 succeed during utterance onset; call 5 rejects mid-stream!
          if (predictCalls >= 5) {
            return Promise.reject(new Error("onnx_mid_stream_fault"));
          }
          return Promise.resolve(0.9);
        },
        reset() {},
      };

      const ctrl = new VoiceSessionController({
        voiceMode: "local-live",
        handsFree: true,
        logger,
        neuralVadFactory: () => flakyModel,
        vadOptions: { startMs: 80, hangoverMs: 240, speculativePauseMs: 0 },
        sttAdapter: {
          id: "fallback-midstream",
          preferredSampleRate: 24_000,
          async transcribe(wav) {
            // Must include both the pre-crash replayed chunks and post-crash chunks (>= 360 ms @ 24 kHz = 17,280 bytes).
            expect(wav.byteLength).toBeGreaterThanOrEqual(44 + 17_000);
            return { text: "seamless mid-stream fallback", durationMs: 400 };
          },
        },
        isAgentBusy: () => false,
        onSendAudioClear: () => {},
        onTranscript: (t) => transcripts.push(t),
        onStopRequested: () => {},
      });

      await ctrl.waitForVadIdle();
      expect(ctrl.vadBackend).toBe("silero");

      ctrl.handleAudioStart(24_000);
      let seq = 1;
      for (const chunk of slicePcmChunks(makeSinePcm16(400), 40)) {
        ctrl.handleMicPcm16(chunk, seq++);
      }
      await ctrl.waitForVadIdle();

      // Flaky Silero failed on call 5 -> must have smoothly transitioned to EnergyVAD!
      expect(ctrl.vadBackend).toBe("energy");
      expect(
        warnings.filter((w) => w.event === "skydive.voice.silero_vad_fallback"),
      ).toHaveLength(1);
      expect(warnings[0]?.data?.stage).toBe("predict");

      for (const chunk of slicePcmChunks(makeSilencePcm16(320), 40)) {
        ctrl.handleMicPcm16(chunk, seq++);
      }
      await waitFor(() => transcripts.length === 1);
      expect(transcripts).toEqual(["seamless mid-stream fallback"]);
      ctrl.dispose();
    }
  });

  it("Test 4: real native @livekit/local-inference Silero VAD smoke check loads on this machine and predicts finite probability in [0, 1]", async () => {
    const subpkgMap: Record<string, string> = {
      "darwin-arm64": "@livekit/local-inference-darwin-arm64",
      "darwin-x64": "@livekit/local-inference-darwin-x64",
      "win32-x64": "@livekit/local-inference-win32-x64-msvc",
      "linux-x64": "@livekit/local-inference-linux-x64-gnu",
      "linux-arm64": "@livekit/local-inference-linux-arm64-gnu",
    };
    const subpkg = subpkgMap[`${process.platform}-${process.arch}`];
    const candidateDirs = subpkg
      ? [
          path.join(
            os.homedir(),
            ".simplexai",
            "instances",
            "desktop",
            "data",
            "agent",
            "models",
            "node_modules",
            ...subpkg.split("/"),
          ),
          path.join(
            os.homedir(),
            ".linger-canary",
            "instances",
            "desktop",
            "data",
            "agent",
            "models",
            "node_modules",
            ...subpkg.split("/"),
          ),
        ]
      : [];
    const nativePresent = candidateDirs.some((d) => existsSync(d));

    if (!nativePresent) {
      // On CI machines without Linger localmodels installed, missing binding must return undefined cleanly.
      expect(
        tryLoadSileroVadBinding({
          includeDefaultUserHomes: false,
          env: {},
        }),
      ).toBeUndefined();
      return;
    }

    const model = tryLoadSileroVadBinding();
    expect(model).toBeDefined();

    const silentWindow = new Int16Array(SILERO_VAD_WINDOW_SAMPLES);
    const prob = await model!.predict(silentWindow);
    expect(typeof prob).toBe("number");
    expect(Number.isFinite(prob)).toBe(true);
    expect(prob).toBeGreaterThanOrEqual(0);
    expect(prob).toBeLessThanOrEqual(1);
    expect(prob).toBeLessThan(0.1);
    model!.reset();

    // Also verify SileroVAD + LiveSkydiveHost auto-discover the real native binding with vadBackend === "silero".
    const sileroVad = new SileroVAD(model!, { sampleRate: 24_000 });
    expect(await sileroVad.warmCheck()).toBe(true);
    const silenceEvents = await sileroVad.pushAsync(
      makeSilencePcm16(80, 24_000),
    );
    expect(silenceEvents).toEqual([]);
    sileroVad.close();

    const host = new LiveSkydiveHost({
      transport: createInMemoryCompanionTransportPair().hostTransport,
    });
    await host.voice.waitForVadIdle();
    expect(host.voice.vadBackend).toBe("silero");
    expect(host.getFullDuplexRuntimeSnapshot().vadBackend).toBe("silero");
    await host.stop("shutdown");
  });

  it("enforces >= 4 char net change throttling in LiveTriggerRouter and resets across utterances", async () => {
    const submittedPartials: string[] = [];
    const router = new LiveTriggerRouter({
      loop: {
        state: "idle",
        lastActionFinishedAt: 0,
        async submitTask() {
          return {
            type: "task.completed",
            taskId: "t-1",
            kind: "task",
            status: "completed",
            steps: 1,
            totalMs: 10,
            cacheHitRatio: 0,
          };
        },
        async submitPartial(text) {
          submittedPartials.push(text);
          return {
            type: "task.completed",
            taskId: `s-${submittedPartials.length}`,
            kind: "speculative",
            status: "completed",
            steps: 1,
            totalMs: 10,
            cacheHitRatio: 0,
          };
        },
        async submitScreenWatch() {
          return {
            type: "task.completed",
            taskId: "w-1",
            kind: "watch",
            status: "noop",
            steps: 1,
            totalMs: 5,
            cacheHitRatio: 0,
          };
        },
        pushLive() {},
      },
    });

    const first = await router.onPartialTranscript("find the blue");
    expect(first.action).toBe("started_speculative");
    await first.taskPromise;

    // +3 chars (" bt") -> net change 3 < 4 -> throttled!
    const shortDelta = await router.onPartialTranscript("find the blue bt");
    expect(shortDelta.action).toBe("throttled_delta");
    expect(submittedPartials).toEqual(["find the blue"]);

    // +7 chars (" button") -> net change 7 >= 4 -> started!
    const grownDelta = await router.onPartialTranscript("find the blue button");
    expect(grownDelta.action).toBe("started_speculative");
    await grownDelta.taskPromise;
    expect(submittedPartials).toEqual([
      "find the blue",
      "find the blue button",
    ]);

    // Reset on new utterance allows the short phrase to trigger again!
    router.onUtteranceStart();
    const nextUtterance = await router.onPartialTranscript("find the blue");
    expect(nextUtterance.action).toBe("started_speculative");
    await nextUtterance.taskPromise;
    expect(submittedPartials).toHaveLength(3);
  });

  it("Test 5 (spec §19.2): xai-live streams mic PCM immediately while gating local user_barge_in on Silero neural VAD, and falls back to energy barge-in if Silero fails", async () => {
    const receivedJson: Array<Record<string, unknown>> = [];
    let receivedBinaryBytes = 0;
    let activeSocket: net.Socket | undefined;

    const wsServer = net.createServer((socket) => {
      activeSocket = socket;
      let upgraded = false;
      let headBuf: Buffer = Buffer.alloc(0);
      const decoder = new WebSocketFrameDecoder({ requireMasked: true });

      const handleWsChunk = (buf: Buffer): void => {
        for (const frame of decoder.push(buf)) {
          if (frame.opcode === OPCODE_TEXT) {
            const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<
              string,
              unknown
            >;
            receivedJson.push(parsed);
            if (parsed.type === "session.update") {
              socket.write(
                encodeWebSocketFrame(
                  OPCODE_TEXT,
                  Buffer.from(
                    JSON.stringify({ type: "session.updated" }),
                    "utf8",
                  ),
                  false,
                ),
              );
            }
          } else if (frame.opcode === OPCODE_BINARY) {
            receivedBinaryBytes += frame.payload.byteLength;
          } else if (frame.opcode === OPCODE_CLOSE) {
            socket.end(encodeCloseFrame(1000, "", false));
          }
        }
      };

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
          if (head.remainder.byteLength > 0) {
            handleWsChunk(head.remainder);
          }
          return;
        }
        handleWsChunk(chunk);
      });
    });

    await new Promise<void>((resolve) =>
      wsServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (wsServer.address() as net.AddressInfo).port;
    const sendServerEvent = (evt: Record<string, unknown>): void => {
      if (!activeSocket || activeSocket.destroyed) return;
      activeSocket.write(
        encodeWebSocketFrame(
          OPCODE_TEXT,
          Buffer.from(JSON.stringify(evt), "utf8"),
          false,
        ),
      );
    };

    let mockProb = 0.03;
    let rejectPredict = false;
    const mockSilero: NeuralVadModel = {
      predict(win: Int16Array): Promise<number> {
        expect(win.length).toBe(SILERO_VAD_WINDOW_SAMPLES);
        if (rejectPredict) {
          return Promise.reject(new Error("silero_xai_runtime_fault"));
        }
        return Promise.resolve(mockProb);
      },
      reset() {},
    };

    const audioClears: string[] = [];
    let bargeInCount = 0;
    const controller = new VoiceSessionController({
      voiceMode: "xai-live",
      neuralVadFactory: () => mockSilero,
      xaiConfig: {
        apiKey: "test-xai-key",
        webSocketUrl: `ws://127.0.0.1:${String(port)}/v1/realtime`,
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
      },
      vadOptions: {
        sampleRate: 24_000,
        minDb: -38,
        startMs: 90,
      },
      isAgentBusy: () => true,
      isAgentSpeaking: () => true,
      onSendAudioClear: (reason) => audioClears.push(reason),
      onBargeIn: () => {
        bargeInCount += 1;
      },
      onTranscript: () => {},
      onStopRequested: () => {},
    });

    try {
      await controller.waitForVadIdle();
      expect(controller.vadBackend).toBe("silero");

      controller.handleAudioStart(24_000);
      await waitFor(
        () =>
          receivedJson.some((m) => m.type === "session.update") &&
          controller.realtimeProvider?.isConnected === true,
      );

      // Simulate an active cloud spoken response so `response.cancel` will fire on barge-in.
      sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "item-1",
      });
      sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item-1",
        transcript: "Hello",
        status: "completed",
      });
      sendServerEvent({
        type: "response.created",
        response: { id: "resp-1" },
      });
      await waitFor(
        () => controller.hasActiveXaiResponse && audioClears.length >= 1,
      );
      await new Promise((r) => setTimeout(r, 5));
      audioClears.length = 0;
      bargeInCount = 0;

      // 1) Feed 360 ms of loud -17 dBFS (> -30 dBFS echo-boosted gate) mechanical keyboard noise
      // where Silero returns prob = 0.03: PCM MUST still stream immediately to xAI, with ZERO barge-in!
      mockProb = 0.03;
      let seq = 1;
      const keyboardNoiseChunks = slicePcmChunks(
        makeSinePcm16(360, {
          sampleRate: 24_000,
          amplitude: 4_800,
          freqHz: 1_100,
        }),
        40,
        24_000,
      );
      for (const chunk of keyboardNoiseChunks) {
        controller.handleMicPcm16(chunk, seq++);
      }
      await waitFor(() => receivedBinaryBytes >= 360 * 48);
      await controller.waitForVadIdle();

      expect(audioClears).toEqual([]);
      expect(bargeInCount).toBe(0);
      expect(
        receivedJson.filter((m) => m.type === "response.cancel"),
      ).toHaveLength(0);

      // 2) Feed 240 ms of real speech (amplitude 8,000, Silero prob = 0.90) -> fires local barge-in once!
      mockProb = 0.9;
      for (const chunk of slicePcmChunks(
        makeSinePcm16(240, {
          sampleRate: 24_000,
          amplitude: 8_000,
          freqHz: 220,
        }),
        40,
        24_000,
      )) {
        controller.handleMicPcm16(chunk, seq++);
      }
      await controller.waitForVadIdle();
      await waitFor(
        () =>
          receivedJson.filter((m) => m.type === "response.cancel").length === 1,
      );
      expect(audioClears).toEqual(["user_barge_in"]);
      expect(bargeInCount).toBe(1);

      // 3) Reset burst with brief silence, trigger a Silero runtime failure during a new active response,
      // and verify automatic fallback to EnergyVAD barge-in in xai-live mode!
      mockProb = 0.01;
      for (const chunk of slicePcmChunks(makeSilencePcm16(160, 24_000), 40)) {
        controller.handleMicPcm16(chunk, seq++);
      }
      await controller.waitForVadIdle();

      audioClears.length = 0;
      bargeInCount = 0;
      sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "item-2",
      });
      sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item-2",
        transcript: "Next",
        status: "completed",
      });
      sendServerEvent({
        type: "response.created",
        response: { id: "resp-2" },
      });
      await waitFor(
        () => controller.hasActiveXaiResponse && audioClears.length >= 1,
      );
      await new Promise((r) => setTimeout(r, 5));
      audioClears.length = 0;
      bargeInCount = 0;

      rejectPredict = true;
      for (const chunk of slicePcmChunks(
        makeSinePcm16(240, {
          sampleRate: 24_000,
          amplitude: 8_500,
          freqHz: 240,
        }),
        40,
        24_000,
      )) {
        controller.handleMicPcm16(chunk, seq++);
      }
      await controller.waitForVadIdle();
      expect(controller.vadBackend).toBe("energy");
      await waitFor(
        () =>
          receivedJson.filter((m) => m.type === "response.cancel").length === 2,
      );
      expect(audioClears).toEqual(["user_barge_in"]);
      expect(bargeInCount).toBe(1);
    } finally {
      await controller.close();
      activeSocket?.destroy();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    }
  });

  it("discovers Silero VAD binding from process.env.LINGER_HOME (options.env omitted) and ~/.linger default home", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "silero-linger-home-"));
    const prevLingerHome = process.env.LINGER_HOME;
    try {
      const lingerEnvHome = path.join(tmpRoot, "custom-linger-home");
      const subpkgDir = path.join(
        lingerEnvHome,
        "models",
        "node_modules",
        "@livekit",
        "local-inference-linux-arm64-gnu",
      );
      mkdirSync(subpkgDir, { recursive: true });
      writeFileSync(
        path.join(subpkgDir, "index.js"),
        `module.exports = { VAD_WINDOW_SAMPLES: 512, createVad: () => ({ predict: () => 0.42, reset: () => {} }) };`,
        "utf8",
      );

      // Verify production default (`options.env` omitted -> reads `process.env.LINGER_HOME`).
      process.env.LINGER_HOME = lingerEnvHome;
      const loadedFromProcessEnv = tryLoadSileroVadBinding({
        platform: "linux",
        arch: "arm64",
        includeDefaultUserHomes: false,
      });
      expect(loadedFromProcessEnv).toBeDefined();
      expect(loadedFromProcessEnv?.predict(new Int16Array(512))).toBe(0.42);

      const fakeUserHome = path.join(tmpRoot, "fake-user");
      const dotLingerPkgDir = path.join(
        fakeUserHome,
        ".linger",
        "instances",
        "desktop",
        "data",
        "agent",
        "models",
        "node_modules",
        "@livekit",
        "local-inference-linux-arm64-gnu",
      );
      mkdirSync(dotLingerPkgDir, { recursive: true });
      writeFileSync(
        path.join(dotLingerPkgDir, "index.js"),
        `module.exports = { VAD_WINDOW_SAMPLES: 512, createVad: () => ({ predict: () => 0.77, reset: () => {} }) };`,
        "utf8",
      );

      const loadedFromDotLinger = tryLoadSileroVadBinding({
        platform: "linux",
        arch: "arm64",
        includeDefaultUserHomes: true,
        env: { HOME: fakeUserHome, USERPROFILE: fakeUserHome },
      });
      expect(loadedFromDotLinger).toBeDefined();
      expect(loadedFromDotLinger?.predict(new Int16Array(512))).toBe(0.77);
    } finally {
      if (prevLingerHome === undefined) {
        delete process.env.LINGER_HOME;
      } else {
        process.env.LINGER_HOME = prevLingerHome;
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
