import {
  isVoicePlanCandidate,
  readVoiceClause,
  voiceAppBundles,
} from "./clause-tracker.js";
import { randomUUID } from "node:crypto";

import type { FetchLike, ModelAdapter } from "../models/adapters.js";
import { createNoopLogger, type SkydiveLogger } from "../protocol/types.js";
import { loopbackFetch } from "../transport/loopback-http.js";

const DEFAULT_ROUTER_TIMEOUT_MS = 1_800;
export const RECOMMENDED_FAST_ROUTER_TIMEOUT_MS = 220 as const;
export const MIN_FAST_ROUTER_BUDGET_MS = 180 as const;
export const MAX_FAST_ROUTER_BUDGET_MS = 250 as const;
const MAX_APP_NAME_CHARS = 120;
const MAX_DICTATE_CHARS = 4_000;

/** Exact spoken commands only. Allow repetitions and a clipped or
 * misrecognized final syllable of "stop the current task" while busy.
 * Do not pick up negations, quoted instructions or embedded verbs. */
export function isSpokenStop(text: string, busy: boolean): boolean {
  if (text.length > 128) return false;
  const parts = text
    .trim()
    .split(/[.!,\u3002\uff01\uff0c]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  return (
    parts.length > 0 &&
    parts.every((part) => {
      if (
        /^(?:stop\s+skydive|cancel\s+that)$/iu.test(part) ||
        /^(?:please |skydive )?(?:stop|cancel|abort|halt)(?: now| (?:this|the current) task)?$/iu.test(
          part,
        )
      )
        return true;
      const phrase = part.replace(/\s+/gu, "");
      return (
        /^\u8bf7?(?:\u505c(?:\u6b62|\u4e0b|\u4e00\u4e0b)?|\u53d6\u6d88)(?:(?:\u5f53\u524d|\u8fd9\u4e2a)?\u4efb\u52a1)?$/u.test(
          phrase,
        ) ||
        (busy &&
          /^\u8bf7?\u505c\u6b62\u5f53\u524d\u4efb\p{Script=Han}?$/u.test(
            phrase,
          ))
      );
    })
  );
}

/** A retracted launch must not turn back into an open_app shortcut. */
export function retractsSpokenLaunch(text: string): boolean {
  if (text.length > 256) return false;
  const phrase = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[,.!?\s\u2026\u3002\u3001]+/gu, " ")
    .trim();
  // Dictation frequently drops punctuation or repeats the original target.
  // A second destination is a distinct instruction, not a cancellation.
  const compact = phrase.replaceAll(" ", "");
  if (
    /^(?:\u8bf7)?(?:\u6253\u5f00|\u542f\u52a8).+?(?:\u7b97\u4e86|\u53d6\u6d88(?:\u64cd\u4f5c)?|\u4e0d\u7528\u4e86|\u522b\u5f00\u4e86)$/u.test(
      compact,
    ) ||
    /^(?:please )?(?:open|launch) .+ (?:cancel(?: that)?|never ?mind|forget it)$/u.test(
      phrase,
    )
  )
    return true;
  const zh =
    /^\u8bf7?(?:(?:\u6253\u5f00|\u542f\u52a8)(.*?)(?:\u4e0d|\u7b49\u7b49)?)?(?:\u5148)?(?:\u522b|\u4e0d\u8981)(?:\u6253\u5f00|\u542f\u52a8)(.*)$/u.exec(
      compact,
    );
  if (zh) {
    const target = zh[2]!.replace(/\u4e86$/u, "");
    return !zh[1]
      ? !/(?:\u6253\u5f00|\u542f\u52a8)/u.test(target)
      : !target || target === "\u5b83" || target === zh[1];
  }
  const en =
    /^(?:please )?(?:(?:open|launch) (.*?)(?: no)? )?(?:do not|don['\u2019]t) (?:open|launch)(?: (.+))?$/u.exec(
      phrase,
    );
  if (!en) return false;
  const target = en[2] ?? "";
  return en[1] === undefined
    ? !/\b(?:open|launch)\b/u.test(target)
    : !target || target === "it" || target === "that" || target === en[1];
}

/** Only an explicit, complete correction can release a speech hold. */
export function isSpokenContinue(text: string): boolean {
  if (text.length > 128) return false;
  const spoken = text
    .trim()
    .replace(/[.!\u3002\uff01]+$/u, "")
    .trim();
  return (
    /^(?:please )?(?:(?:do not|don['\u2019]t) stop(?:,? (?:continue|keep going))?|continue|keep going|resume)$/iu.test(
      spoken,
    ) ||
    /^(?:\u8bf7)?(?:(?:\u4e0d\u8981|\u522b)\u505c(?:\u6b62)?(?:[,\uff0c]?\u7ee7\u7eed)?|\u7ee7\u7eed(?:\u6267\u884c)?|\u6062\u590d\u6267\u884c)$/u.test(
      spoken.replace(/\s+/gu, ""),
    )
  );
}

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  cmd: "cmd",
  command: "cmd",
  meta: "cmd",
  super: "cmd",
  ctrl: "ctrl",
  control: "ctrl",
  opt: "option",
  option: "option",
  alt: "option",
  shift: "shift",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "return",
  return: "return",
  esc: "escape",
  escape: "escape",
  space: "space",
  spacebar: "space",
  tab: "tab",
  backspace: "delete",
  delete: "delete",
  del: "forwarddelete",
  forwarddelete: "forwarddelete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  home: "home",
  end: "end",
  plus: "=",
  minus: "-",
};

export type VoiceRouteIntent =
  | "open_app"
  | "dictate"
  | "press_key"
  | "stop"
  | "ignore"
  | "look";

export type VoiceRouteDecision =
  | { readonly intent: "open_app"; readonly app: string }
  | { readonly intent: "dictate"; readonly text: string }
  | { readonly intent: "press_key"; readonly key: string }
  | { readonly intent: "stop" }
  | { readonly intent: "ignore" }
  | { readonly intent: "look" };

export interface VoiceRouteContext {
  readonly localLive?: boolean;
  readonly dictationActive?: boolean;
  readonly activeTaskRunning?: boolean;
  readonly frontmostApp?: string;
  /** Diagnostic only. Never forwarded to the model. */
  readonly prefetch?: boolean;
}

export interface VoiceRouterModel {
  readonly id?: string;
  classify(
    userPrompt: string,
    systemPrompt: string,
    signal?: AbortSignal,
  ): Promise<string>;
}

export interface VoiceIntentRouterOptions {
  readonly model?: VoiceRouterModel;
  readonly getFallbackAdapter?: () => ModelAdapter | undefined;
  readonly timeoutMs?: number;
  readonly logger?: SkydiveLogger;
}

const VOICE_ROUTER_SYSTEM_PROMPT = `You are an ultra-fast, language-agnostic voice intent router for a macOS desktop assistant.
The user may speak in ANY language. Classify the spoken transcript into EXACTLY ONE JSON object and output ONLY raw JSON (no markdown, no explanation).

Allowed JSON schemas:
1. {"intent":"open_app","app":"<macOS application name>"}
   Use when the user asks to launch or switch to a specific application by name without needing to see the screen first.
2. {"intent":"dictate","text":"<exact text to type>","skip_prefix":"<optional spoken trigger phrase to strip>"}
   Use when the user asks to type/dictate text, or when dictation_active is true and the user continues dictating content. Preserve the user's exact wording and language; if the user started with a dictation trigger phrase, put that exact prefix in skip_prefix or omit it from text.
3. {"intent":"press_key","key":"<normalized key chord>"}
   Use when the user asks to press a single key or macOS keyboard shortcut (modifiers: cmd, ctrl, option, shift; keys: a-z, 0-9, f1-f12, return, escape, space, tab, delete, forwarddelete, up, down, left, right, pageup, pagedown, home, end, =, -; joined with "+").
4. {"intent":"stop"}
   Use when the user tells the assistant to stop, cancel, abort, or halt the current action.
5. {"intent":"ignore"}
   Use for unintentional noise, coughs, filler sounds, brief acknowledgments, or off-mic side chatter not directed at controlling the computer.
6. {"intent":"look"}
   Use for EVERYTHING else that requires seeing the screen, clicking UI elements, answering questions, multi-step tasks, or whenever you are uncertain.

When unsure, ALWAYS return {"intent":"look"}.`;

export function normalizeRouterKeyChord(raw: string): string | undefined {
  const parts = raw
    .trim()
    .toLowerCase()
    .split(/\s*\+\s*|\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > 4) return undefined;

  const mods: string[] = [];
  let mainKey: string | undefined;

  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!;
    const mod = MODIFIER_ALIASES[token];
    if (mod && i < parts.length - 1) {
      if (!mods.includes(mod)) mods.push(mod);
      continue;
    }
    if (i !== parts.length - 1) {
      return undefined;
    }
    const mapped = KEY_ALIASES[token];
    if (mapped) {
      mainKey = mapped;
    } else if (/^[a-z0-9]$/.test(token) || /^f(?:1[0-2]|[1-9])$/.test(token)) {
      mainKey = token;
    } else {
      return undefined;
    }
  }

  if (!mainKey) return undefined;
  return [...mods, mainKey].join("+");
}

function sanitizeAppName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_APP_NAME_CHARS) {
    return undefined;
  }
  if (/[\r\n\0]/.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeDictatedText(
  rawText: unknown,
  rawSkipPrefix: unknown,
): string | undefined {
  if (typeof rawText !== "string") return undefined;
  let text = rawText.replace(/[\r\n\0]+/g, " ").trim();
  if (typeof rawSkipPrefix === "string") {
    const prefix = rawSkipPrefix.trim();
    if (
      prefix.length > 0 &&
      text.toLowerCase().startsWith(prefix.toLowerCase())
    ) {
      text = text
        .slice(prefix.length)
        .replace(/^[\s:,-]+/, "")
        .trim();
    }
  }
  if (text.length === 0 || text.length > MAX_DICTATE_CHARS) {
    return undefined;
  }
  return text;
}

// Only accept entire utterances. App openings and corrections use the same
// grammar as the partial tracker. Keys and dictation are final-only actions.
const localKeys = new Map([
  ["\u56de\u8f66", "return"],
  ["\u7a7a\u683c", "space"],
  ["\u5236\u8868", "tab"],
  ["\u4e0a", "up"],
  ["\u4e0b", "down"],
  ["\u5de6", "left"],
  ["\u53f3", "right"],
]);
function localVoiceIntent(
  text: string,
  directToPlanner: boolean,
): VoiceRouteDecision | undefined {
  const clause = readVoiceClause(text);
  if (clause.control === "stop") return { intent: "stop" };
  if (clause.control === "hold") return { intent: "ignore" };
  if (clause.prep?.kind === "app" && !clause.rest)
    return { intent: "open_app", app: voiceAppBundles[clause.prep.app]! };

  const single = text.replace(/[.!\u3002\uff01]+$/u, "").trim();
  const keyMatch =
    /^(?:(?:\u8bf7)?(?:\u6309\u4e0b|\u6309\u4e00\u4e0b|\u6309)\s*([^\s]+?)\u952e?|(?:please\s+)?press\s+(enter|return|escape|esc|space|tab|up|down|left|right))$/iu.exec(
      single,
    );
  if (keyMatch) {
    if (keyMatch[1]?.length === 1 && !single.endsWith("\u952e")) return;
    const key = keyMatch[1]
      ? localKeys.get(keyMatch[1])
      : normalizeRouterKeyChord(keyMatch[2]!);
    if (key) return { intent: "press_key", key };
  }
  const quoted =
    /^(?:\u8f93\u5165|\u542c\u5199|type\s+|dictate\s+)\s*(?:\u201c([^\u201c\u201d\r\n]+)\u201d|"([^"\r\n]+)"|\u300c([^\u300c\u300d\r\n]+)\u300d)$/iu.exec(
      single,
    );
  const counted =
    /^\u8f93\u5165([^\s\r\n]{1,9})\u8fd9([\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d])\u4e2a\u5b57$/u.exec(
      single,
    );
  const literal =
    quoted?.slice(1).find(Boolean) ??
    (counted &&
    [...counted[1]!].length ===
      "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d".indexOf(
        counted[2]!,
      ) +
        1
      ? counted[1]
      : undefined);
  if (literal && literal.length <= MAX_DICTATE_CHARS && !literal.includes("\0"))
    return { intent: "dictate", text: literal };

  // Avoid asking the same planner to first classify an obvious screen task.
  // An explicitly configured dedicated router still owns these decisions.
  if (
    directToPlanner &&
    (clause.prep?.kind === "search" ||
      isVoicePlanCandidate(single) ||
      !!clause.rest ||
      /^(?:\u8bf7)?(?:\u5e2e\u6211)?(?:\u67e5\u770b|\u67e5\u627e|\u641c\u7d22|\u627e\u4e00\u4e0b|\u67e5|\u70b9\u51fb|\u4e0d\u5bf9|\u6539\u6210|\u6362\u6210).+/u.test(
        single,
      ))
  )
    return { intent: "look" };
  return undefined;
}

