import type { TurnRunResult } from "../engine/planner-loop.js";
import type {
  SkydiveAudioClearReason,
  SkydiveLogger,
  SkydiveMode,
  SkydiveVoiceMode,
} from "../protocol/types.js";
import { createNoopLogger } from "../protocol/types.js";
import { EnergyVAD, type EnergyVadOptions } from "./energy-vad.js";
import { resamplePcm16Bytes } from "./resampler.js";
import { encodePcm16ToWav, type SttAdapter } from "./stt-adapter.js";
import type { TtsAdapter } from "./tts-adapter.js";
import {
  XaiRealtimeVoiceSession,
  type XaiDelegatedTurnRequest,
  type XaiRealtimeError,
} from "./xai-realtime.js";

const DEFAULT_SAMPLE_RATE = 24_000;
const MAX_TALK_SECONDS = 120;
const DEFAULT_WATCHDOG_MS = 30_000;
const MIN_VOICED_UTTERANCE_MS = 240; // Reject isolated clicks/coughs (P0-01, A01)
const ECHO_BARGE_IN_DB_BOOST = 8;
const ECHO_BARGE_IN_CONSECUTIVE_FRAMES = 3; // >= 120 ms sustained speech while TTS playing

export interface XaiLiveEndpointConfig {
  readonly apiKey: string;
  readonly webSocketUrl?: string;
  readonly model?: string;
  readonly voice?: string;
  readonly proxyUrl?: string;
  readonly instructions?: string;
  readonly handshakeTimeoutMs?: number;
  readonly sessionTimeoutMs?: number;
  readonly allowInsecureLoopbackWsForTesting?: boolean;
}

export interface SkydiveVoiceRuntimeConfig {
  readonly voiceMode: SkydiveVoiceMode;
  readonly handsFree?: boolean;
  readonly sttAdapter?: SttAdapter;
  readonly ttsAdapter?: TtsAdapter;
  readonly xaiConfig?: XaiLiveEndpointConfig;
  readonly configError?: string;
}

export interface VoiceSessionControllerOptions {
  readonly sttAdapter?: SttAdapter;
  readonly ttsAdapter?: TtsAdapter;
  readonly voiceMode?: SkydiveVoiceMode;
  readonly xaiConfig?: XaiLiveEndpointConfig;
  readonly vadOptions?: EnergyVadOptions;
  readonly watchdogMs?: number;
  readonly minVoicedMs?: number;
  readonly logger?: SkydiveLogger;
  readonly handsFree?: boolean;
  readonly getUserMode?: () => SkydiveMode;
  readonly getPlayedMs?: () => number | undefined;
  readonly isAgentBusy: () => boolean;
  readonly isAgentSpeaking?: () => boolean;
  readonly onSendAudioClear: (
    reason: SkydiveAudioClearReason,
    clearedBeforeSeq?: number,
  ) => void;
  readonly onSendTtsPcmChunk?: (pcm24k: Uint8Array) => void;
  readonly onTranscript: (text: string) => void;
  readonly onExecuteDelegatedTurn?: (
    request: XaiDelegatedTurnRequest,
  ) => Promise<TurnRunResult>;
  readonly onStopRequested: (reason: "user_stop") => void;
  readonly onBargeIn?: () => void;
  readonly onVoiceError?: (code: string) => void;
}

const STOP_PHRASES = new Set([
  "stop",
  "cancel",
  "abort",
  "stop skydive",
  "cancel that",
]);

function normalizeStopPhrase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[.!?,;:]+$/g, "")
    .replace(/\s+/g, " ");
}

function computeFrameDbfs(pcm16: Uint8Array): number {
  const sampleCount = pcm16.byteLength >> 1;
  if (sampleCount <= 0) return -100;
  const dv = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const s = dv.getInt16(i * 2, true) / 32768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  return 20 * Math.log10(Math.max(rms, 1e-5));
}

