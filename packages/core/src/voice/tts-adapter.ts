import type { FetchLike } from "../models/adapters.js";
import {
  loopbackFetch,
  normalizeLoopbackApiV1BaseUrl,
} from "../transport/loopback-http.js";
import {
  Pcm16FrameChunker,
  StreamingPcm16Resampler,
  StreamingWavPcmDecoder,
  int16ToBytesLE,
} from "./resampler.js";

export const SKYDIVE_TTS_SAMPLE_RATE = 24_000;
export const SKYDIVE_TTS_FRAME_BYTES = 1_920; // 40 ms @ 24 kHz mono PCM16

export interface TtsSynthesizeOptions {
  readonly voice?: string;
  readonly speed?: number;
  readonly signal?: AbortSignal;
}

export interface TtsAdapter {
  readonly id: string;
  readonly isLocalOnly?: boolean;
  synthesizeStream(
    text: string,
    options?: TtsSynthesizeOptions,
  ): AsyncIterable<Uint8Array>;
}

export interface OpenAiCompatibleTtsAdapterOptions {
  readonly id?: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly voice?: string;
  readonly defaultSampleRate?: number;
  readonly loopbackOnly?: boolean;
  readonly frameBytes?: number;
  readonly fetchFn?: FetchLike;
}

function parseHeaderSampleRate(headers: Headers, fallback: number): number {
  const raw =
    headers.get("x-audio-sample-rate") ??
    headers.get("x-sample-rate") ??
    headers.get("content-type")?.match(/rate=(\d+)/i)?.[1];
  if (!raw) return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 8000 && num <= 192000 ? num : fallback;
}

function looksLikeWavPrefix(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 4 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 // F
  );
}

export class OpenAiCompatibleTtsAdapter implements TtsAdapter {
  readonly id: string;
  readonly isLocalOnly: boolean;
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #model: string | undefined;
  readonly #defaultVoice: string | undefined;
  readonly #defaultSampleRate: number;
  readonly #frameBytes: number;
  readonly #fetchFn: FetchLike;

  constructor(options: OpenAiCompatibleTtsAdapterOptions) {
    this.isLocalOnly = options.loopbackOnly === true;
    this.#baseUrl = this.isLocalOnly
      ? normalizeLoopbackApiV1BaseUrl(options.baseUrl)
      : options.baseUrl.replace(/\/+$/, "");
    this.#apiKey = options.apiKey ?? "";
    this.#model = options.model;
    this.#defaultVoice = options.voice;
    this.#defaultSampleRate =
      options.defaultSampleRate ?? SKYDIVE_TTS_SAMPLE_RATE;
    this.#frameBytes = options.frameBytes ?? SKYDIVE_TTS_FRAME_BYTES;
    this.#fetchFn =
      options.fetchFn ?? (this.isLocalOnly ? loopbackFetch : fetch);
    this.id = options.id ?? `tts:${options.model ?? "sidecar"}`;
  }

