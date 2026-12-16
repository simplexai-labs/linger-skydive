import type { TurnRunResult } from "../engine/planner-loop.js";
import type { SkydiveLogger, SkydiveMode } from "../protocol/types.js";
import { createNoopLogger } from "../protocol/types.js";
import {
  TlsWebSocketClient,
  TlsWebSocketError,
} from "../transport/tls-ws-client.js";
import { Pcm16FrameChunker } from "./resampler.js";
import {
  VoiceToolAuthorizer,
  VoiceToolExecutionQueue,
} from "./tool-authorizer.js";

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
  readonly allowInsecureLoopbackWsForTesting?: boolean;
  readonly logger?: SkydiveLogger;
  readonly getUserMode: () => SkydiveMode;
  readonly getPlayedMs?: () => number | undefined;
  readonly onAudioDelta: (pcm24k: Uint8Array) => void;
  readonly onAudioDone?: () => void;
  readonly onSpeechStarted?: () => void;
  readonly onTranscript?: (text: string, isFinal: boolean) => void;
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
  canceled: boolean;
  called: boolean;
  heldText: string;
  heldAudio: Buffer[];
  markupBuf: string | undefined;
  silenced: boolean;
  repeatBuf: string | undefined;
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

Reply concisely in the language of the user's latest words ("${quoted}"), summarizing the outcome in the first person without reading coordinates, DSL lines, or JSON fields aloud. If an action awaits user confirmation on screen, tell the user briefly to confirm or cancel on the on-screen confirmation pill.`;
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
        mode: {
          type: "string",
          enum: ["drive", "background", "dry-run"],
          description:
            "Optional requested mode; never escalates beyond the user's configured mode.",
        },
      },
      required: ["instruction"],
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
  "You are Linger Skydive's real-time voice companion. Keep spoken replies brief, natural, and direct. You cannot see the screen directly: whenever the user asks to act on, inspect, or visually point to something on screen, immediately call skydive_act or skydive_guide instead of guessing, and call skydive_stop when asked to stop. Never read tool names, coordinates, or JSON aloud.";

function summarizeTurnResult(result: TurnRunResult): string {
  const denied = result.records.some(
    (r) =>
      r.verdict.outcome === "block" &&
      r.verdict.reason === "user_denied_confirm",
  );
  const blocked = result.records.find((r) => r.verdict.outcome === "block");
  const status = result.ok
    ? "succeeded"
    : denied
      ? "denied_by_user"
      : blocked
        ? "blocked_by_safety"
        : result.error?.includes("cancel") ||
            result.error?.includes("barge_in") ||
            result.error?.includes("stop")
          ? "cancelled"
          : "failed";

  return JSON.stringify({
    ok: result.ok,
    status,
    executed_commands: result.records.filter((r) => r.executed).length,
    turns_used: result.telemetry?.turnsUsed ?? 1,
    ...(result.error ? { error: result.error } : {}),
    ...(blocked ? { blocked_reason: blocked.verdict.reason } : {}),
  });
}

export class XaiRealtimeVoiceSession {
  readonly #options: XaiRealtimeVoiceSessionOptions;
  readonly #logger: SkydiveLogger;
  readonly #authorizer: VoiceToolAuthorizer;
  readonly #toolQueue: VoiceToolExecutionQueue;
  readonly #chunker = new Pcm16FrameChunker(1920);
  #client: TlsWebSocketClient | undefined;
  #connectAbort: AbortController | undefined;
  #connecting: Promise<void> | undefined;
  #closed = false;
  #muted = false;
  #audioCarry = Buffer.alloc(0);
  #response: ActiveXaiResponse | undefined;
  #playingItemId: string | undefined;
  #lastInputId: string | undefined;
  readonly #inputTexts = new Map<string, string>();
  readonly #completedInputs = new Set<string>();
  readonly #pendingCallsByResponse = new Map<string, Set<string>>();
  readonly #writtenCalls = new Set<string>();
  #textCallSeq = 0;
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

    let hasNonZero = false;
    for (let i = 0; i < payload.byteLength; i += 1) {
      if (payload[i] !== 0) {
        hasNonZero = true;
        break;
      }
    }
    this.#localSpeechActive = hasNonZero;
    if (hasNonZero) {
      this.#silenceAfterEditSamples = 0;
    } else if (this.#pendingInputEdit?.responseDone) {
      this.#silenceAfterEditSamples += payload.byteLength >> 1;
    }

    this.#client.sendBinary(payload);

