/**
 * Multi-message streaming chat client for the Fast and Slow gears (spec §7).
 *
 * Speaks OpenAI-compatible `POST {baseUrl}/chat/completions` with `stream:true`
 * and `stream_options.include_usage:true` natively across local vLLM/SGLang,
 * OpenAI, xAI, and Gemini's OpenAI-compatible endpoint, and seamlessly bridges
 * onto `ModelAdapter.planStream(...)` for non-HTTP adapters (`codex-cli`,
 * `anthropic`, `fake`, or custom in-memory adapters).
 */
import type { ObservationEvent } from "./types.js";
import { VisionQueue, type VisionCandidate } from "./vision-queue.js";
import { randomUUID } from "node:crypto";
import {
  createModelAdapter,
  SkydiveModelError,
  type FetchLike,
  type ModelAdapter,
  type ModelAdapterConfig,
  type ModelTurnUsage,
  type PlannerTurnInput,
  type SkydiveModelProvider,
  type TurnHistoryEntry,
} from "../models/adapters.js";
import { isDefaultFailoverError } from "../models/failover-adapter.js";
import {
  computeFrameBlobKey,
  FrameDedupClient,
  isValidFrameBlobKey,
} from "../models/frame-dedup.js";
import {
  resolveProviderProfile,
  type ProviderCapabilityProfile,
} from "../models/provider-matrix.js";
import {
  createSkydiveSettingsState,
  type SkydiveSettingsState,
} from "../settings/schema.js";
import {
  isValidVisionShmDescriptor,
  type VisionShmDescriptor,
} from "../protocol/types.js";
import {
  pointCommand,
  pointFormat,
  pointMessages,
  type PointGrounding,
} from "./qwen-point.js";
import { parseLiveText } from "./grammar.js";
import { resolveLiveParams, type LiveParams } from "./params.js";
import type {
  ChatContentPart,
  ChatMessage,
  LiveClock,
  LiveLogger,
  LiveModel,
  LiveSlowCompletion,
  LiveTypedChoiceResult,
  SlowCallOptions,
  SlowGeneration,
  Usage,
} from "./types.js";

export type SkydiveSettings = Partial<SkydiveSettingsState>;
export type LiveWireProtocol = "openai-chat" | "openai-responses" | "anthropic";

export interface ResolveLiveModelConfigInput {
  readonly adapterConfig?: ModelAdapterConfig;
  readonly modelConfigResolver?: (
    settings: SkydiveSettingsState,
  ) => ModelAdapterConfig;
  readonly adapter?: ModelAdapter;
  readonly settings?: SkydiveSettings;
  readonly provider?: SkydiveModelProvider | (string & {});
  readonly wireProtocol?: LiveWireProtocol;
  readonly endpointPath?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchFn?: FetchLike;
}

export interface ResolvedLiveModelConfig {
  readonly transport: "http" | "adapter";
  readonly provider: string;
  readonly wireProtocol: LiveWireProtocol;
  readonly endpointPath: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly sendPriorityHeader: boolean;
  readonly providerProfile: ProviderCapabilityProfile;
  readonly adapter?: ModelAdapter;
  readonly fetchFn?: FetchLike;
}

export type LiveModelEndpointInput = ResolveLiveModelConfigInput | ModelAdapter;

export interface LiveModelFailoverInfo {
  readonly reason: string;
  readonly error: unknown;
  readonly fromIndex: number;
  readonly toIndex: number;
}

export const DEFAULT_LIVE_MODEL_REQUEST_TIMEOUT_MS = 60_000;
const FRAME_DEDUP_AUTO_PROBE_TIMEOUT_MS = 800;
const MAX_PREENCODE_DATA_URL_BYTES = 4 * 1024 * 1024;
const PREENCODE_SPEECH_MS_THRESHOLD = 450;
const PREENCODE_STATIC_DIFF_THRESHOLD = 0.005;

export type LiveGearKind =
  | "fast"
  | "slow"
  | "slow_rescue"
  | "prefill"
  | "prefill_slow";

export interface ContextOverflowRecoveryInfo {
  readonly status: number;
  readonly responseBody: string;
  readonly messages: readonly ChatMessage[];
  readonly gear: LiveGearKind;
  readonly attempt: number;
  readonly sessionId?: string;
}

export type ContextOverflowRecoveryHandler = (
  info: ContextOverflowRecoveryInfo,
) =>
  | readonly ChatMessage[]
  | undefined
  | void
  | Promise<readonly ChatMessage[] | undefined | void>;

export interface PreencodeFrameOptions {
  /** Authorized live observation. Requires an exact image receipt. */
  readonly observation?: boolean;
  readonly signal?: AbortSignal;
  readonly mimeType?: string;
  /** True when post-action settle has completed and the loop is idle waiting on a turn. */
  readonly idlePostSettle?: boolean;
  /** True when an active task is waiting in a post-action settle window (`#waitWaker` armed). */
  readonly activeSettle?: boolean;
  /** Continuous speech duration in milliseconds (must be >= 450 ms alongside static diffRatio < 0.005). */
  readonly continuousSpeechMs?: number;
  /** Visual diff ratio between consecutive frames (must be < 0.005 during speech). */
  readonly diffRatio?: number;
  /** Optional `/v1/loads` idle probe verdict; `false` suppresses pre-encode. */
  readonly serverIdle?: boolean;
  /** Optional pre-formatted `data:image/...;base64,...` string. */
  readonly dataUrl?: string;
  /** Optional session scope override when sharing `LiveModelClient`. */
  readonly sessionId?: string;
  /** Optional priority override (`"background"` default for preencode). */
  readonly priority?: SkydivePriority;
  /** Optional native shared-memory frame descriptor (`SKYDIVE_VISION_SHM=1`). */
  readonly visionShm?: VisionShmDescriptor;
}

const ACTION_PROBE_MAX_AGE_MS = 125;

export interface PreencodeFrameResult {
  readonly ok: boolean;
  readonly status:
    | "ready"
    | "skipped_hol_guard"
    | "skipped_disabled"
    | "skipped_busy"
    | "skipped_too_large"
    | "circuit_broken"
    | "error";
  readonly httpStatus?: number;
  readonly imageId?: string;
  readonly tokens?: number;
  readonly cached?: boolean;
  readonly usedVisionShm?: boolean;
}

/**
 * HOL-blocking guard predicate for `POST /v1/vision/preencode`:
 * Admit authorized stream samples, settled frames, or static speech windows.
 * A negative load probe applies to all three.
 */
export function shouldTriggerPreencode(
  opts: PreencodeFrameOptions = {},
): boolean {
  if (opts.serverIdle === false) return false;
  if (opts.observation === true) return true;
  if (opts.idlePostSettle === true || opts.activeSettle === true) return true;
  const speechMs = opts.continuousSpeechMs;
  const diffRatio = opts.diffRatio;
  return (
    typeof speechMs === "number" &&
    Number.isFinite(speechMs) &&
    speechMs >= PREENCODE_SPEECH_MS_THRESHOLD &&
    typeof diffRatio === "number" &&
    Number.isFinite(diffRatio) &&
    diffRatio >= 0 &&
    diffRatio < PREENCODE_STATIC_DIFF_THRESHOLD
  );
}

const CONTEXT_OVERFLOW_RE =
  /context[_\s-]*(?:length|window|size)[_\s-]*(?:exceeded|overflow)|maximum context length|exceeds (?:the )?(?:available )?context|prompt is too long|too many tokens|exceeds (?:the )?max(?:imum)? (?:number of )?tokens|longer than the model'?s context|max_model_len|context_length_exceeded/i;

export function isContextOverflowErrorMessage(errText: string): boolean {
  return CONTEXT_OVERFLOW_RE.test(errText);
}

export class ContextOverflowError extends SkydiveModelError {
  readonly status: number;
  readonly responseBody: string;

