/**
 * Multi-message streaming chat client for the Fast and Slow gears (spec §7).
 *
 * Speaks OpenAI-compatible `POST {baseUrl}/chat/completions` with `stream:true`
 * and `stream_options.include_usage:true` natively across local vLLM/SGLang,
 * OpenAI, xAI, and Gemini's OpenAI-compatible endpoint, and seamlessly bridges
 * onto `ModelAdapter.planStream(...)` for non-HTTP adapters (`codex-cli`,
 * `anthropic`, `fake`, or custom in-memory adapters).
 */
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
import { FrameDedupClient } from "../models/frame-dedup.js";
import {
  resolveProviderProfile,
  type ProviderCapabilityProfile,
} from "../models/provider-matrix.js";
import {
  createSkydiveSettingsState,
  type SkydiveSettingsState,
} from "../settings/schema.js";
import { parseLiveText } from "./grammar.js";
import { resolveLiveParams, type LiveParams } from "./params.js";
import type {
  ChatContentPart,
  ChatMessage,
  LiveClock,
  LiveLogger,
  LiveModel,
  LiveSlowCompletion,
  Usage,
} from "./types.js";

export type SkydiveSettings = Partial<SkydiveSettingsState>;

export interface ResolveLiveModelConfigInput {
  readonly adapterConfig?: ModelAdapterConfig;
  readonly modelConfigResolver?: (
    settings: SkydiveSettingsState,
  ) => ModelAdapterConfig;
  readonly adapter?: ModelAdapter;
  readonly settings?: SkydiveSettings;
  readonly provider?: SkydiveModelProvider | (string & {});
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchFn?: FetchLike;
}

