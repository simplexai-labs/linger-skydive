import type { LiveHostTurnResult as TurnRunResult } from "../live/host/types.js";
import type { SkydiveLogger, SkydiveMode } from "../protocol/types.js";
import { createNoopLogger } from "../protocol/types.js";
import {
  TlsWebSocketClient,
  TlsWebSocketError,
} from "../transport/tls-ws-client.js";
import { Pcm16FrameChunker } from "./resampler.js";
import {
  clampVoiceToolMode,
  VoiceToolAuthorizer,
  VoiceToolExecutionQueue,
} from "./tool-authorizer.js";
import {
  extractEffectiveSpokenInstruction,
  hasExplicitDesktopActionIntent,
  isSpokenStop,
} from "./voice-intent-router.js";
import {
  RealtimeInputTranscript,
  prepareVoiceTurnResponse,
} from "./realtime-provider.js";

export const XAI_DEFAULT_REALTIME_URL = "wss://api.x.ai/v1/realtime";
export const XAI_DEFAULT_MODEL = "grok-voice-3.0";
export const XAI_DEFAULT_VOICE = "Carina";
export const XAI_SAMPLE_RATE = 24_000;

const TURN_END_SILENCE_MS = 400;
const COMMIT_TRAILING_SILENCE_BYTES = XAI_SAMPLE_RATE * 0.7 * 2; // 700 ms @ 24 kHz PCM16
const PENDING_EDIT_RELEASE_SILENCE_SAMPLES = Math.round(XAI_SAMPLE_RATE * 1.2);
const LATEST_WORDS_QUOTE_LIMIT = 160;

const MARKUP_START = "<tool_call>";
const MARKUP_END = "</tool_call>";
const SPOKEN_SEGMENT_HEAD = "<response_segment_";
const SPOKEN_SEGMENT_OPEN_RE = /^<response_segment_\d+_already_spoken\s*>/;
const SPOKEN_SEGMENT_CLOSE_RE = /<\/response_segment_\d+_already_spoken\s*>/;
const SPOKEN_SEGMENT_STRAY_CLOSE_RE =
  /^<\/response_segment_\d+_already_spoken\s*>/;

const CUT_OFF_NOTE =
  "The user cut your last reply off before you called any tool: nothing it said you would do has been done. If they still want it, call the tool now.";

export type XaiRealtimeErrorCode =
  | "xai_missing_api_key"
  | "xai_invalid_endpoint"
  | "xai_connect_timeout"
  | "xai_connect_failed"
  | "xai_session_timeout"
  | "xai_session_rejected"
  | "xai_socket_closed"
  | "xai_invalid_frame"
  | `xai_http_${number}`;

export class XaiRealtimeError extends Error {
  readonly code: XaiRealtimeErrorCode;
  readonly retryable: boolean;

  constructor(code: XaiRealtimeErrorCode, retryable = false) {
    super(code);
    this.name = "XaiRealtimeError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface XaiDelegatedTurnRequest {
  readonly instruction: string;
  readonly mode: SkydiveMode;
  readonly callId: string;
  readonly signal?: AbortSignal;
}

export interface XaiRealtimeVoiceSessionOptions {
  readonly sessionId: string;
  readonly generation: number;
  readonly apiKey: string;
  readonly webSocketUrl?: string;
  readonly model?: string;
  readonly voice?: string;
  readonly proxyUrl?: string;
  readonly instructions?: string;
  readonly handshakeTimeoutMs?: number;
  readonly sessionTimeoutMs?: number;
  readonly allowCustomEndpoint?: boolean;
  readonly allowInsecureLoopbackWsForTesting?: boolean;
  readonly earlyActionDispatch?: boolean;
  readonly logger?: SkydiveLogger;
  readonly getUserMode: () => SkydiveMode;
  readonly getPlayedMs?: () => number | undefined;
  readonly onAudioDelta: (pcm24k: Uint8Array) => void;
  readonly onAudioDone?: () => void;
  readonly isInputSuppressed?: () => boolean;
  readonly onSpeechStarted?: () => void;
  readonly onTranscript?: (text: string, isFinal: boolean) => void;
  readonly onAssistantText?: (text: string) => void;
  readonly onConversation?: (user: string, reply: string) => void;
  readonly onExecuteTurn: (
    request: XaiDelegatedTurnRequest,
  ) => Promise<TurnRunResult>;
  readonly onStopRequested: (reason: "user_stop") => void;
  readonly onError?: (error: XaiRealtimeError) => void;
}

interface ActiveXaiResponse {
  readonly id: string;
  readonly isBackgroundUpdate: boolean;
  readonly toolsAllowed: boolean;
  readonly afterTool: boolean;
  readonly inputId: string | undefined;
  itemId: string | undefined;
  audioStarted: boolean;
  playedBaseMs: number;
  emittedPcmBytes: number;
  canceled: boolean;
  called: boolean;
  needsToolReply?: boolean;
  heldText: string;
  heldAudio: Buffer[];
  markupBuf: string | undefined;
  silenced: boolean;
  repeatBuf: string | undefined;
  assistantText: string;
}

interface ParsedTextToolCall {
  readonly name: string;
  readonly argumentsJson: string;
}

function detectSpokenSegmentPrefix(text: string): number | undefined {
  const whole =
    SPOKEN_SEGMENT_OPEN_RE.exec(text) ??
    SPOKEN_SEGMENT_STRAY_CLOSE_RE.exec(text);
  if (whole) return whole[0].length;
  const head = text.startsWith("</")
    ? `</${SPOKEN_SEGMENT_HEAD.slice(1)}`
    : SPOKEN_SEGMENT_HEAD;
  if (text.length <= head.length) {
    return head.startsWith(text) ? 0 : undefined;
  }
  if (!text.startsWith(head)) return undefined;
  const after = text.slice(head.length);
  const digits = /^\d*/.exec(after)?.[0] ?? "";
  const tail = after.slice(digits.length);
  if (!digits) return tail === "" ? 0 : undefined;
  const word = "_already_spoken";
  return word.startsWith(tail) ||
    (tail.startsWith(word) && /^\s*$/.test(tail.slice(word.length)))
    ? 0
    : undefined;
}

function parseWrittenToolCall(body: string): ParsedTextToolCall | undefined {
  const written = body.trim();
  let name: unknown;
  let args: Record<string, unknown> = {};
  if (written.startsWith("{")) {
    try {
      const parsed = JSON.parse(written) as {
        readonly name?: unknown;
        readonly arguments?: unknown;
      };
      const rawArgs =
        typeof parsed.arguments === "string"
          ? (JSON.parse(parsed.arguments) as unknown)
          : (parsed.arguments ?? {});
      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return undefined;
      }
      name = parsed.name;
      args = rawArgs as Record<string, unknown>;
    } catch {
      return undefined;
    }
  } else {
    name = written.split("<", 1)[0]?.trim();
    for (const match of written.matchAll(
      /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g,
    )) {
      const k = match[1]?.trim();
      const v = match[2];
      if (k && v !== undefined) {
        args[k] = v;
      }
    }
  }
  if (
    name !== "skydive_act" &&
    name !== "skydive_guide" &&
    name !== "skydive_stop"
  ) {
    return undefined;
  }
  return { name, argumentsJson: JSON.stringify(args) };
}