    if (
      !hasNonZero &&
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
    if (this.#closed || !this.#client?.isOpen) return;
    this.#localSpeechActive = false;
    if (commit) {
      this.#client.sendBinary(new Uint8Array(COMMIT_TRAILING_SILENCE_BYTES));
      return;
    }
    this.#authorizer.revokeAll();
    if (this.#response) {
      this.#toolQueue.cancelResponse(this.#response.id);
    }
    this.bargeIn({ localSpeech: false });
    this.#client.sendJson({ type: "input_audio_buffer.clear" });
  }

  setMuted(muted: boolean): void {
    if (this.#closed || this.#muted === muted) return;
    this.#muted = muted;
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

    const active =
      this.#response && !this.#response.canceled ? this.#response : undefined;
    if (active) {
      active.canceled = true;
      this.#toolQueue.cancelResponse(active.id);
      this.#pendingCallsByResponse.delete(active.id);
      this.#client?.sendJson({ type: "response.cancel" });
    }

    const itemId = this.#playingItemId;
    const playedMs = options.playedMs ?? this.#options.getPlayedMs?.();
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

  abort(): void {
    this.#closed = true;
    this.#pendingInputEdit = undefined;
    this.#authorizer.rotateSession("", -1);
    this.#toolQueue.rotateSession("", -1);
    this.#pendingCallsByResponse.clear();
    this.#chunker.reset();
    this.#connectAbort?.abort();
    this.#client?.abort();
    this.#client = undefined;
  }

  async close(timeoutMs = 200): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#pendingInputEdit = undefined;
    this.#authorizer.rotateSession("", -1);
    this.#toolQueue.rotateSession("", -1);
    this.#pendingCallsByResponse.clear();
    this.#chunker.reset();
    this.#connectAbort?.abort();
    const client = this.#client;
    this.#client = undefined;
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
    const url = new URL(base);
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

    try {
      await this.#awaitSessionUpdated(client);
    } catch (err) {
      client.abort();
      throw err;
    }

    if (this.#closed) {
      client.abort();
      throw new XaiRealtimeError("xai_socket_closed", false);
    }

    this.#client = client;
    client.on("text", (raw: string) => {
      this.#handleServerText(raw);
    });
    client.on("error", () => {
      if (!this.#closed) {
        this.#emitError(new XaiRealtimeError("xai_socket_closed", true));
      }
    });
    client.on("close", () => {
      if (!this.#closed) {
        this.#authorizer.revokeAll();
        this.#emitError(new XaiRealtimeError("xai_socket_closed", true));
      }
    });
  }

  async #awaitSessionUpdated(client: TlsWebSocketClient): Promise<void> {
    const timeoutMs = this.#options.sessionTimeoutMs ?? 6_000;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: XaiRealtimeError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.off("text", onText);
        client.off("close", onClose);
        client.off("error", onError);
        if (err) reject(err);
        else resolve();
      };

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

      case "input_audio_buffer.speech_started": {
        const itemId = str("item_id");
        this.#releasePendingInputEdit();
        // Raw VAD speech_started ONLY signals interruption; NEVER authorizes tools (P0-01).
        this.#authorizer.onSpeechStarted();
        this.#lastInputId = itemId;
        this.#options.onSpeechStarted?.();
        return;
      }

      case "conversation.item.input_audio_transcription.updated": {
        const itemId = str("item_id");
        if (this.#completedInputs.has(itemId)) return;
        const transcript = str("transcript");
        this.#inputTexts.set(itemId, transcript);
        if (transcript) {
          this.#options.onTranscript?.(transcript, false);
        }
        return;
      }

      case "conversation.item.input_audio_transcription.completed": {
        const itemId = str("item_id");
        if (this.#completedInputs.has(itemId)) return;
        const transcript = str("transcript");
        const isInterim = event.status === "in_progress";
        this.#inputTexts.set(itemId, transcript);
        if (isInterim) {
          // Interim completions must NOT grant tool authorization (P0-01, A02).
          if (transcript) {
            this.#options.onTranscript?.(transcript, false);
          }
          return;
        }
        this.#completedInputs.add(itemId);
        this.#authorizer.grantFromFinalHumanTranscript({
          sessionId: this.#options.sessionId,
          generation: this.#options.generation,
          inputItemId: itemId,
          transcript,
          isInterim: false,
        });
        if (transcript.trim().length > 0) {
          this.#options.onTranscript?.(transcript.trim(), true);
        }
        return;
      }

      case "response.created": {
        this.#releasePendingInputEdit();
        const resp = event.response as Record<string, unknown> | undefined;
        const metadata = resp?.metadata as Record<string, unknown> | undefined;
        const respId =
          typeof resp?.id === "string" ? resp.id : `resp-${Date.now()}`;
        const isUpdate = typeof metadata?.update_id === "string";
        const toolsAllowed = metadata?.tools !== "none" && !isUpdate;
        this.#audioCarry = Buffer.alloc(0);
        this.#chunker.reset();
        this.#response = {
          id: respId,
          isBackgroundUpdate: isUpdate,
          toolsAllowed,
          afterTool: metadata?.tool_result === "true",
          inputId: isUpdate ? undefined : this.#lastInputId,
          itemId: undefined,
          audioStarted: false,
          canceled: false,
          called: false,
          heldText: "",
          heldAudio: [],
          markupBuf: undefined,
          silenced: false,
          repeatBuf: undefined,
        };
        return;
      }

