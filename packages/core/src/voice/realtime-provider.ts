import type { LiveHostTurnResult as TurnRunResult } from "../live/host/types.js";
import {
  createNoopLogger,
  type SkydiveLogger,
  type SkydiveMode,
} from "../protocol/types.js";
import {
  TlsWebSocketClient,
  TlsWebSocketError,
} from "../transport/tls-ws-client.js";
import {
  Pcm16FrameChunker,
  StreamingPcm16Resampler,
  int16ToBytesLE,
  resamplePcm16Bytes,
} from "./resampler.js";
import { encodePcm16ToWav } from "./stt-adapter.js";
import {
  VoiceToolAuthorizer,
  VoiceToolExecutionQueue,
} from "./tool-authorizer.js";
import { hasExplicitDesktopActionIntent } from "./voice-intent-router.js";
import {
  XaiRealtimeVoiceSession,
  type XaiDelegatedTurnRequest,
  type XaiRealtimeError,
} from "./xai-realtime.js";
import {
  GeminiLiveVoiceProvider,
  type GeminiGatedActionLineEvent,
  type GeminiLiveEndpointConfig,
  type GeminiLiveProviderCallbacks,
} from "./gemini-live-provider.js";

export const SKYDIVE_COMPANION_MIC_SAMPLE_RATE = 24_000 as const;
export const SKYDIVE_LOCAL_ASR_SAMPLE_RATE = 16_000 as const;
export const SKYDIVE_LOCAL_TTS_SAMPLE_RATE = 24_000 as const;
export const DEFAULT_REALTIME_IDLE_SLEEP_MS = 60_000 as const;
export const DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD = 0.015 as const;

export type VoiceTrackId = "off" | "cloud-live" | "local-sidecar" | "native";

export type CloudRealtimeProviderId = "xai" | "openai" | "gemini";

export const SKYDIVE_LOOPBACK_WS_TEST_TOKEN: unique symbol = Symbol(
  "skydive.loopback_ws_test_token",
);

export const SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN: unique symbol = Symbol(
  "skydive.trusted_system_proxy_token",
);

export interface RealtimeVoiceEndpointConfig {
  readonly provider: CloudRealtimeProviderId;
  readonly apiKey: string;
  readonly webSocketUrl?: string;
  readonly model?: string;
  readonly voice?: string;
  readonly proxyUrl?: string;
  /**
   * Unforgeable in-process Symbol capability certifying that `proxyUrl` was
   * resolved from the trusted OS/Electron system proxy resolver rather than
   * untrusted config/JSON input. Without this token, only loopback proxy hosts
   * (`127.0.0.1` / `::1` / `localhost`) are accepted [Round-2 P1-1].
   */
  readonly trustedSystemProxyToken?: typeof SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN;
  readonly instructions?: string;
  readonly handshakeTimeoutMs?: number;
  readonly sessionTimeoutMs?: number;
  readonly idleSleepMs?: number;
  readonly visualFrameDiffThreshold?: number;
  readonly maxReconnectAttempts?: number;
  /**
   * Unforgeable in-process test-only Symbol capability permitting plaintext
   * `ws://127.0.0.1` / `ws://[::1]` loopback unit-test servers. Cannot be
   * serialized or injected through JSON/IPC payloads [D3-05, Round-1 P1-1].
   */
  readonly loopbackTestToken?: typeof SKYDIVE_LOOPBACK_WS_TEST_TOKEN;
  /** Optional Gemini Live specific endpoint overrides. */
  readonly includeApiKeyQueryParam?: GeminiLiveEndpointConfig["includeApiKeyQueryParam"];
  readonly responseModalities?: GeminiLiveEndpointConfig["responseModalities"];
  readonly temperature?: GeminiLiveEndpointConfig["temperature"];
  readonly videoMinIntervalMs?: GeminiLiveEndpointConfig["videoMinIntervalMs"];
  readonly videoHeartbeatMs?: GeminiLiveEndpointConfig["videoHeartbeatMs"];
  readonly contextWindowTargetTokens?: GeminiLiveEndpointConfig["contextWindowTargetTokens"];
  readonly initialResumptionHandle?: GeminiLiveEndpointConfig["initialResumptionHandle"];
  readonly reconnectBaseDelayMs?: GeminiLiveEndpointConfig["reconnectBaseDelayMs"];
  readonly socketFactory?: GeminiLiveEndpointConfig["socketFactory"];
  readonly now?: GeminiLiveEndpointConfig["now"];
}

export interface SummarizedVoicePendingConfirm {
  readonly cmd_id: string;
  readonly action_kind: string;
  readonly reason: string;
}

export interface SummarizedVoiceTurnPayload {
  readonly ok: boolean;
  readonly status:
    | "succeeded"
    | "awaiting_confirmation"
    | "denied_by_user"
    | "blocked_by_safety"
    | "cancelled"
    | "failed";
  readonly executed_commands: number;
  readonly turns_used: number;
  readonly done_summary?: string;
  readonly answer?: string;
  readonly pending_confirm?: SummarizedVoicePendingConfirm;
  /** @deprecated Only older summaries include runtime diagnostics. See LiveHostTurnResult.error. */
  readonly error?: string;
  readonly denied_reason?: string;
  /** @deprecated Read the original command verdicts for diagnostic details. */
  readonly blocked_reason?: string;
}

/**
 * Produces the structured tool result returned to Cloud Realtime voice models
 * (`grok-voice-3.0` / `gpt-live-1.1`), including `done_summary`, `answer`, and
 * `pending_confirm` so screen-inspection Q&A questions never go "blind" [C2A].
 */
export function buildVoiceTurnSummaryPayload(
  result: TurnRunResult,
): SummarizedVoiceTurnPayload {
  const unexecutedConfirm = result.records.find(
    (r) => r.verdict.outcome === "confirm" && !r.executed,
  );
  const awaitingConfirm =
    Boolean(unexecutedConfirm) &&
    (result.cancelledReason === "awaiting_confirm" ||
      result.errorCode === "AWAITING_CONFIRM");
  const denied =
    !awaitingConfirm &&
    (Boolean(unexecutedConfirm) ||
      result.records.some(
        (r) => !r.executed && r.verdict.reason === "user_denied_confirm",
      ));
  const blocked = result.records.find(
    (r) => r.verdict.outcome === "block" && !r.executed,
  );
  const executedCommands = result.records.filter((r) => r.executed).length;
  const effectiveOk =
    result.ok &&
    !awaitingConfirm &&
    !denied &&
    !(blocked && executedCommands === 0);
  const status = awaitingConfirm
    ? "awaiting_confirmation"
    : denied
      ? "denied_by_user"
      : blocked && executedCommands === 0
        ? "blocked_by_safety"
        : effectiveOk
          ? "succeeded"
          : result.error?.includes("cancel") ||
              result.error?.includes("barge_in") ||
              result.error?.includes("stop") ||
              result.cancelledReason !== undefined
            ? "cancelled"
            : "failed";

  const trimmedDone = result.doneSummary?.trim() || undefined;
  const replies = new Set<string>();
  let lastDone: string | undefined;
  for (const { executed, command } of result.records) {
    if (!executed || !["say", "answer", "done"].includes(command.verb))
      continue;
    const text =
      command.text?.trim() ||
      command.args
        .find(
          (arg): arg is string =>
            typeof arg === "string" && arg.trim().length > 0,
        )
        ?.trim();
    if (!text) continue;
    if (command.verb === "done") lastDone = text;
    else replies.add(text);
  }
  // Explicit host notices survive a failure. Raw completions require success.
  const extractedAnswer =
    [...replies].join("\n") ||
    trimmedDone ||
    (effectiveOk && !result.supersededDone ? lastDone : undefined);

  const pendingConfirm: SummarizedVoicePendingConfirm | undefined =
    awaitingConfirm && unexecutedConfirm
      ? {
          cmd_id: unexecutedConfirm.cmdId,
          action_kind: unexecutedConfirm.command.verb,
          reason: unexecutedConfirm.verdict.reason ?? "confirmation_required",
        }
      : undefined;

  return {
    ok: effectiveOk,
    status,
    executed_commands: executedCommands,
    turns_used: result.telemetry?.turnsUsed ?? 1,
    ...(trimmedDone ? { done_summary: trimmedDone } : {}),
    ...(extractedAnswer ? { answer: extractedAnswer } : {}),
    ...(pendingConfirm ? { pending_confirm: pendingConfirm } : {}),
    ...(denied
      ? {
          denied_reason:
            unexecutedConfirm?.verdict.reason ?? "user_denied_confirm",
        }
      : {}),
  };
}

/** Acknowledge every tool call, but don't ask the voice model to narrate
 * a failure when there is no actual reply or confirmation to deliver. */
export function prepareVoiceTurnResponse(result: TurnRunResult) {
  const payload = buildVoiceTurnSummaryPayload(result);
  return {
    output: JSON.stringify(payload),
    requestReply:
      payload.ok || Boolean(payload.answer || payload.pending_confirm),
  };
}