function formatToolOutputWithLanguage(
  outputJson: string,
  latestWords: string,
): string {
  const trimmed = latestWords.trim();
  if (!trimmed) return outputJson;
  const quoted =
    trimmed.length > LATEST_WORDS_QUOTE_LIMIT
      ? `${trimmed.slice(0, LATEST_WORDS_QUOTE_LIMIT)}...`
      : trimmed;
  return `${outputJson}

Reply in the language of the user's latest words ("${quoted}") in one short phrase ONLY if there is an answer, completion summary, or on-screen confirmation pill waiting. Never announce internal errors. Never narrate routine UI clicks, keystrokes, or intermediate steps aloud, and never read coordinates, DSL lines, or JSON fields.`;
}

const SKYDIVE_REALTIME_TOOLS = [
  {
    type: "function",
    name: "skydive_act",
    description:
      "Delegate a desktop or browser GUI inspection or action to the Skydive Vision Planner. Call this whenever the user asks to open, click, type, scroll, search, or check something on screen.",
    parameters: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description:
            "Complete, self-contained description of what to inspect or do on screen.",
        },
        user_requested_action: {
          type: "boolean",
          description:
            "Set true ONLY when the user explicitly asked to perform or inspect an action on screen; set false for greetings, small talk, or purely conversational questions.",
        },
        mode: {
          type: "string",
          enum: ["drive", "background", "dry-run"],
          description:
            "Optional requested mode; never escalates beyond the user's configured mode.",
        },
      },
      required: ["instruction", "user_requested_action"],
    },
  },
  {
    type: "function",
    name: "skydive_guide",
    description:
      "Point out, highlight, circle, or visually explain UI elements on screen without clicking or typing.",
    parameters: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description: "What UI element or workflow to point out visually.",
        },
      },
      required: ["instruction"],
    },
  },
  {
    type: "function",
    name: "skydive_stop",
    description:
      "Immediately stop any active on-screen Skydive action or session when the user asks to stop or cancel.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
] as const;

const DEFAULT_XAI_INSTRUCTIONS =
  "You are Linger Skydive's real-time voice companion. Keep spoken replies brief, natural, and direct. You cannot see the screen directly: whenever the user asks to act on, inspect, or visually point to something on screen, call skydive_act or skydive_guide immediately without announcing or narrating routine steps beforehand, and call skydive_stop when asked to stop. Never narrate routine clicks, typing, scrolling, or movement actions aloud, and never read tool names, coordinates, or JSON.";

const SILENCE_RELEASE_THRESHOLD_DBFS = -45;

function computePcm16Dbfs(pcm16: Uint8Array): number {
  const sampleCount = pcm16.byteLength >> 1;
  if (sampleCount <= 0) return -100;
  const dv = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const s = dv.getInt16(i * 2, true) / 32768;
    sumSq += s * s;
  }
  return 20 * Math.log10(Math.max(Math.sqrt(sumSq / sampleCount), 1e-5));
}

function isAllowedXaiEndpoint(
  url: URL,
  options: XaiRealtimeVoiceSessionOptions,
): boolean {
  if (options.allowCustomEndpoint === true) {
    return url.protocol === "wss:";
  }
  if (
    options.allowInsecureLoopbackWsForTesting === true &&
    (url.protocol === "ws:" || url.protocol === "wss:")
  ) {
    const h = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (h === "127.0.0.1" || h === "::1" || h === "localhost") {
      return true;
    }
  }
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === "wss:" && (host === "api.x.ai" || host.endsWith(".x.ai"))
  );
}