  async *synthesizeStream(
    text: string,
    options: TtsSynthesizeOptions = {},
  ): AsyncIterable<Uint8Array> {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;

    let response = await this.#requestSpeech(trimmed, options, "pcm", true);
    if (
      !response.ok &&
      (response.status === 400 ||
        response.status === 404 ||
        response.status === 422 ||
        response.status === 501)
    ) {
      response = await this.#requestSpeech(trimmed, options, "wav", false);
    }
    if (!response.ok) {
      throw new Error(`tts_http_${response.status}`);
    }
    if (!response.body) {
      throw new Error("tts_empty_body");
    }

    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    const headerRate = parseHeaderSampleRate(
      response.headers,
      this.#defaultSampleRate,
    );

    const frameChunker = new Pcm16FrameChunker(this.#frameBytes);
    let wavDecoder: StreamingWavPcmDecoder | undefined = contentType.includes(
      "wav",
    )
      ? new StreamingWavPcmDecoder()
      : undefined;
    let resampler: StreamingPcm16Resampler | undefined = wavDecoder
      ? undefined
      : new StreamingPcm16Resampler(headerRate, SKYDIVE_TTS_SAMPLE_RATE);

    let sniffBuf: Buffer | undefined = wavDecoder ? undefined : Buffer.alloc(0);
    const reader = response.body.getReader();

    try {
      for (;;) {
        if (options.signal?.aborted) {
          frameChunker.reset();
          resampler?.reset();
          wavDecoder?.reset();
          throw new Error("tts_aborted");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let chunk: Uint8Array = value;
        if (sniffBuf !== undefined) {
          sniffBuf = Buffer.concat([
            sniffBuf,
            Buffer.from(value.buffer, value.byteOffset, value.byteLength),
          ]);
          if (sniffBuf.byteLength < 4) {
            continue;
          }
          if (looksLikeWavPrefix(sniffBuf)) {
            wavDecoder = new StreamingWavPcmDecoder();
            resampler = undefined;
          }
          chunk = sniffBuf;
          sniffBuf = undefined;
        }

        let resampled: Int16Array;
        if (wavDecoder) {
          const decodedMono = wavDecoder.push(chunk);
          if (!wavDecoder.isHeaderParsed || decodedMono.length === 0) {
            continue;
          }
          if (!resampler) {
            resampler = new StreamingPcm16Resampler(
              wavDecoder.sampleRate,
              SKYDIVE_TTS_SAMPLE_RATE,
            );
          }
          resampled = resampler.pushSamples(decodedMono);
        } else {
          resampled = resampler!.pushBytes(chunk);
        }

        const frames = frameChunker.push(int16ToBytesLE(resampled));
        for (const frame of frames) {
          if (options.signal?.aborted) {
            frameChunker.reset();
            resampler?.reset();
            wavDecoder?.reset();
            throw new Error("tts_aborted");
          }
          yield frame;
        }
      }

      if (sniffBuf && sniffBuf.byteLength > 0 && resampler) {
        const resampled = resampler.pushBytes(sniffBuf);
        for (const frame of frameChunker.push(int16ToBytesLE(resampled))) {
          yield frame;
        }
      }

      if (resampler) {
        const flushedSamples = resampler.flush();
        if (flushedSamples.length > 0) {
          for (const frame of frameChunker.push(
            int16ToBytesLE(flushedSamples),
          )) {
            yield frame;
          }
        }
      }
      const tail = frameChunker.flush();
      if (tail && tail.byteLength > 0) {
        yield tail;
      }
    } finally {
      frameChunker.reset();
      resampler?.reset();
      wavDecoder?.reset();
      reader.releaseLock();
    }
  }

  async #requestSpeech(
    text: string,
    options: TtsSynthesizeOptions,
    responseFormat: "pcm" | "wav",
    stream: boolean,
  ): Promise<Response> {
    const body: Record<string, unknown> = {
      input: text,
      response_format: responseFormat,
      stream,
    };
    if (this.#model) {
      body.model = this.#model;
    }
    const voice = options.voice ?? this.#defaultVoice;
    if (voice) {
      body.voice = voice;
    }
    if (options.speed !== undefined) {
      body.speed = options.speed;
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.#apiKey.length > 0) {
      headers.authorization = `Bearer ${this.#apiKey}`;
    }

    return this.#fetchFn(`${this.#baseUrl}/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: options.signal,
    });
  }
}

export class FakeTtsAdapter implements TtsAdapter {
  readonly id: string;
  readonly isLocalOnly?: boolean;
  readonly #chunksFactory: (text: string) => readonly Uint8Array[];

  constructor(
    chunksFactory?: (text: string) => readonly Uint8Array[],
    id = "fake-tts",
    options?: { readonly isLocalOnly?: boolean },
  ) {
    this.id = id;
    this.isLocalOnly = options?.isLocalOnly;
    this.#chunksFactory =
      chunksFactory ?? (() => [new Uint8Array(SKYDIVE_TTS_FRAME_BYTES)]);
  }

  async *synthesizeStream(
    text: string,
    options: TtsSynthesizeOptions = {},
  ): AsyncIterable<Uint8Array> {
    if (text.trim().length === 0) return;
    for (const chunk of this.#chunksFactory(text)) {
      if (options.signal?.aborted) {
        throw new Error("tts_aborted");
      }
      await Promise.resolve();
      if (options.signal?.aborted) {
        throw new Error("tts_aborted");
      }
      yield chunk;
    }
  }
}