function extractFirstJsonObject(
  raw: string,
): Record<string, unknown> | undefined {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function parseVoiceRouteResponse(raw: string): VoiceRouteDecision {
  const obj = extractFirstJsonObject(raw);
  if (!obj || typeof obj.intent !== "string") {
    return { intent: "look" };
  }

  switch (obj.intent.trim().toLowerCase()) {
    case "open_app": {
      const app = sanitizeAppName(obj.app);
      return app ? { intent: "open_app", app } : { intent: "look" };
    }
    case "dictate": {
      const text = sanitizeDictatedText(obj.text, obj.skip_prefix);
      return text ? { intent: "dictate", text } : { intent: "ignore" };
    }
    case "press_key": {
      const key =
        typeof obj.key === "string"
          ? normalizeRouterKeyChord(obj.key)
          : undefined;
      return key ? { intent: "press_key", key } : { intent: "look" };
    }
    case "stop":
      return { intent: "stop" };
    case "ignore":
      return { intent: "ignore" };
    case "look":
    default:
      return { intent: "look" };
  }
}

export function routeDecisionToScriptedLines(
  decision: VoiceRouteDecision,
): readonly string[] | undefined {
  switch (decision.intent) {
    case "open_app":
      return [
        `open ${JSON.stringify(decision.app)}`,
        `done ${JSON.stringify(`Opened ${decision.app}`)}`,
      ];
    case "dictate":
      return [`type ${JSON.stringify(decision.text)}`, 'done "Dictated text"'];
    case "press_key":
      return [
        `press ${decision.key}`,
        `done ${JSON.stringify(`Pressed ${decision.key}`)}`,
      ];
    case "stop":
    case "ignore":
    case "look":
      return undefined;
  }
}

export function normalizeTranscriptForRouteCache(text: string): string {
  // Dictation can intentionally differ only in case or internal spacing.
  return text.trim();
}

export interface LightweightHttpVoiceRouterOptions {
  readonly id?: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly loopbackOnly?: boolean;
  readonly maxTokens?: number;
  readonly fetchFn?: FetchLike;
}

/**
 * Dedicated zero-DSL-collision lightweight text classifier [D3-04, PR-2A]:
 * Issues a pure OpenAI-compatible `/chat/completions` JSON classification call
 * with ONLY `VOICE_ROUTER_SYSTEM_PROMPT` (never mixing Skydive's action-DSL
 * system prompt or `PlannerTurnInput` framing).
 */
export function createLightweightHttpVoiceRouterModel(
  options: LightweightHttpVoiceRouterOptions,
): VoiceRouterModel {
  const normalizedBase = options.baseUrl.trim().replace(/\/+$/, "");
  const fetchFn =
    options.fetchFn ?? (options.loopbackOnly ? loopbackFetch : fetch);
  const maxTokens = Math.max(32, Math.min(256, options.maxTokens ?? 96));

  return {
    id: options.id ?? `voice-router:${options.model}`,
    async classify(
      userPrompt: string,
      systemPrompt: string,
      signal?: AbortSignal,
    ): Promise<string> {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (options.apiKey && options.apiKey.trim().length > 0) {
        headers.authorization = `Bearer ${options.apiKey.trim()}`;
      }
      const response = await fetchFn(`${normalizedBase}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: options.model,
          temperature: 0,
          max_tokens: maxTokens,
          stream: false,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
        signal,
      });
      if (!response.ok) {
        throw new Error(`voice_router_http_${response.status}`);
      }
      const json = (await response.json()) as {
        readonly choices?: readonly {
          readonly message?: { readonly content?: unknown };
        }[];
      };
      const content = json.choices?.[0]?.message?.content;
      return typeof content === "string" ? content : "";
    },
  };
}

export interface VoiceRouterBenchmarkStats {
  readonly sampleCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly recommendedTimeoutMs: number;
}

/**
 * Computes empirical `p50` / `p95` classification latency from benchmark
 * samples and locks the fast-router timeout within the `[180, 250]ms` target
 * window [D3-04].
 */
export function calibrateVoiceRouterTimeoutBudget(
  latenciesMs: readonly number[],
): VoiceRouterBenchmarkStats {
  const valid = latenciesMs
    .filter((x) => Number.isFinite(x) && x >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return {
      sampleCount: 0,
      p50Ms: 0,
      p95Ms: 0,
      recommendedTimeoutMs: RECOMMENDED_FAST_ROUTER_TIMEOUT_MS,
    };
  }
  const quantile = (q: number): number => {
    const idx = Math.min(
      valid.length - 1,
      Math.max(0, Math.ceil(q * valid.length) - 1),
    );
    return valid[idx]!;
  };
  const p50Ms = quantile(0.5);
  const p95Ms = quantile(0.95);
  const padded = Math.ceil(p95Ms * 1.15 + 15);
  const recommendedTimeoutMs = Math.max(
    MIN_FAST_ROUTER_BUDGET_MS,
    Math.min(MAX_FAST_ROUTER_BUDGET_MS, padded),
  );
  return {
    sampleCount: valid.length,
    p50Ms,
    p95Ms,
    recommendedTimeoutMs,
  };
}

function isPureJsonObjectText(raw: string): boolean {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned.startsWith("{") || !cleaned.endsWith("}")) {
    return false;
  }
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    return (
      Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed)
    );
  } catch {
    return false;
  }
}

export function createVoiceRouterFromModelAdapter(
  adapter: ModelAdapter,
): VoiceRouterModel {
  return {
    id: adapter.id,
    async classify(
      userPrompt: string,
      systemPrompt: string,
      signal?: AbortSignal,
    ): Promise<string> {
      let out = "";
      for await (const chunk of adapter.planStream(
        {
          turnId: `route-${randomUUID()}`,
          purpose: "voice_intent",
          voicePurpose: "route",
          // Dictation can copy a long transcript verbatim.
          maxOutputTokens: userPrompt.length > 180 ? undefined : 128,
          userText: userPrompt,
          mode: "dry-run",
          coordinateSpace: "norm1000",
          requiresVision: false,
          systemPrompt,
        },
        signal,
      )) {
        out += chunk;
      }
      // Guard against DSL collision (including mixed DSL + JSON outputs):
      // accept ONLY a pure standalone JSON object [D3-04, Round-1 P2-3].
      if (!isPureJsonObjectText(out)) {
        return '{"intent":"look"}';
      }
      return out;
    },
  };
}

/**
 * Text-only language-agnostic pre-router sitting after `InstantCommandMatcher`
 * and before vision `PlannerLoop`. Tracks continuous dictation mode and fails
 * safe to `{ intent: "look" }` on any timeout, error, or malformed output.
 */
export class VoiceIntentRouter {
  #model: VoiceRouterModel | undefined;
  readonly #getFallbackAdapter: (() => ModelAdapter | undefined) | undefined;
  readonly #timeoutMs: number;
  readonly #logger: SkydiveLogger;
  #dictationActive = false;

  constructor(options: VoiceIntentRouterOptions = {}) {
    this.#model = options.model;
    this.#getFallbackAdapter = options.getFallbackAdapter;
    this.#timeoutMs = Math.max(
      150,
      options.timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS,
    );
    this.#logger = options.logger ?? createNoopLogger();
  }

  get isDictationActive(): boolean {
    return this.#dictationActive;
  }

  get hasDedicatedModel(): boolean {
    return this.#model !== undefined;
  }

  get isConfigured(): boolean {
    if (this.#model) return true;
    const fallback = this.#getFallbackAdapter?.();
    return Boolean(fallback && fallback.provider !== "fake");
  }

  setModel(model: VoiceRouterModel | undefined): void {
    this.#model = model;
  }

  setDictationActive(active: boolean): void {
    this.#dictationActive = active;
  }

  reset(): void {
    this.#dictationActive = false;
  }

  /**
   * Classifies a transcript without mutating dictation state (safe for
   * speculative background prefetch that may be discarded on speech resume).
   */
  async classify(
    transcript: string,
    context: VoiceRouteContext = {},
    signal?: AbortSignal,
  ): Promise<VoiceRouteDecision> {
    const trimmed = transcript.trim();
    if (trimmed.length === 0) {
      return { intent: "ignore" };
    }
    if (
      !signal?.aborted &&
      context.localLive &&
      !(context.dictationActive ?? this.#dictationActive)
    ) {
      const local = localVoiceIntent(trimmed, !this.#model);
      if (local) return local;
    }
    const routerModel = this.#resolveRouterModel();
    if (!routerModel) {
      return { intent: "look" };
    }

    // An undecided interruption must not replace an active task with ambient speech.
    const active = Boolean(context.activeTaskRunning);
    const prefetch = context.prefetch === true;
    let timedOut = false;
    const fallback = (): VoiceRouteDecision => {
      // Provider errors and cancellation reasons may include user text.
      // Attribute the first abort even if the adapter settles much later.
      const reason = timedOut
        ? "timeout"
        : signal?.aborted
          ? "cancelled"
          : "provider_error";
      const level = reason === "cancelled" ? "info" : "warn";
      this.#logger[level]("skydive.voice.router_fallback", {
        reason,
        prefetch,
        active,
      });
      return active ? { intent: "ignore" } : { intent: "look" };
    };
    const payload = JSON.stringify({
      transcript: trimmed,
      dictation_active: context.dictationActive ?? this.#dictationActive,
      active_task_running: active,
      ...(context.frontmostApp ? { frontmost_app: context.frontmostApp } : {}),
    });

    const timeoutAbort = new AbortController();
    const timer = setTimeout(() => {
      if (timeoutAbort.signal.aborted) return;
      timedOut = true;
      timeoutAbort.abort(new Error("voice_router_timeout"));
    }, this.#timeoutMs);
    timer.unref?.();

    const onExternalAbort = (): void => {
      timeoutAbort.abort(signal?.reason ?? new Error("voice_router_aborted"));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      return fallback();
    }
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const raw = await routerModel.classify(
        payload,
        VOICE_ROUTER_SYSTEM_PROMPT,
        timeoutAbort.signal,
      );
      if (timeoutAbort.signal.aborted) return fallback();
      return parseVoiceRouteResponse(raw);
    } catch {
      return fallback();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Commits a confirmed route decision, updating continuous dictation state:
   * - `dictate` activates/maintains continuous dictation
   * - `ignore` leaves dictation state unchanged
   * - all other intents exit continuous dictation
   */
  commitDecision(decision: VoiceRouteDecision): VoiceRouteDecision {
    if (decision.intent === "dictate") {
      this.#dictationActive = true;
    } else if (decision.intent !== "ignore") {
      this.#dictationActive = false;
    }
    return decision;
  }

  async routeAndCommit(
    transcript: string,
    context: VoiceRouteContext = {},
    signal?: AbortSignal,
  ): Promise<VoiceRouteDecision> {
    const decision = await this.classify(transcript, context, signal);
    return this.commitDecision(decision);
  }

  #resolveRouterModel(): VoiceRouterModel | undefined {
    if (this.#model) return this.#model;
    const adapter = this.#getFallbackAdapter?.();
    if (!adapter || adapter.provider === "fake") return undefined;
    return createVoiceRouterFromModelAdapter(adapter);
  }
}