export class XaiRealtimeVoiceSession {
  readonly #options: XaiRealtimeVoiceSessionOptions;
  readonly #logger: SkydiveLogger;
  readonly #authorizer: VoiceToolAuthorizer;
  readonly #toolQueue: VoiceToolExecutionQueue;
  readonly #chunker = new Pcm16FrameChunker(1920);
  #client: TlsWebSocketClient | undefined;
  #pendingClient: TlsWebSocketClient | undefined;
  #connectAbort: AbortController | undefined;
  #connecting: Promise<void> | undefined;
  #closed = false;
  #muted = false;
  #audioCarry = Buffer.alloc(0);
  #response: ActiveXaiResponse | undefined;
  #playingItemId: string | undefined;
  #playingItemBaseMs = 0;
  #playingItemEmittedBytes = 0;
  #lastInputId: string | undefined;
  #conversationInput?: { id: string; text: string };
  readonly #input = new RealtimeInputTranscript();
  readonly #pendingCallsByResponse = new Map<string, Set<string>>();
  readonly #writtenCalls = new Set<string>();
  readonly #respondedCallIds = new Set<string>();
  readonly #inFlightToolAborts = new Set<AbortController>();
  #textCallSeq = 0;
  #pendingFollowUpResponse = false;
  #responseEpoch = 0;
  #earlyDispatchedTurn?: {
    readonly inputId: string;
    readonly epoch: number;
    readonly promise: Promise<
      | { readonly stale: true }
      | { readonly stale: false; readonly value: TurnRunResult }
    >;
  };
  #pendingInputEdit:
    | {
        responseId?: string;
        responseDone: boolean;
        run: () => void;
      }
    | undefined;
  #localSpeechActive = false;
  #silenceAfterEditSamples = 0;

  constructor(options: XaiRealtimeVoiceSessionOptions) {
    this.#options = options;
    this.#logger = options.logger ?? createNoopLogger();
    this.#authorizer = new VoiceToolAuthorizer(
      options.sessionId,
      options.generation,
    );
    this.#toolQueue = new VoiceToolExecutionQueue(
      options.sessionId,
      options.generation,
    );
  }

  get isConnected(): boolean {
    return Boolean(this.#client?.isOpen) && !this.#closed;
  }

  get isConnecting(): boolean {
    return this.#connecting !== undefined && !this.#closed;
  }

  get hasActiveResponse(): boolean {
    return this.#response !== undefined && !this.#response.canceled;
  }

  async connect(): Promise<void> {
    if (this.#closed) {
      throw new XaiRealtimeError("xai_socket_closed", false);
    }
    if (this.#client?.isOpen) return;
    if (this.#connecting) return this.#connecting;

    const task = this.#openAndConfigure();
    this.#connecting = task;
    try {
      await task;
    } finally {
      if (this.#connecting === task) {
        this.#connecting = undefined;
      }
    }
  }

  sendMicPcm16(pcm24k: Uint8Array): void {
    if (this.#closed || this.#muted || !this.#client?.isOpen) return;
    const evenBytes = pcm24k.byteLength & ~1;
    if (evenBytes < 2) return;
    const payload =
      evenBytes === pcm24k.byteLength ? pcm24k : pcm24k.subarray(0, evenBytes);

    const hasVoicedEnergy =
      computePcm16Dbfs(payload) >= SILENCE_RELEASE_THRESHOLD_DBFS;
    this.#input.resumeMic(hasVoicedEnergy);
    this.#localSpeechActive = hasVoicedEnergy;
    if (hasVoicedEnergy) {
      this.#silenceAfterEditSamples = 0;
    } else if (this.#pendingInputEdit?.responseDone) {
      this.#silenceAfterEditSamples += payload.byteLength >> 1;
    }

    this.#client.sendBinary(payload);

    if (
      !hasVoicedEnergy &&
      this.#pendingInputEdit?.responseDone &&
      this.#silenceAfterEditSamples >= PENDING_EDIT_RELEASE_SILENCE_SAMPLES
    ) {
      this.#releasePendingInputEdit();
    }
  }

  /**
   * Handles explicit end of a push-to-talk or microphone recording window.
   * - `commit === true`: appends 700 ms silence so server VAD closes the turn.
   * - `commit === false` (`Escape` / abort, `P1-09`, `A15`): clears provider input
   *   buffer, cancels active response/tools, and revokes tool authorization so
   *   cancelled speech never produces a reply or tool call.
   */
  handleAudioEnd(commit: boolean): void {
    if (this.#closed) return;
    this.#localSpeechActive = false;
    if (commit) {
      if (this.#client?.isOpen) {
        this.#client.sendBinary(new Uint8Array(COMMIT_TRAILING_SILENCE_BYTES));
      }
      return;
    }
    // Tombstone active & in-flight pre-clear server VAD/transcription events
    // until new microphone audio is explicitly sent (`R2-P0-02`).
    this.#input.clear();
    this.#authorizer.cancelActiveInput(this.#lastInputId);
    this.#lastInputId = undefined;
    this.#toolQueue.cancelAllPending();
    if (this.#response) {
      this.#toolQueue.cancelResponse(this.#response.id);
    }
    this.bargeIn({ localSpeech: false });
    if (this.#client?.isOpen) {
      this.#client.sendJson({ type: "input_audio_buffer.clear" });
    }
  }

  invalidatePendingInput(reason?: "continue" | "user_takeover"): void {
    if (this.#closed) return;
    this.handleAudioEnd(false);
    this.#response = undefined;
    this.#playingItemId = undefined;
    this.#playingItemBaseMs = 0;
    this.#playingItemEmittedBytes = 0;
    if (reason !== "continue" && reason !== "user_takeover")
      this.#abortInFlightTools("voice_input_superseded");
  }

  setMuted(muted: boolean): void {
    if (this.#closed || this.#muted === muted) return;
    this.#muted = muted;
    if (muted) {
      this.#input.clear();
      this.#authorizer.cancelActiveInput(this.#lastInputId);
      this.#conversationInput = undefined;
      this.#toolQueue.cancelAllPending();
    }
    if (!this.#client?.isOpen) return;
    if (muted) {
      this.#localSpeechActive = false;
      this.#client.sendBinary(new Uint8Array(COMMIT_TRAILING_SILENCE_BYTES));
      if (this.#pendingInputEdit?.responseDone) {
        this.#releasePendingInputEdit();
      }
    } else {
      this.#client.sendJson({ type: "input_audio_buffer.clear" });
    }
  }

  bargeIn(options: { playedMs?: number; localSpeech?: boolean } = {}): void {
    if (this.#closed) return;
    this.#chunker.reset();
    this.#audioCarry = Buffer.alloc(0);

    // Revoke the old grant while preserving the incoming user item.
    this.#authorizer.revokeAll();
    // Always cancel ALL queued/pending tools across `response.done` boundaries (`R2-P0-04`).
    this.#responseEpoch += 1;
    this.#earlyDispatchedTurn = undefined;
    this.#conversationInput = undefined;
    this.#pendingFollowUpResponse = false;
    this.#toolQueue.cancelAllPending();
    this.#pendingCallsByResponse.clear();

    const active =
      this.#response && !this.#response.canceled ? this.#response : undefined;
    if (active) {
      active.canceled = true;
      this.#toolQueue.cancelResponse(active.id);
      this.#client?.sendJson({ type: "response.cancel" });
    }

    const itemId = this.#playingItemId;
    const rawPlayedMs = options.playedMs ?? this.#options.getPlayedMs?.();
    const maxItemDurationMs = Math.round(
      (this.#playingItemEmittedBytes / (XAI_SAMPLE_RATE * 2)) * 1000,
    );
    const playedMs =
      rawPlayedMs !== undefined && Number.isFinite(rawPlayedMs)
        ? maxItemDurationMs > 0
          ? Math.min(
              maxItemDurationMs,
              Math.max(0, rawPlayedMs - this.#playingItemBaseMs),
            )
          : Math.max(0, rawPlayedMs - this.#playingItemBaseMs)
        : undefined;
    const edit = (): void => {
      if (!this.#client?.isOpen) return;
      if (
        active &&
        active.toolsAllowed &&
        active.audioStarted &&
        !active.afterTool &&
        !active.called
      ) {
        this.#client.sendJson({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `[system] ${CUT_OFF_NOTE}` }],
          },
        });
      }
      if (itemId && playedMs !== undefined && Number.isFinite(playedMs)) {
        this.#client.sendJson({
          type: "conversation.item.truncate",
          item_id: itemId,
          content_index: 0,
          audio_end_ms: Math.max(0, Math.round(playedMs)),
        });
      }
    };

    if (!options.localSpeech) {
      this.#pendingInputEdit = undefined;
      edit();
      return;
    }

    this.#releasePendingInputEdit();
    this.#silenceAfterEditSamples = 0;
    this.#pendingInputEdit = {
      responseId: active?.id,
      responseDone: active === undefined,
      run: edit,
    };
  }

  /**
   * Appends background screen/application context as a silent `system` item
   * without triggering speech or granting tool authorization (`A03`).
   */
  note(text: string): void {
    const trimmed = text.trim();
    if (this.#closed || !trimmed || !this.#client?.isOpen) return;
    this.#client.sendJson({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "system",
        content: [{ type: "input_text", text: trimmed }],
      },
    });
  }

  #resetSocketState(reason: string): void {
    this.#input.resetSocket();
    this.#lastInputId = undefined;
    this.#responseEpoch += 1;
    this.#earlyDispatchedTurn = undefined;
    this.#response = undefined;
    this.#conversationInput = undefined;
    this.#pendingFollowUpResponse = false;
    this.#pendingInputEdit = undefined;
    this.#playingItemId = undefined;
    this.#playingItemBaseMs = 0;
    this.#playingItemEmittedBytes = 0;
    this.#audioCarry = Buffer.alloc(0);
    this.#pendingCallsByResponse.clear();
    this.#chunker.reset();
    if (this.#closed) {
      this.#authorizer.rotateSession("", -1);
      this.#toolQueue.rotateSession("", -1);
    } else {
      this.#authorizer.revokeAll();
      this.#toolQueue.cancelAllPending();
    }
    this.#abortInFlightTools(reason);
  }

  #abortInFlightTools(reason: string): void {
    for (const ac of this.#inFlightToolAborts) ac.abort(new Error(reason));
    this.#inFlightToolAborts.clear();
  }

  abort(): void {
    this.#closed = true;
    this.#resetSocketState("voice_session_aborted");
    this.#connectAbort?.abort();
    this.#pendingClient?.abort();
    this.#pendingClient = undefined;
    this.#client?.abort();
    this.#client = undefined;
  }

  async close(timeoutMs = 200): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#resetSocketState("voice_session_closed");
    this.#connectAbort?.abort();
    const pendingClient = this.#pendingClient;
    this.#pendingClient = undefined;
    const client = this.#client;
    this.#client = undefined;
    if (pendingClient && pendingClient !== client) {
      await pendingClient.close(1000, timeoutMs);
    }
    if (client) {
      await client.close(1000, timeoutMs);
    }
  }

  async #openAndConfigure(): Promise<void> {
    const apiKey = this.#options.apiKey.trim();
    if (!apiKey) {
      throw new XaiRealtimeError("xai_missing_api_key", false);
    }
    const base = this.#options.webSocketUrl ?? XAI_DEFAULT_REALTIME_URL;
    let url: URL;
    try {
      url = new URL(base);
    } catch {
      throw new XaiRealtimeError("xai_invalid_endpoint", false);
    }
    if (!isAllowedXaiEndpoint(url, this.#options)) {
      throw new XaiRealtimeError("xai_invalid_endpoint", false);
    }
    url.searchParams.set("model", this.#options.model ?? XAI_DEFAULT_MODEL);

    const connectAbort = new AbortController();
    this.#connectAbort = connectAbort;

    let client: TlsWebSocketClient;
    try {
      client = await TlsWebSocketClient.connect(
        {
          url: url.toString(),
          headers: { Authorization: `Bearer ${apiKey}` },
          proxyUrl: this.#options.proxyUrl,
          handshakeTimeoutMs: this.#options.handshakeTimeoutMs ?? 5_000,
          allowInsecureLoopbackWsForTesting:
            this.#options.allowInsecureLoopbackWsForTesting,
        },
        connectAbort.signal,
      );
    } catch (err) {
      if (err instanceof TlsWebSocketError) {
        if (err.code === "ws_connect_timeout") {
          throw new XaiRealtimeError("xai_connect_timeout", true);
        }
        if (err.code.startsWith("ws_http_")) {
          const status = Number(err.code.slice("ws_http_".length));
          throw new XaiRealtimeError(`xai_http_${status}`, err.retryable);
        }
      }
      throw new XaiRealtimeError("xai_connect_failed", true);
    }

    if (this.#closed) {
      client.abort();
      throw new XaiRealtimeError("xai_socket_closed", false);
    }

    this.#pendingClient = client;
    try {
      await this.#awaitSessionUpdated(client, connectAbort.signal);
    } catch (err) {
      if (this.#pendingClient === client) {
        this.#pendingClient = undefined;
      }
      client.abort();
      throw err;
    }

    if (this.#closed) {
      if (this.#pendingClient === client) {
        this.#pendingClient = undefined;
      }
      client.abort();
      throw new XaiRealtimeError("xai_socket_closed", false);
    }

    this.#pendingClient = undefined;
    this.#client = client;
    client.on("text", (raw: string) => {
      if (this.#client !== client) return;
      this.#handleServerText(raw);
    });
    client.on("error", () => {
      if (!this.#closed && this.#client === client) {
        this.#emitError(new XaiRealtimeError("xai_socket_closed", true));
      }
    });
    client.on("close", () => {
      if (!this.#closed && this.#client === client) {
        this.#client = undefined;
        this.#resetSocketState("voice_socket_closed");
        this.#emitError(new XaiRealtimeError("xai_socket_closed", true));
      }
    });
  }

  async #awaitSessionUpdated(
    client: TlsWebSocketClient,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const timeoutMs = this.#options.sessionTimeoutMs ?? 6_000;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        finish(new XaiRealtimeError("xai_socket_closed", false));
      };
      const finish = (err?: XaiRealtimeError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener("abort", onAbort);
        client.off("text", onText);
        client.off("close", onClose);
        client.off("error", onError);
        if (err) reject(err);
        else resolve();
      };

      if (abortSignal?.aborted) {
        onAbort();
        return;
      }
      abortSignal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        finish(new XaiRealtimeError("xai_session_timeout", true));
      }, timeoutMs);
      timer.unref?.();

      const onText = (raw: string): void => {
        try {
          const parsed = JSON.parse(raw) as { readonly type?: unknown };
          if (parsed.type === "session.updated") {
            finish();
          } else if (parsed.type === "error") {
            finish(new XaiRealtimeError("xai_session_rejected", false));
          } else if (parsed.type === "ping") {
            client.sendJson({ type: "pong" });
          }
        } catch {
          finish(new XaiRealtimeError("xai_invalid_frame", false));
        }
      };
      const onClose = (): void => {
        finish(new XaiRealtimeError("xai_socket_closed", true));
      };
      const onError = (): void => {
        finish(new XaiRealtimeError("xai_connect_failed", true));
      };

      client.on("text", onText);
      client.once("close", onClose);
      client.once("error", onError);

      const customInstructions = this.#options.instructions?.trim();
      const instructions = customInstructions
        ? `${DEFAULT_XAI_INSTRUCTIONS}\n\n${customInstructions}`
        : DEFAULT_XAI_INSTRUCTIONS;

      client.sendJson({
        type: "session.update",
        session: {
          instructions,
          voice: this.#options.voice ?? XAI_DEFAULT_VOICE,
          reasoning: { effort: "none" },
          turn_detection: {
            type: "server_vad",
            silence_duration_ms: TURN_END_SILENCE_MS,
          },
          tools: SKYDIVE_REALTIME_TOOLS,
          audio: {
            input: {
              format: { type: "audio/pcm", rate: XAI_SAMPLE_RATE },
              transport: "binary",
              transcription: { model: "grok-transcribe" },
            },
            output: {
              format: { type: "audio/pcm", rate: XAI_SAMPLE_RATE },
            },
          },
        },
      });
    });
  }

  #releasePendingInputEdit(): void {
    const pending = this.#pendingInputEdit;
    this.#pendingInputEdit = undefined;
    this.#silenceAfterEditSamples = 0;
    pending?.run();
  }

  #handleServerText(raw: string): void {
    if (this.#closed) return;
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.#emitError(new XaiRealtimeError("xai_invalid_frame", false));
        return;
      }
      event = parsed as Record<string, unknown>;
    } catch {
      this.#emitError(new XaiRealtimeError("xai_invalid_frame", false));
      return;
    }

    const str = (key: string): string => {
      const val = event[key];
      return typeof val === "string" ? val : "";
    };

    switch (event.type) {
      case "ping":
        this.#client?.sendJson({ type: "pong" });
        return;

      case "input_audio_buffer.speech_started":
      case "input_audio_buffer.committed":
      case "conversation.item.input_audio_transcription.updated":
      case "conversation.item.input_audio_transcription.failed":
      case "conversation.item.input_audio_transcription.completed": {
        const input = this.#input.accept(
          event,
          this.#muted || this.#options.isInputSuppressed?.() === true,
        );
        if (!input) return;
        if (input.kind === "suppressed") {
          this.#authorizer.revokeAll();
          return;
        }
        if (input.kind === "start" || input.kind === "commit") {
          if (input.kind === "commit" && !input.startsInput) return;
          this.#conversationInput = undefined;
          this.#toolQueue.cancelAllPending();
          this.#authorizer.onSpeechStarted(input.id);
          this.#lastInputId = input.id;
          if (input.kind === "start") {
            this.#releasePendingInputEdit();
            this.#options.onSpeechStarted?.();
          }
          return;
        }
        if (input.kind === "partial") {
          this.#options.onTranscript?.(input.text, false);
          return;
        }
        const granted = this.#authorizer.grantFromFinalHumanTranscript({
          sessionId: this.#options.sessionId,
          generation: this.#options.generation,
          inputItemId: input.id,
          transcript: input.text,
        });
        if (!granted) return;
        if (this.#lastInputId !== input.id) {
          this.#toolQueue.cancelAllPending();
          this.#conversationInput = undefined;
        }
        if (
          this.#response &&
          !this.#response.canceled &&
          this.#response.toolsAllowed &&
          this.#response.inputId === input.id
        ) {
          this.#authorizer.bindActiveGrantToResponse(
            this.#response.id,
            input.id,
          );
        }
        if (this.#options.onConversation && input.id === this.#lastInputId)
          this.#conversationInput = { id: input.id, text: input.text };
        this.#lastInputId = input.id;
        this.#options.onTranscript?.(input.text, true);

        if (isSpokenStop(input.text, true)) {
          this.#authorizer.revokeAll();
          this.bargeIn({ localSpeech: false });
          this.#options.onStopRequested("user_stop");
          return;
        }

        if (
          this.#options.earlyActionDispatch !== false &&
          hasExplicitDesktopActionIntent(input.text)
        ) {
          const approvedUserMode = this.#options.getUserMode();
          const effectiveMode = clampVoiceToolMode(
            approvedUserMode,
            "skydive_act",
          );
          if (effectiveMode) {
            if (
              this.#response &&
              !this.#response.canceled &&
              this.#response.inputId === input.id &&
              !this.#response.afterTool
            ) {
              this.#response.silenced = true;
              this.#response.heldAudio.length = 0;
            }
            const earlyCallId = `early-${input.id}`;
            const earlyInstruction = extractEffectiveSpokenInstruction(
              input.text,
            );
            const dispatchedEpoch = this.#responseEpoch;
            const ticket = {
              sessionId: this.#options.sessionId,
              generation: this.#options.generation,
              responseId:
                this.#response?.inputId === input.id
                  ? this.#response.id
                  : `early-resp-${input.id}`,
              callId: earlyCallId,
            };
            const promise = this.#toolQueue.enqueue(ticket, async () => {
              if (this.#options.getUserMode() !== approvedUserMode) {
                return {
                  turnId: `denied-${earlyCallId}`,
                  ok: false,
                  records: [],
                  parseErrors: [],
                  error: "mode_changed",
                };
              }
              const toolAbort = new AbortController();
              this.#inFlightToolAborts.add(toolAbort);
              try {
                return await this.#options.onExecuteTurn({
                  instruction: earlyInstruction,
                  mode: effectiveMode,
                  callId: earlyCallId,
                  signal: toolAbort.signal,
                });
              } finally {
                this.#inFlightToolAborts.delete(toolAbort);
              }
            });
            this.#earlyDispatchedTurn = {
              inputId: input.id,
              epoch: dispatchedEpoch,
              promise,
            };
          }
        }
        return;
      }

      case "response.created": {
        const resp = event.response as Record<string, unknown> | undefined;
        const respId = this.#input.claimResponseId(resp?.id);
        if (!respId) return;
        this.#releasePendingInputEdit();
        const metadata = resp?.metadata as Record<string, unknown> | undefined;
        const isUpdate = typeof metadata?.update_id === "string";
        const toolsAllowed = metadata?.tools !== "none" && !isUpdate;
        const boundInputId = isUpdate ? undefined : this.#lastInputId;
        const afterTool = metadata?.tool_result === "true";
        const hasEarlyTurnForInput =
          !afterTool &&
          boundInputId !== undefined &&
          this.#earlyDispatchedTurn?.inputId === boundInputId &&
          this.#earlyDispatchedTurn.epoch === this.#responseEpoch;
        if (toolsAllowed && boundInputId) {
          this.#authorizer.bindActiveGrantToResponse(respId, boundInputId);
        }
        this.#audioCarry = Buffer.alloc(0);
        this.#chunker.reset();
        this.#response = {
          id: respId,
          isBackgroundUpdate: isUpdate,
          toolsAllowed,
          afterTool,
          inputId: boundInputId,
          itemId: undefined,
          audioStarted: false,
          playedBaseMs: 0,
          emittedPcmBytes: 0,
          canceled: false,
          called: false,
          heldText: "",
          heldAudio: [],
          markupBuf: undefined,
          silenced: hasEarlyTurnForInput,
          repeatBuf: undefined,
          assistantText: "",
        };
        return;
      }

      case "response.output_item.added": {
        const resp = this.#activeOutputResponse(str("response_id"));
        const item = event.item as Record<string, unknown> | undefined;
        if (resp && item?.type === "message" && typeof item.id === "string") {
          resp.itemId = item.id;
        }
        return;
      }

      case "response.output_audio.delta": {
        const resp = this.#activeOutputResponse(str("response_id"));
        if (!resp || resp.silenced || resp.repeatBuf !== undefined) return;
        const deltaB64 = str("delta");
        if (!deltaB64) return;
        const merged = Buffer.concat([
          this.#audioCarry,
          Buffer.from(deltaB64, "base64"),
        ]);
        const evenLen = merged.byteLength & ~1;
        this.#audioCarry = Buffer.from(merged.subarray(evenLen));
        if (evenLen === 0) return;
        const pcmBytes = Buffer.from(merged.subarray(0, evenLen));
        if (resp.heldText.length > 0) {
          resp.heldAudio.push(pcmBytes);
        } else {
          this.#emitPcmAudio(resp, pcmBytes);
        }
        return;
      }

      case "response.output_audio.done": {
        const resp = this.#activeOutputResponse(str("response_id"));
        if (resp?.audioStarted) {
          const tail = this.#chunker.flush();
          if (tail && tail.byteLength > 0) {
            resp.emittedPcmBytes += tail.byteLength;
            this.#playingItemEmittedBytes = resp.emittedPcmBytes;
            this.#options.onAudioDelta(tail);
          }
          this.#options.onAudioDone?.();
        }
        return;
      }

      case "response.output_audio_transcript.delta":
      case "response.output_text.delta":
      case "response.text.delta": {
        // Text may contain a written tool call, so it needs the same owner.
        const responseId = str("response_id");
        if (!responseId) return;
        const resp = this.#activeOutputResponse(responseId);
        const delta = str("delta");
        if (!resp || !delta) return;
        this.#screenTextDelta(resp, delta);
        return;
      }

      case "response.function_call_arguments.done": {
        const responseId = str("response_id");
        if (!responseId) return;
        const resp = this.#activeOutputResponse(responseId);
        if (!resp) return;
        const callId = str("call_id").trim();
        const name = str("name");
        const argsJson = str("arguments") || "{}";
        if (!callId || !name || this.#respondedCallIds.has(callId)) return;
        this.#dispatchToolCall(resp, callId, name, argsJson, false);
        return;
      }

      case "response.done": {
        const doneRespObj = event.response as
          | Record<string, unknown>
          | undefined;
        const doneRespId =
          typeof doneRespObj?.id === "string"
            ? doneRespObj.id
            : str("response_id");
        const resp = this.#response;
        if (!resp || !doneRespId || doneRespId !== resp.id) return;
        if (this.#pendingInputEdit?.responseId === resp.id) {
          if (this.#localSpeechActive) {
            this.#pendingInputEdit.responseDone = true;
          } else {
            this.#releasePendingInputEdit();
          }
        }
        const status = (event.response as Record<string, unknown> | undefined)
          ?.status;
        const canceled =
          resp.canceled ||
          (!resp.isBackgroundUpdate && resp.inputId !== this.#lastInputId) ||
          (status !== undefined && status !== "completed");
        // Only pair the final, authenticated utterance with its own completed
        // free-form reply. Delegated actions already own a planner history row.
        const input = this.#conversationInput;
        if (input && input.id === resp.inputId)
          this.#conversationInput = undefined;
        if (!canceled) {
          if (resp.markupBuf !== undefined) {
            const parsed = parseWrittenToolCall(resp.markupBuf);
            resp.markupBuf = undefined;
            if (parsed) {
              this.#textCallSeq += 1;
              const syntheticId = `written-${this.#textCallSeq}`;
              this.#writtenCalls.add(syntheticId);
              this.#dispatchToolCall(
                resp,
                syntheticId,
                parsed.name,
                parsed.argumentsJson,
                true,
              );
            }
          } else {
            this.#flushHeldAudio(resp);
            const tail = this.#chunker.flush();
            if (tail && tail.byteLength > 0) {
              this.#options.onAudioDelta(tail);
            }
          }
          const hasPendingTools =
            (this.#pendingCallsByResponse.get(resp.id)?.size ?? 0) > 0;
          if (
            resp.toolsAllowed &&
            resp.inputId &&
            resp.inputId === this.#lastInputId
          )
            this.#authorizer.onReplyCompleted(hasPendingTools);
          if (
            input &&
            input.id === resp.inputId &&
            (status === undefined || status === "completed") &&
            !resp.called &&
            !resp.afterTool &&
            !resp.isBackgroundUpdate &&
            !resp.silenced &&
            !hasPendingTools &&
            resp.assistantText.trim()
          ) {
            this.#options.onConversation?.(
              input.text,
              resp.assistantText.trim(),
            );
          }
        }
        if (this.#response !== resp) return;
        this.#response = undefined;
        if (this.#pendingFollowUpResponse) {
          this.#pendingFollowUpResponse = false;
          if (!canceled && !this.#closed && this.#client?.isOpen) {
            this.#requestFollowUpResponse();
          }
        }
        return;
      }

      default:
        return;
    }
  }

  #activeOutputResponse(
    eventResponseId: string,
  ): ActiveXaiResponse | undefined {
    const resp =
      this.#response && !this.#response.canceled ? this.#response : undefined;
    if (!resp) return undefined;
    if (eventResponseId !== resp.id) return undefined;
    if (!resp.isBackgroundUpdate && resp.inputId !== this.#lastInputId)
      return undefined;
    return resp;
  }

  #emitPcmAudio(resp: ActiveXaiResponse, pcmBytes: Uint8Array): void {
    if (pcmBytes.byteLength === 0 || resp.canceled) return;
    if (!resp.audioStarted) {
      resp.audioStarted = true;
      resp.playedBaseMs = this.#options.getPlayedMs?.() ?? 0;
      this.#playingItemBaseMs = resp.playedBaseMs;
      this.#playingItemEmittedBytes = 0;
    }
    if (resp.itemId) {
      this.#playingItemId = resp.itemId;
    }
    for (const frame of this.#chunker.push(pcmBytes)) {
      if (this.#activeOutputResponse(resp.id) !== resp) return;
      resp.emittedPcmBytes += frame.byteLength;
      this.#playingItemEmittedBytes = resp.emittedPcmBytes;
      this.#options.onAudioDelta(frame);
    }
  }

  #flushHeldAudio(resp: ActiveXaiResponse): void {
    resp.heldText = "";
    for (const buf of resp.heldAudio.splice(0)) {
      this.#emitPcmAudio(resp, buf);
    }
  }

  #screenTextDelta(resp: ActiveXaiResponse, delta: string): void {
    if (resp.silenced) return;
    if (resp.repeatBuf !== undefined) {
      const combined = resp.repeatBuf + delta;
      const closeMatch = SPOKEN_SEGMENT_CLOSE_RE.exec(combined);
      if (!closeMatch) {
        resp.repeatBuf = combined;
        return;
      }
      resp.repeatBuf = undefined;
      const rest = combined.slice(closeMatch.index + closeMatch[0].length);
      if (rest) this.#screenTextDelta(resp, rest);
      return;
    }
    if (resp.markupBuf !== undefined) {
      const combined = resp.markupBuf + delta;
      const endIdx = combined.indexOf(MARKUP_END);
      if (endIdx < 0) {
        resp.markupBuf = combined;
        return;
      }
      resp.markupBuf = undefined;
      resp.silenced = true;
      const parsed = parseWrittenToolCall(combined.slice(0, endIdx));
      if (parsed) {
        this.#textCallSeq += 1;
        const syntheticId = `written-${this.#textCallSeq}`;
        this.#writtenCalls.add(syntheticId);
        this.#dispatchToolCall(
          resp,
          syntheticId,
          parsed.name,
          parsed.argumentsJson,
          true,
        );
      }
      return;
    }

    const text = resp.heldText + delta;
    const ltIdx = text.indexOf("<");
    if (ltIdx < 0) {
      this.#flushHeldAudio(resp);
      if (text.length > 0) {
        resp.assistantText += text;
        const clean = resp.assistantText.trim();
        if (clean.length > 0) {
          this.#options.onAssistantText?.(clean);
        }
      }
      return;
    }
    if (ltIdx > 0) {
      const prefix = text.slice(0, ltIdx);
      resp.assistantText += prefix;
      const clean = resp.assistantText.trim();
      if (clean.length > 0) {
        this.#options.onAssistantText?.(clean);
      }
    }
    const tail = text.slice(ltIdx);
    const spokenMarkerLen = detectSpokenSegmentPrefix(tail);
    if (spokenMarkerLen !== undefined) {
      if (spokenMarkerLen === 0) {
        resp.heldText = tail;
        return;
      }
      this.#flushHeldAudio(resp);
      const afterOpen = tail.slice(spokenMarkerLen);
      if (tail.startsWith("</")) {
        if (afterOpen) this.#screenTextDelta(resp, afterOpen);
      } else {
        resp.repeatBuf = "";
        if (afterOpen) this.#screenTextDelta(resp, afterOpen);
      }
      return;
    }

    if (tail.length < MARKUP_START.length && MARKUP_START.startsWith(tail)) {
      resp.heldText = tail;
      return;
    }
    if (tail.startsWith(MARKUP_START)) {
      resp.heldText = "";
      resp.heldAudio.length = 0;
      resp.markupBuf = "";
      this.#screenTextDelta(resp, tail.slice(MARKUP_START.length));
      return;
    }

    this.#flushHeldAudio(resp);
    const nextLt = tail.indexOf("<", 1);
    if (nextLt >= 0) {
      this.#screenTextDelta(resp, tail.slice(nextLt));
    }
  }

  #dispatchToolCall(
    resp: ActiveXaiResponse,
    callId: string,
    toolName: string,
    argsJson: string,
    wasWrittenMarkup: boolean,
  ): void {
    let parsedArgs: Record<string, unknown> = {};
    try {
      const raw = JSON.parse(argsJson) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsedArgs = raw as Record<string, unknown>;
      }
    } catch {
      parsedArgs = {};
    }

    const requestedMode =
      parsedArgs.mode === "drive" ||
      parsedArgs.mode === "background" ||
      parsedArgs.mode === "dry-run"
        ? parsedArgs.mode
        : undefined;

    const rawFlag = parsedArgs.user_requested_action;
    const activeTranscript = this.#authorizer.activeGrantTranscript ?? "";
    const userRequestedAction =
      rawFlag === true ||
      rawFlag === "true" ||
      hasExplicitDesktopActionIntent(activeTranscript);

    // Native and written calls must belong to the response's original input.
    if (this.#response !== resp || resp.canceled) return;
    if (resp.toolsAllowed && resp.inputId !== this.#lastInputId) return;
    if (
      !resp.toolsAllowed ||
      !resp.inputId ||
      !this.#authorizer.bindActiveGrantToResponse(resp.id, resp.inputId)
    ) {
      this.#sendSingleToolOutput(
        resp.id,
        callId,
        JSON.stringify({
          ok: false,
          status: "denied",
          code: resp.toolsAllowed
            ? "missing_final_human_transcript"
            : "background_update_unauthorized",
        }),
        "",
        wasWrittenMarkup,
        toolName,
      );
      return;
    }
    const approvedUserMode = this.#options.getUserMode();
    const decision = this.#authorizer.authorize({
      sessionId: this.#options.sessionId,
      generation: this.#options.generation,
      responseId: resp.id,
      callId,
      toolName,
      userMode: approvedUserMode,
      requestedMode,
      userRequestedAction,
      isBackgroundUpdate: resp.isBackgroundUpdate || !resp.toolsAllowed,
      inputItemId: resp.inputId,
    });

    if (!decision.authorized) {
      this.#logger.warn("skydive.voice.tool_denied", {
        tool: toolName,
        reason: decision.reason,
      });
      if (
        decision.reason !== "duplicate_call_id" &&
        decision.reason !== "session_mismatch"
      ) {
        this.#sendSingleToolOutput(
          resp.id,
          callId,
          JSON.stringify({
            ok: false,
            status: "denied",
            code: decision.reason,
          }),
          "",
          wasWrittenMarkup,
          toolName,
        );
      }
      return;
    }

    resp.called = true;
    if (decision.toolName === "skydive_stop") {
      this.#authorizer.revokeAll();
      this.#options.onStopRequested("user_stop");
      this.#sendSingleToolOutput(
        resp.id,
        callId,
        JSON.stringify({ ok: true, status: "stopped" }),
        decision.latestWords,
        wasWrittenMarkup,
        toolName,
      );
      return;
    }

    const instruction =
      typeof parsedArgs.instruction === "string"
        ? parsedArgs.instruction.trim()
        : "";
    if (!instruction) {
      this.#writeToolResultItem(
        callId,
        JSON.stringify({
          ok: false,
          status: "failed",
          code: "empty_instruction",
        }),
        "",
        wasWrittenMarkup,
        toolName,
      );
      return;
    }

    let pendingSet = this.#pendingCallsByResponse.get(resp.id);
    if (!pendingSet) {
      pendingSet = new Set<string>();
      this.#pendingCallsByResponse.set(resp.id, pendingSet);
    }
    pendingSet.add(callId);

    const ticket = {
      sessionId: this.#options.sessionId,
      generation: this.#options.generation,
      responseId: resp.id,
      callId,
    };

    const effectiveMode = decision.effectiveMode;
    const dispatchedEpoch = this.#responseEpoch;
    const matchingEarly =
      decision.toolName === "skydive_act" &&
      resp.inputId !== undefined &&
      this.#earlyDispatchedTurn?.inputId === resp.inputId &&
      this.#earlyDispatchedTurn.epoch === dispatchedEpoch
        ? this.#earlyDispatchedTurn
        : undefined;
    if (matchingEarly) {
      this.#earlyDispatchedTurn = undefined;
    }
    const executionPromise = matchingEarly
      ? matchingEarly.promise
      : this.#toolQueue.enqueue(ticket, async () => {
          // Never reinterpret a queued dry run as an action in a newer mode.
          if (
            !effectiveMode ||
            this.#options.getUserMode() !== approvedUserMode
          ) {
            return {
              turnId: `denied-${callId}`,
              ok: false,
              records: [],
              parseErrors: [],
              error: "mode_changed",
            };
          }
          const toolAbort = new AbortController();
          this.#inFlightToolAborts.add(toolAbort);
          try {
            return await this.#options.onExecuteTurn({
              instruction,
              mode: effectiveMode,
              callId,
              signal: toolAbort.signal,
            });
          } finally {
            this.#inFlightToolAborts.delete(toolAbort);
          }
        });

    void executionPromise
      .then((outcome) => {
        const set = this.#pendingCallsByResponse.get(resp.id);
        set?.delete(callId);
        if (set && set.size === 0) {
          this.#pendingCallsByResponse.delete(resp.id);
        }
        // Suppress stale outputs from cancelled/superseded turns (P1-05, A11).
        if (outcome.stale || this.#closed || !this.#client?.isOpen) {
          return;
        }
        const { output, requestReply } = prepareVoiceTurnResponse(
          outcome.value,
        );
        // A later failed call must not silence a sibling's answer.
        resp.needsToolReply ||= requestReply;
        this.#writeToolResultItem(
          callId,
          output,
          requestReply ? decision.latestWords : "",
          wasWrittenMarkup,
          toolName,
        );
        if (!set || set.size === 0) {
          this.#authorizer.revokeAll();
          if (resp.needsToolReply)
            this.#requestFollowUpResponse(dispatchedEpoch);
        }
      })
      .catch(() => {
        const set = this.#pendingCallsByResponse.get(resp.id);
        set?.delete(callId);
        if (set && set.size === 0) {
          this.#pendingCallsByResponse.delete(resp.id);
        }
      });
  }

  #sendSingleToolOutput(
    responseId: string,
    callId: string,
    outputJson: string,
    latestWords: string,
    wasWrittenMarkup: boolean,
    toolName: string,
  ): void {
    if (this.#closed || !this.#client?.isOpen) return;
    this.#writeToolResultItem(
      callId,
      outputJson,
      latestWords,
      wasWrittenMarkup,
      toolName,
    );
    const set = this.#pendingCallsByResponse.get(responseId);
    if (!set || set.size === 0) {
      this.#requestFollowUpResponse();
    }
  }

  #writeToolResultItem(
    callId: string,
    outputJson: string,
    latestWords: string,
    wasWrittenMarkup: boolean,
    toolName: string,
  ): void {
    if (!this.#client?.isOpen) return;
    if (wasWrittenMarkup || this.#writtenCalls.delete(callId)) {
      this.#client.sendJson({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "system",
          content: [
            {
              type: "input_text",
              text: `You wrote a ${toolName} call as text markup instead of invoking the function tool. Result: ${outputJson}`,
            },
          ],
        },
      });
      return;
    }
    if (!wasWrittenMarkup) {
      if (this.#respondedCallIds.has(callId)) return;
      this.#respondedCallIds.add(callId);
    }
    this.#client.sendJson({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: formatToolOutputWithLanguage(outputJson, latestWords),
      },
    });
  }

  #requestFollowUpResponse(expectedEpoch?: number): void {
    if (this.#closed || !this.#client?.isOpen) return;
    if (expectedEpoch !== undefined && expectedEpoch !== this.#responseEpoch) {
      return;
    }
    // Wait until the currently active response finishes (`response.done`)
    // before sending `response.create` to avoid `conversation_already_has_active_response` (P1.4).
    if (this.#response && !this.#response.canceled) {
      this.#pendingFollowUpResponse = true;
      return;
    }
    this.#pendingFollowUpResponse = false;
    this.#client.sendJson({
      type: "response.create",
      response: {
        metadata: { tool_result: "true" },
      },
    });
  }

  #emitError(error: XaiRealtimeError): void {
    this.#logger.warn("skydive.voice.xai_error", {
      code: error.code,
      retryable: error.retryable,
    });
    this.#options.onError?.(error);
  }
}