export function summarizeVoiceTurnResult(result: TurnRunResult): string {
  return prepareVoiceTurnResponse(result).output;
}

export interface RealtimeVoiceProviderCallbacks {
  readonly sessionId: string;
  readonly generation: number;
  readonly logger?: SkydiveLogger;
  readonly getUserMode: () => SkydiveMode;
  readonly getPlayedMs?: () => number | undefined;
  readonly onAudioDelta: (pcm24k: Uint8Array) => void;
  readonly isInputSuppressed?: () => boolean;
  readonly onSpeechStarted: () => void;
  /** Non-final callbacks carry the full prefix for one current user item. */
  readonly onTranscript: (text: string, isFinal: boolean) => void;
  readonly onAssistantText: (text: string) => void;
  readonly onConversation?: (user: string, reply: string) => void;
  readonly onExecuteTurn: (
    request: XaiDelegatedTurnRequest,
  ) => Promise<TurnRunResult>;
  readonly onStopRequested: (reason: "user_stop") => void;
  readonly onError: (code: string, retryable: boolean) => void;
  readonly onIdleSleep?: () => void;
  /** Optional Gemini Live action & lifecycle hooks. */
  readonly safetyGate?: GeminiLiveProviderCallbacks["safetyGate"];
  readonly getSafetyContext?: GeminiLiveProviderCallbacks["getSafetyContext"];
  readonly onModelActionLine?: GeminiLiveProviderCallbacks["onModelActionLine"];
  /** Direct 1-hop DSL command execution hook (avoids routing raw DSL through a 2nd VLM turn). */
  readonly onExecuteDirectActionLine?: (
    event: GeminiGatedActionLineEvent,
  ) => Promise<void>;
  readonly onApprovedActionLine?: GeminiLiveProviderCallbacks["onApprovedActionLine"];
  readonly onInterrupted?: GeminiLiveProviderCallbacks["onInterrupted"];
  readonly onTurnComplete?: GeminiLiveProviderCallbacks["onTurnComplete"];
  readonly onSetupComplete?: GeminiLiveProviderCallbacks["onSetupComplete"];
  readonly onSessionResumptionHandle?: GeminiLiveProviderCallbacks["onSessionResumptionHandle"];
}

/**
 * Unified Cloud Realtime voice session contract (`grok-voice-3.0`,
 * `gpt-live-1.1`) [D3-05]. Accepts only pre-resolved short-lived credentials
 * and validated HTTP(S) proxy URLs; never parses raw disk env files or sends
 * API keys to unverified custom domains.
 */
export interface RealtimeVoiceProvider {
  readonly providerId: CloudRealtimeProviderId;
  readonly isConnected: boolean;
  readonly isConnecting: boolean;
  readonly isHibernatedForIdle: boolean;
  readonly hasActiveResponse: boolean;
  connect(): Promise<void>;
  sendMicPcm16(pcm24k: Uint8Array): void;
  handleAudioEnd(commit: boolean): void;
  /** Retire input and reply. An explicit resume preserves the running tool. */
  invalidatePendingInput(reason?: "continue" | "user_takeover"): void;
  bargeIn(options?: { readonly localSpeech?: boolean }): void;
  note(text: string): void;
  sendVideoFrame?(
    jpeg: Uint8Array,
    options?: {
      readonly lumaDiffRatio?: number;
      readonly force?: boolean;
    },
  ): boolean;
  shouldForwardVisualFrame(lumaDiffRatio: number): boolean;
  abort(): void;
  close(timeoutMs?: number): Promise<void>;
}

const SILENCE_DBFS_THRESHOLD = -43;
const MAX_MEDIA_DELTA_EVENT_IDS = 2_048;
const MAX_CONTROL_EVENT_IDS = 65_536;
const MAX_DISPATCHED_CALL_IDS = 65_536;
const MAX_WAKE_PREROLL_BYTES = 24_000 * 2 * 5; // 5 seconds @ 24 kHz PCM16

/**
 * One active user item per socket. Append only deltas from that exact item.
 * A snapshot replaces the prefix. Retired IDs contain no transcript text.
 * @internal
 */
export class RealtimeInputTranscript {
  readonly #finished = new Set<string>();
  readonly #createdResponses = new Set<string>();
  #item = "";
  #text: string | undefined = "";
  #awaitingMic = false;
  #requiresBoundary = false;
  #deferResponses = false;

  // The first response.created determines its input. A replay
  // with a fresh event ID must never transfer ownership to a newer utterance.
  claimResponseId(raw: unknown): string | undefined {
    if (
      typeof raw !== "string" ||
      !raw ||
      raw.trim() !== raw ||
      this.#createdResponses.has(raw)
    )
      return;
    this.#createdResponses.add(raw);
    if (this.#createdResponses.size > MAX_CONTROL_EVENT_IDS) {
      const first = this.#createdResponses.values().next().value;
      if (first !== undefined) this.#createdResponses.delete(first);
    }
    return this.#deferResponses ? undefined : raw;
  }

