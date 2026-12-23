import type { TurnRunResult } from "../engine/planner-loop.js";
import type {
  SkydiveAudioClearReason,
  SkydiveLogger,
  SkydiveMode,
  SkydiveVoiceMode,
} from "../protocol/types.js";
import { createNoopLogger } from "../protocol/types.js";
import { isSpokenStop } from "./voice-intent-router.js";
import { EnergyVAD, type EnergyVadOptions } from "./energy-vad.js";
import {
  SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
  SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
  VoiceSessionOwner,
  XaiRealtimeVoiceProviderAdapter,
  createRealtimeVoiceProvider,
  type RealtimeVoiceEndpointConfig,
  type RealtimeVoiceProvider,
  type VoiceSessionOwnerSnapshot,
  type VoiceTrackId,
} from "./realtime-provider.js";
import { resamplePcm16Bytes } from "./resampler.js";
import { encodePcm16ToWav, type SttAdapter } from "./stt-adapter.js";
import type { TtsAdapter } from "./tts-adapter.js";
import type {
  XaiRealtimeVoiceSession,
  XaiDelegatedTurnRequest,
} from "./xai-realtime.js";

const DEFAULT_SAMPLE_RATE = 24_000;
const MAX_TALK_SECONDS = 120;
const DEFAULT_WATCHDOG_MS = 30_000;
const MIN_VOICED_UTTERANCE_MS = 240; // Reject isolated clicks/coughs (P0-01, A01)
const ECHO_BARGE_IN_DB_BOOST = 8;
const ECHO_BARGE_IN_MS = 120;

export interface XaiLiveEndpointConfig {
  readonly apiKey: string;
  readonly webSocketUrl?: string;
  readonly model?: string;
  readonly voice?: string;
  readonly proxyUrl?: string;
  readonly trustedSystemProxyToken?: typeof SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN;
  readonly instructions?: string;
  readonly handshakeTimeoutMs?: number;
  readonly sessionTimeoutMs?: number;
  readonly loopbackTestToken?: typeof SKYDIVE_LOOPBACK_WS_TEST_TOKEN;
}

export interface SkydiveVoiceRuntimeConfig {
  readonly voiceMode: SkydiveVoiceMode;
  readonly handsFree?: boolean;
  readonly sttAdapter?: SttAdapter;
  readonly ttsAdapter?: TtsAdapter;
  readonly xaiConfig?: XaiLiveEndpointConfig;
  readonly realtimeConfig?: RealtimeVoiceEndpointConfig;
  readonly fallbackTrack?: "native";
  readonly configError?: string;
}

export type SpeculativeCancelReason =
  | "speech_resumed"
  | "spoken_stop"
  | "user_takeover"
  | "superseded"
  | "audio_clear"
  | "disabled";

export interface VoiceSpeculativePauseMetrics {
  readonly pauseSignalsReceived: number;
  readonly speculativeSttStarted: number;
  readonly speculativeTranscriptsEmitted: number;
  readonly cancelledCount: number;
  readonly cancelledOnSpeechResume: number;
  readonly stopPreemptions: number;
}

