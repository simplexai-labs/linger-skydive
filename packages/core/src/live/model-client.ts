/**
 * Multi-message streaming chat client for the Fast and Slow gears (spec §7).
 *
 * Speaks OpenAI-compatible `POST {baseUrl}/chat/completions` with `stream:true`
 * and `stream_options.include_usage:true` natively across local vLLM/SGLang,
 * OpenAI, xAI, and Gemini's OpenAI-compatible endpoint, and seamlessly bridges
 * onto `ModelAdapter.planStream(...)` for non-HTTP adapters (`codex-cli`,
 * `anthropic`, `fake`, or custom in-memory adapters).
 */
import { createHash, randomUUID } from "node:crypto";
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
  /** When true, probes `GET {baseRoot}/_dedup_health` once per endpoint to enable `cache://<sha256>` image dedup. */
  readonly enableImageDedupProbe?: boolean;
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
      return status === 408 || status === 429 || (status >= 500 && status <= 599);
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

function resolveBaseRoot(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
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
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return true;
      }
    } catch {
      // Keep scanning.
    }
  }
  return false;
}

function extractDecisionJsonFromReasoning(reasoning: string): string | undefined {
  const candidates = extractBalancedJsonObjects(reasoning);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      const rec = parsed as Record<string, unknown>;
      if (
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
          purpose: "answer_only" as const,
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
            dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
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
  readonly #enableImageDedupProbe: boolean;

  #endpoints: ResolvedLiveModelConfig[];
  #activeIndex = 0;
  #lastTtftMs: number | undefined;
  #lastUsage: Usage | undefined;
  #maxModelLenDetected = false;
  #detectedMaxModelLen: number | undefined;
  readonly #unsupportedReasoningEffortEndpoints = new Set<string>();
  readonly #unsupportedResponseFormatEndpoints = new Set<string>();
  readonly #unsupportedChatTemplateKwargsEndpoints = new Set<string>();
  #dedupCheckedForBase: string | undefined;
  #dedupEnabled = false;
  readonly #uploadedImageKeys = new Set<string>();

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
    this.#enableImageDedupProbe = options.enableImageDedupProbe ?? false;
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
      this.#dedupCheckedForBase = undefined;
      this.#dedupEnabled = false;
      this.#uploadedImageKeys.clear();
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
      let yieldedAny = false;
      try {
        for await (const chunk of this.#streamEndpoint(
          cfg,
          messages,
          "fast",
          signal,
        )) {
          if (chunk.contentDelta.length > 0) {
            yieldedAny = true;
            yield chunk.contentDelta;
          }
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
            const elapsedMs = Math.max(0, Math.round(this.#clock() - startedAt));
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
    let index = this.#activeIndex;
    while (true) {
      const cfg = this.#endpoints[index]!;
      try {
        for await (const _chunk of this.#streamEndpoint(
          cfg,
          messages,
          "prefill",
          signal,
        )) {
          // Consume 1-token prefill response and discard output.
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
    this.#dedupCheckedForBase = undefined;
    this.#dedupEnabled = false;
    this.#uploadedImageKeys.clear();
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

  async #ensureDedupProbe(
    cfg: ResolvedLiveModelConfig,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.#enableImageDedupProbe || !cfg.baseUrl) {
      return false;
    }
    const baseRoot = resolveBaseRoot(cfg.baseUrl);
    if (this.#dedupCheckedForBase === baseRoot) {
      return this.#dedupEnabled;
    }
    this.#dedupCheckedForBase = baseRoot;
    this.#dedupEnabled = false;
    this.#uploadedImageKeys.clear();

    // Only probe local / LAN OpenAI-compatible proxies, not public cloud providers.
    const lower = baseRoot.toLowerCase();
    if (
      lower.includes("api.openai.com") ||
      lower.includes("generativelanguage.googleapis.com") ||
      lower.includes("api.x.ai") ||
      lower.includes("api.anthropic.com")
    ) {
      return false;
    }

    const fetchFn = cfg.fetchFn ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_200);
    timer.unref?.();
    const combinedSignal = AbortSignal.any([signal, controller.signal]);
    try {
      const resp = await fetchFn(`${baseRoot}/_dedup_health`, {
        method: "GET",
        signal: combinedSignal,
      });
      if (resp.ok) {
        const body = (await resp.json().catch(() => null)) as {
          readonly image_dedup?: unknown;
        } | null;
        if (body?.image_dedup === true) {
          this.#dedupEnabled = true;
          this.#logger?.info?.("skydive.live.image_dedup_enabled", {
            baseRoot,
          });
        }
      }
    } catch {
      this.#dedupEnabled = false;
    } finally {
      clearTimeout(timer);
    }
    return this.#dedupEnabled;
  }

  #compressImagesForDedup(
    messages: readonly ChatMessage[],
    forceUploadKeys?: ReadonlySet<string>,
  ): {
    readonly messages: readonly ChatMessage[];
    readonly newlySent: readonly string[];
  } {
    if (!this.#dedupEnabled) {
      return { messages, newlySent: [] };
    }
    const newlySent: string[] = [];
    const out: ChatMessage[] = [];
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) {
        out.push(msg);
        continue;
      }
      let changed = false;
      const parts: ChatContentPart[] = [];
      for (const part of msg.content) {
        if (
          part.type === "image_url" &&
          typeof part.image_url?.url === "string" &&
          part.image_url.url.startsWith("data:image/")
        ) {
          const url = part.image_url.url;
          const key = createHash("sha256").update(url, "ascii").digest("hex").slice(0, 24);
          changed = true;
          if (
            this.#uploadedImageKeys.has(key) &&
            !forceUploadKeys?.has(key)
          ) {
            parts.push({
              type: "image_url",
              image_url: { url: `cache://${key}` },
            });
          } else {
            const dedupPart: ChatContentPart = {
              type: "image_url",
              image_url: { url, cache_key: key } as { url: string },
            };
            parts.push(dedupPart);
            newlySent.push(key);
          }
          continue;
        }
        parts.push(part);
      }
      out.push(changed ? { ...msg, content: parts } : msg);
    }
    return { messages: out, newlySent };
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
      ? `[Completed reasoning excerpt]\n${excerpt}\n\nOutput ONLY the final valid JSON object with exact keys: task_completed, should_continue, next_action_plan.`
      : "Output ONLY the final valid JSON object with exact keys: task_completed, should_continue, next_action_plan (keep next_action_plan concise, max 1-2 sentences).";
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
      ...(skipResponseFormat ? {} : { response_format: { type: "json_object" } }),
    };

    try {
      const fetchFn = cfg.fetchFn ?? fetch;
      const response = await fetchFn(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.#buildHeaders(cfg),
        body: JSON.stringify(rescueBody),
        signal,
      });
      if (!response.ok) return "";
      let content = "";
      for await (const evt of iterateSseEvents(response, signal)) {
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
    gear: "fast" | "slow" | "prefill",
    omitReasoningEffort = false,
    omitStreamOptions = false,
    omitResponseFormat = false,
    omitChatTemplateKwargs = false,
  ): Record<string, unknown> {
    const maxTokens =
      gear === "prefill"
        ? 1
        : gear === "slow"
          ? this.#params.slowMaxTokens
          : this.#params.fastMaxTokens;

    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      stream: true,
      max_tokens: maxTokens,
      temperature: gear === "slow" ? 0.2 : 0.1,
    };

    if (!omitStreamOptions) {
      body.stream_options = { include_usage: true };
    }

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

    if (gear === "slow" && !skipResponseFormat) {
      body.response_format = { type: "json_object" };
    }

    if (!skipChatTemplateKwargs && usesChatTemplateThinkingKwargs(cfg)) {
      const isDeepSeek = /deepseek/i.test(cfg.model);
      const templateKwargs: Record<string, unknown> = {
        enable_thinking: gear === "slow",
        ...(isDeepSeek
          ? { thinking_mode: gear === "slow" ? "thinking" : "chat" }
          : {}),
      };
      if (gear === "slow" && !skipReasoningEffort) {
        templateKwargs.reasoning_effort = this.#params.slowReasoningEffort;
        if (!isDeepSeek) {
          body.reasoning_effort = this.#params.slowReasoningEffort;
        }
      }
      body.chat_template_kwargs = templateKwargs;
    } else if (gear === "slow" && !skipReasoningEffort) {
      body.reasoning_effort = this.#params.slowReasoningEffort;
    }

    return body;
  }

  async *#streamEndpoint(
    cfg: ResolvedLiveModelConfig,
    messages: readonly ChatMessage[],
    gear: "fast" | "slow" | "prefill",
    signal: AbortSignal,
  ): AsyncIterable<{
    readonly contentDelta: string;
    readonly reasoningDelta: string;
  }> {
    if (cfg.transport === "adapter" && cfg.adapter) {
      yield* this.#streamViaAdapter(cfg.adapter, messages, gear, signal);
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
            task_completed: true,
            should_continue: false,
            next_action_plan: "",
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
    gear: "fast" | "slow" | "prefill",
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

    signal.throwIfAborted();
    await this.#ensureDedupProbe(cfg, signal);

    let omitReasoningEffort = false;
    let omitStreamOptions = false;
    let omitResponseFormat = false;
    let omitChatTemplateKwargs = false;
    const endpointKey = this.#endpointKey(cfg);

    let { messages: wireMessages, newlySent } =
      this.#compressImagesForDedup(messages);

    let currentBody = this.#buildRequestBody(
      cfg,
      wireMessages,
      gear,
      omitReasoningEffort,
      omitStreamOptions,
      omitResponseFormat,
      omitChatTemplateKwargs,
    );

    let response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(currentBody),
      signal,
    });

    // Dedup proxy cache miss (HTTP 409): re-upload missing base64 keys once.
    if (!response.ok && response.status === 409 && this.#dedupEnabled) {
      const bodyJson = (await response.json().catch(() => null)) as {
        readonly missing_keys?: readonly string[];
      } | null;
      const missing = new Set<string>(
        Array.isArray(bodyJson?.missing_keys) && bodyJson.missing_keys.length > 0
          ? bodyJson.missing_keys.filter((k): k is string => typeof k === "string")
          : [...this.#uploadedImageKeys],
      );
      for (const key of missing) {
        this.#uploadedImageKeys.delete(key);
      }
      const compressed = this.#compressImagesForDedup(messages, missing);
      wireMessages = compressed.messages;
      newlySent = compressed.newlySent;
      currentBody = this.#buildRequestBody(
        cfg,
        wireMessages,
        gear,
        omitReasoningEffort,
        omitStreamOptions,
        omitResponseFormat,
        omitChatTemplateKwargs,
      );
      response = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(currentBody),
        signal,
      });
    }

    // Graceful retry if an older vLLM/SGLang or strict cloud endpoint rejects
    // `chat_template_kwargs`, `response_format`, `reasoning_effort`, or `stream_options` with HTTP 400.
    for (let attempt = 0; attempt < 3 && !response.ok && response.status === 400; attempt += 1) {
      const errText = await response.text().catch(() => "");
      const sentStreamOpts = "stream_options" in currentBody;
      const sentResponseFormat = "response_format" in currentBody;
      const sentReasoningEffort = "reasoning_effort" in currentBody;
      const sentChatTemplateKwargs = "chat_template_kwargs" in currentBody;

      const rejectChatTemplateKwargs =
        sentChatTemplateKwargs &&
        (/chat_template_kwargs|enable_thinking/i.test(errText) ||
          (!/reasoning_effort|response_format|stream_options/i.test(errText) &&
            /extra_forbidden|unrecognized|unknown field/i.test(errText)));
      const rejectStreamOpts = sentStreamOpts && /stream_options/i.test(errText);
      const rejectResponseFormat =
        gear === "slow" &&
        sentResponseFormat &&
        /response_format|json_object/i.test(errText);
      const rejectEffort =
        gear === "slow" &&
        sentReasoningEffort &&
        (/reasoning_effort/i.test(errText) ||
          (!rejectChatTemplateKwargs && !rejectStreamOpts && !rejectResponseFormat));
      const rejectGenericResponseFormat =
        gear === "slow" &&
        sentResponseFormat &&
        !rejectChatTemplateKwargs &&
        !rejectStreamOpts &&
        !rejectResponseFormat &&
        !rejectEffort;

      const nextOmitChatTemplateKwargs: boolean =
        omitChatTemplateKwargs || rejectChatTemplateKwargs;
      const nextOmitStreamOpts: boolean = omitStreamOptions || rejectStreamOpts;
      const nextOmitResponseFormat: boolean =
        omitResponseFormat || rejectResponseFormat || rejectGenericResponseFormat;
      const nextOmitEffort: boolean = omitReasoningEffort || rejectEffort;

      if (
        nextOmitChatTemplateKwargs === omitChatTemplateKwargs &&
        nextOmitStreamOpts === omitStreamOptions &&
        nextOmitResponseFormat === omitResponseFormat &&
        nextOmitEffort === omitReasoningEffort
      ) {
        throw new LiveHttpStatusError(
          response.status,
          `Chat completion failed with HTTP ${String(response.status)}${errText ? `: ${errText.slice(0, 240)}` : ""}`,
          errText,
        );
      }

      omitChatTemplateKwargs = nextOmitChatTemplateKwargs;
      omitStreamOptions = nextOmitStreamOpts;
      omitResponseFormat = nextOmitResponseFormat;
      omitReasoningEffort = nextOmitEffort;

      currentBody = this.#buildRequestBody(
        cfg,
        wireMessages,
        gear,
        omitReasoningEffort,
        omitStreamOptions,
        omitResponseFormat,
        omitChatTemplateKwargs,
      );
      response = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(currentBody),
        signal,
      });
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

    if (this.#dedupEnabled && newlySent.length > 0) {
      for (const key of newlySent) {
        this.#uploadedImageKeys.add(key);
      }
    }

    for await (const evt of iterateSseEvents(response, signal)) {
      signal.throwIfAborted();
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
      const deltaObj = choice?.delta ?? choice?.message;
      const contentDelta =
        typeof deltaObj?.content === "string" ? deltaObj.content : "";
      const reasoningDelta =
        typeof deltaObj?.reasoning_content === "string"
          ? deltaObj.reasoning_content
          : typeof deltaObj?.reasoning === "string"
            ? deltaObj.reasoning
            : "";

      if (
        !recordedTtft &&
        (contentDelta.length > 0 || reasoningDelta.length > 0)
      ) {
        this.#lastTtftMs = Math.max(0, Math.round(this.#clock() - startedAt));
        recordedTtft = true;
      }

      if (contentDelta.length > 0 || reasoningDelta.length > 0) {
        yield { contentDelta, reasoningDelta };
      }
    }
  }
}