export class VoiceSessionController {
  readonly #vad: EnergyVAD;
  readonly #baseThresholdDb: number;
  readonly #minVoicedMs: number;
  readonly #logger: SkydiveLogger;
  readonly #watchdogMs: number;
  readonly #getUserMode: () => SkydiveMode;
  readonly #getPlayedMs: (() => number | undefined) | undefined;
  readonly #isAgentBusy: () => boolean;
  readonly #isAgentSpeaking: () => boolean;
  readonly #onSendAudioClear: (
    reason: SkydiveAudioClearReason,
    clearedBeforeSeq?: number,
  ) => void;
  readonly #onSendTtsPcmChunk: ((pcm24k: Uint8Array) => void) | undefined;
  readonly #onTranscript: (text: string) => void;
  readonly #onExecuteDelegatedTurn:
    | ((request: XaiDelegatedTurnRequest) => Promise<TurnRunResult>)
    | undefined;
  readonly #onStopRequested: (reason: "user_stop") => void;
  readonly #onBargeIn?: () => void;
  readonly #onVoiceError?: (code: string) => void;

  #generation = 1;
  #sessionId = "voice-1";
  #disposed = false;
  #voiceMode: SkydiveVoiceMode;
  #handsFree: boolean;
  #sttAdapter?: SttAdapter;
  #ttsAdapter?: TtsAdapter;
  #xaiConfig?: XaiLiveEndpointConfig;
  #xaiSession?: XaiRealtimeVoiceSession;
  #sampleRate = DEFAULT_SAMPLE_RATE;
  #recording = false;
  #manualChunks: Uint8Array[] = [];
  #manualBufferedBytes = 0;
  #voicedSamplesInCurrentRecording = 0;
  #echoConsecutiveSpeechFrames = 0;
  #lastAudioSeq = 0;
  #watchdogTimer?: ReturnType<typeof setTimeout>;
  #inFlightStt?: AbortController;

  constructor(options: VoiceSessionControllerOptions) {
    this.#sttAdapter = options.sttAdapter;
    this.#ttsAdapter = options.ttsAdapter;
    this.#voiceMode =
      options.voiceMode ?? (options.sttAdapter ? "push-to-talk" : "off");
    this.#xaiConfig = options.xaiConfig;
    this.#handsFree = options.handsFree ?? this.#voiceMode === "local-live";
    this.#baseThresholdDb = options.vadOptions?.minDb ?? -38;
    this.#minVoicedMs = options.minVoicedMs ?? MIN_VOICED_UTTERANCE_MS;
    this.#vad = new EnergyVAD(options.vadOptions);
    this.#watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.#logger = options.logger ?? createNoopLogger();
    this.#getUserMode = options.getUserMode ?? (() => "dry-run");
    this.#getPlayedMs = options.getPlayedMs;
    this.#isAgentBusy = options.isAgentBusy;
    this.#isAgentSpeaking = options.isAgentSpeaking ?? options.isAgentBusy;
    this.#onSendAudioClear = options.onSendAudioClear;
    this.#onSendTtsPcmChunk = options.onSendTtsPcmChunk;
    this.#onTranscript = options.onTranscript;
    this.#onExecuteDelegatedTurn = options.onExecuteDelegatedTurn;
    this.#onStopRequested = options.onStopRequested;
    this.#onBargeIn = options.onBargeIn;
    this.#onVoiceError = options.onVoiceError;
  }

  get generation(): number {
    return this.#generation;
  }

  get voiceMode(): SkydiveVoiceMode {
    return this.#voiceMode;
  }

  get isHandsFree(): boolean {
    return this.#handsFree;
  }

  get isRecording(): boolean {
    return this.#recording && !this.#disposed;
  }

  get bufferedBytes(): number {
    return this.#manualBufferedBytes;
  }

  get ttsAdapter(): TtsAdapter | undefined {
    return this.#ttsAdapter;
  }

  get xaiSession(): XaiRealtimeVoiceSession | undefined {
    return this.#xaiSession;
  }

  /**
   * Atomically switches voice runtime configuration (`P0-07`, `A08`):
   * invalidates the previous generation, stops accepting old audio, aborts
   * in-flight STT/Realtime connections, zeroes & discards all buffered pre-swap
   * PCM chunks so pre-swap local audio can NEVER be sent to a newly selected
   * cloud provider, and installs the new immutable configuration.
   */
  async reconfigure(config: SkydiveVoiceRuntimeConfig): Promise<void> {
    this.#rotateGeneration("voice_reconfigure");
    this.#disposed = false;
    this.#voiceMode = config.voiceMode;
    this.#sttAdapter = config.sttAdapter;
    this.#ttsAdapter = config.ttsAdapter;
    this.#xaiConfig = config.xaiConfig;
    this.#handsFree = config.handsFree ?? config.voiceMode === "local-live";
    if (config.configError) {
      this.#onVoiceError?.(config.configError);
    }
  }

  setSttAdapter(adapter: SttAdapter | undefined): void {
    this.#rotateGeneration("voice_reconfigure");
    this.#disposed = false;
    this.#sttAdapter = adapter;
    if (adapter && this.#voiceMode === "off") {
      this.#voiceMode = "push-to-talk";
    }
  }

  setTtsAdapter(adapter: TtsAdapter | undefined): void {
    this.#ttsAdapter = adapter;
  }

  resetSession(sessionId?: string): void {
    this.#rotateGeneration("stop", sessionId);
    this.#disposed = false;
  }

  handleAudioStart(sampleRate: number): void {
    if (this.#disposed) return;
    this.#sampleRate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
    this.#recording = true;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#echoConsecutiveSpeechFrames = 0;
    this.#vad.reset();

    if (this.#voiceMode === "xai-live") {
      void this.#ensureXaiSessionConnected();
    } else if (!this.#handsFree) {
      this.#armWatchdog();
    }
  }

  handleMicPcm16(pcm: Uint8Array, seq: number): void {
    if (this.#disposed || pcm.byteLength < 2) return;
    this.#lastAudioSeq = seq;
    const captureGen = this.#generation;
    const frameDb = computeFrameDbfs(pcm);
    const speakingNow = this.#isAgentSpeaking();

    // Echo-resistant barge-in detection when loudspeakers are active without VPIO AEC.
    const requiredBargeDb = speakingNow
      ? this.#baseThresholdDb + ECHO_BARGE_IN_DB_BOOST
      : this.#baseThresholdDb;
    if (frameDb >= requiredBargeDb) {
      this.#echoConsecutiveSpeechFrames += 1;
      if (!speakingNow || this.#echoConsecutiveSpeechFrames >= 2) {
        this.#voicedSamplesInCurrentRecording += pcm.byteLength >> 1;
      }
    } else {
      this.#echoConsecutiveSpeechFrames = 0;
    }

    if (this.#voiceMode === "xai-live") {
      if (!this.#recording) return;
      if (
        (speakingNow || this.#isAgentBusy()) &&
        this.#echoConsecutiveSpeechFrames >= ECHO_BARGE_IN_CONSECUTIVE_FRAMES
      ) {
        this.#echoConsecutiveSpeechFrames = 0;
        this.#logger.info("skydive.voice.barge_in", { seq, mode: "xai-live" });
        this.#xaiSession?.bargeIn({ localSpeech: true });
        this.#onSendAudioClear("user_barge_in", seq);
        this.#onBargeIn?.();
      }
      if (this.#xaiSession?.isConnected) {
        this.#xaiSession.sendMicPcm16(pcm);
      }
      return;
    }

    const events = this.#vad.push(pcm);
    for (const evt of events) {
      if (this.#disposed || this.#generation !== captureGen) return;
      if (evt.kind === "start") {
        const allowBargeIn =
          !speakingNow ||
          this.#echoConsecutiveSpeechFrames >= ECHO_BARGE_IN_CONSECUTIVE_FRAMES;
        if (allowBargeIn && (this.#isAgentBusy() || speakingNow)) {
          this.#logger.info("skydive.voice.barge_in", { seq });
          this.#onSendAudioClear("user_barge_in", seq);
          this.#onBargeIn?.();
        }
      } else if (evt.kind === "end" && this.#handsFree && this.#recording) {
        // In handsFree mode, ONLY VAD segment completion owns submission (P1-03, A12).
        void this.#transcribeAndDispatch(evt.pcm, captureGen);
      }
    }

    if (!this.#recording || this.#handsFree) {
      return;
    }

    const maxBytes = this.#sampleRate * 2 * MAX_TALK_SECONDS;
    if (this.#manualBufferedBytes + pcm.byteLength > maxBytes) {
      this.#logger.warn("skydive.voice.max_talk_cap_exceeded", {
        buffered_bytes: this.#manualBufferedBytes,
        max_bytes: maxBytes,
      });
      return;
    }

    const copy = new Uint8Array(pcm.byteLength);
    copy.set(pcm);
    this.#manualChunks.push(copy);
    this.#manualBufferedBytes += copy.byteLength;
    this.#armWatchdog();
  }

  handleAudioClear(reason: SkydiveAudioClearReason): void {
    this.#clearWatchdog();
    this.#recording = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#echoConsecutiveSpeechFrames = 0;
    this.#vad.reset();
    if (this.#inFlightStt) {
      this.#inFlightStt.abort(new Error(`audio_clear:${reason}`));
      this.#inFlightStt = undefined;
    }
    if (this.#voiceMode === "xai-live" && this.#xaiSession) {
      if (reason === "escape" || reason === "stop") {
        this.#xaiSession.handleAudioEnd(false);
      } else {
        this.#xaiSession.bargeIn({ localSpeech: reason === "user_barge_in" });
      }
    }
  }

  async handleAudioEnd(commit: boolean): Promise<string | undefined> {
    if (this.#disposed) return undefined;
    const captureGen = this.#generation;
    this.#clearWatchdog();
    this.#recording = false;
    this.#echoConsecutiveSpeechFrames = 0;

    if (this.#voiceMode === "xai-live") {
      this.#zeroAndClearManualChunks();
      this.#vad.reset();
      this.#xaiSession?.handleAudioEnd(commit);
      return undefined;
    }

    const vadFlush = this.#vad.flush();
    const recordedChunks = this.#manualChunks;
    const totalBytes = this.#manualBufferedBytes;
    const voicedSamples = this.#voicedSamplesInCurrentRecording;
    this.#manualChunks = [];
    this.#manualBufferedBytes = 0;
    this.#voicedSamplesInCurrentRecording = 0;

    if (!commit) {
      for (const chunk of recordedChunks) chunk.fill(0);
      return undefined;
    }

    if (this.#handsFree) {
      // Hands-free only flushes uncommitted active VAD tail that meets the
      // minimum voiced duration; already-emitted VAD segments were already
      // transcribed once (P1-03, A01, A12).
      const minVoicedSamples = Math.floor(
        (this.#sampleRate * this.#minVoicedMs) / 1000,
      );
      if (
        vadFlush &&
        vadFlush.kind === "end" &&
        voicedSamples >= minVoicedSamples
      ) {
        return this.#transcribeAndDispatch(vadFlush.pcm, captureGen);
      }
      return undefined;
    }

    if (totalBytes <= 0) {
      return undefined;
    }

    const pcm = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of recordedChunks) {
      pcm.set(c, offset);
      offset += c.byteLength;
    }
    return this.#transcribeAndDispatch(pcm, captureGen);
  }

  noteContext(text: string): void {
    if (this.#disposed) return;
    this.#xaiSession?.note(text);
  }

  dispose(): void {
    this.#disposed = true;
    this.#rotateGeneration("stop");
    this.#disposed = true;
  }

  async close(timeoutMs = 200): Promise<void> {
    this.#disposed = true;
    const prevXai = this.#xaiSession;
    this.#xaiSession = undefined;
    this.#rotateGeneration("stop");
    this.#disposed = true;
    if (prevXai) {
      await prevXai.close(timeoutMs);
    }
  }

  #rotateGeneration(
    reason: SkydiveAudioClearReason,
    nextSessionId?: string,
  ): void {
    this.#generation += 1;
    this.#sessionId = nextSessionId ?? `voice-${this.#generation}`;
    this.#clearWatchdog();
    this.#recording = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#echoConsecutiveSpeechFrames = 0;
    this.#vad.reset();
    if (this.#inFlightStt) {
      this.#inFlightStt.abort(new Error(`voice_gen_rotated:${reason}`));
      this.#inFlightStt = undefined;
    }
    if (this.#xaiSession) {
      this.#xaiSession.abort();
      this.#xaiSession = undefined;
    }
  }

  #zeroAndClearManualChunks(): void {
    for (const chunk of this.#manualChunks) {
      chunk.fill(0);
    }
    this.#manualChunks = [];
    this.#manualBufferedBytes = 0;
  }

  async #ensureXaiSessionConnected(): Promise<void> {
    if (this.#disposed || this.#voiceMode !== "xai-live") return;
    if (this.#xaiSession?.isConnected) return;
    const cfg = this.#xaiConfig;
    if (!cfg || !cfg.apiKey.trim()) {
      this.#onVoiceError?.("xai_missing_api_key");
      return;
    }

    const expectedGen = this.#generation;
    const session = new XaiRealtimeVoiceSession({
      sessionId: this.#sessionId,
      generation: expectedGen,
      apiKey: cfg.apiKey,
      webSocketUrl: cfg.webSocketUrl,
      model: cfg.model,
      voice: cfg.voice,
      proxyUrl: cfg.proxyUrl,
      instructions: cfg.instructions,
      handshakeTimeoutMs: cfg.handshakeTimeoutMs,
      sessionTimeoutMs: cfg.sessionTimeoutMs,
      allowInsecureLoopbackWsForTesting: cfg.allowInsecureLoopbackWsForTesting,
      logger: this.#logger,
      getUserMode: this.#getUserMode,
      getPlayedMs: this.#getPlayedMs,
      onAudioDelta: (pcm24k) => {
        if (this.#disposed || this.#generation !== expectedGen) return;
        this.#onSendTtsPcmChunk?.(pcm24k);
      },
      onSpeechStarted: () => {
        if (this.#disposed || this.#generation !== expectedGen) return;
        this.#onSendAudioClear("user_barge_in", this.#lastAudioSeq);
        this.#onBargeIn?.();
      },
      onTranscript: (text, isFinal) => {
        if (this.#disposed || this.#generation !== expectedGen) return;
        if (isFinal && STOP_PHRASES.has(normalizeStopPhrase(text))) {
          session.bargeIn({ localSpeech: false });
          this.#onStopRequested("user_stop");
        }
      },
      onExecuteTurn: async (req) => {
        if (
          this.#disposed ||
          this.#generation !== expectedGen ||
          !this.#onExecuteDelegatedTurn
        ) {
          return {
            turnId: `cancelled-${req.callId}`,
            ok: false,
            records: [],
            parseErrors: [],
            error: "voice_session_superseded",
          };
        }
        return this.#onExecuteDelegatedTurn(req);
      },
      onStopRequested: (reason) => {
        if (this.#disposed || this.#generation !== expectedGen) return;
        this.#onStopRequested(reason);
      },
      onError: (err: XaiRealtimeError) => {
        if (this.#disposed || this.#generation !== expectedGen) return;
        this.#onVoiceError?.(err.code);
      },
    });

    this.#xaiSession = session;
    try {
      await session.connect();
    } catch (err) {
      if (this.#xaiSession === session) {
        this.#xaiSession = undefined;
      }
      if (!this.#disposed && this.#generation === expectedGen) {
        const code =
          err instanceof Error && err.message
            ? err.message
            : "xai_connect_failed";
        this.#onVoiceError?.(code);
      }
    }
  }

  async #transcribeAndDispatch(
    pcm: Uint8Array,
    expectedGen: number,
  ): Promise<string | undefined> {
    const adapter = this.#sttAdapter;
    if (
      this.#disposed ||
      this.#generation !== expectedGen ||
      !adapter ||
      pcm.byteLength < 2
    ) {
      return undefined;
    }

    const minBytes =
      Math.floor((this.#sampleRate * this.#minVoicedMs) / 1000) * 2;
    if (this.#handsFree && pcm.byteLength < minBytes) {
      return undefined;
    }

    if (this.#inFlightStt) {
      this.#inFlightStt.abort(new Error("superseded_stt"));
    }
    const controller = new AbortController();
    this.#inFlightStt = controller;
    try {
      const targetRate = adapter.preferredSampleRate ?? this.#sampleRate;
      const resampledPcm =
        targetRate === this.#sampleRate
          ? pcm
          : resamplePcm16Bytes(pcm, this.#sampleRate, targetRate);
      const wav = encodePcm16ToWav(resampledPcm, targetRate, 1);
      const res = await adapter.transcribe(wav, {
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        this.#disposed ||
        this.#generation !== expectedGen
      ) {
        return undefined;
      }
      const text = res.text.trim();
      if (text.length === 0) return undefined;

      if (STOP_PHRASES.has(normalizeStopPhrase(text))) {
        this.#onStopRequested("user_stop");
        return text;
      }
      this.#onTranscript(text);
      return text;
    } catch (error) {
      if (!controller.signal.aborted && !this.#disposed) {
        this.#logger.warn("skydive.voice.stt_failed", {
          code: error instanceof Error ? error.message : "stt_error",
        });
      }
      return undefined;
    } finally {
      if (this.#inFlightStt === controller) {
        this.#inFlightStt = undefined;
      }
    }
  }

  #armWatchdog(): void {
    this.#clearWatchdog();
    this.#watchdogTimer = setTimeout(() => {
      if (!this.#recording || this.#disposed) return;
      this.#logger.warn("skydive.voice.watchdog_timeout", {
        buffered_bytes: this.#manualBufferedBytes,
      });
      this.handleAudioClear("watchdog_timeout");
      this.#onSendAudioClear("watchdog_timeout", this.#lastAudioSeq);
    }, this.#watchdogMs);
    this.#watchdogTimer.unref?.();
  }

  #clearWatchdog(): void {
    if (this.#watchdogTimer) {
      clearTimeout(this.#watchdogTimer);
      this.#watchdogTimer = undefined;
    }
  }
}