export interface ResolvedLiveModelConfig {
  readonly transport: "http" | "adapter";
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers: Readonly<Record<string, string>>;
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

export interface LiveModelClientOptions extends ResolveLiveModelConfigInput {
  readonly params?: Partial<LiveParams>;
  readonly sessionId?: string;
  readonly fallbacks?: readonly LiveModelEndpointInput[];
  readonly fallbackAdapters?: readonly ModelAdapter[];
  readonly shouldFailover?: (err: unknown) => boolean;
  readonly onFailover?: (reason: string, info: LiveModelFailoverInfo) => void;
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
   * with HTTP 409 incremental resend. When `undefined` (default), auto-probes loopback
   * gateway `GET /health` non-blockingly (`linger_frame_dedup === true` or `dedup-gateway`).
   */
  readonly frameDedup?: boolean;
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

function isLoopbackBaseUrl(url: string): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host.endsWith(".localhost") ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

function messagesContainImageDataUrl(messages: readonly ChatMessage[]): boolean {
  for (const msg of messages) {
    if (typeof msg.content === "string") continue;
    for (const part of msg.content) {
      if (
        part.type === "image_url" &&
        part.image_url.url.startsWith("data:image/")
      ) {
        return true;
      }
    }
  }
  return false;
}

function supportsFastReasoningEffortNone(
  cfg: ResolvedLiveModelConfig,
): boolean {
  const model = cfg.model.trim();
  if (!model) return false;
  if (/^(?:gpt-3\.5|gpt-4(?:\.1|o|-turbo|-vision)?)(?:$|-)/i.test(model)) {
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

  const explicitBaseUrl =
    normalizeBaseUrl(input.baseUrl) ||
    normalizeBaseUrl(adapterCfg?.baseUrl) ||
    normalizeBaseUrl(adapterBaseUrl) ||
    normalizeBaseUrl(input.settings?.baseUrl);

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

  // Non-HTTP providers or pre-constructed in-memory adapters without an HTTP URL
  // bridge cleanly onto `adapter.planStream(...)`.
  const nonHttpProvider =
    provider === "codex-cli" ||
    provider === "fake" ||
    (provider === "anthropic" && isDefaultAnthropicUrl(explicitBaseUrl));

  if (
    nonHttpProvider ||
    (input.adapter !== undefined &&
      explicitBaseUrl.length === 0 &&
      input.apiKey === undefined &&
      adapterCfg === undefined)
  ) {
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
      model,
      baseUrl: explicitBaseUrl,
      apiKey,
      headers,
      providerProfile,
      ...(adapter ? { adapter } : {}),
      ...(fetchFn ? { fetchFn } : {}),
    };
  }

  let effectiveBaseUrl = explicitBaseUrl;
  if (!effectiveBaseUrl) {
    if (provider === "openai") {
      effectiveBaseUrl = "https://api.openai.com/v1";
    } else if (provider === "xai") {
      effectiveBaseUrl = "https://api.x.ai/v1";
    } else if (provider === "gemini") {
      effectiveBaseUrl =
        "https://generativelanguage.googleapis.com/v1beta/openai";
    }
  } else if (provider === "gemini") {
    effectiveBaseUrl = normalizeGeminiOpenAiBaseUrl(effectiveBaseUrl);
  }

  const providerProfile = resolveProviderProfile(provider, effectiveBaseUrl);

  return {
    transport: "http",
    provider,
    model,
    baseUrl: effectiveBaseUrl,
    apiKey,
    headers,
    providerProfile,
    ...(input.adapter ? { adapter: input.adapter } : {}),
    ...(fetchFn ? { fetchFn } : {}),
  };
}

/**
 * Matches transient network errors, gateway/server 5xx responses, and 429 rate
 * limits eligible for primary -> fallback failover before tokens are yielded.
 */
export function isLiveFailoverError(err: unknown): boolean {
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
      gear === "prefill"
        ? 1
        : gear === "slow"
          ? params.slowMaxTokens
          : params.fastMaxTokens,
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
  readonly #logger?: LiveLogger;
  readonly #clock: LiveClock;
  readonly #detectTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #frameDedupOption: boolean | undefined;
  readonly #frameDedupClient = new FrameDedupClient();

  #endpoints: ResolvedLiveModelConfig[];
  #activeIndex = 0;
  #lastTtftMs: number | undefined;
  #lastUsage: Usage | undefined;
  #lastFinishReason: string | undefined;
  #maxModelLenDetected = false;
  #detectedMaxModelLen: number | undefined;
  readonly #probedDedupOrigins = new Set<string>();
  readonly #autoDetectedDedupOrigins = new Set<string>();
  readonly #unsupportedReasoningEffortEndpoints = new Set<string>();
  readonly #unsupportedResponseFormatEndpoints = new Set<string>();
  readonly #unsupportedChatTemplateKwargsEndpoints = new Set<string>();
  readonly #unitTemperatureThinkingEndpoints = new Set<string>();

  constructor(options: LiveModelClientOptions = {}) {
    this.#params = resolveLiveParams(options.params);
    this.#sessionId =
      sanitizeLiveAsciiHeaderField(options.sessionId) ||
      `s_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.#shouldFailover = options.shouldFailover ?? isLiveFailoverError;
    this.#onFailover = options.onFailover;
    this.#logger = options.logger;
    this.#clock = options.clock ?? Date.now;
    this.#detectTimeoutMs = Math.max(250, options.detectTimeoutMs ?? 4000);
    const rawReqTimeout =
      options.requestTimeoutMs ?? DEFAULT_LIVE_MODEL_REQUEST_TIMEOUT_MS;
    this.#requestTimeoutMs =
      Number.isFinite(rawReqTimeout) && rawReqTimeout > 0
        ? Math.round(rawReqTimeout)
        : 0;
    this.#frameDedupOption = options.frameDedup;
    this.#endpoints = this.#buildEndpoints(options);
  }

  get sessionId(): string {
    return this.#sessionId;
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
    this.#activeIndex = 0;
  }

  updateConfig(
    input: ResolveLiveModelConfigInput & {
      readonly fallbacks?: readonly LiveModelEndpointInput[];
      readonly fallbackAdapters?: readonly ModelAdapter[];
    },
  ): ResolvedLiveModelConfig {
    const prevPrimary = this.#endpoints[0];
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
      prevPrimary.model !== nextPrimary.model
    ) {
      this.#maxModelLenDetected = false;
      this.#detectedMaxModelLen = undefined;
      this.#unsupportedReasoningEffortEndpoints.clear();
      this.#unsupportedResponseFormatEndpoints.clear();
      this.#unsupportedChatTemplateKwargsEndpoints.clear();
      this.#unitTemperatureThinkingEndpoints.clear();
      this.#probedDedupOrigins.clear();
      this.#autoDetectedDedupOrigins.clear();
      this.#frameDedupClient.reset();
    }
    return nextPrimary;
  }

  async *streamFast(
    messages: ChatMessage[],
    signal: AbortSignal,
  ): AsyncIterable<string> {
    let index = this.#activeIndex;
    while (index < this.#endpoints.length) {
      const cfg = this.#endpoints[index]!;
      const startedAt = this.#clock();
      let recordedVisibleTtft = false;
      this.#lastTtftMs = undefined;
      const thinkStripper = new StreamingThinkStripper();
      let yieldedAny = false;
      try {
        for await (const chunk of this.#streamEndpoint(
          cfg,
          messages,
          "fast",
          signal,
        )) {
          if (chunk.contentDelta.length > 0) {
            const visible = thinkStripper.push(chunk.contentDelta);
            if (visible.length > 0) {
              if (!recordedVisibleTtft && visible.trim().length > 0) {
                this.#lastTtftMs = Math.max(
                  0,
                  Math.round(this.#clock() - startedAt),
                );
                recordedVisibleTtft = true;
              }
              yieldedAny = true;
              yield visible;
            }
          }
        }
        const tail = thinkStripper.flush();
        if (tail.length > 0) {
          if (!recordedVisibleTtft && tail.trim().length > 0) {
            this.#lastTtftMs = Math.max(
              0,
              Math.round(this.#clock() - startedAt),
            );
            recordedVisibleTtft = true;
          }
          yieldedAny = true;
          yield tail;
        }
        return;
      } catch (err: unknown) {
        if (
          yieldedAny ||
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

  async completeSlow(
    messages: ChatMessage[],
    signal: AbortSignal,
  ): Promise<LiveSlowCompletion> {
    const startedAt = this.#clock();
    let index = this.#activeIndex;
    while (true) {
      const cfg = this.#endpoints[index]!;
      try {
        let rawContent = "";
        let rawReasoning = "";
        for await (const chunk of this.#streamEndpoint(
          cfg,
          messages,
          "slow",
          signal,
        )) {
          rawContent += chunk.contentDelta;
          rawReasoning += chunk.reasoningDelta;
        }

        const { visibleContent, extractedReasoning } =
          extractThinkTags(rawContent);
        const combinedReasoning = [rawReasoning.trim(), extractedReasoning]
          .filter((s) => s.length > 0)
          .join("\n");

        let finalContent = visibleContent;
        if (!hasJsonObject(finalContent) && combinedReasoning.length > 0) {
          const rescuedFromReasoning =
            extractDecisionJsonFromReasoning(combinedReasoning);
          if (rescuedFromReasoning) {
            finalContent = rescuedFromReasoning;
          }
        }

        // When Slow reasoning exhausted max_tokens inside `<think>` leaving content
        // empty, immediately rescue strict JSON with thinking disabled (`enable_thinking: false`, `max_tokens: 512`).
        if (
          finalContent.length === 0 &&
          combinedReasoning.length > 0 &&
          cfg.transport === "http" &&
          !signal.aborted
        ) {
          const rescued = await this.#rescueSlowJsonWithoutThinking(
            cfg,
            messages,
            combinedReasoning,
            signal,
          );
          if (rescued.length > 0) {
            finalContent = rescued;
          }
        }

        const elapsedMs = Math.max(0, Math.round(this.#clock() - startedAt));
        return {
          content: finalContent,
          ...(combinedReasoning.length > 0
            ? { reasoning: combinedReasoning }
            : {}),
          ...(this.#lastUsage ? { usage: this.#lastUsage } : {}),
          elapsedMs,
        };
      } catch (err: unknown) {
        if (
          !signal.aborted &&
          index + 1 >= this.#endpoints.length &&
          cfg.transport === "http" &&
          err instanceof LiveHttpStatusError &&
          err.status === 502
        ) {
          const rescued502 = await this.#rescueSlowJsonWithoutThinking(
            cfg,
            messages,
            "",
            signal,
          );
          if (rescued502.length > 0) {
            const elapsedMs = Math.max(
              0,
              Math.round(this.#clock() - startedAt),
            );
            return {
              content: rescued502,
              ...(this.#lastUsage ? { usage: this.#lastUsage } : {}),
              elapsedMs,
            };
          }
        }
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

  async prefill(messages: ChatMessage[], signal: AbortSignal): Promise<void> {
    const normalized: ChatMessage[] =
      messages.length === 0 || messages[messages.length - 1]?.role !== "user"
        ? [...messages, { role: "user", content: "[PREFILL]" }]
        : messages;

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
          )) {
            // Consume 1-token fast prefill response and discard output.
          }
        };
        const supportsDualTemplate =
          cfg.transport === "http" &&
          !this.#unsupportedChatTemplateKwargsEndpoints.has(
            this.#endpointKey(cfg),
          ) &&
          (cfg.providerProfile?.supportsDualTemplatePrefill === true ||
            /deepseek/i.test(cfg.model));
        if (supportsDualTemplate) {
          const drainSlow = async (): Promise<void> => {
            for await (const _chunk of this.#streamEndpoint(
              cfg,
              normalized,
              "prefill_slow",
              signal,
            )) {
              // Consume 1-token thinking-template prefill response and discard output.
            }
          };
          await Promise.all([drainFast(), drainSlow()]);
        } else {
          await drainFast();
        }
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

  #activateFallback(fromIndex: number, toIndex: number, err: unknown): void {
    this.#activeIndex = toIndex;
    this.#frameDedupClient.reset();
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

  #maybeProbeLoopbackFrameDedup(cfg: ResolvedLiveModelConfig): void {
    if (
      this.#frameDedupOption !== undefined ||
      cfg.transport !== "http" ||
      cfg.fetchFn !== undefined ||
      !isLoopbackBaseUrl(cfg.baseUrl)
    ) {
      return;
    }
    const origin = this.#resolveOriginKey(cfg.baseUrl);
    if (!origin || this.#probedDedupOrigins.has(origin)) {
      return;
    }
    this.#probedDedupOrigins.add(origin);

    const ac = new AbortController();
    const timer = setTimeout(
      () => ac.abort(),
      FRAME_DEDUP_AUTO_PROBE_TIMEOUT_MS,
    );
    timer.unref?.();

    void (async (): Promise<void> => {
      try {
        const res = await fetch(`${origin}/health`, {
          method: "GET",
          headers: this.#buildHeaders(cfg),
          signal: ac.signal,
        });
        if (!res.ok) return;
        const headerFlag = res.headers.get("x-linger-frame-dedup");
        if (headerFlag === "1" || headerFlag?.toLowerCase() === "true") {
          this.#autoDetectedDedupOrigins.add(origin);
          return;
        }
        const json = (await res.json().catch(() => null)) as {
          readonly linger_frame_dedup?: unknown;
          readonly service?: unknown;
        } | null;
        if (
          json?.linger_frame_dedup === true ||
          json?.service === "linger-skydive-dedup-gateway"
        ) {
          this.#autoDetectedDedupOrigins.add(origin);
        }
      } catch {
        // Non-blocking best-effort probe: silently ignore non-gateway servers.
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  #canUseFrameDedup(cfg: ResolvedLiveModelConfig): boolean {
    if (this.#frameDedupOption === false || !cfg.baseUrl) {
      return false;
    }
    if (this.#frameDedupOption !== true) {
      const origin = this.#resolveOriginKey(cfg.baseUrl);
      if (!origin || !this.#autoDetectedDedupOrigins.has(origin)) {
        return false;
      }
    }
    const lower = cfg.baseUrl.toLowerCase();
    if (
      lower.includes("api.openai.com") ||
      lower.includes("generativelanguage.googleapis.com") ||
      lower.includes("api.x.ai") ||
      lower.includes("api.anthropic.com")
    ) {
      return false;
    }
    return true;
  }

  #compressImagesForDedup(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    forceUploadKeys?: ReadonlySet<string>,
  ): {
    readonly messages: readonly ChatMessage[];
    readonly uploadedKeys: readonly string[];
    readonly enabled: boolean;
  } {
    if (!this.#canUseFrameDedup(cfg)) {
      return { messages, uploadedKeys: [], enabled: false };
    }
    const compressed = this.#frameDedupClient.compressMessages(
      messages,
      forceUploadKeys,
    );
    return {
      messages: compressed.messages as unknown as readonly ChatMessage[],
      uploadedKeys: compressed.uploadedKeys,
      enabled: true,
    };
  }

  #buildHeaders(cfg: ResolvedLiveModelConfig): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-linger-skydive-session-id": this.#sessionId,
      ...cfg.headers,
    };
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
      headers["x-opencode-session"] = this.#sessionId.startsWith("ses_")
        ? this.#sessionId
        : `ses_${this.#sessionId}`;
    }
    return headers;
  }

  async #rescueSlowJsonWithoutThinking(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    reasoning: string,
    signal: AbortSignal,
  ): Promise<string> {
    const excerpt = reasoning.trim().slice(-2000);
    const rescuePrompt = excerpt
      ? `[Completed reasoning excerpt]\n${excerpt}\n\nOutput ONLY the final valid JSON object with exact keys: goal_met, keep_running, next_plan, user_reply.`
      : "Output ONLY the final valid JSON object with exact keys: goal_met, keep_running, next_plan, user_reply (keep next_plan concise, max 1-2 sentences).";
    const rescueMessages: ChatMessage[] = [
      ...messages,
      { role: "user", content: rescuePrompt },
    ];
    const skipResponseFormat = this.#unsupportedResponseFormatEndpoints.has(
      this.#endpointKey(cfg),
    );
    const rescueBody: Record<string, unknown> = {
      ...this.#buildRequestBody(cfg, rescueMessages, "fast", true, false, true),
      max_tokens: 512,
      ...(skipResponseFormat
        ? {}
        : { response_format: { type: "json_object" } }),
    };

