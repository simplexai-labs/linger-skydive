import type { FetchLike } from "../models/adapters.js";
import {
  loopbackFetch,
  normalizeLoopbackApiV1BaseUrl,
} from "../transport/loopback-http.js";

export const DEFAULT_STT_REQUEST_TIMEOUT_MS = 15_000;

const SENSEVOICE_TAG_RE = /<\|[^|]+\|>/g;

/** Strips SenseVoice inline emotion/language/event tags such as `<|BGM|>`, `<|Laughter|>`, `<|HAPPY|>`. */
export function stripSenseVoiceTags(text: string): string {
  return text.replace(SENSEVOICE_TAG_RE, "").trim();
}

export interface SttTranscribeOptions {
  readonly language?: string;
  readonly signal?: AbortSignal;
}

export interface SttTranscribeResult {
  readonly text: string;
  readonly durationMs: number;
}

export interface SttAdapter {
  readonly id: string;
  readonly preferredSampleRate?: number;
  readonly isLocalOnly?: boolean;
  transcribe(
    wav: Uint8Array,
    options?: SttTranscribeOptions,
  ): Promise<SttTranscribeResult>;
}

/**
 * Wraps raw signed 16-bit little-endian mono PCM into a standard 44-byte RIFF/WAV container.
 */
export function encodePcm16ToWav(
  pcm16: Uint8Array,
  sampleRate = 24_000,
  channels = 1,
): Uint8Array {
  const byteLength = pcm16.byteLength & ~1;
  const wav = new Uint8Array(44 + byteLength);
  const view = new DataView(wav.buffer);
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  // "RIFF"
  wav.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + byteLength, true);
  // "WAVE"
  wav.set([0x57, 0x41, 0x56, 0x45], 8);
  // "fmt "
  wav.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  // "data"
  wav.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, byteLength, true);
  wav.set(pcm16.subarray(0, byteLength), 44);
  return wav;
}

export interface OpenAiCompatibleSttAdapterOptions {
  readonly id?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly loopbackOnly?: boolean;
  readonly preferredSampleRate?: number;
  readonly timeoutMs?: number;
  readonly fetchFn?: FetchLike;
}

export class OpenAiCompatibleSttAdapter implements SttAdapter {
  readonly id: string;
  readonly preferredSampleRate: number;
  readonly isLocalOnly: boolean;
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #timeoutMs: number;
  readonly #fetchFn: FetchLike;

  constructor(options: OpenAiCompatibleSttAdapterOptions = {}) {
    this.isLocalOnly = options.loopbackOnly === true;
    if (this.isLocalOnly) {
      if (!options.baseUrl) {
        throw new Error(
          "Local loopback STT adapter requires an explicit baseUrl",
        );
      }
      this.#baseUrl = normalizeLoopbackApiV1BaseUrl(options.baseUrl);
      this.#model = options.model ?? "default";
      this.preferredSampleRate = options.preferredSampleRate ?? 24_000;
      this.#fetchFn = options.fetchFn ?? loopbackFetch;
    } else {
      this.#baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(
        /\/+$/,
        "",
      );
      this.#model = options.model ?? "gpt-4o-mini-transcribe";
      this.preferredSampleRate = options.preferredSampleRate ?? 24_000;
      this.#fetchFn = options.fetchFn ?? fetch;
    }
    this.id = options.id ?? `stt:${this.#model}`;
    this.#apiKey = options.apiKey ?? "";
    const rawTimeout = options.timeoutMs ?? DEFAULT_STT_REQUEST_TIMEOUT_MS;
    this.#timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.round(rawTimeout)
        : DEFAULT_STT_REQUEST_TIMEOUT_MS;
  }

  async transcribe(
    wav: Uint8Array,
    options: SttTranscribeOptions = {},
  ): Promise<SttTranscribeResult> {
    const startedAt = Date.now();
    const form = new FormData();
    const copy = new Uint8Array(wav.byteLength);
    copy.set(wav);
    const blob = new Blob([copy.buffer], { type: "audio/wav" });
    form.append("file", blob, "speech.wav");
    form.append("model", this.#model);
    if (options.language) {
      form.append("language", options.language);
    }
    if (this.isLocalOnly) {
      form.append("response_format", "json");
    }

    const headers: Record<string, string> = {};
    if (this.#apiKey.length > 0) {
      headers.authorization = `Bearer ${this.#apiKey}`;
    }

    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const requestSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const response = await this.#fetchFn(
      `${this.#baseUrl}/audio/transcriptions`,
      {
        method: "POST",
        headers,
        body: form,
        signal: requestSignal,
      },
    );
    if (!response.ok) {
      throw new Error(`stt_http_${response.status}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    let text: string;
    if (contentType.includes("application/json")) {
      const json = (await response.json()) as { readonly text?: unknown };
      text = typeof json.text === "string" ? stripSenseVoiceTags(json.text) : "";
    } else {
      text = stripSenseVoiceTags(await response.text());
    }

    return {
      text,
      durationMs: Date.now() - startedAt,
    };
  }
}

export class FakeSttAdapter implements SttAdapter {
  readonly id: string;
  readonly preferredSampleRate?: number;
  readonly isLocalOnly?: boolean;
  readonly #resolver: (wav: Uint8Array) => string;

  constructor(
    scripted: string | ((wav: Uint8Array) => string) = "open calculator",
    id = "fake-stt",
    options?: {
      readonly preferredSampleRate?: number;
      readonly isLocalOnly?: boolean;
    },
  ) {
    this.id = id;
    this.preferredSampleRate = options?.preferredSampleRate;
    this.isLocalOnly = options?.isLocalOnly;
    this.#resolver = typeof scripted === "function" ? scripted : () => scripted;
  }

  async transcribe(
    wav: Uint8Array,
    options: SttTranscribeOptions = {},
  ): Promise<SttTranscribeResult> {
    if (options.signal?.aborted) {
      throw new Error("stt_aborted");
    }
    return {
      text: this.#resolver(wav).trim(),
      durationMs: 1,
    };
  }
}