  #retire(id: string): void {
    if (!id) return;
    if (this.#item === id) {
      this.#item = "";
      this.#text = "";
    }
    this.#finished.add(id);
    if (this.#finished.size > MAX_DISPATCHED_CALL_IDS) {
      const first = this.#finished.values().next().value;
      if (first !== undefined) this.#finished.delete(first);
    }
  }

  clear(): void {
    this.#deferResponses = true;
    this.#retire(this.#item);
    this.#requiresBoundary = true;
    this.#awaitingMic = true;
  }

  // Microphone transport can keep streaming silence across takeover.
  // Reopen the input gate only for a new voiced block, then require VAD.
  resumeMic(voiced: boolean): void {
    if (voiced) this.#awaitingMic = false;
  }

  // A reconnect cannot undo a local clear while waiting for the next turn.
  resetSocket(): void {
    this.#retire(this.#item);
    this.#requiresBoundary = this.#deferResponses || this.#awaitingMic;
  }

  accept(
    event: Record<string, unknown>,
    suppressed: boolean,
  ):
    | { kind: "suppressed" }
    | { kind: "start"; id: string }
    | { kind: "commit"; id: string; startsInput: boolean }
    | { kind: "partial" | "final"; id: string; text: string }
    | undefined {
    const id = typeof event.item_id === "string" ? event.item_id.trim() : "";
    if (this.#finished.has(id)) return;
    if (suppressed || this.#awaitingMic) {
      // Echo must not borrow an unconsumed grant from the preceding user.
      // Invalidate the input without interrupting playback or active work.
      this.#retire(this.#item);
      this.#retire(id);
      this.#requiresBoundary = true;
      return { kind: "suppressed" };
    }
    if (event.type === "input_audio_buffer.speech_started") {
      // Replayed VAD must not remove a negation from an unfinished phrase.
      if (id && this.#item === id) return;
      this.#retire(this.#item);
      this.#requiresBoundary = true;
      this.#item = id;
      if (id) this.#deferResponses = false;
      return { kind: "start", id };
    }
    if (!id) {
      // Never use an event ID as an utterance ID or restart on a suffix.
      if (this.#item) this.#text = undefined;
      return;
    }
    if (this.#item && this.#item !== id) {
      this.#retire(id);
      return;
    }
    if (event.type === "input_audio_buffer.committed") {
      const startsInput = !this.#item;
      this.#requiresBoundary = true;
      this.#item = id;
      this.#deferResponses = false;
      return { kind: "commit", id, startsInput };
    }
    if (
      event.type === "conversation.item.input_audio_transcription.failed" ||
      (event.content_index !== undefined && event.content_index !== 0)
    ) {
      this.#retire(id);
      return;
    }
    const complete =
      event.type === "conversation.item.input_audio_transcription.completed";
    const transcript =
      typeof event.transcript === "string" ? event.transcript : "";
    if (complete && event.status !== "in_progress") {
      const valid = this.#item === id || !this.#requiresBoundary;
      this.#retire(id);
      if (
        valid &&
        transcript.trim() &&
        (event.status === undefined || event.status === "completed")
      ) {
        return { kind: "final", id, text: transcript.trim() };
      }
      return;
    }
    // If text precedes its input boundary, a later commit cannot prove
    // that a following fragment is the beginning of this utterance.
    if (!this.#item) {
      this.#retire(id);
      return;
    }
    if (this.#text === undefined) return;
    const delta =
      event.type === "conversation.item.input_audio_transcription.delta";
    const value = delta ? event.delta : transcript;
    if (
      typeof value !== "string" ||
      (delta ? this.#text.length : 0) + value.length > 4096
    ) {
      this.#text = undefined;
      return;
    }
    if (!value || (!delta && this.#text === value)) return;
    this.#text = delta ? this.#text + value : value;
    return { kind: "partial", id, text: this.#text };
  }
}

function computeDbfs(pcm16: Uint8Array): number {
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

export interface ValidateVoiceProxyOptions {
  readonly trustedSystemProxyToken?: typeof SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN;
}

function isStrictLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/**
 * Validates HTTP CONNECT proxy URLs for Cloud Realtime `wss://` sockets.
 * Note: `TlsWebSocketClient` wraps the HTTP CONNECT tunnel in an end-to-end TLS
 * handshake (`tls.connect({ socket: tunnel, servername, rejectUnauthorized: true })`)
 * before sending the WebSocket HTTP upgrade, so the proxy never observes the
 * `Authorization: Bearer` header. Even so, non-loopback proxy hosts are rejected
 * unless certified by `SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN` [Round-2 P1-1].
 */
export function validateVoiceProxyUrl(
  rawProxyUrl: string | undefined,
  options?: ValidateVoiceProxyOptions,
): string | undefined {
  if (rawProxyUrl === undefined) return undefined;
  const trimmed = rawProxyUrl.trim();
  if (!trimmed) return undefined;
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("realtime_invalid_proxy_url");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("realtime_invalid_proxy_url");
  }
  const hasTrustedSystemToken =
    options?.trustedSystemProxyToken === SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN;
  const hasCredentials =
    parsed.username.length > 0 || parsed.password.length > 0;
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error("realtime_invalid_proxy_url");
  }
  if (!isStrictLoopbackHost(parsed.hostname) && !hasTrustedSystemToken) {
    throw new Error("realtime_invalid_proxy_url");
  }
  if (hasCredentials && !hasTrustedSystemToken) {
    throw new Error("realtime_invalid_proxy_url");
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("realtime_invalid_proxy_url");
    }
  }
  return parsed.toString().replace(/\/$/, "");
}

function isAllowedOpenAiRealtimeEndpoint(
  url: URL,
  cfg: RealtimeVoiceEndpointConfig,
): boolean {
  if (url.username.length > 0 || url.password.length > 0) {
    return false;
  }
  if (
    cfg.loopbackTestToken === SKYDIVE_LOOPBACK_WS_TEST_TOKEN &&
    (url.protocol === "ws:" || url.protocol === "wss:")
  ) {
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "127.0.0.1" || host === "::1") {
      return true;
    }
  }
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === "wss:" &&
    (host === "api.openai.com" || host.endsWith(".openai.com"))
  );
}

const OPENAI_REALTIME_TOOLS = [
  {
    type: "function",
    name: "skydive_act",
    description:
      "Delegate a desktop or browser GUI inspection or action to the Skydive Vision Planner.",
    parameters: {
      type: "object",
      properties: {
        instruction: { type: "string" },
        user_requested_action: { type: "boolean" },
        mode: {
          type: "string",
          enum: ["drive", "background", "dry-run"],
        },
      },
      required: ["instruction", "user_requested_action"],
    },
  },
  {
    type: "function",
    name: "skydive_guide",
    description:
      "Point out or visually highlight UI elements on screen without clicking or typing.",
    parameters: {
      type: "object",
      properties: {
        instruction: { type: "string" },
      },
      required: ["instruction"],
    },
  },
  {
    type: "function",
    name: "skydive_stop",
    description:
      "Immediately stop any active on-screen Skydive action or session.",
    parameters: { type: "object", properties: {} },
  },
] as const;

const DEFAULT_REALTIME_INSTRUCTIONS =
  "You are Linger Skydive's real-time voice companion. Keep spoken replies brief, natural, and direct. Call skydive_act or skydive_guide whenever the user asks to inspect, answer from, or act on the screen, and speak the returned answer or done_summary naturally in the user's language.";

/**
 * OpenAI GPT-Live (`gpt-live-1.1` / OpenAI Realtime v1) implementation of
 * `RealtimeVoiceProvider` with strict endpoint/proxy allowlisting, tool-name
 * whitelisting, socket identity pinning, wake pre-roll buffering, played-sample
 * barge-in truncation (`conversation.item.truncate`), 60s static-silence
 * hibernation, and teardown AbortSignal propagation [D3-05].
 */
export class OpenAiRealtimeVoiceProvider implements RealtimeVoiceProvider {
  readonly providerId = "openai" as const;
  readonly #cfg: RealtimeVoiceEndpointConfig;
  readonly #cb: RealtimeVoiceProviderCallbacks;
  readonly #logger: SkydiveLogger;
  readonly #authorizer: VoiceToolAuthorizer;
  readonly #toolQueue: VoiceToolExecutionQueue;
  readonly #chunker = new Pcm16FrameChunker(1920);
  readonly #seenControlEventIds = new Set<string>();
  readonly #seenControlEventOrder: string[] = [];
  readonly #seenMediaDeltaEventIds = new Set<string>();
  readonly #seenMediaDeltaEventOrder: string[] = [];
  readonly #dispatchedCallIds = new Set<string>();
  readonly #dispatchedCallOrder: string[] = [];
  readonly #input = new RealtimeInputTranscript();
  readonly #inFlightToolAborts = new Set<AbortController>();
  readonly #idleSleepMs: number;
  readonly #frameDiffThreshold: number;
  readonly #maxReconnectAttempts: number;

  #client: TlsWebSocketClient | undefined;
  #connecting: Promise<void> | undefined;
  #closed = false;
  #hibernated = false;
  #activeResponseId: string | undefined;
  #responseInputId: string | undefined;
  #lastInputId: string | undefined;
  #activeAssistantItemId: string | undefined;
  #emittedAudioBytesForItem = 0;
  #lastActivityAtMs = performance.now();
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempts = 0;
  #reconnecting = false;
  #latestUserTranscript = "";
  #wakePreRollChunks: Uint8Array[] = [];
  #wakePreRollBytes = 0;
  #pendingWakeCommit: boolean | undefined;

  constructor(
    cfg: RealtimeVoiceEndpointConfig,
    callbacks: RealtimeVoiceProviderCallbacks,
  ) {
    const untrustedFlags = cfg as {
      readonly allowCustomEndpoint?: unknown;
      readonly allowInsecureLoopbackWsForTesting?: unknown;
    };
    if (
      untrustedFlags.allowCustomEndpoint ||
      (untrustedFlags.allowInsecureLoopbackWsForTesting &&
        cfg.loopbackTestToken !== SKYDIVE_LOOPBACK_WS_TEST_TOKEN)
    ) {
      throw new Error("openai_disallowed_endpoint");
    }
    validateVoiceProxyUrl(cfg.proxyUrl, {
      trustedSystemProxyToken: cfg.trustedSystemProxyToken,
    });
    this.#cfg = cfg;
    this.#cb = callbacks;
    this.#logger = callbacks.logger ?? createNoopLogger();
    this.#authorizer = new VoiceToolAuthorizer(
      callbacks.sessionId,
      callbacks.generation,
    );
    this.#toolQueue = new VoiceToolExecutionQueue(
      callbacks.sessionId,
      callbacks.generation,
    );
    this.#idleSleepMs = Math.max(
      1_000,
      cfg.idleSleepMs ?? DEFAULT_REALTIME_IDLE_SLEEP_MS,
    );
    this.#frameDiffThreshold =
      cfg.visualFrameDiffThreshold ?? DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD;
    this.#maxReconnectAttempts = Math.max(
      0,
      Math.min(4, cfg.maxReconnectAttempts ?? 2),
    );
  }

  get isConnected(): boolean {
    return Boolean(this.#client?.isOpen) && !this.#closed;
  }

  get isConnecting(): boolean {
    return this.#connecting !== undefined && !this.#closed;
  }

  get isHibernatedForIdle(): boolean {
    return this.#hibernated && !this.#closed;
  }

  get hasActiveResponse(): boolean {
    return this.#activeResponseId !== undefined;
  }

  shouldForwardVisualFrame(lumaDiffRatio: number): boolean {
    return (
      Number.isFinite(lumaDiffRatio) &&
      lumaDiffRatio >= this.#frameDiffThreshold &&
      !this.#hibernated &&
      !this.#closed
    );
  }

  async connect(): Promise<void> {
    if (this.#closed) {
      throw new Error("openai_realtime_closed");
    }
    if (this.#client?.isOpen) return;
    if (this.#connecting) return this.#connecting;

    const task = this.#openSocket();
    this.#connecting = task;
    try {
      await task;
      this.#hibernated = false;
      this.#reconnectAttempts = 0;
      this.#touchActivity();
      this.#flushWakePreRoll();
    } finally {
      if (this.#connecting === task) {
        this.#connecting = undefined;
      }
    }
  }

  sendMicPcm16(pcm24k: Uint8Array): void {
    if (this.#closed) return;
    const evenBytes = pcm24k.byteLength & ~1;
    if (evenBytes < 2) return;
    const slice =
      evenBytes === pcm24k.byteLength ? pcm24k : pcm24k.subarray(0, evenBytes);
    const voiced = computeDbfs(slice) >= SILENCE_DBFS_THRESHOLD;

    if (voiced) {
      this.#touchActivity();
    }

    if (!this.#client?.isOpen) {
      // Buffer wake-up speech while idle-hibernated or reconnecting so the
      // opening words and early handleAudioEnd(true) are never dropped [P1-4].
      if (
        (this.#hibernated || this.#connecting !== undefined) &&
        (voiced || this.#wakePreRollBytes > 0)
      ) {
        this.#enqueueWakePreRoll(slice);
        if (this.#hibernated && !this.#connecting) {
          void this.connect().catch((err) => {
            this.#zeroWakePreRoll();
            this.#pendingWakeCommit = undefined;
            this.#cb.onError(
              err instanceof Error ? err.message : "openai_wake_failed",
              true,
            );
          });
        }
      }
      return;
    }

    this.#appendPcmFramesToOpenSocket(slice);
  }

  handleAudioEnd(commit: boolean): void {
    if (this.#closed) {
      this.#zeroWakePreRoll();
      this.#chunker.reset();
      return;
    }
    if (!commit) {
      this.#input.clear();
      this.#latestUserTranscript = "";
      this.#authorizer.cancelActiveInput(this.#lastInputId);
      this.#lastInputId = undefined;
      this.#toolQueue.cancelAllPending();
      this.bargeIn({ localSpeech: false });
      this.#zeroWakePreRoll();
      this.#pendingWakeCommit = undefined;
      this.#chunker.reset();
      if (this.#client?.isOpen) {
        this.#sendEvent({ type: "input_audio_buffer.clear" });
      }
      return;
    }
    if (!this.#client?.isOpen) {
      if (this.#connecting !== undefined || this.#wakePreRollBytes > 0) {
        this.#pendingWakeCommit = true;
      } else {
        this.#chunker.reset();
      }
      return;
    }
    const tail = this.#chunker.flush();
    if (tail && tail.byteLength >= 2) {
      this.#input.resumeMic(computeDbfs(tail) >= SILENCE_DBFS_THRESHOLD);
      this.#sendEvent({
        type: "input_audio_buffer.append",
        audio: Buffer.from(
          tail.buffer,
          tail.byteOffset,
          tail.byteLength,
        ).toString("base64"),
      });
    }
    this.#touchActivity();
    this.#sendEvent({ type: "input_audio_buffer.commit" });
    this.#sendEvent({ type: "response.create" });
  }

  invalidatePendingInput(reason?: "continue" | "user_takeover"): void {
    if (this.#closed) return;
    this.handleAudioEnd(false);
    if (reason !== "continue" && reason !== "user_takeover")
      this.#abortInFlightTools("voice_input_superseded");
  }

  bargeIn(_options?: { readonly localSpeech?: boolean }): void {
    if (this.#closed || !this.#client?.isOpen) return;
    this.#touchActivity();
    // Invalidate assistant tools without retiring the incoming user item.
    this.#authorizer.revokeAll();
    this.#toolQueue.cancelAllPending();
    if (this.#activeResponseId) {
      this.#toolQueue.cancelResponse(this.#activeResponseId);
      this.#activeResponseId = undefined;
      this.#responseInputId = undefined;
      this.#sendEvent({ type: "response.cancel" });
    }
    if (this.#activeAssistantItemId) {
      const emittedMs = Math.round(
        (this.#emittedAudioBytesForItem / 2 / 24_000) * 1000,
      );
      const clientPlayedMs = this.#cb.getPlayedMs?.();
      const audioEndMs = Math.max(
        0,
        Math.min(
          emittedMs,
          clientPlayedMs !== undefined && Number.isFinite(clientPlayedMs)
            ? Math.round(clientPlayedMs)
            : emittedMs,
        ),
      );
      this.#sendEvent({
        type: "conversation.item.truncate",
        item_id: this.#activeAssistantItemId,
        content_index: 0,
        audio_end_ms: audioEndMs,
      });
      this.#activeAssistantItemId = undefined;
      this.#emittedAudioBytesForItem = 0;
    }
  }

  note(text: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.#closed || !this.#client?.isOpen) return;
    this.#sendEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "system",
        content: [{ type: "input_text", text: `[Screen context] ${trimmed}` }],
      },
    });
  }

  abort(): void {
    this.#closed = true;
    this.#clearIdleTimer();
    this.#zeroWakePreRoll();
    this.#pendingWakeCommit = undefined;
    this.#disconnectInput("voice_provider_aborted");
    const c = this.#client;
    this.#client = undefined;
    c?.abort();
  }

  async close(timeoutMs = 200): Promise<void> {
    this.#closed = true;
    this.#clearIdleTimer();
    this.#zeroWakePreRoll();
    this.#pendingWakeCommit = undefined;
    this.#disconnectInput("voice_provider_closed");
    const c = this.#client;
    this.#client = undefined;
    if (c) {
      await c.close(1000, timeoutMs).catch(() => {
        c.abort();
      });
    }
  }

  #abortInFlightTools(reason: string): void {
    for (const ac of this.#inFlightToolAborts) {
      ac.abort(new Error(reason));
    }
    this.#inFlightToolAborts.clear();
  }

  #enqueueWakePreRoll(slice: Uint8Array): void {
    if (this.#wakePreRollBytes + slice.byteLength > MAX_WAKE_PREROLL_BYTES) {
      return;
    }
    const copy = new Uint8Array(slice.byteLength);
    copy.set(slice);
    this.#wakePreRollChunks.push(copy);
    this.#wakePreRollBytes += copy.byteLength;
  }

  #zeroWakePreRoll(): void {
    for (const c of this.#wakePreRollChunks) {
      c.fill(0);
    }
    this.#wakePreRollChunks = [];
    this.#wakePreRollBytes = 0;
  }

  #flushWakePreRoll(): void {
    if (this.#closed || !this.#client?.isOpen) return;
    if (this.#wakePreRollChunks.length > 0) {
      const pending = this.#wakePreRollChunks;
      this.#wakePreRollChunks = [];
      this.#wakePreRollBytes = 0;
      for (const chunk of pending) {
        this.#appendPcmFramesToOpenSocket(chunk);
        chunk.fill(0);
      }
    }
    const pendingCommit = this.#pendingWakeCommit;
    this.#pendingWakeCommit = undefined;
    if (pendingCommit !== undefined) {
      this.handleAudioEnd(pendingCommit);
    }
  }

  #appendPcmFramesToOpenSocket(slice: Uint8Array): void {
    if (!this.#client?.isOpen) return;
    for (const frame of this.#chunker.push(slice)) {
      this.#input.resumeMic(computeDbfs(frame) >= SILENCE_DBFS_THRESHOLD);
      this.#sendEvent({
        type: "input_audio_buffer.append",
        audio: Buffer.from(
          frame.buffer,
          frame.byteOffset,
          frame.byteLength,
        ).toString("base64"),
      });
    }
  }

  async #openSocket(): Promise<void> {
    const apiKey = this.#cfg.apiKey.trim();
    if (!apiKey) {
      throw new Error("openai_missing_api_key");
    }
    const validatedProxyUrl = validateVoiceProxyUrl(this.#cfg.proxyUrl, {
      trustedSystemProxyToken: this.#cfg.trustedSystemProxyToken,
    });
    const model = this.#cfg.model?.trim() || "gpt-live-1.1";
    const rawUrl =
      this.#cfg.webSocketUrl?.trim() ||
      `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("openai_invalid_url");
    }
    if (!isAllowedOpenAiRealtimeEndpoint(parsed, this.#cfg)) {
      throw new Error("openai_disallowed_endpoint");
    }
    if (validatedProxyUrl && parsed.protocol !== "wss:") {
      throw new Error("realtime_invalid_proxy_url");
    }

    const ws = await TlsWebSocketClient.connect({
      url: parsed.toString(),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "OpenAI-Beta": "realtime=v1",
      },
      proxyUrl: validatedProxyUrl,
      handshakeTimeoutMs: this.#cfg.handshakeTimeoutMs ?? 6_000,
      allowInsecureLoopbackWsForTesting:
        this.#cfg.loopbackTestToken === SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
    });

    if (this.#closed) {
      ws.abort();
      throw new Error("openai_realtime_closed");
    }
    const prev = this.#client;
    this.#client = ws;
    if (prev && prev !== ws) {
      prev.abort();
    }

    // Pin all socket listeners to `this.#client === ws` so stale sockets from
    // prior hibernate/reconnect generations can NEVER inject events [P1-3].
    ws.on("text", (raw: string) => {
      if (this.#closed || this.#client !== ws) return;
      this.#handleServerText(raw);
    });
    ws.on("close", (info: { readonly code?: number }) => {
      if (this.#client !== ws) return;
      this.#client = undefined;
      this.#disconnectInput();
      if (!this.#closed && !this.#hibernated && info?.code !== 1000) {
        void this.#scheduleReconnect();
      }
    });
    ws.on("error", (err: unknown) => {
      if (this.#closed || this.#client !== ws) return;
      const code =
        err instanceof TlsWebSocketError ? err.code : "openai_socket_error";
      this.#cb.onError(code, true);
    });

    this.#sendEvent({
      type: "session.update",
      session: {
        modalities: ["text", "audio"],
        instructions:
          this.#cfg.instructions?.trim() || DEFAULT_REALTIME_INSTRUCTIONS,
        voice: this.#cfg.voice?.trim() || "marin",
        input_audio_format: "pcm16",
        output_audio_format: "pcm16",
        input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: 250,
          silence_duration_ms: 550,
        },
        tools: OPENAI_REALTIME_TOOLS,
        tool_choice: "auto",
      },
    });
  }

  async #scheduleReconnect(): Promise<void> {
    if (
      this.#closed ||
      this.#hibernated ||
      this.#reconnecting ||
      this.#reconnectAttempts >= this.#maxReconnectAttempts
    ) {
      return;
    }
    this.#reconnecting = true;
    this.#reconnectAttempts += 1;
    const backoffMs = 200 * 2 ** (this.#reconnectAttempts - 1);
    await new Promise((r) => setTimeout(r, backoffMs));
    this.#reconnecting = false;
    if (this.#closed || this.#hibernated || this.#client?.isOpen) return;
    try {
      await this.connect();
    } catch (err) {
      this.#cb.onError(
        err instanceof Error ? err.message : "openai_reconnect_failed",
        this.#reconnectAttempts < this.#maxReconnectAttempts,
      );
    }
  }

  #recordEventId(eventId: unknown, isMediaDelta: boolean): boolean {
    if (typeof eventId !== "string" || eventId.trim().length === 0) {
      return true;
    }
    const id = eventId.trim();
    if (isMediaDelta) {
      if (this.#seenMediaDeltaEventIds.has(id)) {
        return false;
      }
      this.#seenMediaDeltaEventIds.add(id);
      this.#seenMediaDeltaEventOrder.push(id);
      if (this.#seenMediaDeltaEventOrder.length > MAX_MEDIA_DELTA_EVENT_IDS) {
        const oldest = this.#seenMediaDeltaEventOrder.shift();
        if (oldest) this.#seenMediaDeltaEventIds.delete(oldest);
      }
      return true;
    }
    if (this.#seenControlEventIds.has(id)) {
      return false;
    }
    this.#seenControlEventIds.add(id);
    this.#seenControlEventOrder.push(id);
    if (this.#seenControlEventOrder.length > MAX_CONTROL_EVENT_IDS) {
      const oldest = this.#seenControlEventOrder.shift();
      if (oldest) this.#seenControlEventIds.delete(oldest);
    }
    return true;
  }

  #recordCallId(callId: string): boolean {
    if (this.#dispatchedCallIds.has(callId)) {
      return false;
    }
    this.#dispatchedCallIds.add(callId);
    this.#dispatchedCallOrder.push(callId);
    if (this.#dispatchedCallOrder.length > MAX_DISPATCHED_CALL_IDS) {
      const oldest = this.#dispatchedCallOrder.shift();
      if (oldest) this.#dispatchedCallIds.delete(oldest);
    }
    return true;
  }

  #disconnectInput(reason = "voice_socket_closed"): void {
    this.#input.resetSocket();
    this.#activeResponseId = undefined;
    this.#activeAssistantItemId = undefined;
    this.#emittedAudioBytesForItem = 0;
    this.#responseInputId = undefined;
    this.#lastInputId = undefined;
    this.#latestUserTranscript = "";
    this.#chunker.reset();
    this.#authorizer.revokeAll();
    this.#toolQueue.cancelAllPending();
    this.#abortInFlightTools(reason);
  }

  #isCurrentOutput(responseId: unknown): boolean {
    return (
      typeof responseId === "string" &&
      responseId === this.#activeResponseId &&
      this.#responseInputId === this.#lastInputId
    );
  }

  #handleServerText(raw: string): void {
    if (this.#closed) return;
    let evt: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      evt = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof evt.type === "string" ? evt.type : "";
    const isMediaDelta =
      type === "response.audio.delta" ||
      type === "response.output_audio.delta" ||
      type === "conversation.item.input_audio_transcription.delta";
    if (!this.#recordEventId(evt.event_id, isMediaDelta)) {
      return;
    }

    switch (type) {
      case "input_audio_buffer.speech_started":
      case "input_audio_buffer.committed":
      case "conversation.item.input_audio_transcription.delta":
      case "conversation.item.input_audio_transcription.failed":
      case "conversation.item.input_audio_transcription.completed": {
        const input = this.#input.accept(
          evt,
          this.#cb.isInputSuppressed?.() === true,
        );
        if (!input) return;
        if (input.kind === "suppressed") {
          this.#authorizer.revokeAll();
          this.#latestUserTranscript = "";
          return;
        }
        if (input.kind === "start" || input.kind === "commit") {
          if (input.kind === "commit" && !input.startsInput) return;
          this.#touchActivity();
          this.#toolQueue.cancelAllPending();
          this.#latestUserTranscript = "";
          this.#lastInputId = input.id;
          this.#authorizer.onSpeechStarted(input.id);
          if (input.kind === "start") this.#cb.onSpeechStarted();
          return;
        }
        if (input.kind === "final") {
          const granted = this.#authorizer.grantFromFinalHumanTranscript({
            sessionId: this.#cb.sessionId,
            generation: this.#cb.generation,
            inputItemId: input.id,
            transcript: input.text,
          });
          if (!granted) return;
          if (this.#lastInputId !== input.id)
            this.#toolQueue.cancelAllPending();
          // Some services create the response after commit but before final.
          if (this.#activeResponseId && this.#responseInputId === input.id) {
            this.#authorizer.bindActiveGrantToResponse(
              this.#activeResponseId,
              input.id,
            );
          }
          this.#lastInputId = input.id;
          this.#latestUserTranscript = input.text;
        }
        this.#cb.onTranscript(input.text, input.kind === "final");
        return;
      }
      case "response.created": {
        const resp = evt.response as Record<string, unknown> | undefined;
        const id = this.#input.claimResponseId(resp?.id);
        if (!id) return;
        this.#activeResponseId = id;
        const metadata = resp?.metadata as Record<string, unknown> | undefined;
        this.#responseInputId =
          metadata?.tools === "none" || typeof metadata?.update_id === "string"
            ? undefined
            : this.#lastInputId;
        if (this.#responseInputId) {
          this.#authorizer.bindActiveGrantToResponse(id, this.#responseInputId);
        }
        break;
      }
      case "response.output_item.added": {
        if (!this.#isCurrentOutput(evt.response_id)) return;
        const item = evt.item as Record<string, unknown> | undefined;
        if (item && item.type === "message" && typeof item.id === "string") {
          this.#activeAssistantItemId = item.id;
          this.#emittedAudioBytesForItem = 0;
        }
        break;
      }
      case "response.audio.delta":
      case "response.output_audio.delta": {
        if (!this.#isCurrentOutput(evt.response_id)) return;
        const b64 = typeof evt.delta === "string" ? evt.delta : "";
        if (!b64) break;
        this.#touchActivity();
        const pcm = new Uint8Array(Buffer.from(b64, "base64"));
        const even = pcm.byteLength & ~1;
        if (even >= 2) {
          if (typeof evt.item_id === "string") {
            this.#activeAssistantItemId = evt.item_id;
          }
          this.#emittedAudioBytesForItem += even;
          this.#cb.onAudioDelta(
            even === pcm.byteLength ? pcm : pcm.subarray(0, even),
          );
        }
        break;
      }
      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done":
      case "response.text.done": {
        if (!this.#isCurrentOutput(evt.response_id)) return;
        const text =
          typeof evt.transcript === "string"
            ? evt.transcript.trim()
            : typeof evt.text === "string"
              ? evt.text.trim()
              : "";
        if (text) {
          this.#cb.onAssistantText(text);
        }
        break;
      }
      case "response.function_call_arguments.done": {
        this.#touchActivity();
        const callId =
          typeof evt.call_id === "string" ? evt.call_id.trim() : "";
        const name = typeof evt.name === "string" ? evt.name.trim() : "";
        const respId = evt.response_id;
        if (typeof respId !== "string" || respId !== this.#activeResponseId)
          return;
        const argsRaw =
          typeof evt.arguments === "string" ? evt.arguments : "{}";
        if (callId && name && this.#recordCallId(callId)) {
          void this.#dispatchFunctionCall(respId, callId, name, argsRaw);
        }
        break;
      }
      case "response.done": {
        const resp = evt.response as Record<string, unknown> | undefined;
        const id = resp?.id ?? evt.response_id;
        if (!id || id !== this.#activeResponseId) return;
        this.#activeResponseId = undefined;
        this.#responseInputId = undefined;
        break;
      }
      case "error": {
        const errObj = evt.error as Record<string, unknown> | undefined;
        const code =
          typeof errObj?.code === "string"
            ? errObj.code
            : "openai_realtime_error";
        this.#cb.onError(code, false);
        break;
      }
      default:
        break;
    }
  }

  async #dispatchFunctionCall(
    responseId: string,
    callId: string,
    name: string,
    argsJson: string,
  ): Promise<void> {
    // Strict tool-name whitelist: NEVER coerce unknown tool names to `skydive_act` [P1-2].
    if (
      name !== "skydive_act" &&
      name !== "skydive_guide" &&
      name !== "skydive_stop"
    ) {
      this.#sendToolOutput(
        callId,
        JSON.stringify({
          ok: false,
          status: "rejected_unknown_tool",
          reason: "unknown_tool",
        }),
      );
      return;
    }

    let parsedArgs: Record<string, unknown>;
    try {
      const candidate = JSON.parse(argsJson) as unknown;
      if (
        candidate &&
        typeof candidate === "object" &&
        !Array.isArray(candidate)
      ) {
        parsedArgs = candidate as Record<string, unknown>;
      } else {
        throw new Error("invalid_object");
      }
    } catch {
      this.#sendToolOutput(
        callId,
        JSON.stringify({ ok: false, error: "invalid_tool_arguments" }),
        false,
      );
      return;
    }

    const rawUserRequested = parsedArgs.user_requested_action;
    const activeTranscript = this.#authorizer.activeGrantTranscript ?? "";
    const userRequested =
      name === "skydive_guide"
        ? true
        : rawUserRequested === true ||
          rawUserRequested === "true" ||
          hasExplicitDesktopActionIntent(activeTranscript);
    // Never let authorize bind a later user's grant to a previous response,
    // including stop, which the shared authorizer treats specially.
    const inputId = this.#responseInputId;
    if (responseId !== this.#activeResponseId || inputId !== this.#lastInputId)
      return;
    if (
      !inputId ||
      !this.#authorizer.bindActiveGrantToResponse(responseId, inputId)
    ) {
      this.#sendToolOutput(
        callId,
        JSON.stringify({
          ok: false,
          status: "rejected_unsolicited_tool_call",
          reason: "missing_final_human_transcript",
        }),
      );
      return;
    }
    const approvedUserMode = this.#cb.getUserMode();
    const auth = this.#authorizer.authorize({
      sessionId: this.#cb.sessionId,
      generation: this.#cb.generation,
      responseId,
      inputItemId: inputId,
      callId,
      toolName: name,
      userMode: approvedUserMode,
      requestedMode:
        typeof parsedArgs.mode === "string"
          ? (parsedArgs.mode as SkydiveMode)
          : undefined,
      userRequestedAction: userRequested,
    });
    if (!auth.authorized) {
      this.#sendToolOutput(
        callId,
        JSON.stringify({
          ok: false,
          status: "rejected_unsolicited_tool_call",
          reason: auth.reason,
        }),
      );
      return;
    }

    if (name === "skydive_stop") {
      this.#authorizer.revokeAll();
      this.#cb.onStopRequested("user_stop");
      this.#sendToolOutput(callId, JSON.stringify({ ok: true, stopped: true }));
      return;
    }

    if (!auth.effectiveMode) {
      this.#sendToolOutput(
        callId,
        JSON.stringify({
          ok: false,
          status: "rejected_unsolicited_tool_call",
          reason: "mode_denied",
        }),
      );
      return;
    }

    const instruction =
      typeof parsedArgs.instruction === "string"
        ? parsedArgs.instruction.trim()
        : "";
    if (!instruction) {
      this.#sendToolOutput(
        callId,
        JSON.stringify({ ok: false, error: "missing_instruction" }),
        false,
      );
      return;
    }

    const effectiveMode = auth.effectiveMode;
    const queuedResult = await this.#toolQueue.enqueue(
      {
        sessionId: this.#cb.sessionId,
        generation: this.#cb.generation,
        responseId,
        callId,
      },
      async () => {
        // A queued tool is scoped to the user's original mode, even on upgrades.
        if (this.#cb.getUserMode() !== approvedUserMode) {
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
          return await this.#cb.onExecuteTurn({
            callId,
            instruction,
            mode: effectiveMode,
            signal: toolAbort.signal,
          });
        } finally {
          this.#inFlightToolAborts.delete(toolAbort);
        }
      },
    );
    if (this.#closed || queuedResult.stale) return;
    this.#authorizer.revokeAll();
    const { output, requestReply } = prepareVoiceTurnResponse(
      queuedResult.value,
    );
    const quote = this.#latestUserTranscript.slice(0, 120);
    const formatted =
      requestReply && quote
        ? `${output}\n\nReply briefly in the language of "${quote}" if there is an answer, done_summary, or pending_confirm. Never announce internal errors.`
        : output;
    this.#sendToolOutput(callId, formatted, requestReply);
  }

  #sendToolOutput(callId: string, output: string, requestReply = true): void {
    if (this.#closed || !this.#client?.isOpen) return;
    this.#sendEvent({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output,
      },
    });
    if (requestReply) this.#sendEvent({ type: "response.create" });
  }

  #sendEvent(payload: Record<string, unknown>): void {
    if (this.#closed || !this.#client?.isOpen) return;
    try {
      this.#client.sendText(JSON.stringify(payload));
    } catch (err) {
      this.#logger.warn("skydive.voice.openai_send_failed", {
        code: err instanceof Error ? err.message : "send_failed",
      });
    }
  }

  #touchActivity(): void {
    this.#lastActivityAtMs = performance.now();
    this.#armIdleTimer();
  }

  #armIdleTimer(delayMs = this.#idleSleepMs): void {
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      if (
        this.#closed ||
        this.hasActiveResponse ||
        this.#inFlightToolAborts.size > 0
      ) {
        if (!this.#closed) this.#armIdleTimer();
        return;
      }
      const remaining =
        this.#idleSleepMs - (performance.now() - this.#lastActivityAtMs);
      if (remaining <= 0) {
        this.#hibernateForIdle();
      } else {
        this.#armIdleTimer(Math.ceil(remaining));
      }
    }, delayMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #hibernateForIdle(): void {
    if (this.#closed || this.#hibernated) return;
    this.#hibernated = true;
    const c = this.#client;
    this.#client = undefined;
    this.#disconnectInput();
    if (c) {
      void c.close(1000, 150).catch(() => c.abort());
    }
    this.#logger.info("skydive.voice.idle_media_sleep", {
      provider: "openai",
      idle_ms: this.#idleSleepMs,
    });
    this.#cb.onIdleSleep?.();
  }
}

