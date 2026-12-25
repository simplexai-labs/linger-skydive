import { TlsWebSocketClient } from "../transport/tls-ws-client.js";
import type {
  SttAdapter,
  SttTranscribeOptions,
  SttTranscribeResult,
} from "./stt-adapter.js";

export const SONIOX_DEFAULT_REALTIME_URL =
  "wss://stt-rt.soniox.com/transcribe-websocket";
export const SONIOX_DEFAULT_MODEL = "stt-rt-preview-v2";
export const SONIOX_SAMPLE_RATE = 16_000;

const PCM_CHUNK_BYTES = 16_000; // 500 ms @ 16 kHz PCM16 mono
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 12_000;

interface SonioxToken {
  readonly text?: string;
  readonly is_final?: boolean;
}

interface SonioxMessage {
  readonly error_code?: number | string;
  readonly error_message?: string;
  readonly tokens?: readonly SonioxToken[];
  readonly finished?: boolean;
}

export interface SonioxRealtimeSttAdapterOptions {
  readonly id?: string;
  readonly apiKey: string;
  readonly model?: string;
  readonly webSocketUrl?: string;
  readonly proxyUrl?: string;
  readonly languageHints?: readonly string[];
  readonly handshakeTimeoutMs?: number;
  readonly transcribeTimeoutMs?: number;
  readonly allowInsecureLoopbackWsForTesting?: boolean;
}

function stripWavHeader(wav: Uint8Array): Uint8Array {
  if (
    wav.byteLength >= 44 &&
    wav[0] === 0x52 &&
    wav[1] === 0x49 &&
    wav[2] === 0x46 &&
    wav[3] === 0x46 &&
    wav[8] === 0x57 &&
    wav[9] === 0x41 &&
    wav[10] === 0x56 &&
    wav[11] === 0x45
  ) {
    return wav.subarray(44);
  }
  return wav;
}

/**
 * Streams a captured PCM16/WAV utterance to Soniox's real-time WebSocket API
 * (`wss://stt-rt.soniox.com/transcribe-websocket`), matching Linger's
 * `voice-runtime` protocol for low-latency multilingual (zh/en) transcription.
 */
export class SonioxRealtimeSttAdapter implements SttAdapter {
  readonly id: string;
  readonly preferredSampleRate = SONIOX_SAMPLE_RATE;
  readonly isLocalOnly = false;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #webSocketUrl: string;
  readonly #proxyUrl: string | undefined;
  readonly #languageHints: readonly string[];
  readonly #handshakeTimeoutMs: number;
  readonly #transcribeTimeoutMs: number;
  readonly #allowInsecureLoopbackWsForTesting: boolean;

  constructor(options: SonioxRealtimeSttAdapterOptions) {
    const trimmedKey = options.apiKey.trim();
    if (!trimmedKey) {
      throw new Error("SonioxRealtimeSttAdapter requires a non-empty apiKey");
    }
    this.#apiKey = trimmedKey;
    this.#model = options.model?.trim() || SONIOX_DEFAULT_MODEL;
    this.#webSocketUrl =
      options.webSocketUrl?.trim() || SONIOX_DEFAULT_REALTIME_URL;
    this.#proxyUrl = options.proxyUrl;
    this.#languageHints = options.languageHints ?? ["zh", "en"];
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 4_000;
    this.#transcribeTimeoutMs =
      options.transcribeTimeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS;
    this.#allowInsecureLoopbackWsForTesting =
      options.allowInsecureLoopbackWsForTesting === true;
    this.id = options.id ?? `stt:soniox:${this.#model}`;
  }

  async transcribe(
    wav: Uint8Array,
    options: SttTranscribeOptions = {},
  ): Promise<SttTranscribeResult> {
    const startedAt = Date.now();
    const pcm = stripWavHeader(wav);
    if (pcm.byteLength === 0) {
      return { text: "", durationMs: 0 };
    }
    if (options.signal?.aborted) {
      throw new Error("soniox_aborted");
    }

    const client = await TlsWebSocketClient.connect(
      {
        url: this.#webSocketUrl,
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
        },
        ...(this.#proxyUrl ? { proxyUrl: this.#proxyUrl } : {}),
        handshakeTimeoutMs: this.#handshakeTimeoutMs,
        allowInsecureLoopbackWsForTesting:
          this.#allowInsecureLoopbackWsForTesting,
      },
      options.signal,
    );

    return await new Promise<SttTranscribeResult>((resolve, reject) => {
      let settled = false;
      const finalTokens: string[] = [];
      let lastNonFinal = "";

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        void client.close(1000, 100);
        if (err) {
          reject(err);
        } else {
          const text = (finalTokens.join("") + lastNonFinal)
            .replace(/<end>/gi, "")
            .trim();
          resolve({ text, durationMs: Date.now() - startedAt });
        }
      };

      const onAbort = (): void => {
        client.abort();
        finish(new Error("soniox_aborted"));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        client.abort();
        finish(new Error("soniox_transcribe_timeout"));
      }, this.#transcribeTimeoutMs);
      timer.unref?.();

      client.on("text", (raw: string) => {
        let msg: SonioxMessage;
        try {
          msg = JSON.parse(raw) as SonioxMessage;
        } catch {
          return;
        }
        if (msg.error_code !== undefined) {
          finish(new Error(`soniox_error_${String(msg.error_code)}`));
          return;
        }
        if (Array.isArray(msg.tokens)) {
          let nonFinal = "";
          for (const tok of msg.tokens) {
            const piece = typeof tok.text === "string" ? tok.text : "";
            if (!piece || piece === "<end>") continue;
            if (tok.is_final) {
              finalTokens.push(piece);
            } else {
              nonFinal += piece;
            }
          }
          lastNonFinal = nonFinal;
        }
        if (msg.finished === true) {
          finish();
        }
      });

      client.on("error", (err: Error) => {
        finish(err);
      });

      client.on("close", () => {
        if (!settled) {
          finish();
        }
      });

      const hints = options.language
        ? [options.language, ...this.#languageHints]
        : this.#languageHints;
      client.sendJson({
        api_key: this.#apiKey,
        model: this.#model,
        audio_format: "pcm_s16le",
        sample_rate: SONIOX_SAMPLE_RATE,
        num_channels: 1,
        enable_endpoint_detection: true,
        ...(hints.length > 0
          ? { language_hints: Array.from(new Set(hints)) }
          : {}),
      });

      for (let offset = 0; offset < pcm.byteLength; offset += PCM_CHUNK_BYTES) {
        const end = Math.min(offset + PCM_CHUNK_BYTES, pcm.byteLength);
        client.sendBinary(pcm.subarray(offset, end));
      }
      // Empty text frame signals end-of-audio to Soniox real-time API.
      client.sendText("");
    });
  }
}