  constructor(status: number, message: string, responseBody = "") {
    super("MODEL_REQUEST_FAILED", message);
    this.name = "ContextOverflowError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

export type SkydivePriority = "foreground" | "background";

export interface LiveModelCallMetrics {
  readonly ttftMs?: number;
  readonly usage?: Usage;
  readonly finishReason?: string;
  readonly elapsedMs: number;
  readonly priority: SkydivePriority;
  readonly sessionId: string;
}

export interface LiveModelCallOptions extends SlowCallOptions {
  readonly pointGrounding?: PointGrounding;
  readonly priority?: SkydivePriority;
  readonly sessionId?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
  /** Marks auxiliary single-shot calls (e.g. ROI crops) so host guards skip outer preemption reset. */
  readonly auxiliary?: boolean;
  /** Skip the secondary thinking-template (`prefill_slow`) pass when Slow Gear projects a compacted prefix. */
  readonly skipSlowPrefill?: boolean;
  readonly onMetrics?: (metrics: LiveModelCallMetrics) => void;
  readonly onContextOverflow?: ContextOverflowRecoveryHandler;
}

export interface LiveModelCallResult {
  readonly content: string;
  readonly ttftMs?: number;
  readonly usage?: Usage;
  readonly finishReason?: string;
  readonly elapsedMs: number;
  readonly priority: SkydivePriority;
  readonly sessionId: string;
}

export interface LiveModelSlowCallResult extends LiveSlowCompletion {
  readonly ttftMs?: number;
  readonly finishReason?: string;
  readonly priority: SkydivePriority;
  readonly sessionId: string;
}

export interface LiveModelStreamHandle extends AsyncIterable<string> {
  readonly metrics: LiveModelCallMetrics;
  readonly done: Promise<LiveModelCallMetrics>;
}

export interface LiveModelClientOptions extends ResolveLiveModelConfigInput {
  readonly onObservation?: (event: ObservationEvent) => void;
  readonly params?: Partial<LiveParams>;
  readonly sessionId?: string;
  /** Default `X-Skydive-Priority` header sent on interactive model calls (`"foreground"` | `"background"`). */
  readonly priority?: SkydivePriority;
  readonly fallbacks?: readonly LiveModelEndpointInput[];
  readonly fallbackAdapters?: readonly ModelAdapter[];
  readonly shouldFailover?: (err: unknown) => boolean;
  readonly onFailover?: (reason: string, info: LiveModelFailoverInfo) => void;
  readonly onContextOverflow?: ContextOverflowRecoveryHandler;
  readonly logger?: LiveLogger;
  readonly clock?: LiveClock;
  readonly detectTimeoutMs?: number;
  /**
   * Per-request HTTP fetch & SSE idle-chunk timeout in milliseconds
   * (defaults to `60_000` ms so stalled TCP/SSH tunnels fail over cleanly;
   * note: set `NO_PROXY=127.0.0.1,localhost` when routing local SSH tunnels).
   */
  readonly requestTimeoutMs?: number;
  /**
   * When `true`, compresses already-confirmed session frames into `linger-blob://<sha24>`
   * with HTTP 409 incremental resend. When `undefined` (default), auto-probes non-cloud
   * endpoint `GET /health` non-blockingly (`x-linger-frame-dedup: 1` or `linger_frame_dedup === true`).
   */
  readonly frameDedup?: boolean;
  /**
   * Explicit `chat_template_kwargs.preserve_thinking` override.
   * Defaults to `false` on `openai-chat` Qwen4 endpoints so Reflex/Arbiter
   * prefix history remains deterministic when Slow reasoning isn't persisted.
   */
  readonly preserveThinking?: boolean;
  /**
   * Optional OpenAI `image_url.detail` (`"auto" | "low" | "high"`) injected when
   * the message part does not specify its own `detail`.
   */
  readonly imageDetail?: "auto" | "low" | "high";
  /**
   * When `true`, sends `vision_shm://` descriptors + `X-Skydive-Vision-Shm: 1`
   * on loopback endpoints when a `VisionShmDescriptor` is provided.
   * When `undefined` (default), auto-detects `"vision_shm": true` on loopback `/health`.
   */
  readonly visionShm?: boolean;
}

interface SseChatDelta {
  readonly content?: unknown;
  readonly reasoning_content?: unknown;
  readonly reasoning?: unknown;
}

interface SseChatChoice {
  readonly delta?: SseChatDelta;
  readonly message?: SseChatDelta;
  readonly finish_reason?: unknown;
}

interface SseChatUsage {
  readonly prompt_tokens?: unknown;
  readonly input_tokens?: unknown;
  readonly completion_tokens?: unknown;
  readonly output_tokens?: unknown;
  readonly cached_tokens?: unknown;
  readonly cache_read_input_tokens?: unknown;
  readonly prompt_cache_hit_tokens?: unknown;
  readonly prompt_tokens_details?: {
    readonly cached_tokens?: unknown;
  };
}

interface SseChatChunk {
  readonly choices?: readonly SseChatChoice[];
  readonly usage?: SseChatUsage;
  readonly error?: {
    readonly message?: unknown;
  };
}

interface ModelsListResponse {
  readonly data?: readonly Record<string, unknown>[];
  readonly models?: readonly Record<string, unknown>[];
}

interface CallMetricsState {
  point?: PointGrounding | undefined;
  ttftMs?: number;
  usage?: Usage;
  finishReason?: string;
  readonly priority: SkydivePriority;
  readonly sessionId: string;
  readonly temperatureOverride?: number;
  readonly onContextOverflow?: ContextOverflowRecoveryHandler;
  startedAt: number;
}

class LiveHttpStatusError extends SkydiveModelError {
  readonly status: number;
  readonly responseBody: string;

  constructor(status: number, message: string, responseBody = "") {
    super("MODEL_REQUEST_FAILED", message);
    this.name = "LiveHttpStatusError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

function isModelAdapterInstance(
  value: LiveModelEndpointInput,
): value is ModelAdapter {
  return (
    typeof value === "object" &&
    value !== null &&
    "planStream" in value &&
    typeof value.planStream === "function"
  );
}

const UNICODE_DASH_RE = /[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g;
const NON_VISIBLE_ASCII_RE = /[^\x21-\x7e]+/g;

export function sanitizeLiveAsciiHeaderField(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(UNICODE_DASH_RE, "-")
    .replace(/：/g, ":")
    .replace(/／/g, "/")
    .trim()
    .replace(NON_VISIBLE_ASCII_RE, "");
}

function normalizeBaseUrl(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/\/+$/, "");
}

function messagesContainImageDataUrl(
  messages: readonly ChatMessage[],
): boolean {
  for (const msg of messages) {
    if (typeof msg.content === "string") continue;
    for (const part of msg.content) {
      if (part.type !== "image_url") continue;
      const imgUrl = part.image_url as {
        readonly url: string;
        readonly vision_shm?: VisionShmDescriptor;
      };
      if (
        imgUrl.url.startsWith("data:image/") ||
        imgUrl.vision_shm !== undefined
      ) {
        return true;
      }
    }
  }
  return false;
}

export function parseStrictTypedChoice(
  rawText: string,
  minOptionId: number,
  maxOptionId: number,
): number {
  const trimmed = rawText.trim();
  if (!/^[0-9]$/.test(trimmed)) return -1;
  const value = Number(trimmed);
  // Explicit "0" always escalates, even when minOptionId === 1 on tick 1
  // (never fabricate Action 1 when the model explicitly requested escalation).
  if (value === 0) return 0;
  return value >= minOptionId && value <= maxOptionId ? value : -1;
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  if (!baseUrl) return false;
  try {
    const rawHost = new URL(baseUrl).hostname.toLowerCase();
    const host =
      rawHost.startsWith("[") && rawHost.endsWith("]")
        ? rawHost.slice(1, -1)
        : rawHost;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
      return true;
    }
    if (host.startsWith("127.")) {
      const octets = host.split(".");
      return (
        octets.length === 4 &&
        octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)
      );
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * True only for loopback or private LAN / self-hosted local network origins
 * (`localhost`, `127.0.0.0/8`, `::1`, RFC1918 `10/8`, `172.16/12`, `192.168/16`,
 * CGNAT `100.64/10`, link-local `169.254/16`/`fe80:`, `.local`/`.lan`/`.internal`,
 * or bare single-label hostnames). Prevents sending unsolicited Bearer-authenticated
 * `/health` or `/v1/loads` probes to third-party public cloud APIs (DeepSeek,
 * OpenRouter, Groq, Together, OpenAI, Anthropic, etc.).
 */
export function isLocalOrPrivateLanBaseUrl(baseUrl: string): boolean {
  if (!baseUrl) return false;
  if (isLoopbackBaseUrl(baseUrl)) return true;
  try {
    const rawHost = new URL(baseUrl).hostname.toLowerCase();
    const host =
      rawHost.startsWith("[") && rawHost.endsWith("]")
        ? rawHost.slice(1, -1)
        : rawHost;
    if (!host) return false;
    if (
      host.endsWith(".local") ||
      host.endsWith(".lan") ||
      host.endsWith(".internal") ||
      host.endsWith(".localhost") ||
      (!host.includes(".") && !host.includes(":"))
    ) {
      return true;
    }
    if (
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd")
    ) {
      return host.includes(":");
    }
    const ipv4 = host.split(".");
    if (
      ipv4.length === 4 &&
      ipv4.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)
    ) {
      const a = Number(ipv4[0]);
      const b = Number(ipv4[1]);
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      if (a === 169 && b === 254) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function buildVisionShmUrl(descriptor: VisionShmDescriptor): string {
  if (!isValidVisionShmDescriptor(descriptor)) {
    throw new Error("Invalid VisionShmDescriptor");
  }
  return `vision_shm://${descriptor.name}?w=${String(descriptor.width)}&h=${String(descriptor.height)}&fmt=jpeg&len=${String(descriptor.len)}`;
}

function supportsFastReasoningEffortNone(
  cfg: ResolvedLiveModelConfig,
): boolean {
  const model = cfg.model.trim().replace(/^models\//i, "");
  if (!model) return false;
  if (/^(?:gpt-3\.5|gpt-4(?:\.1|o|-turbo|-vision)?)(?:$|-)/i.test(model)) {
    return false;
  }
  if (/^(?:o1|o3|o4|grok-3-mini|gemini-2\.5-pro)(?:$|-)/i.test(model)) {
    return false;
  }
  return true;
}

const THINK_OPEN_TAGS = ["<think>", "<thinking>", "<reasoning>"] as const;
const THINK_CLOSE_TAGS = ["</think>", "</thinking>", "</reasoning>"] as const;

function isPossibleTagPrefix(
  candidateLower: string,
  tags: readonly string[],
): boolean {
  for (const tag of tags) {
    if (tag.startsWith(candidateLower)) return true;
  }
  return false;
}

function matchesExactTag(
  candidateLower: string,
  tags: readonly string[],
): boolean {
  for (const tag of tags) {
    if (tag === candidateLower) return true;
  }
  return false;
}

/**
 * Streaming state machine that strips `<think>...</think>` (and `<thinking>` /
 * `<reasoning>`) blocks across arbitrary SSE chunk boundaries while immediately
 * passing through normal `<...>` text (such as `<action>` or `<div>`).
 */
class StreamingThinkStripper {
  #inThink = false;
  #pendingTag = "";

  push(chunk: string): string {
    if (chunk.length === 0) return "";
    let out = "";
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      if (this.#pendingTag.length > 0) {
        this.#pendingTag += ch;
        const lower = this.#pendingTag.toLowerCase();
        const targetTags = this.#inThink ? THINK_CLOSE_TAGS : THINK_OPEN_TAGS;
        if (matchesExactTag(lower, targetTags)) {
          this.#inThink = !this.#inThink;
          this.#pendingTag = "";
          continue;
        }
        if (isPossibleTagPrefix(lower, targetTags)) {
          continue;
        }
        const flushed = this.#pendingTag;
        this.#pendingTag = "";
        if (!this.#inThink) {
          // Re-check if the final character itself starts a new `<` tag candidate.
          if (ch === "<" && flushed.length > 1) {
            out += flushed.slice(0, -1);
            this.#pendingTag = "<";
          } else {
            out += flushed;
          }
        } else if (ch === "<") {
          this.#pendingTag = "<";
        }
        continue;
      }

      if (ch === "<") {
        this.#pendingTag = "<";
        continue;
      }

      if (!this.#inThink) {
        out += ch;
      }
    }
    return out;
  }

  flush(): string {
    if (this.#inThink) {
      this.#inThink = false;
      this.#pendingTag = "";
      return "";
    }
    const tail = this.#pendingTag;
    this.#pendingTag = "";
    return tail;
  }
}

function isDefaultAnthropicUrl(url: string): boolean {
  if (!url) return true;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "api.anthropic.com" || host.endsWith(".anthropic.com");
  } catch {
    return false;
  }
}

function normalizeGeminiOpenAiBaseUrl(url: string): string {
  if (!url) {
    return "https://generativelanguage.googleapis.com/v1beta/openai";
  }
  if (/\/v1beta$/i.test(url)) {
    return `${url}/openai`;
  }
  return url;
}

function defaultModelForProvider(provider: string): string {
  switch (provider) {
    case "openai":
      return "gpt-4.1";
    case "xai":
      return "grok-4";
    case "gemini":
      return "gemini-2.5-flash";
    case "anthropic":
      return "claude-sonnet-4-20250514";
    case "codex-cli":
      return "gpt-5";
    case "fake":
      return "fake-v1";
    default:
      return "local-model";
  }
}

function defaultEndpointForWireProtocol(
  wireProtocol: LiveWireProtocol,
): string {
  switch (wireProtocol) {
    case "anthropic":
      return "/messages";
    case "openai-responses":
      return "/responses";
    default:
      return "/chat/completions";
  }
}

function splitKnownEndpointSuffix(rawBaseUrl: string): {
  readonly baseUrl: string;
  readonly inferredProtocol?: LiveWireProtocol;
  readonly inferredEndpointPath?: string;
} {
  const clean = normalizeBaseUrl(rawBaseUrl);
  if (!clean) return { baseUrl: "" };
  for (const [suffix, proto] of [
    ["/chat/completions", "openai-chat"],
    ["/responses", "openai-responses"],
    ["/messages", "anthropic"],
  ] as const) {
    if (clean.endsWith(suffix) && clean.length > suffix.length) {
      return {
        baseUrl: clean.slice(0, -suffix.length),
        inferredProtocol: proto,
        inferredEndpointPath: suffix,
      };
    }
  }
  return { baseUrl: clean };
}

/**
 * Resolves the effective live model endpoint configuration across direct
 * options, `modelConfigResolver(settings)` (critical for BYOK endpoints where
 * `settings.baseUrl` is `""`), `adapterConfig`, `adapter`, and `settings`.
 */
export function resolveLiveModelConfig(
  input: ResolveLiveModelConfigInput,
): ResolvedLiveModelConfig {
  const fullSettings = input.settings
    ? createSkydiveSettingsState(input.settings)
    : undefined;
  const resolvedFromCallback =
    !input.adapterConfig && input.modelConfigResolver && fullSettings
      ? input.modelConfigResolver(fullSettings)
      : undefined;
  const adapterCfg = input.adapterConfig ?? resolvedFromCallback;

  const rawProvider =
    input.provider ??
    adapterCfg?.provider ??
    input.adapter?.provider ??
    input.settings?.provider ??
    "openai-compatible";
  const provider = rawProvider.trim().toLowerCase() || "openai-compatible";

  const adapterBaseUrl =
    input.adapter &&
    "baseUrl" in input.adapter &&
    typeof (input.adapter as { readonly baseUrl?: unknown }).baseUrl ===
      "string"
      ? (input.adapter as { readonly baseUrl: string }).baseUrl
      : undefined;

  const rawExplicitBaseUrl =
    normalizeBaseUrl(input.baseUrl) ||
    normalizeBaseUrl(adapterCfg?.baseUrl) ||
    normalizeBaseUrl(adapterBaseUrl) ||
    normalizeBaseUrl(input.settings?.baseUrl);

  const splitUrl = splitKnownEndpointSuffix(rawExplicitBaseUrl);
  const explicitBaseUrl = splitUrl.baseUrl;

  const rawEndpointOverride = (
    input.endpointPath ??
    adapterCfg?.endpointPath ??
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const inferredFromOverride: LiveWireProtocol | undefined =
    rawEndpointOverride.endsWith("/messages")
      ? "anthropic"
      : rawEndpointOverride.endsWith("/responses")
        ? "openai-responses"
        : rawEndpointOverride.endsWith("/chat/completions")
          ? "openai-chat"
          : undefined;

  const wireProtocol: LiveWireProtocol =
    input.wireProtocol ??
    adapterCfg?.wireProtocol ??
    inferredFromOverride ??
    splitUrl.inferredProtocol ??
    (provider === "anthropic"
      ? "anthropic"
      : provider === "openai-responses"
        ? "openai-responses"
        : "openai-chat");

  const endpointPath =
    (rawEndpointOverride.startsWith("/") ? rawEndpointOverride : "") ||
    splitUrl.inferredEndpointPath ||
    defaultEndpointForWireProtocol(wireProtocol);

  const apiKey = sanitizeLiveAsciiHeaderField(
    input.apiKey ?? adapterCfg?.apiKey ?? "",
  );
  const model =
    (
      input.model ??
      adapterCfg?.model ??
      input.adapter?.model ??
      input.settings?.modelName ??
      ""
    ).trim() || defaultModelForProvider(provider);

  const headers: Record<string, string> = {
    ...(input.headers ?? {}),
  };
  const fetchFn = input.fetchFn ?? adapterCfg?.fetchFn;

  // Non-HTTP providers (`codex-cli`, `fake`) or explicitly injected `ModelAdapter`
  // instances bridge onto `adapter.planStream(...)`. HTTP providers (including
  // `anthropic` on both default `api.anthropic.com` and any custom BYOK `baseUrl`,
  // as well as `openai-responses` `/responses`) stream natively via HTTP.
  const nonHttpProvider = provider === "codex-cli" || provider === "fake";

  if (nonHttpProvider || input.adapter !== undefined) {
    const adapter =
      input.adapter ??
      (adapterCfg
        ? createModelAdapter(adapterCfg)
        : provider === "fake" || provider === "codex-cli"
          ? createModelAdapter({
              provider,
              model,
            })
          : undefined);
    const providerProfile = resolveProviderProfile(provider, explicitBaseUrl);
    return {
      transport: adapter ? "adapter" : "http",
      provider,
      wireProtocol,
      endpointPath,
      model,
      baseUrl: explicitBaseUrl,
      apiKey,
      headers,
      sendPriorityHeader:
        adapterCfg?.sendPriorityHeader ?? isLoopbackBaseUrl(explicitBaseUrl),
      providerProfile,
      ...(adapter ? { adapter } : {}),
      ...(fetchFn ? { fetchFn } : {}),
    };
  }

  let effectiveBaseUrl = explicitBaseUrl;
  if (!effectiveBaseUrl) {
    if (wireProtocol === "anthropic" || provider === "anthropic") {
      effectiveBaseUrl = "https://api.anthropic.com/v1";
    } else if (
      wireProtocol === "openai-responses" ||
      provider === "openai" ||
      provider === "openai-responses"
    ) {
      effectiveBaseUrl = "https://api.openai.com/v1";
    } else if (provider === "xai") {
      effectiveBaseUrl = "https://api.x.ai/v1";
    } else if (provider === "gemini") {
      effectiveBaseUrl =
        "https://generativelanguage.googleapis.com/v1beta/openai";
    }
  } else if (provider === "gemini" && wireProtocol === "openai-chat") {
    effectiveBaseUrl = normalizeGeminiOpenAiBaseUrl(effectiveBaseUrl);
  }

  const providerProfile = resolveProviderProfile(provider, effectiveBaseUrl);

  return {
    transport: "http",
    provider,
    wireProtocol,
    endpointPath,
    model,
    baseUrl: effectiveBaseUrl,
    apiKey,
    headers,
    sendPriorityHeader:
      adapterCfg?.sendPriorityHeader ?? isLoopbackBaseUrl(effectiveBaseUrl),
    providerProfile,
    ...(fetchFn ? { fetchFn } : {}),
  };
}

/**
 * Matches transient network errors, gateway/server 5xx responses, and 429 rate
 * limits eligible for primary -> fallback failover before tokens are yielded.
 */
export function isLiveFailoverError(err: unknown): boolean {
  if (err instanceof ContextOverflowError) {
    return false;
  }
  if (err instanceof LiveHttpStatusError) {
    return (
      err.status === 408 ||
      err.status === 429 ||
      (err.status >= 500 && err.status <= 599)
    );
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>;
    const status =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : undefined;
    if (status !== undefined) {
      return (
        status === 408 || status === 429 || (status >= 500 && status <= 599)
      );
    }
  }
  return isDefaultFailoverError(err);
}

function usesChatTemplateThinkingKwargs(cfg: ResolvedLiveModelConfig): boolean {
  const key = cfg.providerProfile.key;
  if (key === "local-vllm" || key === "polystrata") return true;
  const provider = cfg.provider.trim().toLowerCase();
  const baseUrl = cfg.baseUrl.trim().toLowerCase();
  if (
    provider === "openai" ||
    provider === "gemini" ||
    provider === "xai" ||
    provider === "anthropic"
  ) {
    return false;
  }
  if (
    baseUrl.includes("api.openai.com") ||
    baseUrl.includes("generativelanguage.googleapis.com") ||
    baseUrl.includes("api.x.ai") ||
    baseUrl.includes("opencode.ai") ||
    cfg.apiKey.startsWith("oc_sk_")
  ) {
    return false;
  }
  return cfg.transport === "http" && baseUrl.length > 0;
}

function finiteTokenInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function parseUsagePayload(raw: SseChatUsage | undefined): Usage | undefined {
  if (!raw) return undefined;
  const prompt =
    finiteTokenInt(raw.prompt_tokens) ?? finiteTokenInt(raw.input_tokens);
  const completion =
    finiteTokenInt(raw.completion_tokens) ?? finiteTokenInt(raw.output_tokens);
  const cached =
    finiteTokenInt(raw.prompt_tokens_details?.cached_tokens) ??
    finiteTokenInt(raw.cached_tokens) ??
    finiteTokenInt(raw.cache_read_input_tokens) ??
    finiteTokenInt(raw.prompt_cache_hit_tokens);
  if (prompt === undefined && completion === undefined) return undefined;
  return {
    promptTokens: prompt ?? 0,
    completionTokens: completion ?? 0,
    ...(cached !== undefined ? { cachedTokens: cached } : {}),
  };
}

function extractThinkTags(rawContent: string): {
  readonly visibleContent: string;
  readonly extractedReasoning: string;
} {
  const extracted: string[] = [];
  let visible = rawContent.replace(
    /<(?:think|thinking|reasoning)>([\s\S]*?)<\/(?:think|thinking|reasoning)>/gi,
    (_whole, inner: string) => {
      if (inner.trim()) extracted.push(inner.trim());
      return "";
    },
  );
  const unclosed = /<(?:think|thinking|reasoning)>([\s\S]*)$/i.exec(visible);
  if (unclosed) {
    const tail = unclosed[1]?.trim();
    if (tail) extracted.push(tail);
    visible = visible.slice(0, unclosed.index);
  }
  return {
    visibleContent: visible.trim(),
    extractedReasoning: extracted.join("\n").trim(),
  };
}

function extractBalancedJsonObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return out;
}

function hasJsonObject(text: string): boolean {
  for (const candidate of extractBalancedJsonObjects(text)) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        return true;
      }
    } catch {
      // Keep scanning.
    }
  }
  return false;
}

function extractDecisionJsonFromReasoning(
  reasoning: string,
): string | undefined {
  const candidates = extractBalancedJsonObjects(reasoning);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        continue;
      }
      const rec = parsed as Record<string, unknown>;
      if (
        "goal_met" in rec ||
        "keep_running" in rec ||
        "next_plan" in rec ||
        "user_reply" in rec ||
        "cleared_items" in rec ||
        "active_watches" in rec ||
        "continue_watch" in rec ||
        "task_completed" in rec ||
        "should_continue" in rec ||
        "need_continue" in rec ||
        "next_action_plan" in rec ||
        "next_step" in rec ||
        "resolved_items" in rec ||
        "remaining_active_watches" in rec ||
        "should_keep_watching" in rec
      ) {
        return candidate;
      }
    } catch {
      // Ignore malformed fragments in reasoning prose.
    }
  }
  return undefined;
}

function extractTextFromContent(content: string | ChatContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function extractLastJpegFromContent(
  content: string | ChatContentPart[],
): Uint8Array | undefined {
  if (typeof content === "string") return undefined;
  for (let i = content.length - 1; i >= 0; i -= 1) {
    const part = content[i];
    if (part?.type !== "image_url") continue;
    const url = part.image_url.url;
    const match = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s.exec(url);
    if (match?.[1]) {
      return new Uint8Array(Buffer.from(match[1], "base64"));
    }
  }
  return undefined;
}

function messagesToPlannerTurnInput(
  messages: readonly ChatMessage[],
  gear: "fast" | "slow" | "prefill",
  params: LiveParams,
  onUsage: (usage: ModelTurnUsage) => void,
  signal: AbortSignal,
  maxTokensOverride?: number,
): PlannerTurnInput {
  let systemPrompt: string | undefined;
  const nonSystem: ChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system" && systemPrompt === undefined) {
      systemPrompt = extractTextFromContent(msg.content);
    } else {
      nonSystem.push(msg);
    }
  }

  let lastUserIdx = -1;
  for (let i = nonSystem.length - 1; i >= 0; i -= 1) {
    if (nonSystem[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const history: TurnHistoryEntry[] = [];
  const historyEnd = lastUserIdx >= 0 ? lastUserIdx : nonSystem.length;
  for (let i = 0; i < historyEnd; i += 1) {
    const msg = nonSystem[i];
    if (msg?.role === "assistant") {
      history.push({
        assistantLines: extractTextFromContent(msg.content),
        outcome: "ok",
      });
    }
  }

  const lastUser = lastUserIdx >= 0 ? nonSystem[lastUserIdx] : undefined;
  const userText = lastUser ? extractTextFromContent(lastUser.content) : "";
  const frameJpeg = lastUser
    ? extractLastJpegFromContent(lastUser.content)
    : undefined;

  return {
    turnId: `live-${gear}-${String(Date.now())}`,
    taskSignal: signal,
    generationSignal: signal,
    userText,
    mode: "drive",
    coordinateSpace: "pixels",
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(frameJpeg ? { frameJpeg, requiresVision: true } : {}),
    ...(history.length > 0 ? { history } : {}),
    maxOutputTokens:
      maxTokensOverride ??
      (gear === "prefill"
        ? 1
        : gear === "slow"
          ? params.slowMaxTokens
          : params.fastMaxTokens),
    enableThinking: gear === "slow",
    ...(gear === "slow"
      ? {
          reasoningEffort: params.slowReasoningEffort,
          purpose: frameJpeg
            ? ("read_screen" as const)
            : ("answer_only" as const),
        }
      : {}),
    onUsage,
  };
}

interface ParsedSseEvent {
  readonly event?: string;
  readonly data: string;
}

async function* iterateSseEvents(
  response: Response,
  signal: AbortSignal,
): AsyncIterable<ParsedSseEvent> {
  const body = response.body;
  if (!body) {
    const text = await response.text();
    if (text.trim()) {
      yield { data: text.trim() };
    }
    return;
  }

  const reader = body.getReader();
  let readerCancelled = false;
  const onAbort = (): void => {
    if (!readerCancelled) {
      readerCancelled = true;
      void reader.cancel().catch(() => {});
    }
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): ParsedSseEvent | undefined => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return undefined;
    }
    const evt: ParsedSseEvent = {
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      data: dataLines.join("\n"),
    };
    currentEvent = undefined;
    dataLines = [];
    return evt;
  };

  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const rawLine = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);

        if (rawLine.length === 0) {
          const evt = flushEvent();
          if (evt) yield evt;
        } else if (!rawLine.startsWith(":")) {
          if (rawLine.startsWith("event:")) {
            currentEvent = rawLine.slice(6).trim();
          } else if (rawLine.startsWith("data:")) {
            const payload = rawLine.slice(5);
            dataLines.push(
              payload.startsWith(" ") ? payload.slice(1) : payload,
            );
          }
        }

        nl = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.length === 0) {
          const evt = flushEvent();
          if (evt) yield evt;
        } else if (rawLine.startsWith("event:")) {
          currentEvent = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          const payload = rawLine.slice(5);
          dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
        }
      }
    }
    const tail = flushEvent();
    if (tail) yield tail;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!readerCancelled) {
      readerCancelled = true;
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be closed.
    }
  }
}