/**
 * Wraps `XaiRealtimeVoiceSession` behind the unified `RealtimeVoiceProvider`
 * interface with strict endpoint/proxy validation, session-identity pinning,
 * wake pre-roll buffering, and 60s static-silence hibernation [D3-05].
 */
export class XaiRealtimeVoiceProviderAdapter implements RealtimeVoiceProvider {
  readonly providerId = "xai" as const;
  readonly #cfg: RealtimeVoiceEndpointConfig;
  readonly #cb: RealtimeVoiceProviderCallbacks;
  readonly #logger: SkydiveLogger;
  readonly #idleSleepMs: number;
  readonly #frameDiffThreshold: number;

  #session: XaiRealtimeVoiceSession | undefined;
  #connecting: Promise<void> | undefined;
  #closed = false;
  #hibernated = false;
  #lastActivityAtMs = performance.now();
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #wakePreRollChunks: Uint8Array[] = [];
  #wakePreRollBytes = 0;
  #pendingWakeCommit: boolean | undefined;

  constructor(
    cfg: RealtimeVoiceEndpointConfig,
    callbacks: RealtimeVoiceProviderCallbacks,
  ) {
    const untrustedFlags = cfg as {
      readonly allowCustomEndpoint?: unknown;
      readonly allowInsecureLoopbackWsForTesting?: unknown;
    };
    if (
      untrustedFlags.allowCustomEndpoint ||
      (untrustedFlags.allowInsecureLoopbackWsForTesting &&
        cfg.loopbackTestToken !== SKYDIVE_LOOPBACK_WS_TEST_TOKEN)
    ) {
      throw new Error("xai_disallowed_endpoint");
    }
    validateVoiceProxyUrl(cfg.proxyUrl, {
      trustedSystemProxyToken: cfg.trustedSystemProxyToken,
    });
    this.#cfg = cfg;
    this.#cb = callbacks;
    this.#logger = callbacks.logger ?? createNoopLogger();
    this.#idleSleepMs = Math.max(
      1_000,
      cfg.idleSleepMs ?? DEFAULT_REALTIME_IDLE_SLEEP_MS,
    );
    this.#frameDiffThreshold =
      cfg.visualFrameDiffThreshold ?? DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD;
  }

  get rawXaiSession(): XaiRealtimeVoiceSession | undefined {
    return this.#session;
  }

  get isConnected(): boolean {
    return Boolean(this.#session?.isConnected) && !this.#closed;
  }

  get isConnecting(): boolean {
    return (
      (this.#connecting !== undefined ||
        Boolean(this.#session?.isConnecting)) &&
      !this.#closed
    );
  }

  get isHibernatedForIdle(): boolean {
    return this.#hibernated && !this.#closed;
  }

  get hasActiveResponse(): boolean {
    return Boolean(this.#session?.hasActiveResponse) && !this.#closed;
  }

  shouldForwardVisualFrame(lumaDiffRatio: number): boolean {
    return (
      Number.isFinite(lumaDiffRatio) &&
      lumaDiffRatio >= this.#frameDiffThreshold &&
      !this.#hibernated &&
      !this.#closed
    );
  }

  async connect(): Promise<void> {
    if (this.#closed) {
      throw new Error("xai_socket_closed");
    }
    if (this.#session?.isConnected) return;
    if (this.#connecting) return this.#connecting;

    const task = (async () => {
      if (!this.#session) {
        this.#session = this.#buildSession();
      }
      await this.#session.connect();
      this.#hibernated = false;
      this.#touchActivity();
      this.#flushWakePreRoll();
    })();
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
    if (this.#closed) return;
    const evenBytes = pcm24k.byteLength & ~1;
    if (evenBytes < 2) return;
    const slice =
      evenBytes === pcm24k.byteLength ? pcm24k : pcm24k.subarray(0, evenBytes);
    const voiced = computeDbfs(slice) >= SILENCE_DBFS_THRESHOLD;
    if (voiced) {
      this.#touchActivity();
    }
    if (!this.#session?.isConnected) {
      if (
        (this.#hibernated || this.#connecting !== undefined) &&
        (voiced || this.#wakePreRollBytes > 0)
      ) {
        this.#enqueueWakePreRoll(slice);
        if (this.#hibernated && !this.#connecting) {
          this.#session = this.#buildSession();
          void this.connect().catch((err) => {
            this.#zeroWakePreRoll();
            this.#pendingWakeCommit = undefined;
            this.#cb.onError(
              err instanceof Error ? err.message : "xai_wake_failed",
              true,
            );
          });
        }
      }
      return;
    }
    this.#session.sendMicPcm16(slice);
  }

  handleAudioEnd(commit: boolean): void {
    if (this.#closed) {
      this.#zeroWakePreRoll();
      return;
    }
    if (!commit) {
      this.#zeroWakePreRoll();
      this.#pendingWakeCommit = undefined;
      this.#session?.handleAudioEnd(false);
      return;
    }
    if (!this.#session?.isConnected) {
      if (this.#connecting !== undefined || this.#wakePreRollBytes > 0) {
        this.#pendingWakeCommit = true;
      }
      return;
    }
    this.#touchActivity();
    this.#session.handleAudioEnd(true);
  }

  invalidatePendingInput(reason?: "continue" | "user_takeover"): void {
    if (this.#closed) return;
    this.#zeroWakePreRoll();
    this.#pendingWakeCommit = undefined;
    this.#session?.invalidatePendingInput(reason);
  }

  bargeIn(options?: { readonly localSpeech?: boolean }): void {
    if (this.#closed) return;
    this.#touchActivity();
    this.#session?.bargeIn(options);
  }

  note(text: string): void {
    if (this.#closed) return;
    this.#session?.note(text);
  }

  abort(): void {
    this.#closed = true;
    this.#clearIdleTimer();
    this.#zeroWakePreRoll();
    this.#pendingWakeCommit = undefined;
    const s = this.#session;
    this.#session = undefined;
    s?.abort();
  }

  async close(timeoutMs = 200): Promise<void> {
    this.#closed = true;
    this.#clearIdleTimer();
    this.#zeroWakePreRoll();
    this.#pendingWakeCommit = undefined;
    const s = this.#session;
    this.#session = undefined;
    if (s) {
      await s.close(timeoutMs);
    }
  }

  #enqueueWakePreRoll(slice: Uint8Array): void {
    if (this.#wakePreRollBytes + slice.byteLength > MAX_WAKE_PREROLL_BYTES) {
      return;
    }
    const copy = new Uint8Array(slice.byteLength);
    copy.set(slice);
    this.#wakePreRollChunks.push(copy);
    this.#wakePreRollBytes += copy.byteLength;
  }

  #zeroWakePreRoll(): void {
    for (const c of this.#wakePreRollChunks) {
      c.fill(0);
    }
    this.#wakePreRollChunks = [];
    this.#wakePreRollBytes = 0;
  }

  #flushWakePreRoll(): void {
    if (this.#closed || !this.#session?.isConnected) return;
    if (this.#wakePreRollChunks.length > 0) {
      const pending = this.#wakePreRollChunks;
      this.#wakePreRollChunks = [];
      this.#wakePreRollBytes = 0;
      for (const chunk of pending) {
        this.#session.sendMicPcm16(chunk);
        chunk.fill(0);
      }
    }
    const pendingCommit = this.#pendingWakeCommit;
    this.#pendingWakeCommit = undefined;
    if (pendingCommit !== undefined) {
      this.#session.handleAudioEnd(pendingCommit);
    }
  }

  #buildSession(): XaiRealtimeVoiceSession {
    const validatedProxyUrl = validateVoiceProxyUrl(this.#cfg.proxyUrl, {
      trustedSystemProxyToken: this.#cfg.trustedSystemProxyToken,
    });
    const holder: { current?: XaiRealtimeVoiceSession } = {};
    const isCurrent = (): boolean =>
      !this.#closed &&
      holder.current !== undefined &&
      this.#session === holder.current;

    const created = new XaiRealtimeVoiceSession({
      sessionId: this.#cb.sessionId,
      generation: this.#cb.generation,
      apiKey: this.#cfg.apiKey,
      webSocketUrl: this.#cfg.webSocketUrl,
      model: this.#cfg.model,
      voice: this.#cfg.voice,
      proxyUrl: validatedProxyUrl,
      instructions: this.#cfg.instructions,
      handshakeTimeoutMs: this.#cfg.handshakeTimeoutMs,
      sessionTimeoutMs: this.#cfg.sessionTimeoutMs,
      allowInsecureLoopbackWsForTesting:
        this.#cfg.loopbackTestToken === SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
      logger: this.#logger,
      getUserMode: this.#cb.getUserMode,
      getPlayedMs: this.#cb.getPlayedMs,
      onAudioDelta: (pcm) => {
        if (!isCurrent()) return;
        this.#touchActivity();
        this.#cb.onAudioDelta(pcm);
      },
      isInputSuppressed: () =>
        !isCurrent() || this.#cb.isInputSuppressed?.() === true,
      onSpeechStarted: () => {
        if (!isCurrent()) return;
        this.#touchActivity();
        this.#cb.onSpeechStarted();
      },
      onTranscript: (text, isFinal) => {
        if (!isCurrent()) return;
        this.#cb.onTranscript(text, isFinal);
      },
      onAssistantText: (text) => {
        if (!isCurrent()) return;
        this.#cb.onAssistantText(text);
      },
      onConversation: (user, reply) => {
        if (!isCurrent()) return;
        this.#cb.onConversation?.(user, reply);
      },
      onExecuteTurn: async (req) => {
        if (!isCurrent()) {
          return {
            turnId: `stale-${req.callId}`,
            ok: false,
            cancelledReason: "voice_session_superseded",
            records: [],
            parseErrors: [],
            error: "voice_session_superseded",
          };
        }
        return this.#cb.onExecuteTurn(req);
      },
      onStopRequested: (reason) => {
        if (!isCurrent()) return;
        this.#cb.onStopRequested(reason);
      },
      onError: (err: XaiRealtimeError) => {
        if (!isCurrent()) return;
        this.#cb.onError(err.code, err.retryable);
      },
    });
    holder.current = created;
    return created;
  }

  #touchActivity(): void {
    this.#lastActivityAtMs = performance.now();
    this.#armIdleTimer();
  }

  #armIdleTimer(delayMs = this.#idleSleepMs): void {
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      if (this.#closed || this.hasActiveResponse) {
        if (!this.#closed) this.#armIdleTimer();
        return;
      }
      const remaining =
        this.#idleSleepMs - (performance.now() - this.#lastActivityAtMs);
      if (remaining <= 0) {
        this.#hibernated = true;
        const s = this.#session;
        this.#session = undefined;
        if (s) {
          void s.close(150).catch(() => s.abort());
        }
        this.#logger.info("skydive.voice.idle_media_sleep", {
          provider: "xai",
          idle_ms: this.#idleSleepMs,
        });
        this.#cb.onIdleSleep?.();
      } else {
        this.#armIdleTimer(Math.ceil(remaining));
      }
    }, delayMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }
}

export function createRealtimeVoiceProvider(
  config: RealtimeVoiceEndpointConfig & { readonly provider: string },
  callbacks: RealtimeVoiceProviderCallbacks,
): RealtimeVoiceProvider {
  if (config.provider === "xai") {
    return new XaiRealtimeVoiceProviderAdapter(config, callbacks);
  }
  if (config.provider === "openai") {
    return new OpenAiRealtimeVoiceProvider(config, callbacks);
  }
  if (config.provider === "gemini") {
    let callCounter = 0;
    const onModelActionLine: GeminiLiveProviderCallbacks["onModelActionLine"] =
      callbacks.onModelActionLine ??
      (async (event: GeminiGatedActionLineEvent) => {
        if (!event.allowed || !event.parsed.ok) {
          return;
        }
        const verb = event.parsed.command.verb.trim().toLowerCase();
        if (verb === "stop" || verb === "cancel") {
          callbacks.onStopRequested("user_stop");
          return;
        }
        if (callbacks.onExecuteDirectActionLine) {
          await callbacks.onExecuteDirectActionLine(event);
          return;
        }
        callCounter += 1;
        await callbacks.onExecuteTurn({
          callId: `gemini-action-${String(callCounter)}`,
          instruction: event.rawLine,
          mode: callbacks.getUserMode(),
        });
      });

    return new GeminiLiveVoiceProvider(
      {
        apiKey: config.apiKey,
        webSocketUrl: config.webSocketUrl,
        includeApiKeyQueryParam: config.includeApiKeyQueryParam,
        model: config.model,
        voice: config.voice,
        responseModalities: config.responseModalities,
        temperature: config.temperature,
        instructions: config.instructions,
        proxyUrl: config.proxyUrl,
        trustedSystemProxyToken: config.trustedSystemProxyToken,
        loopbackTestToken: config.loopbackTestToken,
        handshakeTimeoutMs: config.handshakeTimeoutMs,
        visualFrameDiffThreshold: config.visualFrameDiffThreshold,
        videoMinIntervalMs: config.videoMinIntervalMs,
        videoHeartbeatMs: config.videoHeartbeatMs,
        contextWindowTargetTokens: config.contextWindowTargetTokens,
        initialResumptionHandle: config.initialResumptionHandle,
        maxReconnectAttempts: config.maxReconnectAttempts,
        reconnectBaseDelayMs: config.reconnectBaseDelayMs,
        socketFactory: config.socketFactory,
        now: config.now,
      },
      {
        sessionId: callbacks.sessionId,
        generation: callbacks.generation,
        logger: callbacks.logger,
        getUserMode: callbacks.getUserMode,
        onAudioDelta: callbacks.onAudioDelta,
        isInputSuppressed: callbacks.isInputSuppressed,
        onSpeechStarted: callbacks.onSpeechStarted,
        onTranscript: callbacks.onTranscript,
        onAssistantText: callbacks.onAssistantText,
        onConversation: callbacks.onConversation,
        onStopRequested: callbacks.onStopRequested,
        onError: callbacks.onError,
        safetyGate: callbacks.safetyGate,
        getSafetyContext: callbacks.getSafetyContext,
        onModelActionLine,
        onApprovedActionLine: callbacks.onApprovedActionLine,
        onInterrupted: callbacks.onInterrupted,
        onTurnComplete: callbacks.onTurnComplete,
        onSetupComplete: callbacks.onSetupComplete,
        onSessionResumptionHandle: callbacks.onSessionResumptionHandle,
      },
    );
  }
  throw new Error(`realtime_provider_${String(config.provider)}_not_enabled`);
}

export interface VoiceTrackTransitionContext {
  readonly previousTrack: VoiceTrackId;
  readonly nextTrack: VoiceTrackId;
  readonly epoch: number;
}

export interface VoiceSessionOwnerSnapshot {
  readonly activeTrack: VoiceTrackId;
  readonly epoch: number;
  readonly switching: boolean;
  readonly teardownAckCount: number;
  readonly pcmZeroedCount: number;
}

/**
 * Global single-owner mutex across Option C's 3 voice tracks (`cloud-live`,
 * `local-sidecar`, `native`, plus `off`) [D2-05]:
 * Enforces `cancelOldTrack() -> await TeardownAck -> zeroPcmBuffers() -> startNewTrack(nextEpoch)`
 * through a strict FIFO actor queue so two voice tracks can NEVER capture the
 * microphone or emit overlapping TTS concurrently.
 */
export class VoiceSessionOwner {
  #activeTrack: VoiceTrackId;

  constructor(initial: VoiceTrackId = "off") {
    this.#activeTrack = initial;
  }
  #epoch = 0;
  #switching = false;
  #teardownAckCount = 0;
  #pcmZeroedCount = 0;
  #queue: Promise<void> = Promise.resolve();

  get activeTrack(): VoiceTrackId {
    return this.#activeTrack;
  }

  get epoch(): number {
    return this.#epoch;
  }

  get isSwitching(): boolean {
    return this.#switching;
  }

  snapshot(): VoiceSessionOwnerSnapshot {
    return {
      activeTrack: this.#activeTrack,
      epoch: this.#epoch,
      switching: this.#switching,
      teardownAckCount: this.#teardownAckCount,
      pcmZeroedCount: this.#pcmZeroedCount,
    };
  }

  async switchTrack(params: {
    readonly nextTrack: VoiceTrackId;
    readonly cancelAndTeardownOldTrack: (
      ctx: VoiceTrackTransitionContext,
    ) => Promise<void>;
    readonly zeroPcmBuffers: () => void;
    readonly startNewTrack: (
      ctx: VoiceTrackTransitionContext,
    ) => Promise<void> | void;
    readonly shouldActivateNewTrack?: () => boolean;
  }): Promise<VoiceSessionOwnerSnapshot> {
    const run = async (): Promise<VoiceSessionOwnerSnapshot> => {
      this.#switching = true;
      const previousTrack = this.#activeTrack;
      this.#epoch += 1;
      const nextEpoch = this.#epoch;
      const ctx: VoiceTrackTransitionContext = {
        previousTrack,
        nextTrack: params.nextTrack,
        epoch: nextEpoch,
      };
      try {
        try {
          // Step 1: Cancel old track and await deterministic teardown ACK.
          // Do NOT mark `#activeTrack = "off"` before teardown succeeds so a
          // teardown error preserves `previousTrack` for subsequent retries [P1-6].
          await params.cancelAndTeardownOldTrack(ctx);
          this.#teardownAckCount += 1;
        } catch (err) {
          // Always zero pre-swap PCM buffers fail-closed even on teardown error!
          params.zeroPcmBuffers();
          this.#pcmZeroedCount += 1;
          throw err;
        }

        this.#activeTrack = "off";

        // Step 2: Zero all pre-swap PCM buffers so local audio never leaks across tracks.
        params.zeroPcmBuffers();
        this.#pcmZeroedCount += 1;

        // Step 3: If controller was closed concurrently while awaiting teardown,
        // stay cleanly in `"off"` without resurrecting [P1-5].
        if (params.shouldActivateNewTrack && !params.shouldActivateNewTrack()) {
          this.#switching = false;
          return this.snapshot();
        }

        // Step 4: Activate new track under incremented epoch.
        await params.startNewTrack(ctx);
        this.#activeTrack = params.nextTrack;
        this.#switching = false;
        return this.snapshot();
      } finally {
        this.#switching = false;
      }
    };

    const resultPromise = this.#queue.then(run, run);
    this.#queue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }
}

/**
 * Explicit sample-rate conversion boundary between Swift companion (24 kHz
 * mono PCM16) and local speech/TTS sidecars (`16 kHz` SenseVoice ASR +
 * `24 kHz` MOSS-TTS) [D3-02].
 */
export class LocalSidecarAudioBridge {
  readonly #mic24kTo16k = new StreamingPcm16Resampler(
    SKYDIVE_COMPANION_MIC_SAMPLE_RATE,
    SKYDIVE_LOCAL_ASR_SAMPLE_RATE,
  );
  readonly #tts24kChunker = new Pcm16FrameChunker(1920);

  pushMic24kPcm16(pcm24k: Uint8Array): Uint8Array {
    return int16ToBytesLE(this.#mic24kTo16k.pushBytes(pcm24k));
  }

  flushMic16kPcm16(): Uint8Array {
    return int16ToBytesLE(this.#mic24kTo16k.flush());
  }

  encodeUtterance24kTo16kWav(
    pcm24k: Uint8Array,
    inputSampleRate: number = SKYDIVE_COMPANION_MIC_SAMPLE_RATE,
  ): Uint8Array {
    const pcm16k =
      inputSampleRate === SKYDIVE_LOCAL_ASR_SAMPLE_RATE
        ? pcm24k
        : resamplePcm16Bytes(
            pcm24k,
            inputSampleRate,
            SKYDIVE_LOCAL_ASR_SAMPLE_RATE,
          );
    return encodePcm16ToWav(pcm16k, SKYDIVE_LOCAL_ASR_SAMPLE_RATE, 1);
  }

  chunkTts24kPcm16(
    pcmInput: Uint8Array,
    sourceRate = SKYDIVE_LOCAL_TTS_SAMPLE_RATE,
  ): Uint8Array[] {
    const pcm24k =
      sourceRate === SKYDIVE_LOCAL_TTS_SAMPLE_RATE
        ? pcmInput
        : resamplePcm16Bytes(
            pcmInput,
            sourceRate,
            SKYDIVE_LOCAL_TTS_SAMPLE_RATE,
          );
    return this.#tts24kChunker.push(pcm24k);
  }

  flushTts24kTail(): Uint8Array | undefined {
    return this.#tts24kChunker.flush();
  }

  reset(): void {
    this.#mic24kTo16k.reset();
    this.#tts24kChunker.reset();
  }
}