    try {
      const fetchFn = cfg.fetchFn ?? fetch;
      const rescueTimeout =
        this.#requestTimeoutMs > 0
          ? AbortSignal.timeout(this.#requestTimeoutMs)
          : undefined;
      const rescueSignal = rescueTimeout
        ? AbortSignal.any([signal, rescueTimeout])
        : signal;
      const response = await fetchFn(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.#buildHeaders(cfg),
        body: JSON.stringify(rescueBody),
        signal: rescueSignal,
      });
      if (!response.ok) return "";
      let content = "";
      for await (const evt of iterateSseEvents(response, rescueSignal)) {
        const rawData = evt.data.trim();
        if (!rawData || rawData === "[DONE]") continue;
        try {
          const parsed = JSON.parse(rawData) as SseChatChunk;
          const usage = parseUsagePayload(parsed.usage);
          if (usage) this.#lastUsage = usage;
          const deltaObj =
            parsed.choices?.[0]?.delta ?? parsed.choices?.[0]?.message;
          if (typeof deltaObj?.content === "string") {
            content += deltaObj.content;
          }
        } catch {
          continue;
        }
      }
      return extractThinkTags(content).visibleContent;
    } catch {
      return "";
    }
  }

  #endpointKey(cfg: ResolvedLiveModelConfig): string {
    return `${cfg.baseUrl}\0${cfg.model}`;
  }

  #buildRequestBody(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "prefill" | "prefill_slow",
    omitReasoningEffort = false,
    omitStreamOptions = false,
    omitResponseFormat = false,
    omitChatTemplateKwargs = false,
    forceUnitTemperature = false,
  ): Record<string, unknown> {
    const isSlowTemplate = gear === "slow" || gear === "prefill_slow";
    const maxTokens =
      gear === "prefill" || gear === "prefill_slow"
        ? 1
        : gear === "slow"
          ? this.#params.slowMaxTokens
          : this.#params.fastMaxTokens;

    const endpointKey = this.#endpointKey(cfg);
    const skipReasoningEffort =
      omitReasoningEffort ||
      this.#unsupportedReasoningEffortEndpoints.has(endpointKey);
    const skipResponseFormat =
      omitResponseFormat ||
      this.#unsupportedResponseFormatEndpoints.has(endpointKey);
    const skipChatTemplateKwargs =
      omitChatTemplateKwargs ||
      this.#unsupportedChatTemplateKwargsEndpoints.has(endpointKey);
    const useChatTemplate =
      !skipChatTemplateKwargs && usesChatTemplateThinkingKwargs(cfg);

    const requiresUnitTemp =
      isSlowTemplate &&
      !useChatTemplate &&
      (forceUnitTemperature ||
        this.#unitTemperatureThinkingEndpoints.has(endpointKey) ||
        cfg.provider === "anthropic" ||
        (cfg.baseUrl.length > 0 && isDefaultAnthropicUrl(cfg.baseUrl)));
    const temperature = isSlowTemplate
      ? requiresUnitTemp
        ? 1.0
        : this.#params.slowTemperature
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

    if (gear === "slow" && !skipResponseFormat) {
      body.response_format = { type: "json_object" };
    }

    if (useChatTemplate) {
      const isDeepSeek = /deepseek/i.test(cfg.model);
      const templateKwargs: Record<string, unknown> = {
        enable_thinking: isSlowTemplate,
        ...(isDeepSeek
          ? { thinking_mode: isSlowTemplate ? "thinking" : "chat" }
          : {}),
      };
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
    gear: "fast" | "slow" | "prefill" | "prefill_slow",
    signal: AbortSignal,
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    if (cfg.transport === "adapter" && cfg.adapter) {
      yield* this.#streamViaAdapter(
        cfg.adapter,
        messages,
        gear === "prefill_slow" ? "prefill" : gear,
        signal,
      );
      return;
    }
    yield* this.#streamViaHttp(cfg, messages, gear, signal);
  }

  async *#streamViaAdapter(
    adapter: ModelAdapter,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "prefill",
    signal: AbortSignal,
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    const startedAt = this.#clock();
    let recordedTtft = false;
    this.#lastUsage = undefined;
    this.#lastFinishReason = undefined;

    const turnInput = messagesToPlannerTurnInput(
      messages,
      gear,
      this.#params,
      (usage: ModelTurnUsage) => {
        if (usage.ttftMs !== undefined && !recordedTtft) {
          this.#lastTtftMs = Math.max(0, Math.round(usage.ttftMs));
          recordedTtft = true;
        }
        if (
          usage.inputTokens !== undefined ||
          usage.outputTokens !== undefined
        ) {
          this.#lastUsage = {
            promptTokens: usage.inputTokens ?? 0,
            completionTokens: usage.outputTokens ?? 0,
            ...(usage.cachedInputTokens !== undefined
              ? { cachedTokens: usage.cachedInputTokens }
              : {}),
          };
        }
      },
      signal,
    );

    if (gear === "slow") {
      let collected = "";
      for await (const delta of adapter.planStream(turnInput, signal)) {
        signal.throwIfAborted();
        if (delta.length > 0 && !recordedTtft) {
          this.#lastTtftMs = Math.max(0, Math.round(this.#clock() - startedAt));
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
        this.#lastTtftMs = Math.max(0, Math.round(this.#clock() - startedAt));
        recordedTtft = true;
      }
      if (delta.length > 0) {
        yield { contentDelta: delta, reasoningDelta: "" };
      }
    }
  }

  async *#streamViaHttp(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "prefill" | "prefill_slow",
    signal: AbortSignal,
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
    const url = `${cfg.baseUrl}/chat/completions`;
    const headers = this.#buildHeaders(cfg);
    const startedAt = this.#clock();
    let recordedTtft = false;
    this.#lastUsage = undefined;
    this.#lastFinishReason = undefined;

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
    const requestSignal =
      this.#requestTimeoutMs > 0
        ? AbortSignal.any([signal, timeoutController.signal])
        : signal;

    try {
      let omitReasoningEffort = false;
      let omitStreamOptions = false;
      let omitResponseFormat = false;
      let omitChatTemplateKwargs = false;
      let forceUnitTemperature = false;
      const endpointKey = this.#endpointKey(cfg);

      const initialDedup = this.#compressImagesForDedup(cfg, messages);
      let wireMessages = initialDedup.messages;
      let uploadedKeys = initialDedup.uploadedKeys;
      const dedupActive = initialDedup.enabled;

      let currentBody = this.#buildRequestBody(
        cfg,
        wireMessages,
        gear,
        omitReasoningEffort,
        omitStreamOptions,
        omitResponseFormat,
        omitChatTemplateKwargs,
        forceUnitTemperature,
      );

      resetIdleTimer();
      let response = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(currentBody),
        signal: requestSignal,
      });
      resetIdleTimer();

      // Self-hosted `linger-blob://` dedup gateway cache miss (HTTP 409):
      // invalidate ONLY the missing keys and re-hydrate those specific frames once.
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
          this.#frameDedupClient.invalidateKeys(parsedMissing);
        } else {
          this.#frameDedupClient.reset();
        }
        const forceSet =
          parsedMissing.length > 0 ? new Set(parsedMissing) : undefined;
        const retried = this.#compressImagesForDedup(cfg, messages, forceSet);
        wireMessages = retried.messages;
        uploadedKeys = retried.uploadedKeys;
        currentBody = this.#buildRequestBody(
          cfg,
          wireMessages,
          gear,
          omitReasoningEffort,
          omitStreamOptions,
          omitResponseFormat,
          omitChatTemplateKwargs,
          forceUnitTemperature,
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

      // Graceful retry if an older vLLM/SGLang or strict cloud endpoint rejects
      // `chat_template_kwargs`, `response_format`, `reasoning_effort`, `temperature`, or `stream_options` with HTTP 400.
      for (
        let attempt = 0;
        attempt < 3 && !response.ok && response.status === 400;
        attempt += 1
      ) {
        const errText = await response.text().catch(() => "");
        const sentStreamOpts = "stream_options" in currentBody;
        const sentResponseFormat = "response_format" in currentBody;
        const sentReasoningEffort = "reasoning_effort" in currentBody;
        const sentChatTemplateKwargs = "chat_template_kwargs" in currentBody;
        const sentSubUnitTemp =
          typeof currentBody.temperature === "number" &&
          currentBody.temperature < 1;

        const rejectChatTemplateKwargs =
          sentChatTemplateKwargs &&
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
          (gear === "slow" || gear === "prefill_slow") &&
          sentSubUnitTemp &&
          /temperature/i.test(errText) &&
          /(?:must|only|1(?:\.0)?|thinking)/i.test(errText);
        const rejectEffort =
          sentReasoningEffort &&
          (/reasoning_effort|unsupported_value|unsupported_parameter/i.test(
            errText,
          ) ||
            (!rejectChatTemplateKwargs &&
              !rejectStreamOpts &&
              !rejectResponseFormat &&
              !rejectUnitTemp));
        const rejectGenericResponseFormat =
          gear === "slow" &&
          sentResponseFormat &&
          !rejectChatTemplateKwargs &&
          !rejectStreamOpts &&
          !rejectResponseFormat &&
          !rejectUnitTemp &&
          !rejectEffort;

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

        if (rejectChatTemplateKwargs) {
          this.#unsupportedChatTemplateKwargsEndpoints.add(endpointKey);
        }
        if (rejectEffort) {
          this.#unsupportedReasoningEffortEndpoints.add(endpointKey);
        }
        if (rejectResponseFormat) {
          this.#unsupportedResponseFormatEndpoints.add(endpointKey);
        }
        if (rejectUnitTemp) {
          this.#unitTemperatureThinkingEndpoints.add(endpointKey);
        }

        omitChatTemplateKwargs = nextOmitChatTemplateKwargs;
        omitStreamOptions = nextOmitStreamOpts;
        omitResponseFormat = nextOmitResponseFormat;
        omitReasoningEffort = nextOmitEffort;
        forceUnitTemperature = nextForceUnitTemp;

        currentBody = this.#buildRequestBody(
          cfg,
          wireMessages,
          gear,
          omitReasoningEffort,
          omitStreamOptions,
          omitResponseFormat,
          omitChatTemplateKwargs,
          forceUnitTemperature,
        );
        resetIdleTimer();
        response = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(currentBody),
          signal: requestSignal,
        });
        resetIdleTimer();
        if (response.ok) {
          if (omitChatTemplateKwargs) {
            this.#unsupportedChatTemplateKwargsEndpoints.add(endpointKey);
          }
          if (omitReasoningEffort) {
            this.#unsupportedReasoningEffortEndpoints.add(endpointKey);
          }
          if (omitResponseFormat) {
            this.#unsupportedResponseFormatEndpoints.add(endpointKey);
          }
          if (forceUnitTemperature) {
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
        this.#frameDedupClient.confirmUploaded(uploadedKeys);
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
          this.#lastUsage = usage;
        }

        const choice = parsed.choices?.[0];
        if (
          typeof choice?.finish_reason === "string" &&
          choice.finish_reason.length > 0
        ) {
          this.#lastFinishReason = choice.finish_reason;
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

        if (!recordedTtft && contentDelta.length > 0) {
          this.#lastTtftMs = Math.max(
            0,
            Math.round(this.#clock() - startedAt),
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
}