export class LiveModelClient implements LiveModel {
  readonly #params: LiveParams;
  readonly #sessionId: string;
  readonly #shouldFailover: (err: unknown) => boolean;
  readonly #onFailover?: (reason: string, info: LiveModelFailoverInfo) => void;
  readonly #onContextOverflow?: ContextOverflowRecoveryHandler;
  readonly #logger?: LiveLogger;
  readonly #clock: LiveClock;
  readonly #detectTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #frameDedupOption: boolean | undefined;
  readonly #visionShmOption: boolean | undefined;
  readonly #preserveThinkingOption: boolean | undefined;
  readonly #imageDetail: "auto" | "low" | "high" | undefined;
  readonly #defaultPriority: SkydivePriority;
  readonly #onObservation?: (event: ObservationEvent) => void;
  #actionProbe?: {
    sessionId: string;
    started: number;
    promoteOrdinary: boolean;
    controller: AbortController;
    result: Promise<boolean | undefined>;
  };
  readonly #vision = new VisionQueue(
    async (frame, dataUrl, signal) => {
      const probe =
        frame.reason === "action"
          ? this.#takeActionProbe(frame.sessionId)
          : undefined;
      if (probe)
        signal.addEventListener("abort", () => probe.controller.abort(), {
          once: true,
        });
      const serverIdle = await (probe?.result ?? this.probeLoadsIdle(signal));
      if (signal.aborted) return { ok: false, status: "error" };
      if (serverIdle === false) {
        this.#onObservation?.("visionBusy");
        return { ok: false, status: "skipped_busy" };
      }
      const result = await this.preencodeFrame(frame.jpeg, {
        signal,
        ...(dataUrl !== undefined ? { dataUrl } : {}),
        observation: true,
        priority: "background",
        serverIdle,
        sessionId: frame.sessionId,
        visionShm: frame.visionShm,
      });
      if (!signal.aborted)
        this.#onObservation?.(
          result.ok
            ? "visionReady"
            : result.status === "skipped_busy"
              ? "visionBusy"
              : "visionRejected",
        );
      return result;
    },
    Date.now,
    (sessionId, key) =>
      this.#frameDedupClients.get(sessionId)?.hasKey(key) ?? false,
    {
      joinTimeoutMs: () => this.#params.visionJoinMaxWaitMs,
      canUseShm: (frame) =>
        isValidVisionShmDescriptor(frame.visionShm) &&
        this.#canUseVisionShm(this.resolvedConfig),
    },
  );

  #canOfferVision(): boolean {
    const cfg = this.resolvedConfig;
    if (
      cfg.transport !== "http" ||
      !cfg.baseUrl ||
      (!this.#canUseFrameDedup(cfg) && !this.#canUseVisionShm(cfg))
    )
      return false;
    const origin = this.#resolveOriginKey(cfg.baseUrl);
    return !!origin && !this.#disabledPreencodeOrigins.has(origin);
  }

  // Overlap the load check (no pixels) with post-action capture. A result is
  // single use, scoped to the reader/session and valid for one capture tick.
  prepareActionVision(
    sessionId: string,
    options?: { readonly promoteOrdinary?: boolean },
  ): void {
    const promoteOrdinary = options?.promoteOrdinary !== false;
    if (this.#foregroundActiveCalls > 0 || !this.#vision.canPrimeAction) return;
    if (!this.#canOfferVision()) {
      if (this.#frameDedupOption === undefined) {
        this.#maybeProbeLoopbackFrameDedup(this.resolvedConfig);
      }
      return;
    }
    if (
      this.#actionProbe &&
      this.#actionProbe.sessionId === sessionId &&
      performance.now() - this.#actionProbe.started < 40
    ) {
      if (promoteOrdinary) this.#actionProbe.promoteOrdinary = true;
      return;
    }
    this.#discardActionProbe();
    const controller = new AbortController();
    this.#actionProbe = {
      sessionId,
      started: performance.now(),
      promoteOrdinary,
      controller,
      result: this.probeLoadsIdle(controller.signal),
    };
  }

  #discardActionProbe(): void {
    this.#actionProbe?.controller.abort();
    this.#actionProbe = undefined;
  }

  #takeActionProbe(sessionId: string) {
    const probe = this.#actionProbe;
    if (
      !probe ||
      probe.sessionId !== sessionId ||
      performance.now() - probe.started > ACTION_PROBE_MAX_AGE_MS
    ) {
      this.#discardActionProbe();
      return undefined;
    }
    this.#actionProbe = undefined;
    return probe;
  }

  async joinVisionFrame(
    sessionId: string,
    jpeg: Uint8Array,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (await this.#vision.join(sessionId, jpeg, signal)) {
      this.#onObservation?.("visionJoined");
      return true;
    }
    return false;
  }

  isVisionFramePreencoded(sessionId: string, jpeg: Uint8Array): boolean {
    return this.#vision.hasReady(sessionId, jpeg);
  }

  offerVisionFrame(frame: VisionCandidate): void {
    const cfg = this.resolvedConfig;
    if (!this.#canOfferVision()) {
      if (this.#frameDedupOption !== undefined) return;
      this.#maybeProbeLoopbackFrameDedup(cfg);
      const origin = this.#resolveOriginKey(cfg.baseUrl);
      const probe = origin && this.#probePromises.get(origin);
      if (!probe) return;
      // Reuse the same bounded slots while /health is pending. No load
      // check or image transfer until this reader confirms support.
      this.#vision.waitForReader(probe, () => this.#canOfferVision());
    } else if (
      !this.#canUseFrameDedup(cfg) &&
      this.#frameDedupOption !== undefined &&
      !isValidVisionShmDescriptor(frame.visionShm)
    ) {
      return;
    }
    this.#onObservation?.("visionOffered");
    // Keyboard actions do not normally carry a pointer landing marker. Only
    // promote ordinary frames once post-action capture has opened (`promoteOrdinary`).
    const postAction =
      this.#actionProbe?.promoteOrdinary === true &&
      this.#actionProbe.sessionId === frame.sessionId &&
      performance.now() - this.#actionProbe.started <=
        ACTION_PROBE_MAX_AGE_MS &&
      (frame.reason === "active" || frame.reason === "stable");
    this.#vision.offer(postAction ? { ...frame, reason: "action" } : frame);
  }

  clearVisionFrames(): void {
    this.#discardActionProbe();
    this.#vision.clear();
  }

  readonly #frameDedupClients = new Map<string, FrameDedupClient>();

  #endpoints: ResolvedLiveModelConfig[];
  #activeIndex = 0;
  #foregroundActiveCalls = 0;
  #backgroundActiveCalls = 0;
  #lastTtftMs: number | undefined;
  #lastUsage: Usage | undefined;
  #lastFinishReason: string | undefined;
  #maxModelLenDetected = false;
  #detectedMaxModelLen: number | undefined;
  #configEpoch = 0;
  readonly #probedDedupOrigins = new Set<string>();
  readonly #probePromises = new Map<string, Promise<void>>();
  readonly #autoDetectedDedupOrigins = new Set<string>();
  readonly #probedWithoutDedupOrigins = new Set<string>();
  readonly #disabledDedupOrigins = new Set<string>();
  readonly #disabledPreencodeOrigins = new Set<string>();
  readonly #autoDetectedVisionShmOrigins = new Set<string>();
  readonly #disabledVisionShmOrigins = new Set<string>();
  readonly #unsupportedLoadsOrigins = new Set<string>();
  readonly #unsupportedFastReasoningNoneEndpoints = new Set<string>();
  readonly #unsupportedSlowReasoningEffortEndpoints = new Set<string>();
  readonly #unsupportedPointSchemas = new Set<string>();
  readonly #unsupportedResponseFormatEndpoints = new Set<string>();
  readonly #unsupportedGrammarEndpoints = new Set<string>();
  readonly #unsupportedChatTemplateKwargsEndpoints = new Set<string>();
  readonly #unsupportedPreserveThinkingEndpoints = new Set<string>();
  readonly #unitTemperatureThinkingEndpoints = new Set<string>();

  constructor(options: LiveModelClientOptions = {}) {
    this.#params = resolveLiveParams(options.params);
    this.#sessionId =
      sanitizeLiveAsciiHeaderField(options.sessionId) ||
      `s_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.#defaultPriority = options.priority ?? "foreground";
    this.#shouldFailover = options.shouldFailover ?? isLiveFailoverError;
    this.#onFailover = options.onFailover;
    this.#onContextOverflow = options.onContextOverflow;
    this.#logger = options.logger;
    this.#clock = options.clock ?? Date.now;
    this.#onObservation = options.onObservation;
    this.#detectTimeoutMs = Math.max(250, options.detectTimeoutMs ?? 4000);
    const rawReqTimeout =
      options.requestTimeoutMs ?? DEFAULT_LIVE_MODEL_REQUEST_TIMEOUT_MS;
    this.#requestTimeoutMs =
      Number.isFinite(rawReqTimeout) && rawReqTimeout > 0
        ? Math.round(rawReqTimeout)
        : 0;
    this.#frameDedupOption = options.frameDedup;
    this.#visionShmOption = options.visionShm;
    this.#preserveThinkingOption = options.preserveThinking;
    this.#imageDetail = options.imageDetail;
    this.#endpoints = this.#buildEndpoints(options);
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get defaultPriority(): SkydivePriority {
    return this.#defaultPriority;
  }

  get resolvedConfig(): ResolvedLiveModelConfig {
    return this.#endpoints[this.#activeIndex] ?? this.#endpoints[0]!;
  }

  get providerProfile(): ProviderCapabilityProfile {
    return this.resolvedConfig.providerProfile;
  }

  get lastTtftMs(): number | undefined {
    return this.#lastTtftMs;
  }

  get lastUsage(): Usage | undefined {
    return this.#lastUsage;
  }

  get lastFinishReason(): string | undefined {
    return this.#lastFinishReason;
  }

  get isUsingFallback(): boolean {
    return this.#activeIndex > 0;
  }

  resetToPrimary(): void {
    if (this.#activeIndex !== 0) this.#resetAllFrameDedupClients();
    this.#activeIndex = 0;
  }

  updateConfig(
    input: ResolveLiveModelConfigInput & {
      readonly fallbacks?: readonly LiveModelEndpointInput[];
      readonly fallbackAdapters?: readonly ModelAdapter[];
    },
  ): ResolvedLiveModelConfig {
    const prevPrimary = this.resolvedConfig;
    const nextPrimary = resolveLiveModelConfig(input);
    const keepExistingFallbacks =
      input.fallbacks === undefined && input.fallbackAdapters === undefined;
    const fallbacks = keepExistingFallbacks
      ? this.#endpoints.slice(1)
      : this.#resolveFallbackList(input.fallbacks, input.fallbackAdapters);
    this.#endpoints = [nextPrimary, ...fallbacks];
    this.#activeIndex = 0;
    if (
      prevPrimary?.baseUrl !== nextPrimary.baseUrl ||
      prevPrimary.model !== nextPrimary.model ||
      prevPrimary.wireProtocol !== nextPrimary.wireProtocol ||
      prevPrimary.endpointPath !== nextPrimary.endpointPath
    ) {
      this.#maxModelLenDetected = false;
      this.#detectedMaxModelLen = undefined;
      this.#unsupportedFastReasoningNoneEndpoints.clear();
      this.#unsupportedSlowReasoningEffortEndpoints.clear();
      this.#unsupportedPointSchemas.clear();
      this.#unsupportedResponseFormatEndpoints.clear();
      this.#unsupportedGrammarEndpoints.clear();
      this.#unsupportedChatTemplateKwargsEndpoints.clear();
      this.#unsupportedPreserveThinkingEndpoints.clear();
      this.#unitTemperatureThinkingEndpoints.clear();
      this.#configEpoch += 1;
      this.#probedDedupOrigins.clear();
      this.#probePromises.clear();
      this.#autoDetectedDedupOrigins.clear();
      this.#probedWithoutDedupOrigins.clear();
      this.#disabledDedupOrigins.clear();
      this.#disabledPreencodeOrigins.clear();
      this.#autoDetectedVisionShmOrigins.clear();
      this.#disabledVisionShmOrigins.clear();
      this.#unsupportedLoadsOrigins.clear();
      this.#resetAllFrameDedupClients();
    }
    return nextPrimary;
  }

  streamPlan(
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LiveModelCallOptions,
  ): LiveModelStreamHandle {
    return this.streamFast(messages, signal, options);
  }

  async collectFast(
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LiveModelCallOptions,
  ): Promise<LiveModelCallResult> {
    const handle = this.streamFast(messages, signal, options);
    let content = "";
    for await (const chunk of handle) {
      content += chunk;
    }
    const metrics = await handle.done;
    return {
      content,
      ...(metrics.ttftMs !== undefined ? { ttftMs: metrics.ttftMs } : {}),
      ...(metrics.usage ? { usage: metrics.usage } : {}),
      ...(metrics.finishReason !== undefined
        ? { finishReason: metrics.finishReason }
        : {}),
      elapsedMs: metrics.elapsedMs,
      priority: metrics.priority,
      sessionId: metrics.sessionId,
    };
  }

  streamFast(
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LiveModelCallOptions,
  ): LiveModelStreamHandle {
    const callState = this.#createCallMetricsState(
      options,
      this.#defaultPriority,
    );
    let resolveDone!: (metrics: LiveModelCallMetrics) => void;
    const donePromise = new Promise<LiveModelCallMetrics>((resolve) => {
      resolveDone = resolve;
    });
    let doneSettled = false;
    const snapshotMetrics = (): LiveModelCallMetrics =>
      this.#snapshotCallMetrics(callState);
    const settleMetrics = (): LiveModelCallMetrics => {
      const snap = snapshotMetrics();
      if (!doneSettled) {
        doneSettled = true;
        options?.onMetrics?.(snap);
        resolveDone(snap);
      }
      return snap;
    };

    const iterate = async function* (
      client: LiveModelClient,
    ): AsyncIterable<string> {
      const isForeground = callState.priority === "foreground";
      if (isForeground) {
        client.#discardActionProbe();
        client.#foregroundActiveCalls += 1;
      } else {
        client.#backgroundActiveCalls += 1;
      }
      if (client.#foregroundActiveCalls + client.#backgroundActiveCalls === 1) {
        client.#lastTtftMs = undefined;
        client.#lastUsage = undefined;
        client.#lastFinishReason = undefined;
      }
      let index = client.#activeIndex;
      try {
        while (index < client.#endpoints.length) {
          const cfg = client.#endpoints[index]!;
          callState.startedAt = client.#clock();
          let recordedVisibleTtft = false;
          callState.ttftMs = undefined;
          callState.usage = undefined;
          callState.finishReason = undefined;
          const thinkStripper = new StreamingThinkStripper();
          let yieldedAny = false;
          const point = options?.pointGrounding;
          const grounding =
            point &&
            cfg.transport === "http" &&
            cfg.wireProtocol === "openai-chat" &&
            /(?:^|[^a-z0-9])qwen[-_]?4(?!\d)/i.test(cfg.model) &&
            !client.#unsupportedPointSchemas.has(client.#endpointKey(cfg))
              ? pointMessages(messages, point)
              : undefined;
          callState.point = grounding ? point : undefined;
          // Select per attempt, including a retry with the full ledger after schema rejection.
          point?.onPromptSelected?.(grounding !== undefined);
          let rawPoint = "";
          try {
            for await (const chunk of client.#streamEndpoint(
              cfg,
              grounding ?? messages,
              "fast",
              signal,
              options?.maxTokens,
              callState,
            )) {
              if (chunk.contentDelta.length > 0) {
                const visible = thinkStripper.push(chunk.contentDelta);
                if (visible.length > 0) {
                  if (!recordedVisibleTtft && visible.trim().length > 0) {
                    client.#recordCallTtft(
                      callState,
                      Math.max(
                        0,
                        Math.round(client.#clock() - callState.startedAt),
                      ),
                    );
                    recordedVisibleTtft = true;
                  }
                  if (grounding) {
                    rawPoint += visible;
                    continue;
                  }
                  yieldedAny = true;
                  yield visible;
                }
              }
            }
            const tail = thinkStripper.flush();
            if (grounding && point) {
              signal.throwIfAborted();
              const command =
                callState.finishReason === "stop"
                  ? pointCommand(rawPoint + tail, point)
                  : undefined;
              if (!command)
                throw new SkydiveModelError(
                  "MODEL_REQUEST_FAILED",
                  "Invalid or incomplete point response",
                );
              yieldedAny = true;
              yield command + "\n";
              return;
            }
            if (tail.length > 0) {
              if (!recordedVisibleTtft && tail.trim().length > 0) {
                client.#recordCallTtft(
                  callState,
                  Math.max(
                    0,
                    Math.round(client.#clock() - callState.startedAt),
                  ),
                );
                recordedVisibleTtft = true;
              }
              yieldedAny = true;
              yield tail;
            }
            return;
          } catch (err: unknown) {
            if (
              grounding &&
              !yieldedAny &&
              !signal.aborted &&
              err instanceof LiveHttpStatusError &&
              (err.status === 400 || err.status === 422) &&
              /response_format|json_schema/i.test(err.responseBody)
            ) {
              // Retry the original Fast prompt, never a schema-less point prompt.
              client.#unsupportedPointSchemas.add(client.#endpointKey(cfg));
              continue;
            }
            if (
              yieldedAny ||
              signal.aborted ||
              index + 1 >= client.#endpoints.length ||
              !client.#shouldFailover(err)
            ) {
              throw err;
            }
            client.#activateFallback(index, index + 1, err);
            index += 1;
          }
        }
      } finally {
        if (isForeground) {
          client.#foregroundActiveCalls = Math.max(
            0,
            client.#foregroundActiveCalls - 1,
          );
        } else {
          client.#backgroundActiveCalls = Math.max(
            0,
            client.#backgroundActiveCalls - 1,
          );
        }
        if (
          !signal.aborted &&
          !options?.auxiliary &&
          isForeground &&
          client.#foregroundActiveCalls === 0
        ) {
          client.#vision.turnEnded(callState.sessionId);
        }
        settleMetrics();
      }
    };

    return {
      get metrics(): LiveModelCallMetrics {
        return snapshotMetrics();
      },
      done: donePromise,
      [Symbol.asyncIterator]: () => iterate(this)[Symbol.asyncIterator](),
    };
  }

  async completeSlow(
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LiveModelCallOptions,
  ): Promise<LiveModelSlowCallResult> {
    const callState = this.#createCallMetricsState(
      options,
      this.#defaultPriority,
    );
    const isForeground = callState.priority === "foreground";
    if (isForeground) {
      this.#discardActionProbe();
      this.#foregroundActiveCalls += 1;
    } else {
      this.#backgroundActiveCalls += 1;
    }
    if (this.#foregroundActiveCalls + this.#backgroundActiveCalls === 1) {
      this.#lastTtftMs = undefined;
      this.#lastUsage = undefined;
      this.#lastFinishReason = undefined;
    }
    let index = this.#activeIndex;
    try {
      while (true) {
        const cfg = this.#endpoints[index]!;
        const primary = await this.#collectSlowGeneration(
          cfg,
          messages,
          "primary",
          signal,
          callState,
          options?.settleGeneration,
        );
        const origin = callState.startedAt;
        let finalContent = "";
        let combinedReasoning = "";
        if (primary.ok) {
          const { visibleContent, extractedReasoning } = extractThinkTags(
            primary.content,
          );
          combinedReasoning = [primary.reasoning.trim(), extractedReasoning]
            .filter((s) => s.length > 0)
            .join("\n");
          finalContent = visibleContent;
          if (!hasJsonObject(finalContent) && combinedReasoning.length > 0) {
            finalContent =
              extractDecisionJsonFromReasoning(combinedReasoning) ??
              finalContent;
          }
        }
        const canRescue =
          !signal.aborted &&
          cfg.transport === "http" &&
          (primary.ok
            ? finalContent.length === 0 && combinedReasoning.length > 0
            : index + 1 >= this.#endpoints.length &&
              primary.error instanceof LiveHttpStatusError &&
              primary.error.status === 502);
        if (canRescue) {
          const rescue = await this.#collectSlowGeneration(
            cfg,
            this.#slowRescueMessages(messages, combinedReasoning),
            primary.ok ? "empty_reply" : "gateway_502",
            signal,
            callState,
            options?.settleGeneration,
          );
          if (rescue.ok)
            finalContent = extractThinkTags(rescue.content).visibleContent;
        }
        if (!primary.ok && !finalContent) {
          if (
            signal.aborted ||
            index + 1 >= this.#endpoints.length ||
            !this.#shouldFailover(primary.error)
          ) {
            throw primary.error;
          }
          this.#activateFallback(index, index + 1, primary.error);
          index += 1;
          continue;
        }
        // Caller-visible latency includes the original wait. Usage is always
        // for one generation, never an aggregate masquerading as context size.
        if (canRescue && callState.ttftMs !== undefined) {
          this.#recordCallTtft(
            callState,
            callState.ttftMs +
              Math.max(0, Math.round(callState.startedAt - origin)),
          );
        }
        callState.startedAt = origin;
        const snap = this.#snapshotCallMetrics(callState);
        options?.onMetrics?.(snap);
        return {
          content: finalContent,
          ...(combinedReasoning.length > 0
            ? { reasoning: combinedReasoning }
            : {}),
          ...snap,
        };
      }
    } finally {
      if (isForeground) {
        this.#foregroundActiveCalls = Math.max(
          0,
          this.#foregroundActiveCalls - 1,
        );
      } else {
        this.#backgroundActiveCalls = Math.max(
          0,
          this.#backgroundActiveCalls - 1,
        );
      }
      if (
        !signal.aborted &&
        isForeground &&
        this.#foregroundActiveCalls === 0
      ) {
        this.#vision.turnEnded(callState.sessionId);
      }
    }
  }

  #buildTypedChoiceRequestBody(
    cfg: ResolvedLiveModelConfig,
    preparedMessages: readonly ChatMessage[],
    clampedMin: number,
    clampedMax: number,
    flags: {
      readonly omitGrammar: boolean;
      readonly omitChatTemplateKwargs: boolean;
      readonly omitPreserveThinking: boolean;
    },
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages: preparedMessages,
      stream: false,
      max_tokens: 1,
      temperature: 0,
    };
    if (!flags.omitGrammar) {
      body.grammar = `root ::= [${String(clampedMin)}-${String(clampedMax)}]`;
    }
    if (!flags.omitChatTemplateKwargs && usesChatTemplateThinkingKwargs(cfg)) {
      const isDeepSeek = /deepseek/i.test(cfg.model);
      const isQwen4 = /\bqwen[-_]?4\b|qwen4/i.test(cfg.model);
      const templateKwargs: Record<string, unknown> = {
        enable_thinking: false,
        ...(isDeepSeek ? { thinking_mode: "chat" } : {}),
      };
      if (
        !flags.omitPreserveThinking &&
        (this.#preserveThinkingOption !== undefined || isQwen4)
      ) {
        templateKwargs.preserve_thinking = false;
      }
      body.chat_template_kwargs = templateKwargs;
    } else if (supportsFastReasoningEffortNone(cfg)) {
      body.reasoning_effort = "none";
    }
    return body;
  }

  async #sendTypedChoiceHttp(
    cfg: ResolvedLiveModelConfig,
    preparedMessages: readonly ChatMessage[],
    clampedMin: number,
    clampedMax: number,
    sessionId: string | undefined,
    reqSignal: AbortSignal,
    startedAt: number,
  ): Promise<LiveTypedChoiceResult> {
    if (!cfg.baseUrl) {
      throw new SkydiveModelError(
        "MODEL_CONFIG_ERROR",
        `No baseUrl configured for live HTTP provider "${cfg.provider}"`,
      );
    }

    const endpointKey = this.#endpointKey(cfg);
    const fetchFn = cfg.fetchFn ?? fetch;
    const url = this.#resolveRequestUrl(cfg);
    const headers = this.#buildHeaders(cfg, {
      sessionId,
      priority: "foreground",
    });

    const flags = {
      omitGrammar: this.#unsupportedGrammarEndpoints.has(endpointKey),
      omitChatTemplateKwargs:
        this.#unsupportedChatTemplateKwargsEndpoints.has(endpointKey),
      omitPreserveThinking:
        this.#unsupportedPreserveThinkingEndpoints.has(endpointKey),
    };

    let response: Response | undefined;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      response = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(
          this.#buildTypedChoiceRequestBody(
            cfg,
            preparedMessages,
            clampedMin,
            clampedMax,
            flags,
          ),
        ),
        signal: reqSignal,
      });
      if (response.ok) break;
      const errText = await response.text().catch(() => "");
      if (response.status !== 400 && response.status !== 422) {
        throw new LiveHttpStatusError(
          response.status,
          `Typed decision request failed (${String(response.status)})`,
          errText,
        );
      }
      let retried = false;
      if (
        !flags.omitGrammar &&
        /grammar|gbnf|extra_forbidden|unexpected/i.test(errText)
      ) {
        flags.omitGrammar = true;
        this.#unsupportedGrammarEndpoints.add(endpointKey);
        retried = true;
      }
      if (!flags.omitPreserveThinking && /preserve_thinking/i.test(errText)) {
        flags.omitPreserveThinking = true;
        this.#unsupportedPreserveThinkingEndpoints.add(endpointKey);
        retried = true;
      }
      if (
        !flags.omitChatTemplateKwargs &&
        /chat_template_kwargs|enable_thinking/i.test(errText)
      ) {
        flags.omitChatTemplateKwargs = true;
        this.#unsupportedChatTemplateKwargsEndpoints.add(endpointKey);
        retried = true;
      }
      if (!retried) {
        throw new LiveHttpStatusError(
          response.status,
          `Typed decision request rejected (${String(response.status)})`,
          errText,
        );
      }
    }

    if (!response || !response.ok) {
      throw new SkydiveModelError(
        "MODEL_REQUEST_FAILED",
        "Typed decision request failed after compatibility retries",
      );
    }

    const payload = (await response.json()) as {
      readonly choices?: ReadonlyArray<{
        readonly message?: { readonly content?: string };
        readonly text?: string;
      }>;
      readonly usage?: {
        readonly prompt_tokens?: number;
        readonly completion_tokens?: number;
        readonly prompt_tokens_details?: { readonly cached_tokens?: number };
        readonly cached_tokens?: number;
      };
    };

    const raw = String(
      payload.choices?.[0]?.message?.content ??
        payload.choices?.[0]?.text ??
        "",
    ).trim();
    const choiceId = parseStrictTypedChoice(raw, clampedMin, clampedMax);

    const u = payload.usage;
    const cachedTokens =
      u?.prompt_tokens_details?.cached_tokens ?? u?.cached_tokens;
    const usage: Usage | undefined =
      u && typeof u.prompt_tokens === "number"
        ? {
            promptTokens: u.prompt_tokens,
            completionTokens:
              typeof u.completion_tokens === "number" ? u.completion_tokens : 1,
            ...(typeof cachedTokens === "number" ? { cachedTokens } : {}),
          }
        : undefined;
    if (usage) this.#lastUsage = usage;

    return {
      choiceId,
      raw,
      elapsedMs: Math.max(0, Math.round(this.#clock() - startedAt)),
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  /**
   * Single-pass typed discrete decision (`0..maxOptionId`, `max_tokens: 1`,
   * `temperature: 0`, `enable_thinking: false`, GBNF grammar constrained).
   * Falls back gracefully without `grammar` if an upstream endpoint rejects it.
   */
  async chooseTypedOption(
    messages: ChatMessage[],
    maxOptionId: number,
    signal: AbortSignal,
    options?: {
      readonly sessionId?: string;
      readonly minOptionId?: number;
    },
  ): Promise<LiveTypedChoiceResult> {
    const cfg = this.#endpoints[this.#activeIndex]!;
    const clampedMax = Math.min(9, Math.max(1, Math.round(maxOptionId)));
    const clampedMin = Math.min(
      clampedMax,
      Math.max(0, Math.round(options?.minOptionId ?? 0)),
    );
    const sessionId = options?.sessionId ?? this.#sessionId;

    this.#discardActionProbe();
    this.#foregroundActiveCalls += 1;
    if (this.#foregroundActiveCalls + this.#backgroundActiveCalls === 1) {
      this.#lastTtftMs = undefined;
      this.#lastUsage = undefined;
      this.#lastFinishReason = undefined;
    }

    const startedAt = this.#clock();
    const timeoutController = new AbortController();
    const timeoutMs = Math.min(
      this.#requestTimeoutMs > 0 ? this.#requestTimeoutMs : 8_000,
      8_000,
    );
    const timer = setTimeout(() => {
      timeoutController.abort(new Error("typed_choice_timeout"));
    }, timeoutMs);
    timer.unref?.();
    const reqSignal = AbortSignal.any([signal, timeoutController.signal]);
    const preparedMessages = this.#applyImageDetail(messages);

    try {
      // Non-openai-chat transports (adapter, anthropic, openai-responses) route
      // through `#streamEndpoint` with `maxTokensOverride = 1` instead of posting
      // an OpenAI Chat Completions payload to incompatible wire protocols.
      if (cfg.transport !== "http" || cfg.wireProtocol !== "openai-chat") {
        const callState = this.#createCallMetricsState();
        let raw = "";
        for await (const delta of this.#streamEndpoint(
          cfg,
          preparedMessages,
          "fast",
          reqSignal,
          1,
          callState,
        )) {
          raw += delta.contentDelta;
        }
        const usage = callState.usage;
        if (usage) this.#lastUsage = usage;
        return {
          choiceId: parseStrictTypedChoice(raw, clampedMin, clampedMax),
          raw: raw.trim(),
          elapsedMs: Math.max(0, Math.round(this.#clock() - startedAt)),
          ...(usage !== undefined ? { usage } : {}),
        };
      }

      return await this.#sendTypedChoiceHttp(
        cfg,
        preparedMessages,
        clampedMin,
        clampedMax,
        sessionId,
        reqSignal,
        startedAt,
      );
    } finally {
      clearTimeout(timer);
      this.#foregroundActiveCalls = Math.max(
        0,
        this.#foregroundActiveCalls - 1,
      );
      if (
        !signal.aborted &&
        this.#foregroundActiveCalls === 0 &&
        sessionId !== undefined
      ) {
        this.#vision.turnEnded(sessionId);
      }
    }
  }

  async prefill(
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LiveModelCallOptions,
  ): Promise<void> {
    const normalized: ChatMessage[] =
      messages.length === 0 || messages[messages.length - 1]?.role !== "user"
        ? [...messages, { role: "user", content: "[PREFILL]" }]
        : messages;

    const callState = this.#createCallMetricsState(options, "background");
    let index = this.#activeIndex;
    while (true) {
      const cfg = this.#endpoints[index]!;
      try {
        const drainFast = async (): Promise<void> => {
          for await (const _chunk of this.#streamEndpoint(
            cfg,
            normalized,
            "prefill",
            signal,
            undefined,
            callState,
          )) {
            // Consume 1-token fast prefill response and discard output.
          }
        };
        const supportsDualTemplate =
          cfg.transport === "http" &&
          cfg.wireProtocol === "openai-chat" &&
          !this.#unsupportedChatTemplateKwargsEndpoints.has(
            this.#endpointKey(cfg),
          ) &&
          (cfg.providerProfile?.supportsDualTemplatePrefill === true ||
            /deepseek/i.test(cfg.model));
        if (supportsDualTemplate && options?.skipSlowPrefill !== true) {
          const drainSlow = async (): Promise<void> => {
            for await (const _chunk of this.#streamEndpoint(
              cfg,
              normalized,
              "prefill_slow",
              signal,
              undefined,
              callState,
            )) {
              // Consume 1-token thinking-template prefill response and discard output.
            }
          };
          if (
            options?.priority === "background" &&
            cfg.providerProfile.supportsDualTemplatePrefill
          ) {
            // The next live task starts in Fast. Keep Slow out of the local
            // inference queue until Fast finishes and the loop is still idle.
            await drainFast();
            signal.throwIfAborted();
            // Fast may have fallen back to a single template on HTTP 400.
            if (
              !this.#unsupportedChatTemplateKwargsEndpoints.has(
                this.#endpointKey(cfg),
              )
            ) {
              await drainSlow();
            }
          } else {
            await Promise.all([drainFast(), drainSlow()]);
          }
        } else {
          await drainFast();
        }
        options?.onMetrics?.(this.#snapshotCallMetrics(callState));
        return;
      } catch (err: unknown) {
        if (
          signal.aborted ||
          index + 1 >= this.#endpoints.length ||
          !this.#shouldFailover(err)
        ) {
          throw err;
        }
        this.#activateFallback(index, index + 1, err);
        index += 1;
      }
    }
  }

  /**
   * Probes `GET {origin}/v1/loads` to check whether the local PolyStrata / vLLM
   * gateway is idle (`idle === true && in_flight === 0 && queued === 0`).
   * Returns `undefined` if unsupported (`404`/`405`/`501`) or unreachable.
   */
  async probeLoadsIdle(signal?: AbortSignal): Promise<boolean | undefined> {
    const cfg = this.resolvedConfig;
    if (
      cfg.transport !== "http" ||
      cfg.wireProtocol !== "openai-chat" ||
      !cfg.baseUrl ||
      !this.#isSelfHostedProbeTarget(cfg.baseUrl)
    ) {
      return undefined;
    }
    const origin = this.#resolveOriginKey(cfg.baseUrl);
    if (!origin || this.#unsupportedLoadsOrigins.has(origin)) {
      return undefined;
    }
    this.#maybeProbeLoopbackFrameDedup(cfg);

    const fetchFn = cfg.fetchFn ?? fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 200);
    timer.unref?.();
    const combined = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
    try {
      const headers: Record<string, string> = {};
      if (cfg.apiKey.length > 0) {
        headers.authorization = `Bearer ${cfg.apiKey}`;
      }
      const res = await fetchFn(`${origin}/v1/loads`, {
        method: "GET",
        headers,
        signal: combined,
      });
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        this.#unsupportedLoadsOrigins.add(origin);
        return undefined;
      }
      if (!res.ok) return undefined;
      const json = (await res.json().catch(() => null)) as {
        readonly idle?: unknown;
        readonly busy?: unknown;
        readonly in_flight?: unknown;
        readonly queued?: unknown;
      } | null;
      if (!json || typeof json !== "object") return undefined;
      if (json.idle === false || json.busy === true) return false;
      if (
        (typeof json.in_flight === "number" && json.in_flight > 0) ||
        (typeof json.queued === "number" && json.queued > 0)
      ) {
        return false;
      }
      if (json.idle === true) return true;
      return undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async detectMaxModelLen(signal?: AbortSignal): Promise<number | undefined> {
    if (this.#maxModelLenDetected) {
      return this.#detectedMaxModelLen;
    }
    this.#maxModelLenDetected = true;

    const cfg = this.resolvedConfig;
    if (cfg.transport !== "http" || !cfg.baseUrl) {
      this.#detectedMaxModelLen = undefined;
      return undefined;
    }

    this.#maybeProbeLoopbackFrameDedup(cfg);

    const fetchFn = cfg.fetchFn ?? fetch;
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(),
      this.#detectTimeoutMs,
    );
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const response = await fetchFn(`${cfg.baseUrl}/models`, {
        method: "GET",
        headers: this.#buildHeaders(cfg),
        signal: combinedSignal,
      });
      if (!response.ok) {
        this.#detectedMaxModelLen = undefined;
        return undefined;
      }
      const payload = (await response.json()) as ModelsListResponse;
      const list = payload.data ?? payload.models ?? [];
      const matched =
        list.find((entry) => entry.id === cfg.model) ??
        list.find(
          (entry) =>
            typeof (
              entry.max_model_len ??
              entry.context_length ??
              entry.max_context_length ??
              entry.inputTokenLimit
            ) === "number",
        ) ??
        (list.length === 1 ? list[0] : undefined);
      if (!matched) {
        this.#detectedMaxModelLen = undefined;
        return undefined;
      }
      const rawLen =
        matched.max_model_len ??
        matched.context_length ??
        matched.max_context_length ??
        matched.inputTokenLimit;
      if (typeof rawLen === "number" && Number.isFinite(rawLen) && rawLen > 0) {
        this.#detectedMaxModelLen = Math.floor(rawLen);
        return this.#detectedMaxModelLen;
      }
      this.#detectedMaxModelLen = undefined;
      return undefined;
    } catch {
      this.#detectedMaxModelLen = undefined;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends a single screenshot frame to `POST {baseUrl}/v1/vision/preencode`
   * for a background observation or guarded idle/speech warmup so
   * the vision encoder populates its session store ahead of the next turn.
   */
  async preencodeFrame(
    jpegBytes: Uint8Array,
    optsOrSignal?: PreencodeFrameOptions | AbortSignal,
  ): Promise<PreencodeFrameResult> {
    const isAbortSignal = (
      val: PreencodeFrameOptions | AbortSignal,
    ): val is AbortSignal =>
      val instanceof AbortSignal ||
      ("aborted" in val && typeof val.aborted === "boolean");
    const opts: PreencodeFrameOptions =
      optsOrSignal === undefined
        ? {}
        : isAbortSignal(optsOrSignal)
          ? { signal: optsOrSignal }
          : optsOrSignal;

    const hasHolFields =
      opts.observation !== undefined ||
      opts.idlePostSettle !== undefined ||
      opts.activeSettle !== undefined ||
      opts.continuousSpeechMs !== undefined ||
      opts.diffRatio !== undefined ||
      opts.serverIdle !== undefined;
    if (hasHolFields && !shouldTriggerPreencode(opts)) {
      return { ok: false, status: "skipped_hol_guard" };
    }

    const cfg = this.resolvedConfig;
    if (
      cfg.transport !== "http" ||
      cfg.wireProtocol !== "openai-chat" ||
      !cfg.baseUrl ||
      !this.#isSelfHostedProbeTarget(cfg.baseUrl)
    ) {
      return { ok: false, status: "skipped_disabled" };
    }

    const origin = this.#resolveOriginKey(cfg.baseUrl);
    if (!origin) {
      return { ok: false, status: "skipped_disabled" };
    }

    // Ensure capability discovery finishes before Turn 1 preencode / vision_shm decides to skip.
    if (
      this.#frameDedupOption === undefined ||
      (this.#visionShmOption === undefined && isLoopbackBaseUrl(cfg.baseUrl))
    ) {
      this.#maybeProbeLoopbackFrameDedup(cfg);
      const pendingProbe = this.#probePromises.get(origin);
      if (pendingProbe) {
        if (opts.signal?.aborted) {
          return { ok: false, status: "skipped_disabled" };
        }
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = (): void => {
            if (settled) return;
            settled = true;
            opts.signal?.removeEventListener("abort", done);
            clearTimeout(probeWaitTimer);
            resolve();
          };
          const probeWaitTimer = setTimeout(
            done,
            FRAME_DEDUP_AUTO_PROBE_TIMEOUT_MS,
          );
          probeWaitTimer.unref?.();
          opts.signal?.addEventListener("abort", done, { once: true });
          void pendingProbe.finally(done);
        });
        if (opts.signal?.aborted) {
          return { ok: false, status: "skipped_disabled" };
        }
      }
    }

    const canUseShm =
      this.#canUseVisionShm(cfg) && isValidVisionShmDescriptor(opts.visionShm);
    const canUseDedup =
      this.#frameDedupOption !== false &&
      !this.#disabledPreencodeOrigins.has(origin) &&
      !this.#disabledDedupOrigins.has(origin) &&
      (this.#frameDedupOption === true ||
        this.#autoDetectedDedupOrigins.has(origin));

    if (!canUseShm) {
      if (
        this.#frameDedupOption === false ||
        this.#disabledPreencodeOrigins.has(origin) ||
        this.#disabledDedupOrigins.has(origin)
      ) {
        return {
          ok: false,
          status:
            this.#disabledPreencodeOrigins.has(origin) ||
            this.#disabledDedupOrigins.has(origin)
              ? "circuit_broken"
              : "skipped_disabled",
        };
      }
      if (!canUseDedup) {
        return { ok: false, status: "skipped_disabled" };
      }
    } else if (this.#disabledPreencodeOrigins.has(origin)) {
      return { ok: false, status: "circuit_broken" };
    }

    const mimeType = opts.mimeType || "image/jpeg";
    let cachedInlineDataUrl = opts.dataUrl;
    // Skip eager Base64 encoding on the zero-copy `vision_shm://` fast path; materialize lazily only on fallback.
    const resolveInlineDataUrl = (): string | undefined => {
      if (cachedInlineDataUrl !== undefined) return cachedInlineDataUrl;
      if (jpegBytes.byteLength > 0) {
        cachedInlineDataUrl = `data:${mimeType};base64,${Buffer.from(jpegBytes).toString("base64")}`;
      }
      return cachedInlineDataUrl;
    };
    const inlineDataUrl = canUseShm ? undefined : resolveInlineDataUrl();
    if (
      !canUseShm &&
      (!inlineDataUrl || inlineDataUrl.length > MAX_PREENCODE_DATA_URL_BYTES)
    ) {
      return { ok: false, status: "skipped_too_large" };
    }

    const preencodeUrl = this.#buildPreencodeUrl(cfg.baseUrl);
    const fetchFn = cfg.fetchFn ?? fetch;
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(),
      Math.max(500, this.#detectTimeoutMs),
    );
    timer.unref?.();
    const combinedSignal = opts.signal
      ? AbortSignal.any([opts.signal, timeoutController.signal])
      : timeoutController.signal;

    const effectiveSessionId =
      sanitizeLiveAsciiHeaderField(opts.sessionId) || this.#sessionId;
    const dedupClient = this.#getFrameDedupClient(effectiveSessionId);

    const postPreencode = async (
      imageUrl: string,
      withShmHeader: boolean,
    ): Promise<Response> => {
      const hdrs = this.#buildHeaders(cfg, {
        sessionId: effectiveSessionId,
        priority: opts.priority ?? "background",
      });
      if (withShmHeader) {
        hdrs["x-skydive-vision-shm"] = "1";
      }
      return fetchFn(preencodeUrl, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          model: cfg.model,
          image_url: imageUrl,
        }),
        signal: combinedSignal,
      });
    };

    try {
      let usedShm = canUseShm;
      let res = usedShm
        ? await postPreencode(buildVisionShmUrl(opts.visionShm!), true)
        : await postPreencode(inlineDataUrl!, false);

      if (combinedSignal.aborted || cfg !== this.resolvedConfig)
        return { ok: false, status: "error" };
      // Transparent fallback to inline Base64 data URL if SHM rejected/unavailable.
      if (
        usedShm &&
        (res.status === 400 || res.status === 403 || res.status === 404)
      ) {
        if (res.status === 403 || res.status === 404) {
          this.#disabledVisionShmOrigins.add(origin);
          this.#autoDetectedVisionShmOrigins.delete(origin);
        }
        await res.body?.cancel?.().catch(() => undefined);
        usedShm = false;
        const fallbackDataUrl = resolveInlineDataUrl();
        if (
          this.#frameDedupOption !== false &&
          fallbackDataUrl &&
          fallbackDataUrl.length <= MAX_PREENCODE_DATA_URL_BYTES
        ) {
          res = await postPreencode(fallbackDataUrl, false);
        } else {
          return {
            ok: false,
            status: "circuit_broken",
            httpStatus: res.status,
          };
        }
      }

      if (res.status === 404 || res.status === 403) {
        this.#disabledPreencodeOrigins.add(origin);
        this.#disabledDedupOrigins.add(origin);
        this.#autoDetectedDedupOrigins.delete(origin);
        return { ok: false, status: "circuit_broken", httpStatus: res.status };
      }
      if (res.status === 503) {
        this.#disabledPreencodeOrigins.add(origin);
        return { ok: false, status: "circuit_broken", httpStatus: res.status };
      }
      if (res.status === 429) {
        return { ok: false, status: "skipped_busy", httpStatus: 429 };
      }
      if (!res.ok) {
        return { ok: false, status: "error", httpStatus: res.status };
      }

      const json = (await res.json().catch(() => null)) as {
        readonly status?: unknown;
        readonly image_id?: unknown;
        readonly tokens?: unknown;
        readonly cached?: unknown;
      } | null;

      const serverImageId =
        typeof json?.image_id === "string" && isValidFrameBlobKey(json.image_id)
          ? json.image_id
          : undefined;
      // On the zero-copy `vision_shm://` path, skip eager Base64 + secondary SHA-256
      // when the server returns a valid `image_id`. `FrameDedupClient` only rewrites
      // frames whose real `dataUrl` hash matches `serverImageId`, so an unrelated ID
      // can never authorize a mismatched `linger-blob://` reference.
      const localUrlForKey =
        usedShm && serverImageId !== undefined
          ? undefined
          : resolveInlineDataUrl();
      const localKey = localUrlForKey
        ? computeFrameBlobKey(localUrlForKey)
        : undefined;
      // A late or unrelated receipt must never authorize a blob reference.
      const observationInvalid =
        opts.observation &&
        (json?.status !== "ready" ||
          (usedShm
            ? serverImageId === undefined
            : !localKey || serverImageId !== localKey));
      if (
        combinedSignal.aborted ||
        cfg !== this.resolvedConfig ||
        observationInvalid
      ) {
        return { ok: false, status: "error", httpStatus: res.status };
      }
      const trackedBytes =
        localUrlForKey?.length ??
        Math.ceil(((opts.visionShm?.len ?? 0) * 4) / 3) + 23;
      if (localKey) {
        dedupClient.recordConfirmed(localKey, trackedBytes);
      }
      if (serverImageId && serverImageId !== localKey) {
        dedupClient.recordConfirmed(serverImageId, trackedBytes);
      }
      if (this.#frameDedupOption === undefined) {
        this.#autoDetectedDedupOrigins.add(origin);
      }

      const resolvedId = serverImageId ?? localKey;
      return {
        ok: true,
        status: "ready",
        httpStatus: res.status,
        ...(resolvedId !== undefined ? { imageId: resolvedId } : {}),
        ...(typeof json?.tokens === "number" ? { tokens: json.tokens } : {}),
        ...(typeof json?.cached === "boolean" ? { cached: json.cached } : {}),
        ...(usedShm ? { usedVisionShm: true } : {}),
      };
    } catch {
      return { ok: false, status: "error" };
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------

  #buildEndpoints(options: LiveModelClientOptions): ResolvedLiveModelConfig[] {
    const primary = resolveLiveModelConfig(options);
    const fallbacks = this.#resolveFallbackList(
      options.fallbacks,
      options.fallbackAdapters,
    );
    return [primary, ...fallbacks];
  }

  #resolveFallbackList(
    fallbacks?: readonly LiveModelEndpointInput[],
    fallbackAdapters?: readonly ModelAdapter[],
  ): ResolvedLiveModelConfig[] {
    const out: ResolvedLiveModelConfig[] = [];
    for (const item of fallbacks ?? []) {
      if (isModelAdapterInstance(item)) {
        out.push(resolveLiveModelConfig({ adapter: item }));
      } else {
        out.push(resolveLiveModelConfig(item));
      }
    }
    for (const adapter of fallbackAdapters ?? []) {
      out.push(resolveLiveModelConfig({ adapter }));
    }
    return out;
  }

  #getFrameDedupClient(sessionId: string): FrameDedupClient {
    let client = this.#frameDedupClients.get(sessionId);
    if (!client) {
      client = new FrameDedupClient();
      this.#frameDedupClients.set(sessionId, client);
    }
    return client;
  }

  #resetAllFrameDedupClients(): void {
    this.clearVisionFrames();
    for (const client of this.#frameDedupClients.values()) {
      client.reset();
    }
    this.#frameDedupClients.clear();
  }

  #createCallMetricsState(
    options?: LiveModelCallOptions,
    fallbackPriority: SkydivePriority = this.#defaultPriority,
  ): CallMetricsState {
    return {
      priority: options?.priority ?? fallbackPriority,
      sessionId:
        sanitizeLiveAsciiHeaderField(options?.sessionId) || this.#sessionId,
      ...(options?.temperature !== undefined &&
      Number.isFinite(options.temperature)
        ? { temperatureOverride: options.temperature }
        : {}),
      ...(options?.onContextOverflow
        ? { onContextOverflow: options.onContextOverflow }
        : {}),
      startedAt: this.#clock(),
    };
  }

  #snapshotCallMetrics(state: CallMetricsState): LiveModelCallMetrics {
    return {
      ...(state.ttftMs !== undefined ? { ttftMs: state.ttftMs } : {}),
      ...(state.usage ? { usage: state.usage } : {}),
      ...(state.finishReason !== undefined
        ? { finishReason: state.finishReason }
        : {}),
      elapsedMs: Math.max(0, Math.round(this.#clock() - state.startedAt)),
      priority: state.priority,
      sessionId: state.sessionId,
    };
  }

  #recordCallTtft(state: CallMetricsState, ttftMs: number): void {
    state.ttftMs = ttftMs;
    this.#lastTtftMs = ttftMs;
  }

  #recordCallUsage(state: CallMetricsState, usage: Usage): void {
    state.usage = usage;
    this.#lastUsage = usage;
  }

  #recordCallFinishReason(state: CallMetricsState, reason: string): void {
    state.finishReason = reason;
    this.#lastFinishReason = reason;
  }

  #activateFallback(fromIndex: number, toIndex: number, err: unknown): void {
    this.#activeIndex = toIndex;
    this.#resetAllFrameDedupClients();
    const reason =
      err instanceof Error && err.message.length > 0
        ? err.message
        : "primary model endpoint failed";
    this.#logger?.warn?.("skydive.live.model_failover", {
      reason,
      fromIndex,
      toIndex,
    });
    this.#onFailover?.(reason, { reason, error: err, fromIndex, toIndex });
  }

  #resolveOriginKey(baseUrl: string): string | undefined {
    try {
      return new URL(baseUrl).origin.toLowerCase();
    } catch {
      return undefined;
    }
  }

  #isSelfHostedProbeTarget(baseUrl: string): boolean {
    return isLocalOrPrivateLanBaseUrl(baseUrl);
  }

  #buildPreencodeUrl(baseUrl: string): string {
    const clean = normalizeBaseUrl(baseUrl);
    if (clean.endsWith("/v1")) {
      return `${clean}/vision/preencode`;
    }
    return `${clean}/v1/vision/preencode`;
  }

  #maybeProbeLoopbackFrameDedup(cfg: ResolvedLiveModelConfig): void {
    const wantsDedupProbe = this.#frameDedupOption === undefined;
    const wantsShmProbe =
      this.#visionShmOption === undefined && isLoopbackBaseUrl(cfg.baseUrl);
    if (
      (!wantsDedupProbe && !wantsShmProbe) ||
      cfg.transport !== "http" ||
      cfg.fetchFn !== undefined ||
      cfg.wireProtocol !== "openai-chat" ||
      !cfg.baseUrl ||
      !this.#isSelfHostedProbeTarget(cfg.baseUrl)
    ) {
      return;
    }
    const origin = this.#resolveOriginKey(cfg.baseUrl);
    if (
      !origin ||
      this.#probedDedupOrigins.has(origin) ||
      (this.#disabledDedupOrigins.has(origin) &&
        (!wantsShmProbe || this.#disabledVisionShmOrigins.has(origin)))
    ) {
      return;
    }
    this.#probedDedupOrigins.add(origin);

    const ac = new AbortController();
    const timer = setTimeout(
      () => ac.abort(),
      FRAME_DEDUP_AUTO_PROBE_TIMEOUT_MS,
    );
    timer.unref?.();

    const epoch = this.#configEpoch;
    let settled = false;
    const probeHolder: { promise?: Promise<void> } = {};
    probeHolder.promise = (async (): Promise<void> => {
      try {
        const res = await fetch(`${origin}/health`, {
          method: "GET",
          headers: this.#buildHeaders(cfg),
          signal: ac.signal,
        });
        if (epoch !== this.#configEpoch) {
          return;
        }
        if (!res.ok) {
          this.#probedWithoutDedupOrigins.add(origin);
          return;
        }
        const headerFlag = res.headers.get("x-linger-frame-dedup");
        const shmHeaderFlag = res.headers.get("x-skydive-vision-shm");
        const json = (await res.json().catch(() => null)) as {
          readonly linger_frame_dedup?: unknown;
          readonly vision_shm?: unknown;
          readonly service?: unknown;
        } | null;
        if (epoch !== this.#configEpoch) {
          return;
        }

        if (
          headerFlag === "1" ||
          headerFlag?.toLowerCase() === "true" ||
          json?.linger_frame_dedup === true ||
          json?.service === "linger-skydive-dedup-gateway"
        ) {
          this.#autoDetectedDedupOrigins.add(origin);
        } else {
          this.#probedWithoutDedupOrigins.add(origin);
        }

        if (
          isLoopbackBaseUrl(cfg.baseUrl) &&
          (shmHeaderFlag === "1" ||
            shmHeaderFlag?.toLowerCase() === "true" ||
            json?.vision_shm === true)
        ) {
          this.#autoDetectedVisionShmOrigins.add(origin);
        }
      } catch {
        // Non-blocking best-effort probe: silently ignore non-gateway servers.
      } finally {
        settled = true;
        clearTimeout(timer);
        if (
          epoch === this.#configEpoch &&
          probeHolder.promise !== undefined &&
          this.#probePromises.get(origin) === probeHolder.promise
        ) {
          this.#probePromises.delete(origin);
        }
      }
    })();
    if (!settled) {
      this.#probePromises.set(origin, probeHolder.promise);
    }
  }

  #canUseVisionShm(cfg: ResolvedLiveModelConfig): boolean {
    if (
      this.#visionShmOption === false ||
      cfg.transport !== "http" ||
      !cfg.baseUrl ||
      cfg.wireProtocol !== "openai-chat" ||
      !isLoopbackBaseUrl(cfg.baseUrl)
    ) {
      return false;
    }
    const origin = this.#resolveOriginKey(cfg.baseUrl);
    if (!origin || this.#disabledVisionShmOrigins.has(origin)) {
      return false;
    }
    if (this.#visionShmOption === true) {
      return true;
    }
    return this.#autoDetectedVisionShmOrigins.has(origin);
  }

  #stripVisionShmForWire(
    messages: readonly ChatMessage[],
  ): readonly ChatMessage[] {
    let anyChanged = false;
    const mapped = messages.map((msg) => {
      if (typeof msg.content === "string") return msg;
      let msgChanged = false;
      const nextParts: ChatContentPart[] = msg.content.map((part) => {
        if (part.type !== "image_url") return part;
        const imgUrl = part.image_url as {
          readonly url: string;
          readonly detail?: "auto" | "low" | "high";
          readonly blob_key?: string;
          readonly vision_shm?: VisionShmDescriptor;
        };
        if (imgUrl.vision_shm === undefined) return part;
        msgChanged = true;
        anyChanged = true;
        return {
          type: "image_url",
          image_url: {
            url: imgUrl.url,
            ...(imgUrl.detail !== undefined ? { detail: imgUrl.detail } : {}),
            ...(imgUrl.blob_key !== undefined
              ? { blob_key: imgUrl.blob_key }
              : {}),
          },
        };
      });
      return msgChanged ? { ...msg, content: nextParts } : msg;
    });
    return anyChanged ? mapped : messages;
  }

  #applyVisionShmToMessages(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
  ): {
    readonly wireMessages: readonly ChatMessage[];
    readonly fallbackMessages: readonly ChatMessage[];
    readonly active: boolean;
    readonly replacedBlobKeys: ReadonlySet<string>;
  } {
    const fallbackMessages = this.#stripVisionShmForWire(messages);
    const replacedBlobKeys = new Set<string>();
    if (!this.#canUseVisionShm(cfg)) {
      return {
        wireMessages: fallbackMessages,
        fallbackMessages,
        active: false,
        replacedBlobKeys,
      };
    }
    let active = false;
    const lastMessageIdx = messages.length - 1;
    const wireMessages = messages.map((msg, msgIdx) => {
      if (typeof msg.content === "string") return msg;
      // Only rewrite the latest message's frames to `vision_shm://`: native staging rings
      // hold 4 rotating slots, so older ledger turns may already be `shm_unlink()`ed and
      // must keep their inline/dedup wire representation instead of triggering 404/400.
      const allowShmOnThisMessage = msgIdx === lastMessageIdx;
      let msgChanged = false;
      const nextParts: ChatContentPart[] = msg.content.map((part) => {
        if (part.type !== "image_url") return part;
        const imgUrl = part.image_url as {
          readonly url: string;
          readonly detail?: "auto" | "low" | "high";
          readonly blob_key?: string;
          readonly vision_shm?: VisionShmDescriptor;
        };
        if (imgUrl.url.startsWith("linger-blob://")) {
          if (imgUrl.vision_shm === undefined) return part;
          msgChanged = true;
          return {
            type: "image_url",
            image_url: {
              url: imgUrl.url,
              ...(imgUrl.detail !== undefined ? { detail: imgUrl.detail } : {}),
              ...(imgUrl.blob_key !== undefined
                ? { blob_key: imgUrl.blob_key }
                : {}),
            },
          };
        }
        if (imgUrl.url.startsWith("vision_shm://")) {
          active = true;
          if (
            imgUrl.vision_shm === undefined &&
            imgUrl.blob_key === undefined
          ) {
            return part;
          }
          msgChanged = true;
          return {
            type: "image_url",
            image_url: {
              url: imgUrl.url,
              ...(imgUrl.detail !== undefined ? { detail: imgUrl.detail } : {}),
            },
          };
        }
        if (
          !allowShmOnThisMessage ||
          !isValidVisionShmDescriptor(imgUrl.vision_shm)
        ) {
          if (imgUrl.vision_shm === undefined) return part;
          msgChanged = true;
          return {
            type: "image_url",
            image_url: {
              url: imgUrl.url,
              ...(imgUrl.detail !== undefined ? { detail: imgUrl.detail } : {}),
              ...(imgUrl.blob_key !== undefined
                ? { blob_key: imgUrl.blob_key }
                : {}),
            },
          };
        }
        active = true;
        msgChanged = true;
        if (typeof imgUrl.blob_key === "string" && imgUrl.blob_key.length > 0) {
          replacedBlobKeys.add(imgUrl.blob_key);
        }
        return {
          type: "image_url",
          image_url: {
            url: buildVisionShmUrl(imgUrl.vision_shm),
            ...(imgUrl.detail !== undefined ? { detail: imgUrl.detail } : {}),
          },
        };
      });
      return msgChanged ? { ...msg, content: nextParts } : msg;
    });
    return {
      wireMessages: active ? wireMessages : fallbackMessages,
      fallbackMessages,
      active,
      replacedBlobKeys,
    };
  }

  #canUseFrameDedup(cfg: ResolvedLiveModelConfig): boolean {
    if (
      this.#frameDedupOption === false ||
      !cfg.baseUrl ||
      cfg.wireProtocol !== "openai-chat" ||
      !this.#isSelfHostedProbeTarget(cfg.baseUrl)
    ) {
      return false;
    }
    const origin = this.#resolveOriginKey(cfg.baseUrl);
    if (!origin || this.#disabledDedupOrigins.has(origin)) {
      return false;
    }
    if (this.#frameDedupOption !== true) {
      if (!this.#autoDetectedDedupOrigins.has(origin)) {
        return false;
      }
    }
    return true;
  }

  #applyImageDetail(messages: readonly ChatMessage[]): readonly ChatMessage[] {
    if (this.#imageDetail === undefined) {
      return messages;
    }
    return messages.map((msg) => {
      if (typeof msg.content === "string") return msg;
      let changed = false;
      const nextParts: ChatContentPart[] = msg.content.map((part) => {
        if (part.type !== "image_url") return part;
        const existingDetail = (
          part.image_url as { readonly detail?: "auto" | "low" | "high" }
        ).detail;
        if (existingDetail !== undefined) return part;
        changed = true;
        return {
          type: "image_url",
          image_url: {
            ...part.image_url,
            detail: this.#imageDetail,
          } as ChatContentPart extends { type: "image_url"; image_url: infer U }
            ? U
            : never,
        };
      });
      return changed ? { ...msg, content: nextParts } : msg;
    });
  }

  #stripBlobKeysForRawFallback(
    messages: readonly ChatMessage[],
  ): readonly ChatMessage[] {
    return messages.map((msg) => {
      if (typeof msg.content === "string") return msg;
      const nextParts: ChatContentPart[] = msg.content.map((part) => {
        if (part.type !== "image_url") return part;
        const imgUrl = part.image_url as {
          readonly url: string;
          readonly detail?: "auto" | "low" | "high";
          readonly blob_key?: string;
        };
        if (imgUrl.blob_key === undefined) {
          return part;
        }
        return {
          type: "image_url",
          image_url: {
            url: imgUrl.url,
            ...(imgUrl.detail !== undefined ? { detail: imgUrl.detail } : {}),
          },
        };
      });
      return { ...msg, content: nextParts };
    });
  }

  #compressImagesForDedup(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    forceUploadKeys?: ReadonlySet<string>,
    sessionId = this.#sessionId,
  ): {
    readonly messages: readonly ChatMessage[];
    readonly uploadedKeys: readonly string[];
    readonly enabled: boolean;
  } {
    if (!this.#canUseFrameDedup(cfg)) {
      return { messages, uploadedKeys: [], enabled: false };
    }
    const compressed = this.#getFrameDedupClient(sessionId).compressMessages(
      messages,
      forceUploadKeys,
    );
    return {
      messages: compressed.messages as unknown as readonly ChatMessage[],
      uploadedKeys: compressed.uploadedKeys,
      enabled: true,
    };
  }

  #resolveRequestUrl(cfg: ResolvedLiveModelConfig): string {
    const suffix =
      cfg.endpointPath || defaultEndpointForWireProtocol(cfg.wireProtocol);
    const normalizedSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
    if (cfg.baseUrl.endsWith(normalizedSuffix)) {
      return cfg.baseUrl;
    }
    return `${cfg.baseUrl}${normalizedSuffix}`;
  }

  #buildHeaders(
    cfg: ResolvedLiveModelConfig,
    opts?: {
      readonly sessionId?: string;
      readonly priority?: SkydivePriority;
    },
  ): Record<string, string> {
    const effectiveSessionId =
      sanitizeLiveAsciiHeaderField(opts?.sessionId) || this.#sessionId;
    const effectivePriority = opts?.priority ?? this.#defaultPriority;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-linger-skydive-session-id": effectiveSessionId,
      ...(cfg.sendPriorityHeader
        ? { "x-skydive-priority": effectivePriority }
        : {}),
      ...cfg.headers,
    };
    if (cfg.wireProtocol === "anthropic") {
      if (
        headers["anthropic-version"] === undefined &&
        headers["Anthropic-Version"] === undefined
      ) {
        headers["anthropic-version"] = "2023-06-01";
      }
      if (
        cfg.apiKey.length > 0 &&
        headers["x-api-key"] === undefined &&
        headers["X-Api-Key"] === undefined
      ) {
        headers["x-api-key"] = cfg.apiKey;
      }
    }
    if (
      cfg.apiKey.length > 0 &&
      headers.authorization === undefined &&
      headers.Authorization === undefined
    ) {
      headers.authorization = `Bearer ${cfg.apiKey}`;
    }
    if (
      (cfg.baseUrl.toLowerCase().includes("opencode.ai") ||
        cfg.apiKey.startsWith("oc_sk_")) &&
      headers["x-opencode-session"] === undefined
    ) {
      headers["x-opencode-session"] = effectiveSessionId.startsWith("ses_")
        ? effectiveSessionId
        : `ses_${effectiveSessionId}`;
    }
    return headers;
  }

  async #collectSlowGeneration(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    phase: SlowGeneration["phase"],
    signal: AbortSignal,
    state: CallMetricsState,
    settle: SlowCallOptions["settleGeneration"],
  ): Promise<
    | { ok: true; content: string; reasoning: string }
    | { ok: false; error: unknown }
  > {
    state.startedAt = this.#clock();
    state.usage = undefined;
    state.ttftMs = undefined;
    state.finishReason = undefined;
    let content = "";
    let reasoning = "";
    let returned = false;
    const primary = phase === "primary";
    try {
      for await (const chunk of this.#streamEndpoint(
        cfg,
        messages,
        primary ? "slow" : "slow_rescue",
        signal,
        primary ? undefined : 512,
        state,
      )) {
        content += chunk.contentDelta;
        if (primary) reasoning += chunk.reasoningDelta;
      }
      returned = true;
      return { ok: true, content, reasoning };
    } catch (error) {
      return { ok: false, error };
    } finally {
      // Keep policy failures outside transport retry and failover handling.
      settle?.({
        phase,
        status: signal.aborted ? "aborted" : returned ? "returned" : "failed",
        elapsedMs: Math.max(0, Math.round(this.#clock() - state.startedAt)),
        ...(state.ttftMs !== undefined ? { ttftMs: state.ttftMs } : {}),
        ...(state.finishReason !== undefined
          ? { finishReason: state.finishReason }
          : {}),
        ...(state.usage ? { usage: state.usage } : {}),
      });
    }
  }

  #slowRescueMessages(
    messages: readonly ChatMessage[],
    reasoning: string,
  ): ChatMessage[] {
    const excerpt = reasoning.trim().slice(-2000);
    const rescuePrompt = excerpt
      ? `[Completed reasoning excerpt]\n${excerpt}\n\nOutput ONLY the final valid JSON object with exact keys: goal_met, keep_running, next_plan, user_reply.`
      : "Output ONLY the final valid JSON object with exact keys: goal_met, keep_running, next_plan, user_reply (keep next_plan concise, max 1-2 sentences).";
    return [...messages, { role: "user", content: rescuePrompt }];
  }

  #endpointKey(cfg: ResolvedLiveModelConfig): string {
    return `${cfg.wireProtocol}\0${cfg.baseUrl}\0${cfg.endpointPath}\0${cfg.model}`;
  }

  #buildRequestBody(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "slow_rescue" | "prefill" | "prefill_slow",
    omitReasoningEffort = false,
    omitStreamOptions = false,
    omitResponseFormat = false,
    omitChatTemplateKwargs = false,
    forceUnitTemperature = false,
    maxTokensOverride?: number,
    omitPreserveThinking = false,
    temperatureOverride?: number,
  ): Record<string, unknown> {
    const isSlowTemplate = gear === "slow" || gear === "prefill_slow";
    const maxTokens =
      maxTokensOverride ??
      (gear === "prefill" || gear === "prefill_slow"
        ? 1
        : gear === "slow_rescue"
          ? 512
          : gear === "slow"
            ? this.#params.slowMaxTokens
            : this.#params.fastMaxTokens);

    const endpointKey = this.#endpointKey(cfg);
    const skipReasoningEffort =
      gear === "slow_rescue" ||
      omitReasoningEffort ||
      (isSlowTemplate
        ? this.#unsupportedSlowReasoningEffortEndpoints.has(endpointKey)
        : this.#unsupportedFastReasoningNoneEndpoints.has(endpointKey));
    const skipResponseFormat =
      omitResponseFormat ||
      this.#unsupportedResponseFormatEndpoints.has(endpointKey);
    const skipChatTemplateKwargs =
      omitChatTemplateKwargs ||
      this.#unsupportedChatTemplateKwargsEndpoints.has(endpointKey);
    const skipPreserveThinking =
      omitPreserveThinking ||
      this.#unsupportedPreserveThinkingEndpoints.has(endpointKey);
    const useChatTemplate =
      !skipChatTemplateKwargs && usesChatTemplateThinkingKwargs(cfg);

    const anthropicSlowUnitTemp =
      isSlowTemplate &&
      !useChatTemplate &&
      (cfg.provider === "anthropic" ||
        (cfg.baseUrl.length > 0 && isDefaultAnthropicUrl(cfg.baseUrl)));
    const requiresUnitTemp =
      forceUnitTemperature ||
      this.#unitTemperatureThinkingEndpoints.has(endpointKey) ||
      anthropicSlowUnitTemp;
    const temperature = requiresUnitTemp
      ? 1.0
      : temperatureOverride !== undefined
        ? temperatureOverride
        : isSlowTemplate
          ? this.#params.slowTemperature
          : this.#params.fastTemperature;

    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      stream: true,
      max_tokens: maxTokens,
      temperature,
    };

    if (!omitStreamOptions) {
      body.stream_options = { include_usage: true };
    }

    if ((gear === "slow" || gear === "slow_rescue") && !skipResponseFormat) {
      body.response_format = { type: "json_object" };
    }

    if (useChatTemplate) {
      const isDeepSeek = /deepseek/i.test(cfg.model);
      const isQwen4 = /\bqwen[-_]?4\b|qwen4/i.test(cfg.model);
      const templateKwargs: Record<string, unknown> = {
        enable_thinking: isSlowTemplate,
        ...(isDeepSeek
          ? { thinking_mode: isSlowTemplate ? "thinking" : "chat" }
          : {}),
      };
      if (
        !skipPreserveThinking &&
        (this.#preserveThinkingOption !== undefined || isQwen4)
      ) {
        templateKwargs.preserve_thinking =
          this.#preserveThinkingOption ?? false;
      }
      if (isSlowTemplate && !skipReasoningEffort) {
        templateKwargs.reasoning_effort = this.#params.slowReasoningEffort;
        if (!isDeepSeek) {
          body.reasoning_effort = this.#params.slowReasoningEffort;
        }
      }
      body.chat_template_kwargs = templateKwargs;
    } else if (isSlowTemplate && !skipReasoningEffort) {
      body.reasoning_effort = this.#params.slowReasoningEffort;
    } else if (
      !isSlowTemplate &&
      !skipReasoningEffort &&
      supportsFastReasoningEffortNone(cfg)
    ) {
      body.reasoning_effort = "none";
    }

    return body;
  }

  async *#streamEndpoint(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "slow_rescue" | "prefill" | "prefill_slow",
    signal: AbortSignal,
    maxTokensOverride?: number,
    callState: CallMetricsState = this.#createCallMetricsState(),
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    if (cfg.transport === "adapter" && cfg.adapter) {
      yield* this.#streamViaAdapter(
        cfg.adapter,
        messages,
        gear === "prefill_slow"
          ? "prefill"
          : gear === "slow_rescue"
            ? "fast"
            : gear,
        signal,
        callState,
        maxTokensOverride,
      );
      return;
    }
    if (cfg.wireProtocol === "anthropic") {
      yield* this.#streamViaAnthropicMessages(
        cfg,
        messages,
        gear,
        signal,
        maxTokensOverride,
        callState,
      );
      return;
    }
    if (cfg.wireProtocol === "openai-responses") {
      yield* this.#streamViaOpenAiResponses(
        cfg,
        messages,
        gear,
        signal,
        maxTokensOverride,
        callState,
      );
      return;
    }
    yield* this.#streamViaHttp(
      cfg,
      messages,
      gear,
      signal,
      maxTokensOverride,
      callState,
    );
  }

  async *#streamViaAdapter(
    adapter: ModelAdapter,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "prefill",
    signal: AbortSignal,
    callState: CallMetricsState,
    maxTokensOverride?: number,
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    const startedAt = callState.startedAt;
    let recordedTtft = false;

    const turnInput = messagesToPlannerTurnInput(
      messages,
      gear,
      this.#params,
      (usage: ModelTurnUsage) => {
        if (usage.ttftMs !== undefined && !recordedTtft) {
          this.#recordCallTtft(
            callState,
            Math.max(0, Math.round(usage.ttftMs)),
          );
          recordedTtft = true;
        }
        if (
          usage.inputTokens !== undefined ||
          usage.outputTokens !== undefined
        ) {
          this.#recordCallUsage(callState, {
            promptTokens: usage.inputTokens ?? 0,
            completionTokens: usage.outputTokens ?? 0,
            ...(usage.cachedInputTokens !== undefined
              ? { cachedTokens: usage.cachedInputTokens }
              : {}),
          });
        }
      },
      signal,
      maxTokensOverride,
    );

    if (gear === "slow") {
      let collected = "";
      for await (const delta of adapter.planStream(turnInput, signal)) {
        signal.throwIfAborted();
        if (delta.length > 0 && !recordedTtft) {
          this.#recordCallTtft(
            callState,
            Math.max(0, Math.round(this.#clock() - startedAt)),
          );
          recordedTtft = true;
        }
        collected += delta;
      }
      if (
        !hasJsonObject(collected) &&
        parseLiveText(collected).commands.some((c) => c.verb === "done")
      ) {
        yield {
          contentDelta: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
          }),
          reasoningDelta: "",
        };
        return;
      }
      if (collected.length > 0) {
        yield { contentDelta: collected, reasoningDelta: "" };
      }
      return;
    }

    for await (const delta of adapter.planStream(turnInput, signal)) {
      signal.throwIfAborted();
      if (delta.length > 0 && !recordedTtft) {
        this.#recordCallTtft(
          callState,
          Math.max(0, Math.round(this.#clock() - startedAt)),
        );
        recordedTtft = true;
      }
      if (delta.length > 0) {
        yield { contentDelta: delta, reasoningDelta: "" };
      }
    }
  }

  #buildAnthropicMessagesBody(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "slow_rescue" | "prefill" | "prefill_slow",
    omitTemperature: boolean,
    maxTokensOverride?: number,
    omitCacheControl = false,
    temperatureOverride?: number,
  ): Record<string, unknown> {
    const isSlowTemplate = gear === "slow" || gear === "prefill_slow";
    const maxTokens =
      maxTokensOverride ??
      (gear === "prefill" || gear === "prefill_slow"
        ? 1
        : gear === "slow"
          ? this.#params.slowMaxTokens
          : this.#params.fastMaxTokens);
    const temperature =
      temperatureOverride !== undefined
        ? temperatureOverride
        : isSlowTemplate
          ? this.#params.slowTemperature
          : this.#params.fastTemperature;

    const systemBlocks: string[] = [];
    const converted: Array<{
      role: "user" | "assistant";
      content: Array<Record<string, unknown>>;
    }> = [];

    const toAnthropicBlocks = (
      content: string | ChatContentPart[],
    ): Array<Record<string, unknown>> => {
      if (typeof content === "string") {
        return content.length > 0 ? [{ type: "text", text: content }] : [];
      }
      const blocks: Array<Record<string, unknown>> = [];
      for (const part of content) {
        if (part.type === "text") {
          if (part.text.length > 0) {
            blocks.push({ type: "text", text: part.text });
          }
        } else if (part.type === "image_url") {
          const rawUrl = part.image_url.url;
          const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(rawUrl);
          if (m?.[1] && m[2]) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: m[1],
                data: m[2],
              },
            });
          } else if (/^https?:\/\//i.test(rawUrl)) {
            blocks.push({
              type: "image",
              source: {
                type: "url",
                url: rawUrl,
              },
            });
          }
        }
      }
      return blocks;
    };

    for (const msg of messages) {
      if (msg.role === "system") {
        const text = extractTextFromContent(msg.content).trim();
        if (text) systemBlocks.push(text);
        continue;
      }
      const role: "user" | "assistant" =
        msg.role === "assistant" ? "assistant" : "user";
      const blocks = toAnthropicBlocks(msg.content);
      if (blocks.length === 0) continue;
      const prev = converted[converted.length - 1];
      if (prev && prev.role === role) {
        prev.content.push(...blocks);
      } else {
        converted.push({ role, content: blocks });
      }
    }

    if (converted.length === 0 || converted[0]?.role !== "user") {
      converted.unshift({
        role: "user",
        content: [{ type: "text", text: "[START]" }],
      });
    }

    if (!omitCacheControl && converted.length >= 2) {
      const stableTurn = converted[converted.length - 2];
      if (stableTurn && stableTurn.content.length > 0) {
        const lastIdx = stableTurn.content.length - 1;
        const lastBlock = stableTurn.content[lastIdx];
        if (lastBlock) {
          stableTurn.content[lastIdx] = {
            ...lastBlock,
            cache_control: { type: "ephemeral" },
          };
        }
      }
    }

    const system = systemBlocks.join("\n\n");
    return {
      model: cfg.model,
      max_tokens: maxTokens,
      stream: true,
      ...(!omitTemperature ? { temperature } : {}),
      ...(system
        ? {
            system: omitCacheControl
              ? system
              : [
                  {
                    type: "text",
                    text: system,
                    cache_control: { type: "ephemeral" },
                  },
                ],
          }
        : {}),
      messages: converted,
    };
  }

  async *#streamViaAnthropicMessages(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "slow_rescue" | "prefill" | "prefill_slow",
    signal: AbortSignal,
    maxTokensOverride: number | undefined,
    callState: CallMetricsState,
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    if (!cfg.baseUrl) {
      throw new SkydiveModelError(
        "MODEL_CONFIG_ERROR",
        `No baseUrl configured for live Anthropic provider "${cfg.provider}"`,
      );
    }
    const fetchFn = cfg.fetchFn ?? fetch;
    const url = this.#resolveRequestUrl(cfg);
    const headers = this.#buildHeaders(cfg, {
      sessionId: callState.sessionId,
      priority: callState.priority,
    });
    const startedAt = callState.startedAt;
    let recordedTtft = false;
    signal.throwIfAborted();

    const timeoutController = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const resetIdleTimer = (): void => {
      clearIdleTimer();
      if (this.#requestTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        timeoutController.abort(
          new SkydiveModelError(
            "MODEL_REQUEST_FAILED",
            `Live Anthropic request timed out after ${String(this.#requestTimeoutMs)}ms`,
          ),
        );
      }, this.#requestTimeoutMs);
      idleTimer.unref?.();
    };
    const requestSignal =
      this.#requestTimeoutMs > 0
        ? AbortSignal.any([signal, timeoutController.signal])
        : signal;

    try {
      let activeMessages: readonly ChatMessage[] = messages;
      let omitTemperature = false;
      let omitCacheControl = false;
      let didContextOverflowRetry = false;
      let body = this.#buildAnthropicMessagesBody(
        cfg,
        activeMessages,
        gear,
        omitTemperature,
        maxTokensOverride,
        omitCacheControl,
        callState.temperatureOverride,
      );
      resetIdleTimer();
      let response = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: requestSignal,
      });
      resetIdleTimer();

      for (
        let attempt = 0;
        attempt < 3 && !response.ok && response.status === 400;
        attempt += 1
      ) {
        const errText = await response.text().catch(() => "");
        if (isContextOverflowErrorMessage(errText)) {
          const overflowHandler =
            callState.onContextOverflow ?? this.#onContextOverflow;
          if (!didContextOverflowRetry && overflowHandler) {
            const compacted = await overflowHandler({
              status: response.status,
              responseBody: errText,
              messages: activeMessages,
              gear,
              attempt: 0,
              sessionId: callState.sessionId,
            });
            if (Array.isArray(compacted) && compacted.length > 0) {
              didContextOverflowRetry = true;
              activeMessages = compacted;
              body = this.#buildAnthropicMessagesBody(
                cfg,
                activeMessages,
                gear,
                omitTemperature,
                maxTokensOverride,
                omitCacheControl,
                callState.temperatureOverride,
              );
              resetIdleTimer();
              response = await fetchFn(url, {
                method: "POST",
                headers,
                body: JSON.stringify(body),
                signal: requestSignal,
              });
              resetIdleTimer();
              continue;
            }
          }
          throw new ContextOverflowError(
            response.status,
            `Anthropic messages failed with context overflow HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
            errText,
          );
        }

        const rejectTemp =
          "temperature" in body && /temperature/i.test(errText);
        const rejectCacheControl: boolean =
          !omitCacheControl && /cache_control/i.test(errText);
        if (!rejectTemp && !rejectCacheControl) {
          throw new LiveHttpStatusError(
            response.status,
            `Anthropic messages failed with HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
            errText,
          );
        }
        omitTemperature = omitTemperature || rejectTemp;
        omitCacheControl = omitCacheControl || rejectCacheControl;
        body = this.#buildAnthropicMessagesBody(
          cfg,
          activeMessages,
          gear,
          omitTemperature,
          maxTokensOverride,
          omitCacheControl,
          callState.temperatureOverride,
        );
        resetIdleTimer();
        response = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: requestSignal,
        });
        resetIdleTimer();
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new LiveHttpStatusError(
          response.status,
          `Anthropic messages failed with HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
          errText,
        );
      }

      let promptTokens = 0;
      let completionTokens = 0;
      let cachedTokens: number | undefined;

      for await (const evt of iterateSseEvents(response, requestSignal)) {
        resetIdleTimer();
        requestSignal.throwIfAborted();
        const rawData = evt.data.trim();
        if (!rawData || rawData === "[DONE]") {
          if (rawData === "[DONE]") break;
          continue;
        }
        if (evt.event === "error") {
          throw new SkydiveModelError(
            "MODEL_REQUEST_FAILED",
            `Anthropic SSE error: ${rawData.slice(0, 240)}`,
          );
        }

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (parsed.type === "error" || parsed.error != null) {
          const errRec =
            typeof parsed.error === "object" && parsed.error !== null
              ? (parsed.error as Record<string, unknown>)
              : undefined;
          const msg =
            typeof errRec?.message === "string"
              ? errRec.message
              : "Anthropic stream returned error event";
          throw new SkydiveModelError("MODEL_REQUEST_FAILED", msg);
        }

        if (parsed.type === "message_start") {
          const msgObj =
            typeof parsed.message === "object" && parsed.message !== null
              ? (parsed.message as Record<string, unknown>)
              : undefined;
          const usage =
            typeof msgObj?.usage === "object" && msgObj.usage !== null
              ? (msgObj.usage as Record<string, unknown>)
              : undefined;
          if (usage) {
            const fresh = finiteTokenInt(usage.input_tokens) ?? 0;
            const created =
              finiteTokenInt(usage.cache_creation_input_tokens) ?? 0;
            const read = finiteTokenInt(usage.cache_read_input_tokens);
            promptTokens = fresh + created + (read ?? 0);
            if (read !== undefined) cachedTokens = read;
            this.#recordCallUsage(callState, {
              promptTokens,
              completionTokens,
              ...(cachedTokens !== undefined ? { cachedTokens } : {}),
            });
          }
          continue;
        }

        if (parsed.type === "message_delta") {
          const deltaObj =
            typeof parsed.delta === "object" && parsed.delta !== null
              ? (parsed.delta as Record<string, unknown>)
              : undefined;
          if (
            typeof deltaObj?.stop_reason === "string" &&
            deltaObj.stop_reason.length > 0
          ) {
            this.#recordCallFinishReason(callState, deltaObj.stop_reason);
          }
          const usage =
            typeof parsed.usage === "object" && parsed.usage !== null
              ? (parsed.usage as Record<string, unknown>)
              : undefined;
          const out = finiteTokenInt(usage?.output_tokens);
          if (out !== undefined) {
            completionTokens = out;
            this.#recordCallUsage(callState, {
              promptTokens,
              completionTokens,
              ...(cachedTokens !== undefined ? { cachedTokens } : {}),
            });
          }
          continue;
        }

        if (parsed.type === "message_stop") {
          break;
        }

        // Buffered non-SSE JSON fallback (`{ type: "message", content: [...] }`):
        if (parsed.type === "message" && Array.isArray(parsed.content)) {
          const usage =
            typeof parsed.usage === "object" && parsed.usage !== null
              ? (parsed.usage as Record<string, unknown>)
              : undefined;
          if (usage) {
            const fresh = finiteTokenInt(usage.input_tokens) ?? 0;
            const created =
              finiteTokenInt(usage.cache_creation_input_tokens) ?? 0;
            const read = finiteTokenInt(usage.cache_read_input_tokens);
            const out = finiteTokenInt(usage.output_tokens) ?? 0;
            this.#recordCallUsage(callState, {
              promptTokens: fresh + created + (read ?? 0),
              completionTokens: out,
              ...(read !== undefined ? { cachedTokens: read } : {}),
            });
          }
          let fullText = "";
          let fullThinking = "";
          for (const item of parsed.content) {
            if (typeof item !== "object" || item === null) continue;
            const block = item as Record<string, unknown>;
            if (block.type === "text" && typeof block.text === "string") {
              fullText += block.text;
            } else if (
              block.type === "thinking" &&
              typeof block.thinking === "string"
            ) {
              fullThinking += block.thinking;
            }
          }
          if (!recordedTtft && fullText.length > 0) {
            this.#recordCallTtft(
              callState,
              Math.max(0, Math.round(this.#clock() - startedAt)),
            );
            recordedTtft = true;
          }
          if (fullText.length > 0 || fullThinking.length > 0) {
            yield { contentDelta: fullText, reasoningDelta: fullThinking };
          }
          continue;
        }

        let contentDelta = "";
        let reasoningDelta = "";
        if (parsed.type === "content_block_start") {
          const cb =
            typeof parsed.content_block === "object" &&
            parsed.content_block !== null
              ? (parsed.content_block as Record<string, unknown>)
              : undefined;
          if (cb?.type === "text" && typeof cb.text === "string") {
            contentDelta = cb.text;
          } else if (
            cb?.type === "thinking" &&
            typeof cb.thinking === "string"
          ) {
            reasoningDelta = cb.thinking;
          }
        } else if (parsed.type === "content_block_delta") {
          const deltaObj =
            typeof parsed.delta === "object" && parsed.delta !== null
              ? (parsed.delta as Record<string, unknown>)
              : undefined;
          if (
            deltaObj?.type === "text_delta" &&
            typeof deltaObj.text === "string"
          ) {
            contentDelta = deltaObj.text;
          } else if (
            deltaObj?.type === "thinking_delta" &&
            typeof deltaObj.thinking === "string"
          ) {
            reasoningDelta = deltaObj.thinking;
          }
        }

        if (!recordedTtft && contentDelta.length > 0) {
          this.#recordCallTtft(
            callState,
            Math.max(0, Math.round(this.#clock() - startedAt)),
          );
          recordedTtft = true;
        }
        if (contentDelta.length > 0 || reasoningDelta.length > 0) {
          yield { contentDelta, reasoningDelta };
        }
      }
    } finally {
      clearIdleTimer();
    }
  }

  #buildOpenAiResponsesBody(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "slow_rescue" | "prefill" | "prefill_slow",
    omitReasoning: boolean,
    omitTextFormat: boolean,
    omitTemperature: boolean,
    omitStore: boolean,
    maxTokensOverride?: number,
    temperatureOverride?: number,
  ): Record<string, unknown> {
    const isSlowTemplate = gear === "slow" || gear === "prefill_slow";
    const rawMaxTokens =
      maxTokensOverride ??
      (gear === "prefill" || gear === "prefill_slow"
        ? 16
        : gear === "slow"
          ? this.#params.slowMaxTokens
          : this.#params.fastMaxTokens);
    // OpenAI `/responses` enforces `max_output_tokens >= 16`.
    const maxOutputTokens = Math.max(16, rawMaxTokens);
    const temperature =
      temperatureOverride !== undefined
        ? temperatureOverride
        : isSlowTemplate
          ? this.#params.slowTemperature
          : this.#params.fastTemperature;
    const endpointKey = this.#endpointKey(cfg);
    const skipReasoning =
      omitReasoning ||
      (isSlowTemplate
        ? this.#unsupportedSlowReasoningEffortEndpoints.has(endpointKey)
        : this.#unsupportedFastReasoningNoneEndpoints.has(endpointKey));
    const skipTextFormat =
      omitTextFormat ||
      this.#unsupportedResponseFormatEndpoints.has(endpointKey);

    const instructionsParts: string[] = [];
    const inputItems: Array<Record<string, unknown>> = [];

    for (const msg of messages) {
      if (msg.role === "system") {
        const text = extractTextFromContent(msg.content).trim();
        if (text) instructionsParts.push(text);
        continue;
      }
      if (msg.role === "assistant") {
        const text = extractTextFromContent(msg.content);
        if (text.length > 0) {
          inputItems.push({
            role: "assistant",
            content: [{ type: "output_text", text }],
          });
        }
        continue;
      }
      if (typeof msg.content === "string") {
        inputItems.push({
          role: "user",
          content: [{ type: "input_text", text: msg.content }],
        });
      } else {
        const parts: Array<Record<string, unknown>> = [];
        for (const part of msg.content) {
          if (part.type === "text") {
            parts.push({ type: "input_text", text: part.text });
          } else if (part.type === "image_url") {
            const existingDetail = (
              part.image_url as { readonly detail?: "auto" | "low" | "high" }
            ).detail;
            const effectiveDetail = existingDetail ?? this.#imageDetail;
            parts.push({
              type: "input_image",
              image_url: part.image_url.url,
              ...(effectiveDetail !== undefined
                ? { detail: effectiveDetail }
                : {}),
            });
          }
        }
        if (parts.length > 0) {
          inputItems.push({ role: "user", content: parts });
        }
      }
    }

    if (inputItems.length === 0) {
      inputItems.push({
        role: "user",
        content: [{ type: "input_text", text: "[START]" }],
      });
    }

    const instructions = instructionsParts.join("\n\n");
    const body: Record<string, unknown> = {
      model: cfg.model,
      stream: true,
      ...(!omitStore ? { store: false } : {}),
      ...(instructions ? { instructions } : {}),
      input: inputItems,
      max_output_tokens: maxOutputTokens,
      ...(!omitTemperature ? { temperature } : {}),
    };

    if (!skipReasoning && gear !== "slow_rescue") {
      if (isSlowTemplate) {
        body.reasoning = { effort: this.#params.slowReasoningEffort };
      } else if (supportsFastReasoningEffortNone(cfg)) {
        body.reasoning = { effort: "none" };
      }
    }
    if ((gear === "slow" || gear === "slow_rescue") && !skipTextFormat) {
      body.text = { format: { type: "json_object" } };
    }
    return body;
  }

  async *#streamViaOpenAiResponses(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "slow_rescue" | "prefill" | "prefill_slow",
    signal: AbortSignal,
    maxTokensOverride: number | undefined,
    callState: CallMetricsState,
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    if (!cfg.baseUrl) {
      throw new SkydiveModelError(
        "MODEL_CONFIG_ERROR",
        `No baseUrl configured for live OpenAI Responses provider "${cfg.provider}"`,
      );
    }
    const fetchFn = cfg.fetchFn ?? fetch;
    const url = this.#resolveRequestUrl(cfg);
    const headers = this.#buildHeaders(cfg, {
      sessionId: callState.sessionId,
      priority: callState.priority,
    });
    const startedAt = callState.startedAt;
    let recordedTtft = false;
    signal.throwIfAborted();

    const timeoutController = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const resetIdleTimer = (): void => {
      clearIdleTimer();
      if (this.#requestTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        timeoutController.abort(
          new SkydiveModelError(
            "MODEL_REQUEST_FAILED",
            `Live OpenAI Responses request timed out after ${String(this.#requestTimeoutMs)}ms`,
          ),
        );
      }, this.#requestTimeoutMs);
      idleTimer.unref?.();
    };
    const requestSignal =
      this.#requestTimeoutMs > 0
        ? AbortSignal.any([signal, timeoutController.signal])
        : signal;

    const extractOutputFromResponseObj = (
      respObj: Record<string, unknown>,
    ): { readonly text: string; readonly reasoning: string } => {
      let text =
        typeof respObj.output_text === "string" ? respObj.output_text : "";
      let reasoning = "";
      if (Array.isArray(respObj.output)) {
        for (const item of respObj.output) {
          if (typeof item !== "object" || item === null) continue;
          const outItem = item as Record<string, unknown>;
          if (outItem.type === "reasoning" && Array.isArray(outItem.summary)) {
            for (const s of outItem.summary) {
              if (
                typeof s === "object" &&
                s !== null &&
                typeof (s as Record<string, unknown>).text === "string"
              ) {
                reasoning += (s as { text: string }).text;
              }
            }
          }
          if (text.length === 0 && Array.isArray(outItem.content)) {
            for (const c of outItem.content) {
              if (typeof c !== "object" || c === null) continue;
              const part = c as Record<string, unknown>;
              if (
                (part.type === "output_text" || part.type === "text") &&
                typeof part.text === "string"
              ) {
                text += part.text;
              }
            }
          }
        }
      }
      return { text, reasoning };
    };

    const recordResponsesUsage = (rawUsage: unknown): void => {
      if (typeof rawUsage !== "object" || rawUsage === null) return;
      const u = rawUsage as Record<string, unknown>;
      const prompt =
        finiteTokenInt(u.input_tokens) ?? finiteTokenInt(u.prompt_tokens);
      const completion =
        finiteTokenInt(u.output_tokens) ?? finiteTokenInt(u.completion_tokens);
      const details =
        typeof u.input_tokens_details === "object" &&
        u.input_tokens_details !== null
          ? (u.input_tokens_details as Record<string, unknown>)
          : undefined;
      const cached =
        finiteTokenInt(details?.cached_tokens) ??
        finiteTokenInt(u.cached_tokens);
      if (prompt !== undefined || completion !== undefined) {
        this.#recordCallUsage(callState, {
          promptTokens: prompt ?? 0,
          completionTokens: completion ?? 0,
          ...(cached !== undefined ? { cachedTokens: cached } : {}),
        });
      }
    };

    try {
      let activeMessages: readonly ChatMessage[] = messages;
      let omitReasoning = false;
      let omitTextFormat = false;
      let omitTemperature = false;
      let omitStore = false;
      let rejectedReasoning = false;
      let rejectedTextFormat = false;
      let didContextOverflowRetry = false;
      const endpointKey = this.#endpointKey(cfg);
      const isSlowTemplate = gear === "slow" || gear === "prefill_slow";

      let currentBody = this.#buildOpenAiResponsesBody(
        cfg,
        activeMessages,
        gear,
        omitReasoning,
        omitTextFormat,
        omitTemperature,
        omitStore,
        maxTokensOverride,
        callState.temperatureOverride,
      );

      resetIdleTimer();
      let response = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(currentBody),
        signal: requestSignal,
      });
      resetIdleTimer();

      for (
        let attempt = 0;
        attempt < 3 && !response.ok && response.status === 400;
        attempt += 1
      ) {
        const errText = await response.text().catch(() => "");
        if (isContextOverflowErrorMessage(errText)) {
          const overflowHandler =
            callState.onContextOverflow ?? this.#onContextOverflow;
          if (!didContextOverflowRetry && overflowHandler) {
            const compacted = await overflowHandler({
              status: response.status,
              responseBody: errText,
              messages: activeMessages,
              gear,
              attempt: 0,
              sessionId: callState.sessionId,
            });
            if (Array.isArray(compacted) && compacted.length > 0) {
              didContextOverflowRetry = true;
              activeMessages = compacted;
              currentBody = this.#buildOpenAiResponsesBody(
                cfg,
                activeMessages,
                gear,
                omitReasoning,
                omitTextFormat,
                omitTemperature,
                omitStore,
                maxTokensOverride,
                callState.temperatureOverride,
              );
              resetIdleTimer();
              response = await fetchFn(url, {
                method: "POST",
                headers,
                body: JSON.stringify(currentBody),
                signal: requestSignal,
              });
              resetIdleTimer();
              continue;
            }
          }
          throw new ContextOverflowError(
            response.status,
            `OpenAI Responses failed with context overflow HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
            errText,
          );
        }
        const rejectTemperature =
          "temperature" in currentBody && /temperature/i.test(errText);
        const rejectStore =
          "store" in currentBody && /\bstore\b/i.test(errText);
        const rejectTextFormat =
          "text" in currentBody &&
          /\btext\b|json_object|format/i.test(errText) &&
          !/reasoning/i.test(errText);
        const rejectReasoning =
          "reasoning" in currentBody &&
          (/reasoning|effort|unsupported_value|unsupported_parameter/i.test(
            errText,
          ) ||
            (!rejectTemperature && !rejectStore && !rejectTextFormat));

        const nextOmitReasoning: boolean = omitReasoning || rejectReasoning;
        const nextOmitTextFormat: boolean = omitTextFormat || rejectTextFormat;
        const nextOmitTemperature: boolean =
          omitTemperature || rejectTemperature;
        const nextOmitStore: boolean = omitStore || rejectStore;

        if (
          nextOmitReasoning === omitReasoning &&
          nextOmitTextFormat === omitTextFormat &&
          nextOmitTemperature === omitTemperature &&
          nextOmitStore === omitStore
        ) {
          throw new LiveHttpStatusError(
            response.status,
            `OpenAI Responses failed with HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
            errText,
          );
        }

        if (rejectReasoning) {
          rejectedReasoning = true;
        }
        if (rejectTextFormat) {
          rejectedTextFormat = true;
        }

        omitReasoning = nextOmitReasoning;
        omitTextFormat = nextOmitTextFormat;
        omitTemperature = nextOmitTemperature;
        omitStore = nextOmitStore;

        currentBody = this.#buildOpenAiResponsesBody(
          cfg,
          activeMessages,
          gear,
          omitReasoning,
          omitTextFormat,
          omitTemperature,
          omitStore,
          maxTokensOverride,
          callState.temperatureOverride,
        );
        resetIdleTimer();
        response = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(currentBody),
          signal: requestSignal,
        });
        resetIdleTimer();
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new LiveHttpStatusError(
          response.status,
          `OpenAI Responses failed with HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
          errText,
        );
      }

      if (rejectedReasoning) {
        if (isSlowTemplate) {
          this.#unsupportedSlowReasoningEffortEndpoints.add(endpointKey);
        } else {
          this.#unsupportedFastReasoningNoneEndpoints.add(endpointKey);
        }
      }
      if (rejectedTextFormat) {
        this.#unsupportedResponseFormatEndpoints.add(endpointKey);
      }

      let emittedText = false;
      let emittedReasoning = false;

      for await (const evt of iterateSseEvents(response, requestSignal)) {
        resetIdleTimer();
        requestSignal.throwIfAborted();
        const rawData = evt.data.trim();
        if (!rawData || rawData === "[DONE]") {
          if (rawData === "[DONE]") break;
          continue;
        }
        if (evt.event === "error") {
          throw new SkydiveModelError(
            "MODEL_REQUEST_FAILED",
            `Responses SSE error: ${rawData.slice(0, 240)}`,
          );
        }

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          continue;
        }

        const evtType =
          typeof parsed.type === "string" ? parsed.type : (evt.event ?? "");

        if (
          evtType === "error" ||
          evtType === "response.failed" ||
          parsed.error != null
        ) {
          const errRec =
            typeof parsed.error === "object" && parsed.error !== null
              ? (parsed.error as Record<string, unknown>)
              : typeof parsed.response === "object" && parsed.response !== null
                ? ((parsed.response as Record<string, unknown>).error as
                    | Record<string, unknown>
                    | undefined)
                : undefined;
          const msg =
            typeof errRec?.message === "string"
              ? errRec.message
              : "OpenAI Responses stream returned error";
          throw new SkydiveModelError("MODEL_REQUEST_FAILED", msg);
        }

        if (
          evtType === "response.output_text.delta" &&
          typeof parsed.delta === "string"
        ) {
          const contentDelta = parsed.delta;
          if (gear !== "fast" && !recordedTtft && contentDelta.length > 0) {
            this.#recordCallTtft(
              callState,
              Math.max(0, Math.round(this.#clock() - startedAt)),
            );
            recordedTtft = true;
          }
          if (contentDelta.length > 0) {
            emittedText = true;
            yield { contentDelta, reasoningDelta: "" };
          }
          continue;
        }

        if (
          (evtType === "response.reasoning_summary_text.delta" ||
            evtType === "response.reasoning_text.delta") &&
          typeof parsed.delta === "string"
        ) {
          if (parsed.delta.length > 0) {
            emittedReasoning = true;
            yield { contentDelta: "", reasoningDelta: parsed.delta };
          }
          continue;
        }

        if (evtType === "response.completed" || evtType === "response.done") {
          const respObj =
            typeof parsed.response === "object" && parsed.response !== null
              ? (parsed.response as Record<string, unknown>)
              : undefined;
          if (respObj) {
            recordResponsesUsage(respObj.usage);
            if (typeof respObj.status === "string") {
              this.#recordCallFinishReason(callState, respObj.status);
            }
            if (!emittedText || !emittedReasoning) {
              const extracted = extractOutputFromResponseObj(respObj);
              const contentDelta = !emittedText ? extracted.text : "";
              const reasoningDelta = !emittedReasoning
                ? extracted.reasoning
                : "";
              if (!recordedTtft && contentDelta.length > 0) {
                this.#recordCallTtft(
                  callState,
                  Math.max(0, Math.round(this.#clock() - startedAt)),
                );
                recordedTtft = true;
              }
              if (contentDelta.length > 0 || reasoningDelta.length > 0) {
                yield { contentDelta, reasoningDelta };
              }
            }
          }
          continue;
        }

        // Non-SSE buffered JSON response fallback (`{ id: "resp_...", output: [...] }`):
        if (
          Array.isArray(parsed.output) ||
          typeof parsed.output_text === "string"
        ) {
          recordResponsesUsage(parsed.usage);
          if (typeof parsed.status === "string") {
            this.#recordCallFinishReason(callState, parsed.status);
          }
          const extracted = extractOutputFromResponseObj(parsed);
          if (!recordedTtft && extracted.text.length > 0) {
            this.#recordCallTtft(
              callState,
              Math.max(0, Math.round(this.#clock() - startedAt)),
            );
            recordedTtft = true;
          }
          if (extracted.text.length > 0 || extracted.reasoning.length > 0) {
            yield {
              contentDelta: extracted.text,
              reasoningDelta: extracted.reasoning,
            };
          }
        }
      }
    } finally {
      clearIdleTimer();
    }
  }

  async *#streamViaHttp(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "slow_rescue" | "prefill" | "prefill_slow",
    signal: AbortSignal,
    maxTokensOverride: number | undefined,
    callState: CallMetricsState,
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    if (!cfg.baseUrl) {
      throw new SkydiveModelError(
        "MODEL_CONFIG_ERROR",
        `No baseUrl configured for live HTTP provider "${cfg.provider}"`,
      );
    }

    const fetchFn = cfg.fetchFn ?? fetch;
    const url = this.#resolveRequestUrl(cfg);
    const headers = this.#buildHeaders(cfg, {
      sessionId: callState.sessionId,
      priority: callState.priority,
    });
    const startedAt = callState.startedAt;
    let recordedTtft = false;
    const dedupClient = this.#getFrameDedupClient(callState.sessionId);

    signal.throwIfAborted();

    if (messagesContainImageDataUrl(messages)) {
      this.#maybeProbeLoopbackFrameDedup(cfg);
    }

    const timeoutController = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const resetIdleTimer = (): void => {
      clearIdleTimer();
      if (this.#requestTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        timeoutController.abort(
          new SkydiveModelError(
            "MODEL_REQUEST_FAILED",
            `Live model HTTP request timed out after ${String(this.#requestTimeoutMs)}ms`,
          ),
        );
      }, this.#requestTimeoutMs);
      idleTimer.unref?.();
    };
    const requestSignal = AbortSignal.any([signal, timeoutController.signal]);

    try {
      let omitReasoningEffort = false;
      let omitStreamOptions = false;
      let omitResponseFormat = false;
      let omitChatTemplateKwargs = false;
      let omitPreserveThinking = false;
      let forceUnitTemperature = false;
      let rejectedChatTemplateKwargs = false;
      let rejectedPreserveThinking = false;
      let rejectedEffort = false;
      let rejectedResponseFormat = false;
      let rejectedUnitTemp = false;
      let didContextOverflowRetry = false;
      const endpointKey = this.#endpointKey(cfg);
      const origin = this.#resolveOriginKey(cfg.baseUrl);

      let activeMessages: readonly ChatMessage[] = messages;
      let preparedMessages = this.#applyImageDetail(activeMessages);
      // The loop already joined before freezing the image, prompt and action
      // basis. Never wait here or swap the image underneath that snapshot.
      signal.throwIfAborted();
      const initialDedup = this.#compressImagesForDedup(
        cfg,
        preparedMessages,
        undefined,
        callState.sessionId,
      );
      const initialShm = this.#applyVisionShmToMessages(
        cfg,
        initialDedup.messages,
      );
      let wireMessages = initialShm.wireMessages;
      let fallbackShmWireMessages = initialShm.fallbackMessages;
      let uploadedKeys = initialShm.active
        ? initialDedup.uploadedKeys.filter(
            (k) => !initialShm.replacedBlobKeys.has(k),
          )
        : initialDedup.uploadedKeys;
      const fallbackUploadedKeys = initialDedup.uploadedKeys;
      let dedupActive = initialDedup.enabled;
      let shmActive = initialShm.active;

      const buildAttemptHeaders = (): Record<string, string> => {
        const nextHeaders: Record<string, string> = { ...headers };
        if (dedupActive) {
          nextHeaders["x-skydive-frames"] = "1";
        } else {
          delete nextHeaders["x-skydive-frames"];
          delete nextHeaders["X-Skydive-Frames"];
        }
        if (shmActive) {
          nextHeaders["x-skydive-vision-shm"] = "1";
        } else {
          delete nextHeaders["x-skydive-vision-shm"];
          delete nextHeaders["X-Skydive-Vision-Shm"];
        }
        return nextHeaders;
      };

      const buildBody = () => {
        const body = this.#buildRequestBody(
          cfg,
          wireMessages,
          gear,
          omitReasoningEffort,
          omitStreamOptions,
          omitResponseFormat,
          omitChatTemplateKwargs,
          forceUnitTemperature,
          callState.point
            ? callState.point.crop
              ? 64
              : 96
            : maxTokensOverride,
          omitPreserveThinking,
          callState.point ? 0 : callState.temperatureOverride,
        );
        if (callState.point) {
          body.response_format = pointFormat(callState.point.crop === true);
        }
        return body;
      };
      let currentBody = buildBody();

      resetIdleTimer();
      let response = await fetchFn(url, {
        method: "POST",
        headers: buildAttemptHeaders(),
        body: JSON.stringify(currentBody),
        signal: requestSignal,
      });
      resetIdleTimer();

      // Transparent fallback to inline Base64 / linger-blob:// if vision_shm fails with 400/403/404,
      // UNLESS the 400 is already a context-length overflow (which must route directly to overflow compaction).
      if (
        !response.ok &&
        shmActive &&
        (response.status === 400 ||
          response.status === 403 ||
          response.status === 404)
      ) {
        let isOverflow400 = false;
        if (response.status === 400 && typeof response.clone === "function") {
          const errPeek = await response
            .clone()
            .text()
            .catch(() => "");
          isOverflow400 = isContextOverflowErrorMessage(errPeek);
        }
        if (!isOverflow400) {
          if ((response.status === 403 || response.status === 404) && origin) {
            this.#disabledVisionShmOrigins.add(origin);
            this.#autoDetectedVisionShmOrigins.delete(origin);
          }
          await response.body?.cancel?.().catch(() => undefined);
          shmActive = false;
          wireMessages = fallbackShmWireMessages;
          uploadedKeys = fallbackUploadedKeys;
          currentBody = buildBody();
          resetIdleTimer();
          response = await fetchFn(url, {
            method: "POST",
            headers: buildAttemptHeaders(),
            body: JSON.stringify(currentBody),
            signal: requestSignal,
          });
          resetIdleTimer();
        }
      }

      // Self-hosted `linger-blob://` dedup gateway cache miss (HTTP 409):
      // - non-empty missingKeys: invalidate ONLY those keys and re-hydrate once with X-Skydive-Frames: 1.
      // - empty missingKeys: reset dedup client, strip X-Skydive-Frames + blob_key, send raw inline messages,
      //   and trip origin dedup circuit-breaker so subsequent turns never loop on 409.
      if (!response.ok && response.status === 409 && dedupActive) {
        const bodyJson = (await response.json().catch(() => null)) as {
          readonly missingKeys?: readonly unknown[];
          readonly missing_keys?: readonly unknown[];
        } | null;
        const rawMissing = bodyJson?.missingKeys ?? bodyJson?.missing_keys;
        const parsedMissing = Array.isArray(rawMissing)
          ? rawMissing.filter(
              (k): k is string => typeof k === "string" && k.length > 0,
            )
          : [];
        if (parsedMissing.length > 0) {
          dedupClient.invalidateKeys(parsedMissing);
          const retried = this.#compressImagesForDedup(
            cfg,
            preparedMessages,
            new Set(parsedMissing),
            callState.sessionId,
          );
          // 409 re-hydration always uses inline Base64 (never stale vision_shm:// descriptors).
          const retriedWire = this.#stripVisionShmForWire(retried.messages);
          wireMessages = retriedWire;
          fallbackShmWireMessages = retriedWire;
          uploadedKeys = retried.uploadedKeys;
          shmActive = false;
        } else {
          dedupClient.reset();
          if (origin) {
            this.#disabledDedupOrigins.add(origin);
            this.#autoDetectedDedupOrigins.delete(origin);
          }
          dedupActive = false;
          uploadedKeys = [];
          const rawFallback = this.#stripVisionShmForWire(
            this.#stripBlobKeysForRawFallback(preparedMessages),
          );
          wireMessages = rawFallback;
          fallbackShmWireMessages = rawFallback;
          shmActive = false;
        }
        currentBody = buildBody();
        resetIdleTimer();
        response = await fetchFn(url, {
          method: "POST",
          headers: buildAttemptHeaders(),
          body: JSON.stringify(currentBody),
          signal: requestSignal,
        });
        resetIdleTimer();
      }

      // Graceful retry if an older vLLM/SGLang or strict cloud endpoint rejects
      // `chat_template_kwargs`, `preserve_thinking`, `response_format`, `reasoning_effort`,
      // `temperature`, or `stream_options` with HTTP 400 — or invoke `onContextOverflow` on
      // context-overflow 400 before throwing `ContextOverflowError`.
      for (
        let attempt = 0;
        attempt < 3 && !response.ok && response.status === 400;
        attempt += 1
      ) {
        const errText = await response.text().catch(() => "");
        if (callState.point && /response_format|json_schema/i.test(errText)) {
          throw new LiveHttpStatusError(
            response.status,
            "Point schema rejected",
            errText,
          );
        }
        if (isContextOverflowErrorMessage(errText)) {
          const overflowHandler =
            callState.onContextOverflow ?? this.#onContextOverflow;
          if (!callState.point && !didContextOverflowRetry && overflowHandler) {
            const compacted = await overflowHandler({
              status: response.status,
              responseBody: errText,
              messages: activeMessages,
              gear,
              attempt: 0,
              sessionId: callState.sessionId,
            });
            if (Array.isArray(compacted) && compacted.length > 0) {
              didContextOverflowRetry = true;
              activeMessages = compacted;
              preparedMessages = this.#applyImageDetail(activeMessages);
              const nextDedup = this.#compressImagesForDedup(
                cfg,
                preparedMessages,
                undefined,
                callState.sessionId,
              );
              const baseNextWire = this.#stripVisionShmForWire(
                nextDedup.enabled
                  ? nextDedup.messages
                  : this.#stripBlobKeysForRawFallback(preparedMessages),
              );
              wireMessages = baseNextWire;
              fallbackShmWireMessages = baseNextWire;
              uploadedKeys = nextDedup.uploadedKeys;
              dedupActive = nextDedup.enabled;
              shmActive = false;
              currentBody = buildBody();
              resetIdleTimer();
              response = await fetchFn(url, {
                method: "POST",
                headers: buildAttemptHeaders(),
                body: JSON.stringify(currentBody),
                signal: requestSignal,
              });
              resetIdleTimer();
              continue;
            }
          }
          throw new ContextOverflowError(
            response.status,
            `Chat completion failed with context overflow HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
            errText,
          );
        }

        const sentStreamOpts = "stream_options" in currentBody;
        const sentResponseFormat = "response_format" in currentBody;
        const sentReasoningEffort = "reasoning_effort" in currentBody;
        const sentChatTemplateKwargs = "chat_template_kwargs" in currentBody;
        const sentPreserveThinking =
          sentChatTemplateKwargs &&
          typeof currentBody.chat_template_kwargs === "object" &&
          currentBody.chat_template_kwargs !== null &&
          "preserve_thinking" in
            (currentBody.chat_template_kwargs as Record<string, unknown>);
        const sentSubUnitTemp =
          typeof currentBody.temperature === "number" &&
          currentBody.temperature < 1;

        const rejectPreserveThinking: boolean =
          sentPreserveThinking &&
          !omitPreserveThinking &&
          /preserve_thinking/i.test(errText);
        const rejectChatTemplateKwargs =
          sentChatTemplateKwargs &&
          !rejectPreserveThinking &&
          (/chat_template_kwargs|enable_thinking/i.test(errText) ||
            (!/reasoning_effort|response_format|stream_options|temperature/i.test(
              errText,
            ) &&
              /extra_forbidden|unrecognized|unknown field/i.test(errText)));
        const rejectStreamOpts =
          sentStreamOpts && /stream_options/i.test(errText);
        const rejectResponseFormat =
          gear === "slow" &&
          sentResponseFormat &&
          /response_format|json_object/i.test(errText);
        const rejectUnitTemp =
          sentSubUnitTemp &&
          /temperature/i.test(errText) &&
          /(?:must|only|1(?:\.0)?|thinking)/i.test(errText);
        const rejectEffort =
          sentReasoningEffort &&
          (/reasoning_effort/i.test(errText) ||
            (!rejectPreserveThinking &&
              !rejectChatTemplateKwargs &&
              !rejectStreamOpts &&
              !rejectResponseFormat &&
              !rejectUnitTemp));
        const rejectGenericResponseFormat =
          gear === "slow" &&
          sentResponseFormat &&
          !rejectPreserveThinking &&
          !rejectChatTemplateKwargs &&
          !rejectStreamOpts &&
          !rejectResponseFormat &&
          !rejectUnitTemp &&
          !rejectEffort;

        const nextOmitPreserveThinking: boolean =
          omitPreserveThinking || rejectPreserveThinking;
        const nextOmitChatTemplateKwargs: boolean =
          omitChatTemplateKwargs || rejectChatTemplateKwargs;
        const nextOmitStreamOpts: boolean =
          omitStreamOptions || rejectStreamOpts;
        const nextOmitResponseFormat: boolean =
          omitResponseFormat ||
          rejectResponseFormat ||
          rejectGenericResponseFormat;
        const nextOmitEffort: boolean = omitReasoningEffort || rejectEffort;
        const nextForceUnitTemp: boolean =
          forceUnitTemperature || rejectUnitTemp;

        if (
          nextOmitPreserveThinking === omitPreserveThinking &&
          nextOmitChatTemplateKwargs === omitChatTemplateKwargs &&
          nextOmitStreamOpts === omitStreamOptions &&
          nextOmitResponseFormat === omitResponseFormat &&
          nextOmitEffort === omitReasoningEffort &&
          nextForceUnitTemp === forceUnitTemperature
        ) {
          throw new LiveHttpStatusError(
            response.status,
            `Chat completion failed with HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
            errText,
          );
        }

        rejectedPreserveThinking =
          rejectedPreserveThinking || rejectPreserveThinking;
        rejectedChatTemplateKwargs =
          rejectedChatTemplateKwargs || rejectChatTemplateKwargs;
        rejectedEffort = rejectedEffort || rejectEffort;
        rejectedResponseFormat =
          rejectedResponseFormat ||
          rejectResponseFormat ||
          rejectGenericResponseFormat;
        rejectedUnitTemp = rejectedUnitTemp || rejectUnitTemp;

        omitPreserveThinking = nextOmitPreserveThinking;
        omitChatTemplateKwargs = nextOmitChatTemplateKwargs;
        omitStreamOptions = nextOmitStreamOpts;
        omitResponseFormat = nextOmitResponseFormat;
        omitReasoningEffort = nextOmitEffort;
        forceUnitTemperature = nextForceUnitTemp;

        currentBody = buildBody();
        resetIdleTimer();
        response = await fetchFn(url, {
          method: "POST",
          headers: buildAttemptHeaders(),
          body: JSON.stringify(currentBody),
          signal: requestSignal,
        });
        resetIdleTimer();
        if (response.ok) {
          if (rejectedPreserveThinking) {
            this.#unsupportedPreserveThinkingEndpoints.add(endpointKey);
          }
          if (rejectedChatTemplateKwargs) {
            this.#unsupportedChatTemplateKwargsEndpoints.add(endpointKey);
          }
          if (rejectedEffort) {
            if (gear === "slow" || gear === "prefill_slow") {
              this.#unsupportedSlowReasoningEffortEndpoints.add(endpointKey);
            } else {
              this.#unsupportedFastReasoningNoneEndpoints.add(endpointKey);
            }
          }
          if (rejectedResponseFormat) {
            this.#unsupportedResponseFormatEndpoints.add(endpointKey);
          }
          if (rejectedUnitTemp) {
            this.#unitTemperatureThinkingEndpoints.add(endpointKey);
          }
        }
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new LiveHttpStatusError(
          response.status,
          `Chat completion failed with HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
          errText,
        );
      }

      if (dedupActive && uploadedKeys.length > 0) {
        dedupClient.confirmUploaded(uploadedKeys);
      }

      for await (const evt of iterateSseEvents(response, requestSignal)) {
        resetIdleTimer();
        requestSignal.throwIfAborted();
        const rawData = evt.data.trim();
        if (!rawData) continue;
        if (evt.event === "error") {
          throw new SkydiveModelError(
            "MODEL_REQUEST_FAILED",
            `Model SSE error: ${rawData.slice(0, 240)}`,
          );
        }
        if (rawData === "[DONE]") {
          break;
        }

        let parsed: SseChatChunk;
        try {
          parsed = JSON.parse(rawData) as SseChatChunk;
        } catch {
          continue;
        }

        if (parsed.error) {
          const msg =
            typeof parsed.error.message === "string"
              ? parsed.error.message
              : "Model stream returned error object";
          throw new SkydiveModelError("MODEL_REQUEST_FAILED", msg);
        }

        const usage = parseUsagePayload(parsed.usage);
        if (usage) {
          this.#recordCallUsage(callState, usage);
        }

        const choice = parsed.choices?.[0];
        if (
          typeof choice?.finish_reason === "string" &&
          choice.finish_reason.length > 0
        ) {
          this.#recordCallFinishReason(callState, choice.finish_reason);
        }
        const deltaObj = choice?.delta ?? choice?.message;
        const contentDelta =
          typeof deltaObj?.content === "string" ? deltaObj.content : "";
        const reasoningDelta =
          typeof deltaObj?.reasoning_content === "string"
            ? deltaObj.reasoning_content
            : typeof deltaObj?.reasoning === "string"
              ? deltaObj.reasoning
              : "";

        if (gear !== "fast" && !recordedTtft && contentDelta.length > 0) {
          this.#recordCallTtft(
            callState,
            Math.max(0, Math.round(this.#clock() - startedAt)),
          );
          recordedTtft = true;
        }

        if (contentDelta.length > 0 || reasoningDelta.length > 0) {
          yield { contentDelta, reasoningDelta };
        }
      }
    } finally {
      clearIdleTimer();
      timeoutController.abort();
    }
  }
}