      case "response.output_item.added": {
        const item = event.item as Record<string, unknown> | undefined;
        if (
          this.#response &&
          item?.type === "message" &&
          typeof item.id === "string"
        ) {
          this.#response.itemId = item.id;
        }
        return;
      }

      case "response.output_audio.delta": {
        const resp = this.#activeOutputResponse();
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
        const resp = this.#activeOutputResponse();
        if (resp?.audioStarted) {
          const tail = this.#chunker.flush();
          if (tail && tail.byteLength > 0) {
            this.#options.onAudioDelta(tail);
          }
          this.#options.onAudioDone?.();
        }
        return;
      }

      case "response.output_audio_transcript.delta":
      case "response.output_text.delta":
      case "response.text.delta": {
        const resp = this.#activeOutputResponse();
        const delta = str("delta");
        if (!resp || !delta) return;
        this.#screenTextDelta(resp, delta);
        return;
      }

      case "response.function_call_arguments.done": {
        const resp = this.#activeOutputResponse();
        if (!resp) return;
        const callId = str("call_id");
        const name = str("name");
        const argsJson = str("arguments") || "{}";
        if (!callId || !name) return;
        this.#dispatchToolCall(resp, callId, name, argsJson, false);
        return;
      }

      case "response.done": {
        const resp = this.#response;
        this.#response = undefined;
        if (resp && this.#pendingInputEdit?.responseId === resp.id) {
          if (this.#localSpeechActive) {
            this.#pendingInputEdit.responseDone = true;
          } else {
            this.#releasePendingInputEdit();
          }
        }
        const status = (event.response as Record<string, unknown> | undefined)
          ?.status;
        const canceled = resp?.canceled === true || status === "cancelled";
        if (resp && !canceled) {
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
          this.#authorizer.onReplyCompleted(hasPendingTools);
        }
        return;
      }

      default:
        return;
    }
  }

  #activeOutputResponse(): ActiveXaiResponse | undefined {
    return this.#response && !this.#response.canceled
      ? this.#response
      : undefined;
  }

  #emitPcmAudio(resp: ActiveXaiResponse, pcmBytes: Uint8Array): void {
    if (pcmBytes.byteLength === 0 || resp.canceled) return;
    resp.audioStarted = true;
    if (resp.itemId) {
      this.#playingItemId = resp.itemId;
    }
    for (const frame of this.#chunker.push(pcmBytes)) {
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
      return;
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

    const decision = this.#authorizer.authorize({
      sessionId: this.#options.sessionId,
      generation: this.#options.generation,
      callId,
      toolName,
      userMode: this.#options.getUserMode(),
      requestedMode,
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
      this.#sendSingleToolOutput(
        resp.id,
        callId,
        JSON.stringify({
          ok: false,
          status: "failed",
          code: "empty_instruction",
        }),
        decision.latestWords,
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

    void this.#toolQueue
      .enqueue(ticket, () =>
        this.#options.onExecuteTurn({
          instruction,
          mode: decision.effectiveMode!,
          callId,
        }),
      )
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
        const outputJson = summarizeTurnResult(outcome.value);
        this.#writeToolResultItem(
          callId,
          outputJson,
          decision.latestWords,
          wasWrittenMarkup,
          toolName,
        );
        if (!set || set.size === 0) {
          this.#authorizer.revokeAll();
          this.#requestFollowUpResponse();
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
    this.#client.sendJson({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: formatToolOutputWithLanguage(outputJson, latestWords),
      },
    });
  }

  #requestFollowUpResponse(): void {
    if (this.#closed || !this.#client?.isOpen) return;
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
