import type { LiveHostTurnResult as TurnRunResult } from "../live/host/types.js";
import type { LiveTargetOs } from "../live/prompts.js";
import type { GeminiActionResult } from "./gemini-live-provider.js";
import type {
  SkydiveAudioClearReason,
  SkydiveLogger,
  SkydiveMode,
  SkydiveVoiceMode,
} from "../protocol/types.js";
import { createNoopLogger } from "../protocol/types.js";
import { isSpokenStop } from "./voice-intent-router.js";
import { EnergyVAD, type VadEvent } from "./energy-vad.js";
import {
  SileroVAD,
  tryLoadSileroVadBinding,
  type NeuralVadFactory,
  type NeuralVadModel,
  type SileroVadOptions,
} from "./silero-vad.js";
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
import {
  encodePcm16ToWav,
  stripSenseVoiceTags,
  type SttAdapter,
} from "./stt-adapter.js";
import type { TtsAdapter } from "./tts-adapter.js";
import type {
  XaiRealtimeVoiceSession,
  XaiDelegatedTurnRequest,
} from "./xai-realtime.js";

const DEFAULT_SAMPLE_RATE = 24_000;
const MAX_TALK_SECONDS = 120;
const DEFAULT_WATCHDOG_MS = 30_000;
export const MIN_VOICED_UTTERANCE_MS = 150; // Crisp short utterances ("停"/"好" >= 150ms) pass while clicks/coughs reject
const ECHO_BARGE_IN_DB_BOOST = 8;
const ECHO_BARGE_IN_MS = 120;
export const SLIDING_WINDOW_PARTIAL_STT_MS = 300;
const CJK_OR_ASCII_ALNUM_RE = /[\p{Script=Han}A-Za-z0-9]/u;

export type VoiceVadBackend = "silero" | "energy";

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
  readonly neuralVadFactory?: NeuralVadFactory | false;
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
  readonly targetOs?: LiveTargetOs;
  readonly sttAdapter?: SttAdapter;
  readonly ttsAdapter?: TtsAdapter;
  readonly voiceMode?: SkydiveVoiceMode;
  readonly xaiConfig?: XaiLiveEndpointConfig;
  readonly realtimeConfig?: RealtimeVoiceEndpointConfig;
  readonly fallbackTrack?: "native";
  readonly owner?: VoiceSessionOwner;
  readonly vadOptions?: SileroVadOptions;
  readonly neuralVadFactory?: NeuralVadFactory | false;
  readonly useNeuralVad?: boolean;
  readonly watchdogMs?: number;
  readonly minVoicedMs?: number;
  readonly slidingWindowPartialSttMs?: number;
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
  readonly onUtteranceStart?: (seq: number) => void;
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
  readonly onExecuteDirectActionLine?: (
    rawLine: string,
    mode: SkydiveMode,
    openCurrent?: () => boolean,
  ) => Promise<GeminiActionResult>;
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

function hasNonSilentPcmTail(
  pcm16: Uint8Array,
  minPeak = 120,
  minDbfs = -55,
): boolean {
  const sampleCount = pcm16.byteLength >> 1;
  if (sampleCount <= 0) return false;
  const dv = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  let peak = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const a = Math.abs(dv.getInt16(i * 2, true));
    if (a >= minPeak) return true;
    if (a > peak) peak = a;
  }
  if (peak === 0) return false;
  return computeFrameDbfs(pcm16) >= minDbfs;
}

/**
 * Software AGC peak normalization for quiet laptop microphones (e.g. raw
 * multi-channel MacBook arrays captured without VoiceProcessingIO AGC).
 * Silero VAD reliably detects speech down to ~130 peak (-48 dBFS), whereas
 * SenseVoice-small int8 drops quiet utterances below ~900 peak to empty text.
 * Boosts quiet speech utterances cleanly toward 16,000 peak (capped at 32x).
 */
export function normalizeUtterancePcm16ForStt(pcm16: Uint8Array): Uint8Array {
  const sampleCount = pcm16.byteLength >> 1;
  if (sampleCount <= 0) return pcm16;
  const dv = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  let peak = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const a = Math.abs(dv.getInt16(i * 2, true));
    if (a > peak) peak = a;
  }
  if (peak < 40 || peak >= 8_000) {
    return pcm16;
  }
  const gain = Math.min(32, 16_000 / peak);
  const out = new Uint8Array(sampleCount * 2);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < sampleCount; i += 1) {
    const scaled = Math.round(dv.getInt16(i * 2, true) * gain);
    const clamped =
      scaled > 32_767 ? 32_767 : scaled < -32_768 ? -32_768 : scaled;
    ov.setInt16(i * 2, clamped, true);
  }
  return out;
}

type SpeculativeSttOutcome =
  | { readonly status: "ok"; readonly text: string }
  | {
      readonly status: "empty";
      readonly rawText: string;
      readonly echoGated?: boolean;
    }
  | { readonly status: "stop_handled" }
  | { readonly status: "aborted" };

interface PendingSpeculativeStt {
  readonly gen: number;
  readonly voiceGen: number;
  readonly pcmByteLength: number;
  readonly slidingWindow: boolean;
  readonly voicedMs?: number;
  readonly controller: AbortController;
  promoted: boolean;
  promise: Promise<SpeculativeSttOutcome>;
}

