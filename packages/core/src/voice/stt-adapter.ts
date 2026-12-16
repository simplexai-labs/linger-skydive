import type { FetchLike } from "../models/adapters.js";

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
  const byteLength = pcm16.byteLength;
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
  wav.set(pcm16, 44);
  return wav;
}

export interface OpenAiCompatibleSttAdapterOptions {
  readonly id?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly fetchFn?: FetchLike;
}

export class OpenAiCompatibleSttAdapter implements SttAdapter {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #fetchFn: FetchLike;

  constructor(options: OpenAiCompatibleSttAdapterOptions = {}) {
    this.id = options.id ?? `stt:${options.model ?? "gpt-4o-mini-transcribe"}`;
    this.#baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(
      /\/+$/,
      "",
    );
    this.#apiKey = options.apiKey ?? "";
    this.#model = options.model ?? "gpt-4o-mini-transcribe";
    this.#fetchFn = options.fetchFn ?? fetch;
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

    const headers: Record<string, string> = {};
    if (this.#apiKey.length > 0) {
      headers.authorization = `Bearer ${this.#apiKey}`;
    }

    const response = await this.#fetchFn(
      `${this.#baseUrl}/audio/transcriptions`,
      {
        method: "POST",
        headers,
        body: form,
        signal: options.signal,
      },
    );
    if (!response.ok) {
      throw new Error(`STT transcription failed with status ${response.status}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    let text: string;
    if (contentType.includes("application/json")) {
      const json = (await response.json()) as { readonly text?: unknown };
      text = typeof json.text === "string" ? json.text.trim() : "";
    } else {
      text = (await response.text()).trim();
    }

    return {
      text,
      durationMs: Date.now() - startedAt,
    };
  }
}

export class FakeSttAdapter implements SttAdapter {
  readonly id: string;
  readonly #resolver: (wav: Uint8Array) => string;

  constructor(
    scripted: string | ((wav: Uint8Array) => string) = "open calculator",
    id = "fake-stt",
  ) {
    this.id = id;
    this.#resolver =
      typeof scripted === "function" ? scripted : () => scripted;
  }

  async transcribe(
    wav: Uint8Array,
    options: SttTranscribeOptions = {},
  ): Promise<SttTranscribeResult> {
    if (options.signal?.aborted) {
      throw new Error("STT aborted");
    }
    return {
      text: this.#resolver(wav).trim(),
      durationMs: 1,
    };
  }
}
