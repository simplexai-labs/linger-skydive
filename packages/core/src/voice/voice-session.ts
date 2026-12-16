import type {
  SkydiveAudioClearReason,
  SkydiveLogger,
} from "../protocol/types.js";
import { createNoopLogger } from "../protocol/types.js";
import { EnergyVAD, type EnergyVadOptions } from "./energy-vad.js";
import { encodePcm16ToWav, type SttAdapter } from "./stt-adapter.js";

const DEFAULT_SAMPLE_RATE = 24_000;
const MAX_TALK_SECONDS = 120;
const DEFAULT_WATCHDOG_MS = 30_000;

export interface VoiceSessionControllerOptions {
  readonly sttAdapter?: SttAdapter;
  readonly vadOptions?: EnergyVadOptions;
  readonly watchdogMs?: number;
  readonly logger?: SkydiveLogger;
  readonly handsFree?: boolean;
  readonly isAgentBusy: () => boolean;
  readonly onSendAudioClear: (
    reason: SkydiveAudioClearReason,
    clearedBeforeSeq?: number,
  ) => void;
  readonly onTranscript: (text: string) => void;
  readonly onStopRequested: (reason: "user_stop") => void;
  readonly onBargeIn?: () => void;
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

export class VoiceSessionController {
  readonly #vad: EnergyVAD;
  readonly #logger: SkydiveLogger;
  readonly #watchdogMs: number;
  readonly #handsFree: boolean;
  readonly #isAgentBusy: () => boolean;
  readonly #onSendAudioClear: (
    reason: SkydiveAudioClearReason,
    clearedBeforeSeq?: number,
  ) => void;
  readonly #onTranscript: (text: string) => void;
  readonly #onStopRequested: (reason: "user_stop") => void;
  readonly #onBargeIn?: () => void;

  #sttAdapter?: SttAdapter;
  #sampleRate = DEFAULT_SAMPLE_RATE;
  #recording = false;
  #chunks: Uint8Array[] = [];
  #bufferedBytes = 0;
  #lastAudioSeq = 0;
  #watchdogTimer?: ReturnType<typeof setTimeout>;
  #inFlightStt?: AbortController;

  constructor(options: VoiceSessionControllerOptions) {
    this.#sttAdapter = options.sttAdapter;
    this.#vad = new EnergyVAD(options.vadOptions);
    this.#watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.#handsFree = options.handsFree ?? false;
    this.#logger = options.logger ?? createNoopLogger();
    this.#isAgentBusy = options.isAgentBusy;
    this.#onSendAudioClear = options.onSendAudioClear;
    this.#onTranscript = options.onTranscript;
    this.#onStopRequested = options.onStopRequested;
    this.#onBargeIn = options.onBargeIn;
  }

  get isRecording(): boolean {
    return this.#recording;
  }

  get bufferedBytes(): number {
    return this.#bufferedBytes;
  }

  setSttAdapter(adapter: SttAdapter | undefined): void {
    this.#sttAdapter = adapter;
  }

  handleAudioStart(sampleRate: number): void {
    this.#sampleRate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
    this.#recording = true;
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#vad.reset();
    this.#armWatchdog();
  }

  handleMicPcm16(pcm: Uint8Array, seq: number): void {
    if (pcm.byteLength < 2) return;
    this.#lastAudioSeq = seq;
    const maxBytes = this.#sampleRate * 2 * MAX_TALK_SECONDS;

    const events = this.#vad.push(pcm);
    for (const evt of events) {
      if (evt.kind === "start" && this.#isAgentBusy()) {
        this.#logger.info("skydive.voice.barge_in", { seq });
        this.#onSendAudioClear("user_barge_in", seq);
        this.#onBargeIn?.();
      } else if (evt.kind === "end" && this.#handsFree) {
        void this.#transcribeAndDispatch(evt.pcm);
      }
    }

    if (!this.#recording) return;
    if (this.#bufferedBytes + pcm.byteLength > maxBytes) {
      this.#logger.warn("skydive.voice.max_talk_cap_exceeded", {
        buffered_bytes: this.#bufferedBytes,
        max_bytes: maxBytes,
      });
      return;
    }

    const copy = new Uint8Array(pcm.byteLength);
    copy.set(pcm);
    this.#chunks.push(copy);
    this.#bufferedBytes += copy.byteLength;
    this.#armWatchdog();
  }

  handleAudioClear(reason: SkydiveAudioClearReason): void {
    this.#clearWatchdog();
    this.#recording = false;
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#vad.reset();
    if (this.#inFlightStt) {
      this.#inFlightStt.abort(new Error(`audio_clear:${reason}`));
      this.#inFlightStt = undefined;
    }
  }

  async handleAudioEnd(commit: boolean): Promise<string | undefined> {
    this.#clearWatchdog();
    this.#recording = false;
    const vadFlush = this.#vad.flush();
    const recordedChunks = this.#chunks;
    const totalBytes = this.#bufferedBytes;
    this.#chunks = [];
    this.#bufferedBytes = 0;

    if (!commit) {
      return undefined;
    }

    let pcm: Uint8Array;
    if (totalBytes > 0) {
      pcm = new Uint8Array(totalBytes);
      let offset = 0;
      for (const c of recordedChunks) {
        pcm.set(c, offset);
        offset += c.byteLength;
      }
    } else if (vadFlush && vadFlush.kind === "end") {
      pcm = vadFlush.pcm;
    } else {
      return undefined;
    }

    return this.#transcribeAndDispatch(pcm);
  }

  dispose(): void {
    this.handleAudioClear("stop");
  }

  async #transcribeAndDispatch(pcm: Uint8Array): Promise<string | undefined> {
    if (!this.#sttAdapter || pcm.byteLength < 2) {
      return undefined;
    }
    if (this.#inFlightStt) {
      this.#inFlightStt.abort(new Error("superseded_stt"));
    }
    const controller = new AbortController();
    this.#inFlightStt = controller;
    try {
      const wav = encodePcm16ToWav(pcm, this.#sampleRate, 1);
      const res = await this.#sttAdapter.transcribe(wav, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return undefined;
      const text = res.text.trim();
      if (text.length === 0) return undefined;

      if (STOP_PHRASES.has(normalizeStopPhrase(text))) {
        this.#onStopRequested("user_stop");
        return text;
      }
      this.#onTranscript(text);
      return text;
    } catch (error) {
      if (!controller.signal.aborted) {
        this.#logger.warn("skydive.voice.stt_failed", {
          error: error instanceof Error ? error.message : String(error),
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
      if (!this.#recording) return;
      this.#logger.warn("skydive.voice.watchdog_timeout", {
        buffered_bytes: this.#bufferedBytes,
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