export class VoiceSessionController {
  readonly #vadOptions?: SileroVadOptions;
  #vad: EnergyVAD;
  #sileroVad?: SileroVAD;
  #neuralVadEnabled: boolean;
  #neuralVadFactory?: NeuralVadFactory;
  #neuralModel?: NeuralVadModel;
  #neuralModelWarmed = false;
  #neuralModelLoading = false;
  #neuralVadFailed = false;
  #sileroFallbackLogged = false;
  #micVadQueue: Promise<void> = Promise.resolve();
  #pendingAsyncVadOps = 0;
  #insideMicVadWorker = false;
  #lastSlidingSpeculativeAtUtteranceMs = 0;
  #lastSpeculativeAtVoicedMs = 0;
  readonly #baseThresholdDb: number;
  readonly #minVoicedMs: number;
  readonly #slidingWindowPartialSttMs: number;
  readonly #logger: SkydiveLogger;
  readonly #watchdogMs: number;
  readonly #targetOs: LiveTargetOs | undefined;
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
  readonly #onUtteranceStart: ((seq: number) => void) | undefined;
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
  readonly #onExecuteDirectActionLine: VoiceSessionControllerOptions["onExecuteDirectActionLine"];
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
  #xaiBargeInLatched = false;
  #pcmChunkCount = 0;
  #wasEchoGated = false;
  #lastAudioSeq = 0;
  #maxTalkCapLogged = false;
  #watchdogTimer?: ReturnType<typeof setTimeout>;
  #utteranceDispatchSeq = 0;
  #lastDispatchedUtteranceSeq = 0;
  #audioStartEpoch = 0;
  #drainingPause = false;
  readonly #inFlightSttControllers = new Map<AbortController, number>();
  #speculativePrefetchEnabled: boolean;
  readonly #explicitNoSpeculative: boolean;
  #speculativeGen = 0;
  #speculativeAbort?: AbortController;
  #speculativePending?: PendingSpeculativeStt;
  #pauseSignalsReceived = 0;
  #speculativeSttStarted = 0;
  #speculativeTranscriptsEmitted = 0;
  #speculativeCancelledCount = 0;
  #speculativeCancelledOnResume = 0;
  #speculativeStopPreemptions = 0;
  #consecutiveStopPartialKey: string | undefined;
  #consecutiveStopPartialCount = 0;
  #busyPeekCount = 0;
  #busySecondPeekNeeded = false;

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
    this.#explicitNoSpeculative =
      options.speculativePrefetchEnabled === false &&
      options.vadOptions?.speculativePauseMs === 0;
    this.#baseThresholdDb = options.vadOptions?.minDb ?? -38;
    this.#minVoicedMs = options.minVoicedMs ?? MIN_VOICED_UTTERANCE_MS;
    this.#slidingWindowPartialSttMs = Math.max(
      150,
      Math.round(
        options.slidingWindowPartialSttMs ?? SLIDING_WINDOW_PARTIAL_STT_MS,
      ),
    );
    this.#vadOptions = options.vadOptions;
    this.#vad = new EnergyVAD({
      ...(this.#handsFree
        ? { hangoverMs: 350, speculativePauseMs: 220, maxUtteranceS: 25 }
        : {}),
      ...this.#vadOptions,
    });
    this.#watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.#logger = options.logger ?? createNoopLogger();
    this.#targetOs = options.targetOs;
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
    this.#onUtteranceStart = options.onUtteranceStart;
    this.#onSpeechOnset = options.onSpeechOnset;
    this.#onNoSpeech = options.onNoSpeech;
    this.#onSpeculativeTranscript = options.onSpeculativeTranscript;
    this.#onSpeculativeCancelled = options.onSpeculativeCancelled;
    this.#onExecuteDelegatedTurn = options.onExecuteDelegatedTurn;
    this.#onExecuteDirectActionLine = options.onExecuteDirectActionLine;
    this.#onStopRequested = options.onStopRequested;
    this.#onBargeIn = options.onBargeIn;
    this.#onVoiceError = options.onVoiceError;

    this.#neuralVadEnabled =
      options.neuralVadFactory !== false &&
      (typeof options.neuralVadFactory === "function" ||
        options.useNeuralVad === true);
    if (this.#neuralVadEnabled) {
      this.#neuralVadFactory =
        typeof options.neuralVadFactory === "function"
          ? options.neuralVadFactory
          : () => tryLoadSileroVadBinding();
      this.#initializeNeuralVad(this.#neuralVadFactory);
    }
  }

  get vadBackend(): VoiceVadBackend {
    if (
      this.#neuralVadEnabled &&
      !this.#neuralVadFailed &&
      (this.#neuralModel !== undefined ||
        this.#sileroVad !== undefined ||
        this.#neuralModelLoading)
    ) {
      return "silero";
    }
    return "energy";
  }

  waitForVadIdle(): Promise<void> {
    return this.#micVadQueue;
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
    return this.#sileroVad ? this.#sileroVad.isActive : this.#vad.isActive;
  }

  get hasInFlightStt(): boolean {
    return (
      this.#inFlightSttControllers.size > 0 ||
      this.#speculativePending !== undefined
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
    this.#xaiBargeInLatched = false;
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
        if (config.neuralVadFactory !== undefined) {
          if (config.neuralVadFactory === false) {
            this.#neuralVadEnabled = false;
            this.#neuralVadFactory = undefined;
            this.#sileroVad?.close();
            this.#sileroVad = undefined;
            this.#neuralModel = undefined;
            this.#neuralModelLoading = false;
          } else if (config.neuralVadFactory !== this.#neuralVadFactory) {
            this.#neuralVadEnabled = true;
            this.#neuralVadFailed = false;
            this.#sileroFallbackLogged = false;
            this.#neuralVadFactory = config.neuralVadFactory;
            this.#sileroVad?.close();
            this.#sileroVad = undefined;
            this.#neuralModel = undefined;
            this.#neuralModelWarmed = false;
            this.#initializeNeuralVad(config.neuralVadFactory);
          }
        }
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

  resetPartialStopState(): void {
    this.#consecutiveStopPartialKey = undefined;
    this.#consecutiveStopPartialCount = 0;
  }

  /**
   * Track U4: Requires 2 consecutive normalized-identical `isSpokenStop`
   * partial transcripts before triggering immediate mid-utterance stop, so a
   * pivot clause like "算了，点右边那个" never aborts on partial #1.
   */
  handleStopPartial(text: string): boolean {
    if (
      this.#disposed ||
      this.#owner.isSwitching ||
      this.#isSpeakerEchoGated() ||
      !this.#isAgentBusy()
    ) {
      this.resetPartialStopState();
      return false;
    }
    if (!isSpokenStop(text, true)) {
      this.resetPartialStopState();
      return false;
    }
    const key = text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, "");
    if (!key) {
      this.resetPartialStopState();
      return false;
    }
    this.#speculativeStopPreemptions += 1;
    this.#cancelSpeculativePrefetch(true, "spoken_stop");
    if (this.#consecutiveStopPartialKey === key) {
      this.#consecutiveStopPartialCount += 1;
    } else {
      this.#consecutiveStopPartialKey = key;
      this.#consecutiveStopPartialCount = 1;
    }
    if (this.#consecutiveStopPartialCount < 2) {
      return false;
    }
    this.resetPartialStopState();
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
    if (trimmed && !this.#isAgentBusy() && isSpokenStop(trimmed, false)) {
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
      this.#startSpeculativeStt(pcm, this.#generation, {
        slidingWindow: false,
      });
    }
  }

  isCurrentPrefetch(gen: number): boolean {
    return !this.#disposed && gen === this.#speculativeGen;
  }

  handleSpeechResumed(_seq?: number): void {
    // Only cancel pre-end pause speculative prefetches (`!slidingWindow`).
    // Never abort an already-committed final `#inFlightStt` or bump `#generation`
    // (which would invalidate queued PCM chunks in `#micVadQueue` and silently drop finals).
    if (this.#speculativePending?.slidingWindow) {
      return;
    }
    this.#cancelSpeculativePrefetch(true, "speech_resumed");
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
    this.resetPartialStopState();
    const cancelReason: SpeculativeCancelReason =
      reason === "speech_resumed"
        ? "speech_resumed"
        : reason === "user_takeover"
          ? "user_takeover"
          : reason === "stop" || reason === "escape"
            ? "spoken_stop"
            : "audio_clear";
    this.#cancelSpeculativePrefetch(true, cancelReason);
    this.#abortAllInFlightStt(
      reason ? new Error(`audio_clear:${reason}`) : undefined,
    );
  }

  /** Resume and cooperative takeover retain the already accepted turn. */
  supersedeRecognition(reason?: "continue" | "user_takeover"): void {
    this.resetPartialStopState();
    if (this.#voiceMode === "xai-live") {
      this.#cancelSpeculativePrefetch(
        true,
        reason === "user_takeover" ? "user_takeover" : "superseded",
      );
      this.#consecutiveVoicedSamples = 0;
      this.#xaiBargeInLatched = false;
      this.#realtimeProvider?.invalidatePendingInput(reason);
      return;
    }
    this.supersedePendingRecognition(
      reason === "user_takeover" ? "user_takeover" : undefined,
    );
    this.#zeroAndClearManualChunks();
    this.#resetActiveVad();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#lastSlidingSpeculativeAtUtteranceMs = 0;
    this.#lastSpeculativeAtVoicedMs = 0;
  }

  handleAudioStart(sampleRate: number, untilRelease = false): void {
    if (this.#disposed || this.#owner.isSwitching) return;
    if (this.localSpeechUnavailable) {
      this.#onVoiceError?.("local_voice_sidecar_unavailable");
      return;
    }
    const nextSampleRate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
    const nextUntilRelease = untilRelease && this.#voiceMode !== "xai-live";
    this.#audioStartEpoch += 1;
    if (
      this.#recording &&
      !this.#drainingPause &&
      this.isHandsFree &&
      !nextUntilRelease &&
      this.#sampleRate === nextSampleRate
    ) {
      if (this.#voiceMode === "xai-live") {
        void this.#ensureXaiSessionConnected();
      }
      return;
    }
    this.#drainingPause = false;
    this.#untilRelease = nextUntilRelease;
    this.resetPartialStopState();
    if (!this.#speculativePending?.slidingWindow) {
      this.#cancelSpeculativePrefetch(true, "speech_resumed");
    }
    this.#sampleRate = nextSampleRate;
    this.#recording = true;
    this.#maxTalkCapLogged = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#consecutiveVoicedSamples = 0;
    this.#xaiBargeInLatched = false;
    this.#lastSlidingSpeculativeAtUtteranceMs = 0;
    this.#lastSpeculativeAtVoicedMs = 0;
    this.#busyPeekCount = 0;
    this.#busySecondPeekNeeded = false;
    this.#wasEchoGated = false;
    // Hands-free PCM and the native VoiceActivityEndpointDetector must
    // agree on the end of a sentence (30 x 40 ms). An earlier pause is
    // only for speculative recognition, never for executing a partial task.
    const effectiveVadOpts: SileroVadOptions = {
      sampleRate: this.#sampleRate,
      ...(this.isHandsFree
        ? { hangoverMs: 350, speculativePauseMs: 220, maxUtteranceS: 25 }
        : {}),
      ...this.#vadOptions,
    };
    this.#vad = new EnergyVAD(effectiveVadOpts);
    if (this.#neuralVadEnabled && !this.#neuralVadFailed && this.#neuralModel) {
      try {
        this.#neuralModel.reset();
        this.#sileroVad = new SileroVAD(this.#neuralModel, {
          ...effectiveVadOpts,
          prewarmed: this.#neuralModelWarmed,
        });
      } catch (err) {
        this.#disableNeuralVadAndFallback("reset", err);
      }
    }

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

    if (this.#voiceMode === "xai-live") {
      if (this.#isSpeakerEchoGated()) {
        this.#consecutiveVoicedSamples = 0;
        this.#xaiBargeInLatched = false;
        if (!this.#wasEchoGated) {
          this.#wasEchoGated = true;
          this.#resetActiveVad();
        }
        return;
      }
      this.#wasEchoGated = false;

      if (this.vadBackend === "silero" || this.#pendingAsyncVadOps > 0) {
        if (!this.#recording) return;
        // Always stream mic PCM immediately to the Realtime provider without
        // waiting on local neural VAD inference (§19.2).
        if (
          this.#realtimeProvider?.isConnected ||
          this.#realtimeProvider?.isHibernatedForIdle
        ) {
          this.#realtimeProvider.sendMicPcm16(pcm);
        }
        const pcmCopy = new Uint8Array(pcm.byteLength);
        pcmCopy.set(pcm);
        const speakingAtCapture = this.#isAgentSpeaking();
        const busyAtCapture = this.#isAgentBusy();
        this.#enqueueAsyncVadStep(async () => {
          if (
            this.#disposed ||
            this.#generation !== captureGen ||
            !this.#recording ||
            this.#voiceMode !== "xai-live"
          ) {
            return;
          }
          await this.#processXaiLiveMicChunkSilero(
            pcmCopy,
            seq,
            captureGen,
            speakingAtCapture,
            busyAtCapture,
          );
        });
        return;
      }

      this.#evaluateXaiLiveEnergyBargeIn(
        pcm,
        seq,
        this.#isAgentSpeaking(),
        this.#isAgentBusy(),
      );
      if (!this.#recording) return;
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

    if (this.vadBackend === "silero" || this.#pendingAsyncVadOps > 0) {
      const pcmCopy = new Uint8Array(pcm.byteLength);
      pcmCopy.set(pcm);
      const speakingAtCapture = this.#isAgentSpeaking();
      const echoGatedAtCapture = this.#isSpeakerEchoGated();
      this.#enqueueAsyncVadStep(async () => {
        if (this.#disposed || this.#generation !== captureGen) return;
        await this.#processLocalMicChunkSilero(
          pcmCopy,
          seq,
          captureGen,
          speakingAtCapture,
          echoGatedAtCapture,
        );
      });
      return;
    }

    this.#processLocalMicChunkEnergy(
      pcm,
      seq,
      captureGen,
      this.#isAgentSpeaking(),
      this.#isSpeakerEchoGated(),
    );
  }

  #evaluateXaiLiveEnergyBargeIn(
    pcm: Uint8Array,
    seq: number,
    speakingAtCapture: boolean,
    busyAtCapture: boolean,
  ): void {
    const frameDb = computeFrameDbfs(pcm);
    const speakingNow = speakingAtCapture || this.#isAgentSpeaking();
    const busyNow = busyAtCapture || this.#isAgentBusy();
    const requiredBargeDb = speakingNow
      ? this.#baseThresholdDb + ECHO_BARGE_IN_DB_BOOST
      : this.#baseThresholdDb;
    const prevConsecutive = this.#consecutiveVoicedSamples;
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
      this.#xaiBargeInLatched = false;
    }

    if (!this.#recording) return;
    const bargeSamples = Math.ceil(
      (this.#sampleRate * ECHO_BARGE_IN_MS) / 1000,
    );
    const crossedThreshold =
      this.#consecutiveVoicedSamples >= bargeSamples &&
      prevConsecutive < bargeSamples;
    if (
      (speakingNow || busyNow) &&
      crossedThreshold &&
      !this.#xaiBargeInLatched
    ) {
      this.#xaiBargeInLatched = true;
      this.#logger.info("skydive.voice.barge_in", {
        seq,
        mode: "xai-live",
        vadBackend: "energy",
      });
      this.#realtimeProvider?.bargeIn({ localSpeech: true });
      this.#onSendAudioClear("user_barge_in", seq);
      if (this.#onSpeechOnset) {
        this.#onSpeechOnset(seq);
      } else {
        this.#onBargeIn?.();
      }
    }
  }

  async #processXaiLiveMicChunkSilero(
    pcm: Uint8Array,
    seq: number,
    captureGen: number,
    speakingAtCapture: boolean,
    busyAtCapture: boolean,
  ): Promise<void> {
    if (
      this.#disposed ||
      this.#generation !== captureGen ||
      this.#voiceMode !== "xai-live"
    ) {
      return;
    }
    if (this.#isSpeakerEchoGated()) {
      this.#consecutiveVoicedSamples = 0;
      this.#xaiBargeInLatched = false;
      if (!this.#wasEchoGated) {
        this.#wasEchoGated = true;
        this.#resetActiveVad();
      }
      return;
    }
    this.#wasEchoGated = false;

    const silero = this.#sileroVad;
    if (!silero) {
      this.#evaluateXaiLiveEnergyBargeIn(
        pcm,
        seq,
        speakingAtCapture,
        busyAtCapture,
      );
      return;
    }

    let result;
    try {
      result = await silero.pushAsyncDetailed(pcm);
      this.#neuralModelWarmed = true;
    } catch (err) {
      if (this.#disposed || this.#generation !== captureGen) return;
      this.#disableNeuralVadAndFallback("predict", err);
      this.#evaluateXaiLiveEnergyBargeIn(
        pcm,
        seq,
        speakingAtCapture,
        busyAtCapture,
      );
      return;
    }

    if (
      this.#disposed ||
      this.#generation !== captureGen ||
      !this.#recording ||
      this.#voiceMode !== "xai-live"
    ) {
      return;
    }

    const frameDb = computeFrameDbfs(pcm);
    const speakingNow = speakingAtCapture || this.#isAgentSpeaking();
    const busyNow = busyAtCapture || this.#isAgentBusy();
    const echoBoostThresholdDb = this.#baseThresholdDb + ECHO_BARGE_IN_DB_BOOST;
    const prevConsecutive = this.#consecutiveVoicedSamples;

    if (result.totalWindows > 0) {
      const neuralVoiced = result.voicedWindows > 0;
      const passesEchoDb = !speakingNow || frameDb >= echoBoostThresholdDb;
      if (neuralVoiced && passesEchoDb) {
        this.#consecutiveVoicedSamples += result.voicedInputSamples;
        if (
          !speakingNow ||
          this.#consecutiveVoicedSamples >= this.#sampleRate * 0.08
        ) {
          this.#voicedSamplesInCurrentRecording += result.voicedInputSamples;
        }
      } else {
        this.#consecutiveVoicedSamples = 0;
        this.#xaiBargeInLatched = false;
      }
    }

    const bargeSamples = Math.ceil(
      (this.#sampleRate * ECHO_BARGE_IN_MS) / 1000,
    );
    const crossedThreshold =
      this.#consecutiveVoicedSamples >= bargeSamples &&
      prevConsecutive < bargeSamples;
    const started = result.events.some((evt) => evt.kind === "start");
    if (started) {
      this.resetPartialStopState();
      this.#onUtteranceStart?.(seq);
    }
    const shouldBargeIn =
      !this.#xaiBargeInLatched &&
      (speakingNow
        ? silero.isActive &&
          frameDb >= echoBoostThresholdDb &&
          (crossedThreshold ||
            (started && this.#consecutiveVoicedSamples >= bargeSamples))
        : busyNow && silero.isActive && (started || crossedThreshold));

    if (shouldBargeIn) {
      this.#xaiBargeInLatched = true;
      this.#logger.info("skydive.voice.barge_in", {
        seq,
        mode: "xai-live",
        vadBackend: "silero",
      });
      this.#realtimeProvider?.bargeIn({ localSpeech: true });
      this.#onSendAudioClear("user_barge_in", seq);
      if (this.#onSpeechOnset) {
        this.#onSpeechOnset(seq);
      } else {
        this.#onBargeIn?.();
      }
    }
  }

  #flushPreEchoUtteranceOrReset(captureGen: number): void {
    const activeVad = this.#sileroVad ?? this.#vad;
    if (
      this.#recording &&
      !this.#untilRelease &&
      this.#sttAdapter &&
      activeVad.isActive &&
      activeVad.currentVoicedMs() >= this.#minVoicedMs
    ) {
      const flushed = activeVad.flush();
      this.#resetActiveVad();
      this.#lastSlidingSpeculativeAtUtteranceMs = 0;
      this.#lastSpeculativeAtVoicedMs = 0;
      this.resetPartialStopState();
      if (
        flushed &&
        flushed.kind === "end" &&
        flushed.voicedMs >= this.#minVoicedMs &&
        flushed.pcm.byteLength >= 2
      ) {
        void this.#transcribeAndDispatch(
          flushed.pcm,
          captureGen,
          flushed.voicedMs,
        );
      }
      return;
    }
    this.#resetActiveVad();
  }

  #processLocalMicChunkEnergy(
    pcm: Uint8Array,
    seq: number,
    captureGen: number,
    speakingAtCapture: boolean,
    echoGatedAtCapture: boolean,
  ): void {
    if (this.#disposed || this.#generation !== captureGen) return;
    if (echoGatedAtCapture || this.#isSpeakerEchoGated()) {
      this.#consecutiveVoicedSamples = 0;
      if (!this.#wasEchoGated) {
        this.#wasEchoGated = true;
        this.#flushPreEchoUtteranceOrReset(captureGen);
      }
      return;
    }
    this.#wasEchoGated = false;

    const frameDb = computeFrameDbfs(pcm);
    const speakingNow = speakingAtCapture || this.#isAgentSpeaking();
    const requiredBargeDb = speakingNow
      ? this.#baseThresholdDb + ECHO_BARGE_IN_DB_BOOST
      : this.#baseThresholdDb;
    const prevConsecutive = this.#consecutiveVoicedSamples;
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

    const bargeSamples = Math.ceil(
      (this.#sampleRate * ECHO_BARGE_IN_MS) / 1000,
    );
    const crossedThreshold =
      this.#consecutiveVoicedSamples >= bargeSamples &&
      prevConsecutive < bargeSamples;

    const events = this.#vad.push(pcm);
    const started = events.some((evt) => evt.kind === "start");
    const shouldBargeIn = speakingNow
      ? this.#vad.isActive &&
        (crossedThreshold ||
          (started && this.#consecutiveVoicedSamples >= bargeSamples))
      : started && this.#isAgentBusy();

    this.#handleLocalVadPostPush(
      pcm,
      seq,
      captureGen,
      events,
      this.#vad,
      shouldBargeIn,
    );
  }

  async #processLocalMicChunkSilero(
    pcm: Uint8Array,
    seq: number,
    captureGen: number,
    speakingAtCapture: boolean,
    echoGatedAtCapture: boolean,
  ): Promise<void> {
    if (this.#disposed || this.#generation !== captureGen) return;
    const silero = this.#sileroVad;
    if (!silero) {
      this.#processLocalMicChunkEnergy(
        pcm,
        seq,
        captureGen,
        speakingAtCapture,
        echoGatedAtCapture,
      );
      return;
    }

    if (echoGatedAtCapture || this.#isSpeakerEchoGated()) {
      this.#consecutiveVoicedSamples = 0;
      if (!this.#wasEchoGated) {
        this.#wasEchoGated = true;
        this.#flushPreEchoUtteranceOrReset(captureGen);
      }
      return;
    }
    this.#wasEchoGated = false;

    let result;
    try {
      result = await silero.pushAsyncDetailed(pcm);
      this.#neuralModelWarmed = true;
    } catch (err) {
      if (this.#disposed || this.#generation !== captureGen) return;
      const bufferedBeforeCrash = silero.drainBufferedPcm();
      this.#disableNeuralVadAndFallback("predict", err);
      this.#vad = new EnergyVAD({
        sampleRate: this.#sampleRate,
        ...(this.isHandsFree
          ? { hangoverMs: 350, speculativePauseMs: 220, maxUtteranceS: 25 }
          : {}),
        ...this.#vadOptions,
      });
      // Replay any pre-crash buffered frames so mid-utterance fallback never drops speech.
      // Note: `drainBufferedPcm()` already includes the current `pcm` bytes appended before failure.
      const replayChunks =
        bufferedBeforeCrash.length > 0 ? bufferedBeforeCrash : [pcm];
      for (const replayChunk of replayChunks) {
        if (this.#disposed || this.#generation !== captureGen) return;
        this.#processLocalMicChunkEnergy(
          replayChunk,
          seq,
          captureGen,
          speakingAtCapture,
          false,
        );
      }
      return;
    }

    if (this.#disposed || this.#generation !== captureGen) return;

    const frameDb = computeFrameDbfs(pcm);
    const speakingNow = speakingAtCapture || this.#isAgentSpeaking();
    const echoBoostThresholdDb = this.#baseThresholdDb + ECHO_BARGE_IN_DB_BOOST;
    const prevConsecutive = this.#consecutiveVoicedSamples;

    // Gate local speech barge-in and voiced-sample accumulation strictly on
    // Silero neural speech activity (ignoring -20 dBFS keyboard clacks!).
    // When agent TTS is speaking, ALSO require the echo-boosted dB threshold.
    if (result.totalWindows > 0) {
      const neuralVoiced = result.voicedWindows > 0;
      const passesEchoDb = !speakingNow || frameDb >= echoBoostThresholdDb;
      if (neuralVoiced && passesEchoDb) {
        this.#consecutiveVoicedSamples += result.voicedInputSamples;
        if (
          !speakingNow ||
          this.#consecutiveVoicedSamples >= this.#sampleRate * 0.08
        ) {
          this.#voicedSamplesInCurrentRecording += result.voicedInputSamples;
        }
      } else {
        this.#consecutiveVoicedSamples = 0;
      }
    }

    const bargeSamples = Math.ceil(
      (this.#sampleRate * ECHO_BARGE_IN_MS) / 1000,
    );
    const crossedThreshold =
      this.#consecutiveVoicedSamples >= bargeSamples &&
      prevConsecutive < bargeSamples;
    const started = result.events.some((evt) => evt.kind === "start");
    const shouldBargeIn = speakingNow
      ? silero.isActive &&
        frameDb >= echoBoostThresholdDb &&
        (crossedThreshold ||
          (started && this.#consecutiveVoicedSamples >= bargeSamples))
      : started && this.#isAgentBusy();

    this.#handleLocalVadPostPush(
      pcm,
      seq,
      captureGen,
      result.events,
      silero,
      shouldBargeIn,
    );
  }

  #handleLocalVadPostPush(
    pcm: Uint8Array,
    seq: number,
    captureGen: number,
    events: readonly VadEvent[],
    activeVad: {
      readonly isActive: boolean;
      currentUtterancePcm(): Uint8Array;
      currentVoicedMs(): number;
      currentUtteranceMs(): number;
      currentSilenceMs(): number;
    },
    shouldBargeIn: boolean,
  ): void {
    const started = events.some((evt) => evt.kind === "start");
    if (started) {
      this.#lastSlidingSpeculativeAtUtteranceMs = 0;
      this.#lastSpeculativeAtVoicedMs = 0;
      this.#busyPeekCount = 0;
      this.#busySecondPeekNeeded = false;
      this.resetPartialStopState();
      this.#onUtteranceStart?.(seq);
    }

    if (shouldBargeIn) {
      this.#logger.info("skydive.voice.barge_in", {
        seq,
        vadBackend: this.vadBackend,
      });
      this.#onSendAudioClear("user_barge_in", seq);
      if (this.#onSpeechOnset) {
        this.#onSpeechOnset(seq);
      } else {
        this.#onBargeIn?.();
      }
    }

    let sawEnd = false;
    for (const evt of events) {
      if (this.#disposed || this.#generation !== captureGen) return;
      if (evt.kind === "speculative_pause") {
        if (
          !this.#untilRelease &&
          !this.#explicitNoSpeculative &&
          evt.voicedMs >= this.#minVoicedMs &&
          (this.#speculativePrefetchEnabled || this.#isAgentBusy()) &&
          (this.#onSpeculativeTranscript !== undefined ||
            this.#isAgentBusy()) &&
          this.#recording &&
          this.#sttAdapter
        ) {
          this.#lastSlidingSpeculativeAtUtteranceMs =
            activeVad.currentUtteranceMs();
          this.#lastSpeculativeAtVoicedMs = evt.voicedMs;
          if (
            !(
              this.#speculativePending &&
              this.#speculativePending.voiceGen === captureGen &&
              !this.#speculativePending.slidingWindow &&
              this.#speculativePending.voicedMs === evt.voicedMs
            )
          ) {
            this.#startSpeculativeStt(evt.pcm, captureGen, {
              slidingWindow: false,
              voicedMs: evt.voicedMs,
            });
          }
        }
      } else if (evt.kind === "speech_resumed") {
        this.handleSpeechResumed();
      } else if (evt.kind === "end" && this.#recording && this.#sttAdapter) {
        sawEnd = true;
        this.#lastSlidingSpeculativeAtUtteranceMs = 0;
        this.#lastSpeculativeAtVoicedMs = 0;
        this.#busyPeekCount = 0;
        this.#busySecondPeekNeeded = false;
        this.resetPartialStopState();
        if (this.#untilRelease) continue;
        if (evt.reason === "limit") {
          if (this.#handsFree) {
            // In hands-free mode, 25s of ambient/meeting audio must never stop
            // an active Drive task or turn off the user's continuous microphone.
            this.#cancelSpeculativePrefetch(true, "audio_clear");
            this.#voicedSamplesInCurrentRecording = 0;
            this.#consecutiveVoicedSamples = 0;
            this.#resetActiveVad();
            this.#onVoiceError?.("voice_request_too_long");
            continue;
          }
          // Non-hands-free / PTT: discard truncated command and notify stop.
          this.handleAudioClear("stop");
          this.#onStopRequested("user_stop", true);
          this.#onVoiceError?.("voice_request_too_long");
          return;
        }
        if (this.#handsFree) {
          // In handsFree mode, ONLY VAD segment completion owns submission (P1-03, A12).
          if (evt.voicedMs >= this.#minVoicedMs) {
            void this.#transcribeAndDispatch(evt.pcm, captureGen, evt.voicedMs);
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

    // Spec §18.1 + Track U3/U4: Periodic 650 ms mid-speech sliding-window partial STT,
    // with early 180 ms + +100 ms peeks when an active task is running so
    // non-correction continuous background speech releases the TS speech gate <= 300 ms
    // and single-syllable spoken stop ("停" / "Stop") gets Partial #1 on the full
    // syllable + Partial #2 on speculative_pause (<= 300 ms from word end).
    const busyFirstPeek = this.#isAgentBusy() && this.#busyPeekCount === 0;
    const busySecondPeek =
      this.#isAgentBusy() &&
      this.#busyPeekCount === 1 &&
      this.#busySecondPeekNeeded &&
      this.#speculativeAbort === undefined;
    if (
      !sawEnd &&
      activeVad.isActive &&
      (activeVad.currentSilenceMs() === 0 ||
        ((busyFirstPeek || busySecondPeek) &&
          activeVad.currentSilenceMs() < 200)) &&
      this.#recording &&
      !this.#untilRelease &&
      !this.#explicitNoSpeculative &&
      (this.#speculativePrefetchEnabled || this.#isAgentBusy()) &&
      this.#sttAdapter &&
      (this.#onSpeculativeTranscript !== undefined || this.#isAgentBusy())
    ) {
      const voicedMs = activeVad.currentVoicedMs();
      const utteranceMs = activeVad.currentUtteranceMs();
      const windowMs = this.#slidingWindowPartialSttMs;
      const effectiveWindowMs = busyFirstPeek
        ? Math.min(windowMs, 180)
        : busySecondPeek
          ? Math.min(windowMs, 100)
          : windowMs;
      const canRunBusySecondPeek =
        busySecondPeek &&
        utteranceMs - this.#lastSlidingSpeculativeAtUtteranceMs >=
          effectiveWindowMs &&
        (voicedMs > this.#lastSpeculativeAtVoicedMs ||
          activeVad.currentSilenceMs() >= 40);
      const canRunRegularOrFirst =
        !busySecondPeek &&
        voicedMs >= Math.min(this.#minVoicedMs, effectiveWindowMs) &&
        voicedMs - this.#lastSpeculativeAtVoicedMs >= effectiveWindowMs &&
        utteranceMs - this.#lastSlidingSpeculativeAtUtteranceMs >=
          effectiveWindowMs;
      if (canRunBusySecondPeek || canRunRegularOrFirst) {
        if (busyFirstPeek || busySecondPeek) {
          this.#busyPeekCount += 1;
          this.#lastSpeculativeAtVoicedMs = voicedMs;
          this.#lastSlidingSpeculativeAtUtteranceMs = utteranceMs;
        } else {
          while (this.#lastSpeculativeAtVoicedMs + windowMs <= voicedMs) {
            this.#lastSpeculativeAtVoicedMs += windowMs;
          }
          while (
            this.#lastSlidingSpeculativeAtUtteranceMs + windowMs <=
            utteranceMs
          ) {
            this.#lastSlidingSpeculativeAtUtteranceMs += windowMs;
          }
        }
        const snapshotPcm = activeVad.currentUtterancePcm();
        if (snapshotPcm.byteLength >= 2) {
          this.#startSpeculativeStt(snapshotPcm, captureGen, {
            slidingWindow: true,
            voicedMs,
          });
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

  /**
   * Non-destructively pauses mic capture (e.g. when the user focuses the text
   * composer or opens a menu) by draining pending async VAD steps and flushing
   * any active voiced segment `>= minVoicedMs` without aborting already-committed
   * final `#inFlightStt` requests or rotating `#generation`.
   */
  async flushActiveUtteranceOnPause(): Promise<string | undefined> {
    if (this.#disposed) return undefined;
    const captureGen = this.#generation;
    this.resetPartialStopState();

    if (this.#voiceMode === "xai-live") {
      this.#untilRelease = false;
      this.#clearWatchdog();
      this.#recording = false;
      this.#maxTalkCapLogged = false;
      this.#consecutiveVoicedSamples = 0;
      this.#lastSlidingSpeculativeAtUtteranceMs = 0;
      this.#lastSpeculativeAtVoicedMs = 0;
      this.#zeroAndClearManualChunks();
      this.#resetActiveVad();
      this.#realtimeProvider?.handleAudioEnd(false);
      return undefined;
    }

    const startEpoch = this.#audioStartEpoch;
    if (!this.#insideMicVadWorker && this.#pendingAsyncVadOps > 0) {
      this.#drainingPause = true;
      try {
        await this.#micVadQueue;
      } finally {
        if (this.#audioStartEpoch === startEpoch) {
          this.#drainingPause = false;
        }
      }
      if (
        this.#disposed ||
        this.#generation !== captureGen ||
        this.#audioStartEpoch !== startEpoch
      ) {
        return undefined;
      }
    }

    const handsFree = this.isHandsFree;
    const held = this.#untilRelease;
    this.#untilRelease = false;
    this.#clearWatchdog();
    this.#recording = false;
    this.#maxTalkCapLogged = false;
    this.#consecutiveVoicedSamples = 0;
    this.#lastSlidingSpeculativeAtUtteranceMs = 0;
    this.#lastSpeculativeAtVoicedMs = 0;

    const vadFlush = this.#sileroVad
      ? this.#sileroVad.flush()
      : this.#vad.flush();
    const recordedChunks = this.#manualChunks;
    const totalBytes = this.#manualBufferedBytes;
    const voicedSamples = this.#voicedSamplesInCurrentRecording;
    this.#manualChunks = [];
    this.#manualBufferedBytes = 0;
    this.#voicedSamplesInCurrentRecording = 0;

    if (handsFree) {
      if (
        vadFlush &&
        vadFlush.kind === "end" &&
        vadFlush.voicedMs >= this.#minVoicedMs
      ) {
        return this.#transcribeAndDispatch(
          vadFlush.pcm,
          captureGen,
          vadFlush.voicedMs,
        );
      }
      this.#cancelSpeculativePrefetch(false, "superseded");
      return undefined;
    }

    if (
      !totalBytes ||
      !voicedSamples ||
      (held && voicedSamples < this.#minVoicedSamples)
    ) {
      this.#cancelSpeculativePrefetch(false, "superseded");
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

  handleAudioClear(reason: SkydiveAudioClearReason): void {
    this.resetPartialStopState();
    if (
      this.#voiceMode !== "xai-live" &&
      this.isHandsFree &&
      reason === "user_barge_in"
    ) {
      // In continuous hands-free mode, a mid-speech barge-in clears agent audio
      // without stopping the live companion mic stream or wiping the user's
      // ongoing utterance / committed final STT.
      this.#wasEchoGated = false;
      return;
    }
    this.#untilRelease = false;
    this.#drainingPause = false;
    // A final VAD dispatch may already be awaiting a prefetch. Invalidate its
    // generation before aborting so it cannot retry the discarded recording.
    if (this.#voiceMode === "xai-live") this.#cancelSpeculativePrefetch();
    else this.supersedePendingRecognition(reason);
    this.#clearWatchdog();
    if (!(this.isHandsFree && reason === "user_barge_in")) {
      this.#recording = false;
    }
    this.#maxTalkCapLogged = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#consecutiveVoicedSamples = 0;
    this.#xaiBargeInLatched = false;
    this.#lastSlidingSpeculativeAtUtteranceMs = 0;
    this.#lastSpeculativeAtVoicedMs = 0;
    this.#busyPeekCount = 0;
    this.#busySecondPeekNeeded = false;
    this.#wasEchoGated = false;
    this.resetPartialStopState();
    this.#resetActiveVad();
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
    const captureGen = this.#generation;

    if (this.#voiceMode === "xai-live") {
      this.#untilRelease = false;
      this.#clearWatchdog();
      this.#recording = false;
      this.#maxTalkCapLogged = false;
      this.#consecutiveVoicedSamples = 0;
      this.#lastSlidingSpeculativeAtUtteranceMs = 0;
      this.#lastSpeculativeAtVoicedMs = 0;
      this.#zeroAndClearManualChunks();
      this.#resetActiveVad();
      this.#realtimeProvider?.handleAudioEnd(commit);
      return undefined;
    }

    const startEpoch = this.#audioStartEpoch;
    // Drain any in-flight async Silero VAD predictions before flushing so
    // trailing mic PCM chunks queued right before `handleAudioEnd` are never lost.
    if (!this.#insideMicVadWorker && this.#pendingAsyncVadOps > 0) {
      this.#drainingPause = true;
      try {
        await this.#micVadQueue;
      } finally {
        if (this.#audioStartEpoch === startEpoch) {
          this.#drainingPause = false;
        }
      }
      if (
        this.#disposed ||
        this.#generation !== captureGen ||
        this.#audioStartEpoch !== startEpoch
      ) {
        return undefined;
      }
    }

    const handsFree = this.isHandsFree;
    const held = this.#untilRelease;
    this.#untilRelease = false;
    this.#clearWatchdog();
    this.#recording = false;
    this.#maxTalkCapLogged = false;
    this.#consecutiveVoicedSamples = 0;
    this.#lastSlidingSpeculativeAtUtteranceMs = 0;
    this.#lastSpeculativeAtVoicedMs = 0;

    const vadFlush = this.#sileroVad
      ? this.#sileroVad.flush()
      : this.#vad.flush();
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
        return this.#transcribeAndDispatch(
          vadFlush.pcm,
          captureGen,
          vadFlush.voicedMs,
        );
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

  sendVideoFrame(
    jpeg: Uint8Array,
    options?: {
      readonly lumaDiffRatio?: number;
      readonly force?: boolean;
    },
  ): boolean {
    if (
      this.#disposed ||
      this.#closed ||
      this.#voiceMode !== "xai-live" ||
      !this.#realtimeProvider?.sendVideoFrame
    ) {
      return false;
    }
    return this.#realtimeProvider.sendVideoFrame(jpeg, options);
  }

  prewarmRealtimeSession(): void {
    if (this.#disposed || this.#closed || this.#voiceMode !== "xai-live") {
      return;
    }
    void this.#ensureXaiSessionConnected();
  }

  dispose(): void {
    this.#closeEpoch += 1;
    this.#disposed = true;
    this.#rotateGeneration("stop");
    this.#sileroVad?.close();
    this.#sileroVad = undefined;
    this.#neuralModel = undefined;
    this.#neuralModelLoading = false;
    this.#disposed = true;
  }

  async close(timeoutMs = 200): Promise<void> {
    this.#closeEpoch += 1;
    this.#closed = true;
    this.#disposed = true;
    this.#sileroVad?.close();
    this.#sileroVad = undefined;
    this.#neuralModel = undefined;
    this.#neuralModelLoading = false;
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
    this.#utteranceDispatchSeq = 0;
    this.#lastDispatchedUtteranceSeq = 0;
    this.#drainingPause = false;
    this.resetPartialStopState();
    this.#clearWatchdog();
    this.#untilRelease = false;
    this.#recording = false;
    this.#zeroAndClearManualChunks();
    this.#voicedSamplesInCurrentRecording = 0;
    this.#consecutiveVoicedSamples = 0;
    this.#xaiBargeInLatched = false;
    this.#lastSlidingSpeculativeAtUtteranceMs = 0;
    this.#lastSpeculativeAtVoicedMs = 0;
    this.#busyPeekCount = 0;
    this.#busySecondPeekNeeded = false;
    this.#wasEchoGated = false;
    this.resetPartialStopState();
    this.#resetActiveVad();
    this.#abortAllInFlightStt(new Error(`voice_gen_rotated:${reason}`));
    if (this.#realtimeProvider) {
      this.#realtimeProvider.abort();
      this.#realtimeProvider = undefined;
    }
  }

  #abortAllInFlightStt(reason?: Error): void {
    for (const ctrl of this.#inFlightSttControllers.keys()) {
      ctrl.abort(reason);
    }
    this.#inFlightSttControllers.clear();
  }

  #abortOlderInFlightStt(newerSeq: number): void {
    for (const [ctrl, seq] of [...this.#inFlightSttControllers.entries()]) {
      if (seq < newerSeq) {
        this.#inFlightSttControllers.delete(ctrl);
        ctrl.abort(new Error("superseded_by_newer_utterance"));
      }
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
        targetOs: this.#targetOs,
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
          if (this.#onSpeechOnset) {
            this.#onSpeechOnset(this.#lastAudioSeq);
          } else {
            this.#onBargeIn?.();
          }
        },
        onTranscript: (text, isFinal) => {
          if (
            this.#disposed ||
            this.#generation !== expectedGen ||
            this.#isMicSuppressed() ||
            this.#isSpeakerEchoGated()
          )
            return;
          this.#onRealtimeTranscript?.(text, isFinal);
          if (this.#disposed || this.#generation !== expectedGen) return;
          if (!isFinal && this.handleStopPartial(text)) return;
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
        ...(this.#onExecuteDirectActionLine
          ? {
              onExecuteDirectActionLine: async (event) => {
                if (
                  this.#disposed ||
                  this.#generation !== expectedGen ||
                  this.#isMicSuppressed() ||
                  !event.allowed ||
                  !event.parsed.ok
                ) {
                  return;
                }
                return this.#onExecuteDirectActionLine!(
                  event.rawLine,
                  this.#getUserMode(),
                  event.openCurrent,
                );
              },
            }
          : {}),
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

  #resetActiveVad(): void {
    this.#vad.reset();
    this.#sileroVad?.reset();
  }

  #enqueueAsyncVadStep(step: () => Promise<void>): void {
    this.#pendingAsyncVadOps += 1;
    const run = async (): Promise<void> => {
      const prevInside = this.#insideMicVadWorker;
      this.#insideMicVadWorker = true;
      try {
        await step();
      } finally {
        this.#insideMicVadWorker = prevInside;
        this.#pendingAsyncVadOps = Math.max(0, this.#pendingAsyncVadOps - 1);
      }
    };
    const next = this.#micVadQueue.then(run, run);
    this.#micVadQueue = next.then(
      () => undefined,
      () => undefined,
    );
  }

  #disableNeuralVadAndFallback(stage: string, err: unknown): void {
    this.#neuralVadFailed = true;
    this.#neuralModelLoading = false;
    const prevSilero = this.#sileroVad;
    this.#sileroVad = undefined;
    const prevModel = this.#neuralModel;
    this.#neuralModel = undefined;
    prevSilero?.close();
    try {
      prevModel?.close?.();
    } catch {
      // Ignore model teardown errors during fallback.
    }
    if (!this.#sileroFallbackLogged) {
      this.#sileroFallbackLogged = true;
      this.#logger.warn("skydive.voice.silero_vad_fallback", {
        stage,
        fallback: "energy",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  #initializeNeuralVad(factory: NeuralVadFactory): void {
    let loaded: ReturnType<NeuralVadFactory>;
    try {
      loaded = factory();
    } catch (err) {
      this.#disableNeuralVadAndFallback("load", err);
      return;
    }

    if (!loaded) {
      this.#disableNeuralVadAndFallback("load", "binding_unavailable");
      return;
    }

    const attachAndWarm = (model: NeuralVadModel): void => {
      this.#neuralModel = model;
      this.#sileroVad = new SileroVAD(model, {
        sampleRate: this.#sampleRate,
        ...(this.isHandsFree
          ? { hangoverMs: 350, speculativePauseMs: 220, maxUtteranceS: 25 }
          : {}),
        ...this.#vadOptions,
      });
      this.#enqueueAsyncVadStep(async () => {
        if (
          this.#disposed ||
          this.#neuralVadFailed ||
          this.#neuralModel !== model ||
          !this.#sileroVad
        ) {
          return;
        }
        const ok = await this.#sileroVad.warmCheck();
        if (!ok && this.#neuralModel === model) {
          this.#disableNeuralVadAndFallback("warm_check", "warm_check_failed");
        } else if (ok && this.#neuralModel === model) {
          this.#neuralModelWarmed = true;
        }
      });
    };

    if (
      typeof (loaded as Promise<NeuralVadModel | undefined>).then === "function"
    ) {
      this.#neuralModelLoading = true;
      const pendingPromise = loaded as Promise<NeuralVadModel | undefined>;
      this.#enqueueAsyncVadStep(async () => {
        let resolved: NeuralVadModel | undefined;
        try {
          resolved = await pendingPromise;
        } catch (err) {
          this.#disableNeuralVadAndFallback("load_async", err);
          return;
        }
        this.#neuralModelLoading = false;
        if (this.#disposed || this.#neuralVadFailed) return;
        if (!resolved) {
          this.#disableNeuralVadAndFallback(
            "load_async",
            "binding_unavailable",
          );
          return;
        }
        this.#neuralModel = resolved;
        this.#sileroVad = new SileroVAD(resolved, {
          sampleRate: this.#sampleRate,
          ...(this.isHandsFree
            ? { hangoverMs: 350, speculativePauseMs: 220, maxUtteranceS: 25 }
            : {}),
          ...this.#vadOptions,
        });
        const ok = await this.#sileroVad.warmCheck();
        if (!ok) {
          this.#disableNeuralVadAndFallback("warm_check", "warm_check_failed");
        } else {
          this.#neuralModelWarmed = true;
        }
      });
      return;
    }

    attachAndWarm(loaded as NeuralVadModel);
  }

  #startSpeculativeStt(
    pcm: Uint8Array,
    expectedVoiceGen: number,
    options?: {
      readonly slidingWindow?: boolean;
      readonly voicedMs?: number;
    },
  ): void {
    const adapter = this.#sttAdapter;
    if (
      this.#explicitNoSpeculative ||
      (!this.#speculativePrefetchEnabled && !this.#isAgentBusy()) ||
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
    const slidingWindow = options?.slidingWindow === true;
    const pcmByteLength = pcm.byteLength;
    const controller = new AbortController();
    this.#speculativeAbort = controller;

    const entry: PendingSpeculativeStt = {
      gen: specGen,
      voiceGen: expectedVoiceGen,
      pcmByteLength,
      slidingWindow,
      ...(options?.voicedMs !== undefined
        ? { voicedMs: options.voicedMs }
        : {}),
      controller,
      promoted: false,
      promise: Promise.resolve({ status: "aborted" }),
    };

    entry.promise = (async () => {
      try {
        const targetRate = adapter.preferredSampleRate ?? this.#sampleRate;
        const resampledPcm =
          targetRate === this.#sampleRate
            ? pcm
            : resamplePcm16Bytes(pcm, this.#sampleRate, targetRate);
        const normalizedPcm = normalizeUtterancePcm16ForStt(resampledPcm);
        const wav = encodePcm16ToWav(normalizedPcm, targetRate, 1);
        const res = await adapter.transcribe(wav, {
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          this.#disposed ||
          this.#generation !== expectedVoiceGen ||
          (!entry.promoted && this.#speculativeGen !== specGen)
        ) {
          return { status: "aborted" as const };
        }
        const text = stripSenseVoiceTags(res.text);
        if (
          text.length === 0 ||
          !/[\p{L}\p{N}]/u.test(text) ||
          (text.length <= 12 && !CJK_OR_ASCII_ALNUM_RE.test(text))
        ) {
          return { status: "empty" as const, rawText: res.text };
        }
        if (this.#isSpeakerEchoGated()) {
          return {
            status: "empty" as const,
            rawText: res.text,
            echoGated: true,
          };
        }
        if (slidingWindow && this.#busyPeekCount === 1) {
          const compact = text
            .normalize("NFKC")
            .replace(/[\s\p{P}\p{S}]+/gu, "");
          this.#busySecondPeekNeeded =
            Array.from(compact).length <= 2 ||
            isSpokenStop(text, true) ||
            isSpokenStop(text, false);
        }
        if (this.handleStopPartial(text)) {
          return { status: "stop_handled" as const };
        }
        if (!this.#isAgentBusy() && isSpokenStop(text, false)) {
          this.#speculativeStopPreemptions += 1;
          this.#onSpeculativeCancelled?.(specGen, "spoken_stop");
          return { status: "ok" as const, text };
        }
        if (!entry.promoted) {
          this.#speculativeTranscriptsEmitted += 1;
          this.#onSpeculativeTranscript?.(text, specGen);
        }
        return { status: "ok" as const, text };
      } catch {
        return { status: "aborted" as const };
      } finally {
        if (this.#speculativeAbort === controller) {
          this.#speculativeAbort = undefined;
        }
      }
    })();

    this.#speculativePending = entry;
  }

  #sanitizeFinalTranscript(
    rawText: string,
    expectedGen: number,
  ): string | undefined {
    const text = stripSenseVoiceTags(rawText);
    if (text.length === 0 || !/[\p{L}\p{N}]/u.test(text)) {
      this.#onNoSpeech?.("empty_transcript");
      return undefined;
    }
    if (text.length <= 12 && !CJK_OR_ASCII_ALNUM_RE.test(text)) {
      this.#logger.info("skydive.voice.final_discarded", {
        reason: "non_cjk_latin_short_noise",
        expectedGen,
        currentGen: this.#generation,
        text,
      });
      this.#onNoSpeech?.("empty_transcript");
      return undefined;
    }
    return text;
  }

  async #transcribeAndDispatch(
    pcm: Uint8Array,
    expectedGen: number,
    finalVoicedMs?: number,
  ): Promise<string | undefined> {
    this.resetPartialStopState();
    const adapter = this.#sttAdapter;
    if (this.#disposed || this.#generation !== expectedGen) {
      this.#logger.info("skydive.voice.final_discarded", {
        reason: this.#disposed ? "disposed" : "generation_mismatch",
        expectedGen,
        currentGen: this.#generation,
      });
      return undefined;
    }
    if (!adapter || pcm.byteLength < 2) {
      return undefined;
    }
    const utteranceSeq = ++this.#utteranceDispatchSeq;

    // Full-utterance finalization guard (§18.1):
    // - Mid-speech sliding-window snapshots (`slidingWindow === true`) are ONLY
    //   reusable if `pendingSpec.pcmByteLength === pcm.byteLength`.
    // - Pause-based prefetches (`slidingWindow === false`) are reusable when
    //   no extra voiced windows occurred AND either trailing PCM bytes `< 2400`
    //   (~50 ms @ 24 kHz) OR the trailing hangover slice is pure silence
    //   (so quiet whispered negations like "打开日历…算了" in the 220..350 ms
    //   tail always force a full-buffer re-transcribe, while pure zero-energy
    //   hangover silence reuses the completed pause prefetch).
    const maxTrailingBytes = Math.min(
      2_400,
      Math.max(2, Math.floor(this.#sampleRate * 0.05) * 2),
    );
    const pendingSpec = this.#speculativePending;
    if (pendingSpec) {
      const trailingByteDelta = pcm.byteLength - pendingSpec.pcmByteLength;
      const trailingIsSilentOrTiny =
        trailingByteDelta >= 0 &&
        (trailingByteDelta < maxTrailingBytes ||
          !hasNonSilentPcmTail(pcm.subarray(pendingSpec.pcmByteLength)));
      const nonSlidingMatch =
        trailingIsSilentOrTiny &&
        (finalVoicedMs === undefined ||
          pendingSpec.voicedMs === undefined ||
          pendingSpec.voicedMs === finalVoicedMs);
      const canReuse =
        pendingSpec.voiceGen === expectedGen &&
        (pendingSpec.slidingWindow
          ? pendingSpec.pcmByteLength === pcm.byteLength
          : nonSlidingMatch);

      if (canReuse) {
        this.#speculativePending = undefined;
        pendingSpec.promoted = true;
        const promotedController = pendingSpec.controller;
        if (this.#speculativeAbort === promotedController) {
          this.#speculativeAbort = undefined;
        }
        this.#inFlightSttControllers.set(promotedController, utteranceSeq);
        let specOutcome: SpeculativeSttOutcome;
        try {
          specOutcome = await pendingSpec.promise;
        } finally {
          this.#inFlightSttControllers.delete(promotedController);
        }
        if (this.#disposed || this.#generation !== expectedGen) {
          this.#logger.info("skydive.voice.final_discarded", {
            reason: this.#disposed ? "disposed" : "generation_mismatch",
            expectedGen,
            currentGen: this.#generation,
          });
          return undefined;
        }
        if (utteranceSeq < this.#lastDispatchedUtteranceSeq) {
          this.#logger.info("skydive.voice.final_discarded", {
            reason: "superseded_by_newer_utterance",
            utteranceSeq,
            lastDispatchedSeq: this.#lastDispatchedUtteranceSeq,
            expectedGen,
            currentGen: this.#generation,
          });
          return undefined;
        }
        if (specOutcome.status === "stop_handled") {
          this.#lastDispatchedUtteranceSeq = utteranceSeq;
          this.#abortOlderInFlightStt(utteranceSeq);
          return undefined;
        }
        if (specOutcome.status === "empty") {
          if (!specOutcome.echoGated) {
            this.#sanitizeFinalTranscript(specOutcome.rawText, expectedGen);
          } else {
            this.#onNoSpeech?.("empty_transcript");
          }
          return undefined;
        }
        if (
          specOutcome.status === "ok" &&
          (pendingSpec.promoted || pendingSpec.gen === this.#speculativeGen)
        ) {
          const specText = this.#sanitizeFinalTranscript(
            specOutcome.text,
            expectedGen,
          );
          if (!specText) {
            return undefined;
          }
          this.#lastDispatchedUtteranceSeq = utteranceSeq;
          this.#abortOlderInFlightStt(utteranceSeq);
          if (isSpokenStop(specText, this.#isAgentBusy())) {
            this.#onStopRequested("user_stop");
            return specText;
          }
          this.#onTranscript(specText);
          return specText;
        }
        if (promotedController.signal.aborted) {
          this.#logger.info("skydive.voice.final_discarded", {
            reason:
              utteranceSeq < this.#lastDispatchedUtteranceSeq
                ? "superseded_by_newer_utterance"
                : "stt_aborted",
            expectedGen,
            currentGen: this.#generation,
          });
          return undefined;
        }
      } else {
        this.#cancelSpeculativePrefetch(false, "superseded");
      }
    }

    const controller = new AbortController();
    this.#inFlightSttControllers.set(controller, utteranceSeq);
    try {
      const targetRate = adapter.preferredSampleRate ?? this.#sampleRate;
      const resampledPcm =
        targetRate === this.#sampleRate
          ? pcm
          : resamplePcm16Bytes(pcm, this.#sampleRate, targetRate);
      const normalizedPcm = normalizeUtterancePcm16ForStt(resampledPcm);
      const wav = encodePcm16ToWav(normalizedPcm, targetRate, 1);
      const res = await adapter.transcribe(wav, {
        signal: controller.signal,
      });
      this.#inFlightSttControllers.delete(controller);
      if (this.#disposed || this.#generation !== expectedGen) {
        this.#logger.info("skydive.voice.final_discarded", {
          reason: this.#disposed ? "disposed" : "generation_mismatch",
          expectedGen,
          currentGen: this.#generation,
        });
        return undefined;
      }
      if (utteranceSeq < this.#lastDispatchedUtteranceSeq) {
        this.#logger.info("skydive.voice.final_discarded", {
          reason: "superseded_by_newer_utterance",
          utteranceSeq,
          lastDispatchedSeq: this.#lastDispatchedUtteranceSeq,
          expectedGen,
          currentGen: this.#generation,
        });
        return undefined;
      }
      if (controller.signal.aborted) {
        this.#logger.info("skydive.voice.final_discarded", {
          reason: "stt_aborted",
          expectedGen,
          currentGen: this.#generation,
        });
        return undefined;
      }
      const text = this.#sanitizeFinalTranscript(res.text, expectedGen);
      if (!text) {
        return undefined;
      }

      this.#lastDispatchedUtteranceSeq = utteranceSeq;
      this.#abortOlderInFlightStt(utteranceSeq);
      if (isSpokenStop(text, this.#isAgentBusy())) {
        this.#onStopRequested("user_stop");
        return text;
      }
      this.#onTranscript(text);
      return text;
    } catch {
      this.#inFlightSttControllers.delete(controller);
      if (
        !this.#disposed &&
        this.#generation === expectedGen &&
        utteranceSeq < this.#lastDispatchedUtteranceSeq
      ) {
        this.#logger.info("skydive.voice.final_discarded", {
          reason: "superseded_by_newer_utterance",
          utteranceSeq,
          lastDispatchedSeq: this.#lastDispatchedUtteranceSeq,
          expectedGen,
          currentGen: this.#generation,
        });
      } else if (
        controller.signal.aborted ||
        this.#disposed ||
        this.#generation !== expectedGen
      ) {
        this.#logger.info("skydive.voice.final_discarded", {
          reason: this.#disposed
            ? "disposed"
            : controller.signal.aborted
              ? "stt_aborted"
              : "generation_mismatch",
          expectedGen,
          currentGen: this.#generation,
        });
      } else {
        // Transport errors can include service payloads. Only expose a stable code.
        if (this.#voiceMode === "local-live")
          this.#onVoiceError?.("local_voice_transcription_failed");
        else
          this.#logger.warn("skydive.voice.stt_failed", { code: "stt_error" });
        this.#onNoSpeech?.("stt_error");
      }
      return undefined;
    } finally {
      this.#inFlightSttControllers.delete(controller);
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
