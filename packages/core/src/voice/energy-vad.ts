export interface EnergyVadOptions {
  readonly sampleRate?: number;
  readonly marginDb?: number;
  readonly minDb?: number;
  readonly startMs?: number;
  readonly speculativePauseMs?: number;
  readonly hangoverMs?: number;
  readonly maxUtteranceS?: number;
  readonly preRollChunks?: number;
  readonly initialNoiseDb?: number;
}

export type VadEvent =
  | { readonly kind: "start" }
  | { readonly kind: "speech"; readonly pcm: Uint8Array }
  | {
      readonly kind: "speculative_pause";
      readonly pcm: Uint8Array;
      readonly pauseMs: number;
      readonly voicedMs: number;
    }
  | { readonly kind: "speech_resumed" }
  | {
      readonly kind: "end";
      readonly pcm: Uint8Array;
      readonly voicedMs: number;
      readonly reason: "silence" | "limit" | "flush";
    };

/**
 * Computes root-mean-square amplitude in dBFS for 16-bit signed little-endian PCM.
 */
export function rmsDbfs(pcmBytes: Uint8Array): number {
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  if (sampleCount <= 0) return -120;
  const view = new DataView(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    sampleCount * 2,
  );
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    sumSq += sample * sample;
  }
  const rms = Math.sqrt(sumSq / sampleCount) / 32768.0;
  if (rms <= 1e-6) return -120;
  return Math.max(-120, 20 * Math.log10(rms));
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export class EnergyVAD {
  readonly #sampleRate: number;
  readonly #marginDb: number;
  readonly #minDb: number;
  readonly #startMs: number;
  readonly #speculativePauseMs: number;
  readonly #hangoverMs: number;
  readonly #maxUtteranceMs: number;
  readonly #preRollLimit: number;
  readonly #initialNoiseDb: number;

  #noiseDb: number;
  #active = false;
  #speculativeEmitted = false;
  #voicedMs = 0;
  #silenceMs = 0;
  #utteranceMs = 0;
  #activeMinDb = 0;
  #activeMaxDb = -120;
  #preRoll: Uint8Array[] = [];
  #utteranceChunks: Uint8Array[] = [];

  constructor(options: EnergyVadOptions = {}) {
    this.#sampleRate = options.sampleRate ?? 24_000;
    this.#marginDb = options.marginDb ?? 12.0;
    this.#minDb = options.minDb ?? -45.0;
    this.#startMs = options.startMs ?? 90;
    this.#hangoverMs = options.hangoverMs ?? 500;
    const rawSpec = options.speculativePauseMs ?? 380;
    this.#speculativePauseMs =
      rawSpec > 0 && rawSpec < this.#hangoverMs ? rawSpec : 0;
    this.#maxUtteranceMs = (options.maxUtteranceS ?? 20.0) * 1000;
    this.#preRollLimit = Math.max(1, options.preRollChunks ?? 10);
    this.#initialNoiseDb = options.initialNoiseDb ?? -60.0;
    this.#noiseDb = this.#initialNoiseDb;
  }

  get isActive(): boolean {
    return this.#active;
  }

  get noiseFloorDb(): number {
    return this.#noiseDb;
  }

  currentUtterancePcm(): Uint8Array {
    if (!this.#active || this.#utteranceChunks.length === 0) {
      return new Uint8Array(0);
    }
    return concatChunks(this.#utteranceChunks);
  }

  currentVoicedMs(): number {
    return this.#active ? this.#voicedMs : 0;
  }

  currentUtteranceMs(): number {
    return this.#active ? this.#utteranceMs : 0;
  }

  currentSilenceMs(): number {
    return this.#active ? this.#silenceMs : 0;
  }

  reset(): void {
    this.#noiseDb = this.#initialNoiseDb;
    this.#active = false;
    this.#speculativeEmitted = false;
    this.#voicedMs = 0;
    this.#silenceMs = 0;
    this.#utteranceMs = 0;
    this.#activeMinDb = 0;
    this.#activeMaxDb = -120;
    this.#preRoll = [];
    this.#utteranceChunks = [];
  }

  push(pcmBytes: Uint8Array): VadEvent[] {
    if (pcmBytes.byteLength < 2) return [];
    const copy = new Uint8Array(pcmBytes.byteLength);
    copy.set(pcmBytes);

    const sampleCount = Math.floor(copy.byteLength / 2);
    const chunkMs = (sampleCount / this.#sampleRate) * 1000;
    const db = rmsDbfs(copy);
    const threshold = Math.max(this.#minDb, this.#noiseDb + this.#marginDb);
    const voiced = db >= threshold;
    const events: VadEvent[] = [];

    if (!this.#active) {
      if (!voiced) {
        this.#noiseDb = 0.95 * this.#noiseDb + 0.05 * db;
        this.#voicedMs = 0;
        this.#pushPreRoll(copy);
        return events;
      }

      this.#pushPreRoll(copy);
      this.#voicedMs += chunkMs;
      if (this.#voicedMs >= this.#startMs) {
        this.#active = true;
        this.#speculativeEmitted = false;
        this.#silenceMs = 0;
        // Pre-roll is context for recognition. Do not count leading silence
        // against the speaking time limit or minimum speech duration.
        this.#utteranceMs = this.#voicedMs;
        this.#activeMinDb = db;
        this.#activeMaxDb = db;
        this.#utteranceChunks = [...this.#preRoll];
        this.#preRoll = [];
        events.push({ kind: "start" });
        events.push({
          kind: "speech",
          pcm: concatChunks(this.#utteranceChunks),
        });
      }
      return events;
    }

    this.#utteranceChunks.push(copy);
    this.#utteranceMs += chunkMs;
    if (db < this.#activeMinDb) this.#activeMinDb = db;
    if (db > this.#activeMaxDb) this.#activeMaxDb = db;
    // Stationary room/fan noise has almost flat energy (< 6 dB spread over > 2s),
    // whereas human speech modulates across syllables. Gently raise the noise floor
    // when stationary noise latches the VAD so it cannot hit the 20s limit loop.
    if (
      this.#utteranceMs >= 2_500 &&
      this.#activeMaxDb - this.#activeMinDb < 6.0 &&
      this.#activeMinDb < -18.0
    ) {
      this.#noiseDb = Math.min(
        -18.0,
        0.9 * this.#noiseDb + 0.1 * (this.#activeMinDb + 1.0),
      );
    }
    events.push({ kind: "speech", pcm: copy });

    if (voiced) {
      this.#voicedMs += chunkMs;
      if (this.#speculativeEmitted) {
        this.#speculativeEmitted = false;
        events.push({ kind: "speech_resumed" });
      }
      this.#silenceMs = 0;
    } else {
      this.#silenceMs += chunkMs;
      if (
        this.#speculativePauseMs > 0 &&
        !this.#speculativeEmitted &&
        this.#silenceMs >= this.#speculativePauseMs &&
        this.#silenceMs < this.#hangoverMs
      ) {
        this.#speculativeEmitted = true;
        events.push({
          kind: "speculative_pause",
          pcm: concatChunks(this.#utteranceChunks),
          pauseMs: Math.round(this.#silenceMs),
          voicedMs: this.#voicedMs,
        });
      }
    }

    if (
      this.#silenceMs >= this.#hangoverMs ||
      this.#utteranceMs >= this.#maxUtteranceMs
    ) {
      events.push(
        this.#finish(this.#silenceMs >= this.#hangoverMs ? "silence" : "limit"),
      );
    }

    return events;
  }

  flush(): VadEvent | undefined {
    if (!this.#active && this.#utteranceChunks.length === 0) {
      this.#preRoll = [];
      this.#voicedMs = 0;
      return undefined;
    }
    return this.#finish("flush");
  }

  #finish(reason: "silence" | "limit" | "flush"): VadEvent {
    const pcm = concatChunks(this.#utteranceChunks);
    const voicedMs = this.#voicedMs;
    if (reason === "limit" && this.#activeMinDb < -18.0) {
      // Adapt floor upward after a limit hit so steady ambient noise cannot
      // immediately re-latch into another 20s voice_request_too_long loop.
      this.#noiseDb = Math.min(
        -18.0,
        Math.max(this.#noiseDb, this.#activeMinDb + 1.0),
      );
    }
    this.#active = false;
    this.#speculativeEmitted = false;
    this.#voicedMs = 0;
    this.#silenceMs = 0;
    this.#utteranceMs = 0;
    this.#activeMinDb = 0;
    this.#activeMaxDb = -120;
    this.#utteranceChunks = [];
    this.#preRoll = [];
    return { kind: "end", pcm, reason, voicedMs };
  }

  #pushPreRoll(chunk: Uint8Array): void {
    this.#preRoll.push(chunk);
    if (this.#preRoll.length > this.#preRollLimit) {
      this.#preRoll.shift();
    }
  }
}