export interface VoiceSessionControllerOptions {
  readonly sttAdapter?: SttAdapter;
  readonly ttsAdapter?: TtsAdapter;
  readonly voiceMode?: SkydiveVoiceMode;
  readonly xaiConfig?: XaiLiveEndpointConfig;
  readonly realtimeConfig?: RealtimeVoiceEndpointConfig;
  readonly fallbackTrack?: "native";
  readonly owner?: VoiceSessionOwner;
  readonly vadOptions?: EnergyVadOptions;
  readonly watchdogMs?: number;
  readonly minVoicedMs?: number;
  readonly logger?: SkydiveLogger;
  readonly handsFree?: boolean;
  readonly speculativePrefetchEnabled?: boolean;
  readonly getUserMode?: () => SkydiveMode;
  readonly getPlayedMs?: () => number | undefined;
  readonly isMicSuppressed?: () => boolean;
  readonly isAgentBusy: () => boolean;
  readonly isAgentSpeaking?: () => boolean;
  readonly isSpeakerEchoGated?: () => boolean;
  readonly onSendAudioClear: (
    reason: SkydiveAudioClearReason,
    clearedBeforeSeq?: number,
  ) => void;
  readonly onSendTtsPcmChunk?: (pcm24k: Uint8Array) => void;
  readonly onTranscript: (text: string) => void;
  readonly onRealtimeTranscript?: (text: string, isFinal: boolean) => void;
  readonly onAssistantText?: (text: string) => void;
  readonly onConversation?: (user: string, reply: string) => void;
  readonly onSpeechOnset?: (seq: number) => void;
  readonly onNoSpeech?: (
    reason: "too_short" | "empty_transcript" | "stt_error",
  ) => void;
  readonly onSpeculativeTranscript?: (text: string, generation: number) => void;
  readonly onSpeculativeCancelled?: (
    generation: number,
    reason?: SpeculativeCancelReason,
  ) => void;
  readonly onExecuteDelegatedTurn?: (
    request: XaiDelegatedTurnRequest,
  ) => Promise<TurnRunResult>;
  readonly onStopRequested: (reason: "user_stop", automatic?: boolean) => void;
  readonly onBargeIn?: () => void;
  readonly onVoiceError?: (code: string) => void;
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
  readonly #vadOptions?: EnergyVadOptions;
  #vad: EnergyVAD;
  readonly #baseThresholdDb: number;
  readonly #minVoicedMs: number;
  readonly #logger: SkydiveLogger;
  readonly #watchdogMs: number;
  readonly #getUserMode: () => SkydiveMode;
  readonly #getPlayedMs: (() => number | undefined) | undefined;
  readonly #isMicSuppressed: () => boolean;
  readonly #isAgentBusy: () => boolean;
  readonly #isAgentSpeaking: () => boolean;
  readonly #isSpeakerEchoGated: () => boolean;
  readonly #onSendAudioClear: (
    reason: SkydiveAudioClearReason,
    clearedBeforeSeq?: number,
  ) => void;
  readonly #onSendTtsPcmChunk: ((pcm24k: Uint8Array) => void) | undefined;
  readonly #onTranscript: (text: string) => void;
  readonly #onRealtimeTranscript:
    | ((text: string, isFinal: boolean) => void)
    | undefined;
  readonly #onAssistantText: ((text: string) => void) | undefined;
  readonly #onConversation: VoiceSessionControllerOptions["onConversation"];
  readonly #onSpeechOnset: ((seq: number) => void) | undefined;
  readonly #onNoSpeech:
    | ((reason: "too_short" | "empty_transcript" | "stt_error") => void)
    | undefined;
  readonly #onSpeculativeTranscript:
    | ((text: string, generation: number) => void)
    | undefined;
  readonly #onSpeculativeCancelled:
    | ((generation: number, reason?: SpeculativeCancelReason) => void)
    | undefined;
  readonly #onExecuteDelegatedTurn:
    | ((request: XaiDelegatedTurnRequest) => Promise<TurnRunResult>)
    | undefined;
  readonly #onStopRequested: (reason: "user_stop", automatic?: boolean) => void;
  readonly #onBargeIn?: () => void;
  readonly #onVoiceError?: (code: string) => void;
  readonly #owner: VoiceSessionOwner;

  #generation = 1;
  #sessionId = "voice-1";
  #disposed = false;
  #closed = false;
  #closeEpoch = 0;
  #voiceMode: SkydiveVoiceMode;
  #handsFree: boolean;
  #untilRelease = false;
  #sttAdapter?: SttAdapter;
  #ttsAdapter?: TtsAdapter;
  #xaiConfig?: XaiLiveEndpointConfig;
  #realtimeConfig?: RealtimeVoiceEndpointConfig;
  #fallbackTrack?: "native";
  #realtimeProvider?: RealtimeVoiceProvider;
  #sampleRate = DEFAULT_SAMPLE_RATE;
  #recording = false;
  #manualChunks: Uint8Array[] = [];
  #manualBufferedBytes = 0;
  #voicedSamplesInCurrentRecording = 0;
  #consecutiveVoicedSamples = 0;
  #pcmChunkCount = 0;
  #wasEchoGated = false;
  #lastAudioSeq = 0;
  #maxTalkCapLogged = false;
  #watchdogTimer?: ReturnType<typeof setTimeout>;
  #inFlightStt?: AbortController;
  #speculativePrefetchEnabled: boolean;
  #speculativeGen = 0;
  #speculativeAbort?: AbortController;
  #speculativePending?: {
    readonly gen: number;
    readonly voiceGen: number;
    readonly promise: Promise<string | undefined>;
  };
  #pauseSignalsReceived = 0;
  #speculativeSttStarted = 0;
  #speculativeTranscriptsEmitted = 0;
  #speculativeCancelledCount = 0;
  #speculativeCancelledOnResume = 0;
  #speculativeStopPreemptions = 0;

  constructor(options: VoiceSessionControllerOptions) {
    this.#sttAdapter = options.sttAdapter;
    this.#ttsAdapter = options.ttsAdapter;
    this.#voiceMode =
      options.voiceMode ?? (options.sttAdapter ? "push-to-talk" : "off");
    this.#xaiConfig = options.xaiConfig;
    this.#realtimeConfig = options.realtimeConfig;
    this.#fallbackTrack = options.fallbackTrack;
    this.#owner = options.owner ?? new VoiceSessionOwner(this.activeTrack);
    this.#handsFree = options.handsFree ?? this.#voiceMode === "local-live";
    this.#speculativePrefetchEnabled =
      options.speculativePrefetchEnabled ?? true;
    this.#baseThresholdDb = options.vadOptions?.minDb ?? -38;
    this.#minVoicedMs = options.minVoicedMs ?? MIN_VOICED_UTTERANCE_MS;
    this.#vadOptions = options.vadOptions;
    this.#vad = new EnergyVAD(this.#vadOptions);
    this.#watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.#logger = options.logger ?? createNoopLogger();
    this.#getUserMode = options.getUserMode ?? (() => "dry-run");
    this.#getPlayedMs = options.getPlayedMs;
    this.#isMicSuppressed = options.isMicSuppressed ?? (() => false);
    this.#isAgentBusy = options.isAgentBusy;
    this.#isAgentSpeaking = options.isAgentSpeaking ?? options.isAgentBusy;
    this.#isSpeakerEchoGated = options.isSpeakerEchoGated ?? (() => false);
    this.#onSendAudioClear = options.onSendAudioClear;
    this.#onSendTtsPcmChunk = options.onSendTtsPcmChunk;
    this.#onTranscript = options.onTranscript;
    this.#onRealtimeTranscript = options.onRealtimeTranscript;
    this.#onAssistantText = options.onAssistantText;
    this.#onConversation = options.onConversation;
    this.#onSpeechOnset = options.onSpeechOnset;
    this.#onNoSpeech = options.onNoSpeech;
    this.#onSpeculativeTranscript = options.onSpeculativeTranscript;
    this.#onSpeculativeCancelled = options.onSpeculativeCancelled;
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
    return this.#handsFree && !this.#untilRelease;
  }

  get waitsForRelease(): boolean {
    return this.isRecording && this.#untilRelease;
  }

  get isRecording(): boolean {
    return this.#recording && !this.#disposed;
  }

  get bufferedBytes(): number {
    return this.#manualBufferedBytes;
  }

  get pcmChunkCount(): number {
    return this.#pcmChunkCount;
  }

  get isVadActive(): boolean {
    return this.#vad.isActive;
  }

  get hasInFlightStt(): boolean {
    return (
      this.#inFlightStt !== undefined || this.#speculativePending !== undefined
    );
  }

  get ttsAdapter(): TtsAdapter | undefined {
    return this.#ttsAdapter;
  }

  get hasSttAdapter(): boolean {
    return this.#sttAdapter !== undefined;
  }

  get localSpeechUnavailable(): boolean {
    return this.#voiceMode === "local-live" && this.activeTrack === "off";
  }

  get xaiSession(): XaiRealtimeVoiceSession | undefined {
    if (this.#realtimeProvider instanceof XaiRealtimeVoiceProviderAdapter) {
      return this.#realtimeProvider.rawXaiSession;
    }
    return undefined;
  }

  get realtimeProvider(): RealtimeVoiceProvider | undefined {
    return this.#realtimeProvider;
  }

  get hasActiveXaiResponse(): boolean {
    return this.#realtimeProvider?.hasActiveResponse ?? false;
  }

  get isXaiConfigured(): boolean {
    return Boolean(
      this.#realtimeConfig?.apiKey.trim() || this.#xaiConfig?.apiKey.trim(),
    );
  }

  get activeTrack(): VoiceTrackId {
    return this.#resolveTargetTrack({
      voiceMode: this.#voiceMode,
      sttAdapter: this.#sttAdapter,
      ttsAdapter: this.#ttsAdapter,
      xaiConfig: this.#xaiConfig,
      realtimeConfig: this.#realtimeConfig,
      fallbackTrack: this.#fallbackTrack,
    });
  }

  getOwnerSnapshot(): VoiceSessionOwnerSnapshot {
    return this.#owner.snapshot();
  }

  #resolveTargetTrack(config: SkydiveVoiceRuntimeConfig): VoiceTrackId {
    if (config.voiceMode === "off" || config.configError) {
      return "off";
    }
    if (config.voiceMode === "xai-live") {
      return "cloud-live";
    }
    if (config.fallbackTrack === "native" && !config.sttAdapter) {
      return "native";
    }
    if (config.sttAdapter) {
      return "local-sidecar";
    }
    // An absent local service is not permission to start system dictation.
    return config.voiceMode === "local-live" ? "off" : "native";
  }

  /**
   * Immediately cancels any active spoken Realtime response (e.g. when the user
   * submits a new typed message mid-utterance) without closing the session.
   */
  cancelActiveSpeech(): void {
    this.#cancelSpeculativePrefetch();
    this.#consecutiveVoicedSamples = 0;
    if (this.#voiceMode === "xai-live" && this.#realtimeProvider) {
      this.#realtimeProvider.bargeIn({ localSpeech: false });
    }
  }

  /**
   * Atomically switches voice runtime configuration (`P0-07`, `A08`, `D2-05`):
   * serializes via `VoiceSessionOwner` (`cancelOldTrack -> await TeardownAck ->
   * zeroPcmBuffers -> startNewTrack(nextEpoch)`), preventing any dual-track
   * concurrent mic capture or overlapping TTS playback.
   */
  async reconfigure(config: SkydiveVoiceRuntimeConfig): Promise<void> {
    if (this.#closed) return;
    const requestedCloseEpoch = this.#closeEpoch;
    const nextTrack = this.#resolveTargetTrack(config);
    await this.#owner.switchTrack({
      nextTrack,
      shouldActivateNewTrack: () =>
        !this.#closed && this.#closeEpoch === requestedCloseEpoch,
      cancelAndTeardownOldTrack: async () => {
        const prevRealtime = this.#realtimeProvider;
        this.#realtimeProvider = undefined;
        this.#rotateGeneration("voice_reconfigure");
        if (prevRealtime) {
          await prevRealtime.close(200);
        }
      },
      zeroPcmBuffers: () => {
        this.#zeroAndClearManualChunks();
      },
      startNewTrack: () => {
        if (this.#closed || this.#closeEpoch !== requestedCloseEpoch) return;
        this.#disposed = false;
        this.#voiceMode = config.voiceMode;
        this.#sttAdapter = config.sttAdapter;
        this.#ttsAdapter = config.ttsAdapter;
        this.#xaiConfig = config.xaiConfig;
        this.#realtimeConfig = config.realtimeConfig;
        this.#fallbackTrack = config.fallbackTrack;
        this.#handsFree =
          config.handsFree ??
          (config.voiceMode === "local-live" ||
            config.voiceMode === "xai-live");
        if (config.configError) {
          this.#onVoiceError?.(config.configError);
        }
      },
    });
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

  setSpeculativePrefetchEnabled(enabled: boolean): void {
    this.#speculativePrefetchEnabled = enabled;
    if (!enabled) {
      this.#cancelSpeculativePrefetch(true, "disabled");
    }
  }

  getSpeculativePauseMetrics(): VoiceSpeculativePauseMetrics {
    return {
      pauseSignalsReceived: this.#pauseSignalsReceived,
      speculativeSttStarted: this.#speculativeSttStarted,
      speculativeTranscriptsEmitted: this.#speculativeTranscriptsEmitted,
      cancelledCount: this.#speculativeCancelledCount,
      cancelledOnSpeechResume: this.#speculativeCancelledOnResume,
      stopPreemptions: this.#speculativeStopPreemptions,
    };
  }

  resetSpeculativePauseMetrics(): void {
    this.#pauseSignalsReceived = 0;
    this.#speculativeSttStarted = 0;
    this.#speculativeTranscriptsEmitted = 0;
    this.#speculativeCancelledCount = 0;
    this.#speculativeCancelledOnResume = 0;
    this.#speculativeStopPreemptions = 0;
  }

  /** The only effect permitted from an incomplete utterance is a stop. */
  handleStopPartial(text: string): boolean {
    if (
      this.#disposed ||
      this.#owner.isSwitching ||
      this.#isSpeakerEchoGated() ||
      !this.#isAgentBusy() ||
      !isSpokenStop(text, true)
    )
      return false;
    this.#speculativeStopPreemptions += 1;
    this.#cancelSpeculativePrefetch(true, "spoken_stop");
    this.#onStopRequested("user_stop");
    return true;
  }

  /**
   * Handles a companion-emitted `voice.speculative_pause` signal (~380-400 ms
   * pause before final endpointing). Runs zero-action STT or forwards the
   * companion's native partial transcript for background route prefetch.
   */
  handleSpeculativePause(
    _seq: number,
    _pauseMs: number,
    partialText?: string,
  ): void {
    if (this.#disposed || this.#isSpeakerEchoGated()) return;
    this.#pauseSignalsReceived += 1;
    const trimmed = partialText?.trim();
    if (trimmed && this.handleStopPartial(trimmed)) return;
    if (trimmed && isSpokenStop(trimmed, false)) {
      this.#speculativeStopPreemptions += 1;
      this.#cancelSpeculativePrefetch(true, "spoken_stop");
      return;
    }
    if (!this.#speculativePrefetchEnabled || this.waitsForRelease) return;
    if (trimmed) {
      this.#cancelSpeculativePrefetch(false, "superseded");
      this.#speculativeGen += 1;
      this.#speculativeTranscriptsEmitted += 1;
      this.#onSpeculativeTranscript?.(trimmed, this.#speculativeGen);
      return;
    }
    if (
      this.#sttAdapter &&
      this.#recording &&
      !this.#handsFree &&
      this.#voicedSamplesInCurrentRecording >= this.#minVoicedSamples &&
      this.#manualBufferedBytes > 0
    ) {
      const pcm = new Uint8Array(this.#manualBufferedBytes);
      let offset = 0;
      for (const c of this.#manualChunks) {
        pcm.set(c, offset);
        offset += c.byteLength;
      }
      this.#startSpeculativeStt(pcm, this.#generation);
    }
  }

  isCurrentPrefetch(gen: number): boolean {
    return !this.#disposed && gen === this.#speculativeGen;
  }

  handleSpeechResumed(_seq?: number): void {
    // A recognizer may finish after the user resumes, even without prefetch.
    // Preserve the live VAD buffer and the current realtime input item.
    if (this.#inFlightStt) this.supersedePendingRecognition("speech_resumed");
    else this.#cancelSpeculativePrefetch(true, "speech_resumed");
  }

  resetSession(sessionId?: string): void {
    this.#rotateGeneration("stop", sessionId);
    this.#disposed = false;
  }

  /** A native onset can arrive after the first PCM packets. Preserve them. */
  supersedePendingRecognition(
    reason?: SkydiveAudioClearReason | "speech_resumed" | "user_takeover",
  ): void {
    if (this.#voiceMode === "xai-live") return;
    this.#generation++;
    const cancelReason: SpeculativeCancelReason =
      reason === "speech_resumed"
        ? "speech_resumed"
        : reason === "user_takeover"
          ? "user_takeover"
          : reason === "stop" || reason === "escape"
            ? "spoken_stop"
            : "audio_clear";
    this.#cancelSpeculativePrefetch(true, cancelReason);
    this.#inFlightStt?.abort(
      reason ? new Error(`audio_clear:${reason}`) : undefined,
    );
    this.#inFlightStt = undefined;
  }

  /** Resume and cooperative takeover retain the already accepted turn. */
  supersedeRecognition(reason?: "continue" | "user_takeover"): void {
    if (this.#voiceMode === "xai-live") {
      this.#cancelSpeculativePrefetch(
        true,
        reason === "user_takeover" ? "user_takeover" : "superseded",
      );
      this.#consecutiveVoicedSamples = 0;
      this.#realtimeProvider?.invalidatePendingInput(reason);
      return;
    }
    this.supersedePendingRecognition(
      reason === "user_takeover" ? "user_takeover" : undefined,
    );
    this.#zeroAndClearManualChunks();
    this.#vad.reset();
    this.#voicedSamplesInCurrentRecording = 0;
  }

  handleAudioStart(sampleRate: number, untilRelease = false): void {
    if (this.#disposed || this.#owner.isSwitching) return;
    if (this.localSpeechUnavailable) {
      this.#onVoiceError?.("local_voice_sidecar_unavailable");
      return;
    }
    this.#untilRelease = untilRelease && this.#voiceMode !== "xai-live";
    this.handleSpeechResumed();
    this.#sampleRate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
    this.#recording = true;
    this.#maxTalkCapLogged = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#consecutiveVoicedSamples = 0;
    this.#wasEchoGated = false;
    // Hands-free PCM and the native VoiceActivityEndpointDetector must
    // agree on the end of a sentence (30 x 40 ms). An earlier pause is
    // only for speculative recognition, never for executing a partial task.
    this.#vad = new EnergyVAD({
      sampleRate: this.#sampleRate,
      ...(this.isHandsFree ? { hangoverMs: 1_200, maxUtteranceS: 25 } : {}),
      ...this.#vadOptions,
    });

    if (this.#voiceMode === "xai-live") {
      void this.#ensureXaiSessionConnected();
    } else if (
      this.#voiceMode !== "off" &&
      this.#sttAdapter &&
      !this.isHandsFree
    ) {
      this.#armWatchdog();
    }
  }

  get #minVoicedSamples(): number {
    return Math.floor((this.#sampleRate * this.#minVoicedMs) / 1000);
  }

  handleMicPcm16(pcm: Uint8Array, seq: number): void {
    // A voice onset may still interrupt speech or a pending confirmation
    // even if transcription has gone offline. No adapter means no dispatch.
    if (this.#disposed || pcm.byteLength < 2) return;
    this.#pcmChunkCount += 1;
    this.#lastAudioSeq = seq;
    const captureGen = this.#generation;

    // Route-aware acoustic echo gate: while audio is playing out of built-in
    // speakers (or during its post-playout acoustic decay tail), never stream
    // speaker echo to xAI's server-side VAD and never trigger echo barge-in.
    if (this.#isSpeakerEchoGated()) {
      this.#consecutiveVoicedSamples = 0;
      if (!this.#wasEchoGated) {
        this.#wasEchoGated = true;
        this.#vad.reset();
      }
      return;
    }
    this.#wasEchoGated = false;

    const frameDb = computeFrameDbfs(pcm);
    const speakingNow = this.#isAgentSpeaking();

    // Echo-resistant barge-in detection when loudspeakers are active without VPIO AEC.
    const requiredBargeDb = speakingNow
      ? this.#baseThresholdDb + ECHO_BARGE_IN_DB_BOOST
      : this.#baseThresholdDb;
    if (frameDb >= requiredBargeDb) {
      this.#consecutiveVoicedSamples += pcm.byteLength >> 1;
      if (
        !speakingNow ||
        this.#consecutiveVoicedSamples >= this.#sampleRate * 0.08
      ) {
        this.#voicedSamplesInCurrentRecording += pcm.byteLength >> 1;
      }
    } else {
      this.#consecutiveVoicedSamples = 0;
    }

    // Count samples, not packets: transports may batch or split 40 ms blocks.
    const bargeSamples = Math.ceil(
      (this.#sampleRate * ECHO_BARGE_IN_MS) / 1000,
    );
    const crossedThreshold =
      this.#consecutiveVoicedSamples >= bargeSamples &&
      this.#consecutiveVoicedSamples - (pcm.byteLength >> 1) < bargeSamples;
    if (this.#voiceMode === "xai-live") {
      if (!this.#recording) return;
      if ((speakingNow || this.#isAgentBusy()) && crossedThreshold) {
        this.#logger.info("skydive.voice.barge_in", { seq, mode: "xai-live" });
        this.#realtimeProvider?.bargeIn({ localSpeech: true });
        this.#onSendAudioClear("user_barge_in", seq);
        this.#onBargeIn?.();
      }
      if (
        this.#realtimeProvider?.isConnected ||
        this.#realtimeProvider?.isHibernatedForIdle
      ) {
        this.#realtimeProvider.sendMicPcm16(pcm);
      }
      return;
    }

    if (this.#voiceMode === "off") {
      return;
    }

    const events = this.#vad.push(pcm);
    // VAD may have started before a 120 ms barge-in is safe. A new start
    // event is not guaranteed at the threshold, particularly with 10 ms PCM.
    const started = events.some((evt) => evt.kind === "start");
    if (
      speakingNow
        ? this.#vad.isActive &&
          (crossedThreshold ||
            (started && this.#consecutiveVoicedSamples >= bargeSamples))
        : started && this.#isAgentBusy()
    ) {
      this.#logger.info("skydive.voice.barge_in", { seq });
      this.#onSendAudioClear("user_barge_in", seq);
      if (this.#onSpeechOnset && this.#sttAdapter) {
        this.#onSpeechOnset(seq);
      } else {
        this.#onBargeIn?.();
      }
    }
    for (const evt of events) {
      if (this.#disposed || this.#generation !== captureGen) return;
      if (evt.kind === "speculative_pause") {
        if (
          !this.#untilRelease &&
          evt.voicedMs >= this.#minVoicedMs &&
          this.#speculativePrefetchEnabled &&
          this.#recording &&
          this.#sttAdapter
        ) {
          this.#startSpeculativeStt(evt.pcm, captureGen);
        }
      } else if (evt.kind === "speech_resumed") {
        this.handleSpeechResumed();
      } else if (evt.kind === "end" && this.#recording && this.#sttAdapter) {
        if (this.#untilRelease) continue;
        if (evt.reason === "limit") {
          // No silence or explicit release: the remaining words could qualify
          // or cancel an apparent instruction. Discard both halves.
          this.handleAudioClear("stop");
          this.#onStopRequested("user_stop", true);
          this.#onVoiceError?.("voice_request_too_long");
          return;
        }
        if (this.#handsFree) {
          // In handsFree mode, ONLY VAD segment completion owns submission (P1-03, A12).
          if (evt.voicedMs >= this.#minVoicedMs) {
            void this.#transcribeAndDispatch(evt.pcm, captureGen);
          } else {
            this.#onNoSpeech?.("too_short");
          }
        } else if (
          this.#voicedSamplesInCurrentRecording >= this.#minVoicedSamples
        ) {
          void this.handleAudioEnd(true);
          return;
        } else {
          this.#onNoSpeech?.("too_short");
        }
      }
    }

    if (!this.#recording || this.isHandsFree || !this.#sttAdapter) {
      return;
    }

    const maxBytes = this.#sampleRate * 2 * MAX_TALK_SECONDS;
    if (this.#manualBufferedBytes + pcm.byteLength > maxBytes) {
      if (!this.#maxTalkCapLogged) {
        this.#maxTalkCapLogged = true;
        this.#logger.warn("skydive.voice.max_talk_cap_exceeded", {
          buffered_bytes: this.#manualBufferedBytes,
          max_bytes: maxBytes,
        });
        if (this.#untilRelease) {
          // A cap is not the user's release. Never execute a truncated command.
          this.handleAudioClear("stop");
          this.#onStopRequested("user_stop", true);
          this.#onVoiceError?.("voice_hold_too_long");
          return;
        }
        void this.handleAudioEnd(true);
      }
      return;
    }

    const copy = new Uint8Array(pcm.byteLength);
    copy.set(pcm);
    this.#manualChunks.push(copy);
    this.#manualBufferedBytes += copy.byteLength;
    this.#armWatchdog();
  }

  handleAudioClear(reason: SkydiveAudioClearReason): void {
    this.#untilRelease = false;
    // A final VAD dispatch may already be awaiting a prefetch. Invalidate its
    // generation before aborting so it cannot retry the discarded recording.
    if (this.#voiceMode === "xai-live") this.#cancelSpeculativePrefetch();
    else this.supersedePendingRecognition(reason);
    this.#clearWatchdog();
    this.#recording = false;
    this.#maxTalkCapLogged = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#consecutiveVoicedSamples = 0;
    this.#wasEchoGated = false;
    this.#vad.reset();
    if (this.#voiceMode === "xai-live" && this.#realtimeProvider) {
      // Only an actual interruption owns the new input. A mute, privacy
      // pause or timeout must retire it without killing accepted work.
      if (reason === "user_barge_in") {
        this.#realtimeProvider.bargeIn({ localSpeech: true });
      } else {
        this.#realtimeProvider.handleAudioEnd(false);
      }
    }
  }

  async handleAudioEnd(commit: boolean): Promise<string | undefined> {
    if (this.#disposed) return undefined;
    if (!commit && this.#voiceMode !== "xai-live") {
      this.handleAudioClear("stop");
      return undefined;
    }
    const handsFree = this.isHandsFree;
    const held = this.#untilRelease;
    this.#untilRelease = false;
    const captureGen = this.#generation;
    this.#clearWatchdog();
    this.#recording = false;
    this.#maxTalkCapLogged = false;
    this.#consecutiveVoicedSamples = 0;

    if (this.#voiceMode === "xai-live") {
      this.#zeroAndClearManualChunks();
      this.#vad.reset();
      this.#realtimeProvider?.handleAudioEnd(commit);
      return undefined;
    }

    const vadFlush = this.#vad.flush();
    const recordedChunks = this.#manualChunks;
    const totalBytes = this.#manualBufferedBytes;
    const voicedSamples = this.#voicedSamplesInCurrentRecording;
    this.#manualChunks = [];
    this.#manualBufferedBytes = 0;
    this.#voicedSamplesInCurrentRecording = 0;

    if (handsFree) {
      // Hands-free only flushes uncommitted active VAD tail that meets the
      // minimum voiced duration; already-emitted VAD segments were already
      // transcribed once (P1-03, A01, A12).
      if (
        vadFlush &&
        vadFlush.kind === "end" &&
        vadFlush.voicedMs >= this.#minVoicedMs
      ) {
        return this.#transcribeAndDispatch(vadFlush.pcm, captureGen);
      }
      if (vadFlush && vadFlush.kind === "end") {
        this.#onNoSpeech?.("too_short");
      }
      return undefined;
    }

    if (
      !totalBytes ||
      !voicedSamples ||
      (held && voicedSamples < this.#minVoicedSamples)
    ) {
      if (commit) this.#onNoSpeech?.("too_short");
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
    this.#realtimeProvider?.note(text);
  }

  dispose(): void {
    this.#closeEpoch += 1;
    this.#disposed = true;
    this.#rotateGeneration("stop");
    this.#disposed = true;
  }

  async close(timeoutMs = 200): Promise<void> {
    this.#closeEpoch += 1;
    this.#closed = true;
    this.#disposed = true;
    await this.#owner.switchTrack({
      nextTrack: "off",
      cancelAndTeardownOldTrack: async () => {
        const prevRealtime = this.#realtimeProvider;
        this.#realtimeProvider = undefined;
        this.#rotateGeneration("stop");
        this.#disposed = true;
        if (prevRealtime) {
          await prevRealtime.close(timeoutMs);
        }
      },
      zeroPcmBuffers: () => {
        this.#zeroAndClearManualChunks();
      },
      startNewTrack: () => {
        this.#disposed = true;
        this.#voiceMode = "off";
        this.#sttAdapter = undefined;
        this.#ttsAdapter = undefined;
        this.#xaiConfig = undefined;
        this.#realtimeConfig = undefined;
        this.#fallbackTrack = undefined;
      },
    });
  }

  #rotateGeneration(
    reason: SkydiveAudioClearReason,
    nextSessionId?: string,
  ): void {
    this.#cancelSpeculativePrefetch();
    this.#generation += 1;
    this.#sessionId = nextSessionId ?? `voice-${this.#generation}`;
    this.#clearWatchdog();
    this.#untilRelease = false;
    this.#recording = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#consecutiveVoicedSamples = 0;
    this.#wasEchoGated = false;
    this.#vad.reset();
    if (this.#inFlightStt) {
      this.#inFlightStt.abort(new Error(`voice_gen_rotated:${reason}`));
      this.#inFlightStt = undefined;
    }
    if (this.#realtimeProvider) {
      this.#realtimeProvider.abort();
      this.#realtimeProvider = undefined;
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
    if (
      this.#realtimeProvider &&
      (this.#realtimeProvider.isConnected ||
        this.#realtimeProvider.isConnecting)
    ) {
      return;
    }
    if (
      this.#xaiConfig &&
      (
        this.#xaiConfig as {
          readonly allowInsecureLoopbackWsForTesting?: unknown;
        }
      ).allowInsecureLoopbackWsForTesting &&
      this.#xaiConfig.loopbackTestToken !== SKYDIVE_LOOPBACK_WS_TEST_TOKEN
    ) {
      this.#onVoiceError?.("xai_disallowed_endpoint");
      return;
    }
    const effectiveCfg: RealtimeVoiceEndpointConfig | undefined =
      this.#realtimeConfig ??
      (this.#xaiConfig
        ? {
            provider: "xai",
            apiKey: this.#xaiConfig.apiKey,
            webSocketUrl: this.#xaiConfig.webSocketUrl,
            model: this.#xaiConfig.model,
            voice: this.#xaiConfig.voice,
            proxyUrl: this.#xaiConfig.proxyUrl,
            trustedSystemProxyToken: this.#xaiConfig.trustedSystemProxyToken,
            instructions: this.#xaiConfig.instructions,
            handshakeTimeoutMs: this.#xaiConfig.handshakeTimeoutMs,
            sessionTimeoutMs: this.#xaiConfig.sessionTimeoutMs,
            loopbackTestToken: this.#xaiConfig.loopbackTestToken,
          }
        : undefined);
    if (!effectiveCfg || !effectiveCfg.apiKey.trim()) {
      this.#onVoiceError?.("xai_missing_api_key");
      return;
    }

    const expectedGen = this.#generation;
    let provider: RealtimeVoiceProvider;
    try {
      provider = createRealtimeVoiceProvider(effectiveCfg, {
        sessionId: this.#sessionId,
        generation: expectedGen,
        logger: this.#logger,
        getUserMode: this.#getUserMode,
        getPlayedMs: this.#getPlayedMs,
        isInputSuppressed: () =>
          this.#disposed ||
          this.#generation !== expectedGen ||
          this.#isMicSuppressed() ||
          this.#isSpeakerEchoGated(),
        onAudioDelta: (pcm24k) => {
          if (this.#disposed || this.#generation !== expectedGen) return;
          this.#onSendTtsPcmChunk?.(pcm24k);
        },
        onSpeechStarted: () => {
          if (
            this.#disposed ||
            this.#generation !== expectedGen ||
            this.#isMicSuppressed()
          )
            return;
          if (this.#isSpeakerEchoGated()) {
            this.#logger.info("skydive.voice.echo_barge_in_suppressed", {
              mode: "xai-live",
              source: "server_vad",
            });
            return;
          }
          this.#onSendAudioClear("user_barge_in", this.#lastAudioSeq);
          this.#onBargeIn?.();
        },
        onTranscript: (text, isFinal) => {
          if (
            this.#disposed ||
            this.#generation !== expectedGen ||
            this.#isMicSuppressed() ||
            this.#isSpeakerEchoGated()
          )
            return;
          if (!isFinal && this.handleStopPartial(text)) return;
          this.#onRealtimeTranscript?.(text, isFinal);
          if (this.#disposed || this.#generation !== expectedGen) return;
          if (isFinal && isSpokenStop(text, this.#isAgentBusy())) {
            provider.bargeIn({ localSpeech: false });
            if (!this.#disposed && this.#generation === expectedGen)
              this.#onStopRequested("user_stop");
          }
        },
        onAssistantText: (text) => {
          if (this.#disposed || this.#generation !== expectedGen) return;
          this.#onAssistantText?.(text);
        },
        onConversation: (user, reply) => {
          if (this.#disposed || this.#generation !== expectedGen) return;
          this.#onConversation?.(user, reply);
        },
        onExecuteTurn: async (req) => {
          if (
            this.#disposed ||
            this.#generation !== expectedGen ||
            this.#isMicSuppressed() ||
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
        onError: (code: string) => {
          if (this.#disposed || this.#generation !== expectedGen) return;
          this.#onVoiceError?.(code);
        },
      });
    } catch (err) {
      const code =
        err instanceof Error ? err.message : "realtime_provider_invalid";
      this.#onVoiceError?.(code);
      return;
    }

    this.#realtimeProvider = provider;
    try {
      await provider.connect();
      if (!this.#disposed && this.#generation === expectedGen) {
        this.#logger.info("skydive.voice.realtime_connected", {
          provider: effectiveCfg.provider,
          voice: effectiveCfg.voice ?? "Carina",
        });
      }
    } catch (err) {
      if (this.#realtimeProvider === provider) {
        this.#realtimeProvider = undefined;
      }
      if (!this.#disposed && this.#generation === expectedGen) {
        const code =
          err instanceof Error && err.message
            ? err.message
            : `${effectiveCfg.provider}_connect_failed`;
        this.#logger.warn("skydive.voice.realtime_connect_failed", { code });
        this.#onVoiceError?.(code);
      }
    }
  }

  #cancelSpeculativePrefetch(
    notify = true,
    reason: SpeculativeCancelReason = "superseded",
  ): void {
    const hadActive =
      this.#speculativeAbort !== undefined ||
      this.#speculativePending !== undefined;
    this.#speculativeGen += 1;
    if (this.#speculativeAbort) {
      this.#speculativeAbort.abort(new Error("speculative_cancelled"));
      this.#speculativeAbort = undefined;
    }
    this.#speculativePending = undefined;
    if (hadActive) {
      this.#speculativeCancelledCount += 1;
      if (reason === "speech_resumed") {
        this.#speculativeCancelledOnResume += 1;
      }
    }
    if (notify) {
      this.#onSpeculativeCancelled?.(this.#speculativeGen, reason);
    }
  }

  #startSpeculativeStt(pcm: Uint8Array, expectedVoiceGen: number): void {
    const adapter = this.#sttAdapter;
    if (
      !this.#speculativePrefetchEnabled ||
      this.#disposed ||
      this.#generation !== expectedVoiceGen ||
      !adapter ||
      pcm.byteLength < 2
    ) {
      return;
    }
    this.#cancelSpeculativePrefetch(false, "superseded");
    this.#speculativeSttStarted += 1;
    const specGen = this.#speculativeGen;
    const controller = new AbortController();
    this.#speculativeAbort = controller;

    const promise = (async (): Promise<string | undefined> => {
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
          this.#generation !== expectedVoiceGen ||
          this.#speculativeGen !== specGen
        ) {
          return undefined;
        }
        const text = res.text.trim();
        if (
          text.length === 0 ||
          this.#isSpeakerEchoGated() ||
          this.handleStopPartial(text)
        )
          return undefined;
        if (isSpokenStop(text, false)) {
          this.#speculativeStopPreemptions += 1;
          this.#onSpeculativeCancelled?.(specGen, "spoken_stop");
          return text;
        }
        this.#speculativeTranscriptsEmitted += 1;
        this.#onSpeculativeTranscript?.(text, specGen);
        return text;
      } catch {
        return undefined;
      } finally {
        if (this.#speculativeAbort === controller) {
          this.#speculativeAbort = undefined;
        }
      }
    })();

    this.#speculativePending = {
      gen: specGen,
      voiceGen: expectedVoiceGen,
      promise,
    };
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

    // Reuse an in-flight or completed speculative STT prefetch from the same
    // utterance generation (zero extra STT round trip when user didn't resume).
    const pendingSpec = this.#speculativePending;
    if (pendingSpec && pendingSpec.voiceGen === expectedGen) {
      this.#speculativePending = undefined;
      const specText = await pendingSpec.promise;
      // Resumed speech invalidates the paused clause without starting a new
      // voice session. Do not fall back to transcribing that stale audio.
      if (
        this.#disposed ||
        this.#generation !== expectedGen ||
        pendingSpec.gen !== this.#speculativeGen
      ) {
        return undefined;
      }
      if (specText && specText.length > 0) {
        if (isSpokenStop(specText, this.#isAgentBusy())) {
          this.#onStopRequested("user_stop");
          return specText;
        }
        this.#onTranscript(specText);
        return specText;
      }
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
        this.#generation !== expectedGen ||
        (pendingSpec && pendingSpec.gen !== this.#speculativeGen)
      ) {
        return undefined;
      }
      const text = res.text.trim();
      if (text.length === 0 || !/[\p{L}\p{N}]/u.test(text)) {
        this.#onNoSpeech?.("empty_transcript");
        return undefined;
      }

      if (isSpokenStop(text, this.#isAgentBusy())) {
        this.#onStopRequested("user_stop");
        return text;
      }
      this.#onTranscript(text);
      return text;
    } catch {
      if (
        !controller.signal.aborted &&
        !this.#disposed &&
        this.#generation === expectedGen
      ) {
        // Transport errors can include service payloads. Only expose a stable code.
        if (this.#voiceMode === "local-live")
          this.#onVoiceError?.("local_voice_transcription_failed");
        else
          this.#logger.warn("skydive.voice.stt_failed", { code: "stt_error" });
        this.#onNoSpeech?.("stt_error");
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
