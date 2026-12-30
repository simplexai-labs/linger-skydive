/**
 * Trigger router connecting continuous companion frames and streaming ASR
 * transcripts to the live loop (spec §11).
 */
import { randomUUID } from "node:crypto";
import {
  isDestructiveOrIrreversibleUtterance,
  isProtectedInstantAppTarget,
  matchSpeculativeTier0,
  type SpeculativePlatform,
} from "../voice/speculative-preact.js";
import {
  matchInstantPartialPrep,
  quoteLiveArg,
  requestedOpens,
} from "./grammar.js";
import { openCommandKey, openUrlKey } from "./open-target.js";
import { resolveLiveParams, type LiveParams } from "./params.js";
import type {
  LiveClock,
  LiveCommand,
  LiveFrame,
  LiveLogger,
  LiveLoopState,
  LiveMetricsSink,
  LiveTaskCompletedEvent,
  LiveTaskSource,
} from "./types.js";

export interface LiveTriggerTarget {
  readonly state: LiveLoopState;
  readonly lastActionFinishedAt: number;
  submitTask(
    text: string,
    source?: LiveTaskSource,
    maxTurns?: number,
  ): Promise<LiveTaskCompletedEvent>;
  submitPartial(text: string): Promise<LiveTaskCompletedEvent>;
  submitScreenWatch(
    frame: LiveFrame,
    ratio: number,
  ): Promise<LiveTaskCompletedEvent>;
  pushLive(update: {
    speech?: string;
    frame?: LiveFrame;
    ratio?: number;
  }): void;
}

export interface LiveTriggerRouterOptions {
  readonly executionGate?: import("./types.js").ExecutionGate;
  readonly loop?: LiveTriggerTarget;
  readonly target?: LiveTriggerTarget;
  readonly platform?: SpeculativePlatform;
  readonly params?: Partial<LiveParams>;
  readonly metrics?: LiveMetricsSink;
  readonly logger?: LiveLogger;
  readonly clock?: LiveClock;
  /** Zero-model instant executor for unambiguous `open_app` / `open_url` / `clear` partials. */
  readonly instantExecutor?: (
    command: LiveCommand,
    partialText: string,
  ) => Promise<void> | void;
  /** Archive-only hook invoked after 6 consecutive idle watch `noop`s at ratio >= 0.18 (max every 5s). */
  readonly onArchiveOnlyFrame?: (frame: LiveFrame, ratio: number) => void;
  readonly isUserSpeaking?: () => boolean;
  readonly isAsrInFlight?: () => boolean;
  readonly isEscPaused?: () => boolean;
}

export type LiveFrameRouteAction =
  | "pushed_live"
  | "submitted_watch"
  | "archive_only"
  | "skipped_speaking"
  | "skipped_asr"
  | "skipped_esc_paused"
  | "skipped_cooldown"
  | "skipped_backoff"
  | "skipped_threshold"
  | "skipped_secure_input"
  | "skipped_busy"
  | "ignored";

export interface LiveFrameRouteOutcome {
  readonly action: LiveFrameRouteAction;
  readonly watchPromise?: Promise<LiveTaskCompletedEvent>;
}

export type LivePartialRouteAction =
  | "cancelled"
  | "ignored_filler_or_short"
  | "throttled_delta"
  | "pushed_live_note"
  | "cap_reached"
  | "executed_instant"
  | "deduplicated_instant"
  | "queued_speculative"
  | "started_speculative"
  | "no_target";

export interface LivePartialRouteOutcome {
  readonly action: LivePartialRouteAction;
  readonly command?: LiveCommand;
  readonly taskPromise?: Promise<LiveTaskCompletedEvent>;
}

const VOICE_FILLER_TOKEN_RE =
  /^(?:(?:u+m+|u+h+|e+r+m*|h+m+m*|a+h+|o+h+)\b|(?:\u55ef+|\u5443+|\u989d+|\u554a+|\u54e6+|\u54ce+|\u5509+|\u5582+))[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a…-]*/iu;

const EDGE_NOISE_RE =
  /^[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a…-]+|[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a…-]+$/gu;

const STANDALONE_VOICE_FILLERS = new Set<string>([
  "\u55ef",
  "\u554a",
  "\u5443",
  "\u54e6",
  "\u5509",
  "\u5582",
  "uh",
  "um",
  "hm",
  "hmm",
  "ah",
  "oh",
  "okay",
  "ok",
  "yeah",
  "yep",
  "yes",
  "no",
  "can",
  "too",
  "p",
  "a",
  "i",
]);

const INCOMPLETE_PARTIAL_LEADIN_PREFIXES = new Set<string>([
  "\u4f60\u597d",
  "\u4f60\u597d\u5e2e",
  "\u4f60\u597d\u5e2e\u6211",
  "\u4f60\u597d\u5e2e\u6211\u628a",
  "\u4f60\u597d\u8bf7",
  "\u4f60\u597d\u8bf7\u5e2e\u6211",
  "\u5e2e\u6211",
  "\u5e2e\u6211\u628a",
  "\u5e2e\u6211\u770b",
  "\u5e2e\u6211\u770b\u770b",
  "\u5e2e\u6211\u6253\u5f00",
  "\u8bf7\u5e2e\u6211",
  "\u8bf7\u5e2e\u6211\u628a",
  "\u8bf7\u5e2e\u6211\u6253\u5f00",
  "\u8bf7\u95ee",
  "\u6211\u8bf4\u7684\u662f",
  "\u6211\u8bf4",
  "\u6211\u60f3",
  "\u90a3\u4e2a",
  "\u5c31\u662f",
  "\u6253\u5f00",
  "help me",
  "can you",
  "could you",
  "please",
  "i want to",
  "open",
]);

const CJK_OR_LATIN_ALNUM_RE = /[A-Za-z0-9\u4e00-\u9fff]/u;

const AMBIENT_AUDIO_CUE_FILLERS = new Set<string>([
  "\u55ef",
  "\u554a",
  "\u5443",
  "\u989d",
  "\u54e6",
  "\u5509",
  "\u54ce",
  "\u5582",
  "\u54c8",
  "\u54c8\u54c8",
  "uh",
  "um",
  "hm",
  "hmm",
  "mhm",
  "huh",
  "ah",
  "oh",
  "ha",
  "haha",
  "yeah",
  "yep",
]);

/**
 * Rejects standalone interjection/filler ASR hallucinations emitted over
 * background game music or SFX (e.g. `"Yeah."`, `"嗯。"`) while preserving
 * actionable short replies (`"yes"`, `"no"`, `"ok"`, `"stop"`, `"停"`, `"好"`).
 * Apply only to transcripts from ambient system audio.
 */
export function isAmbientAudioCueFiller(cleaned: string): boolean {
  if (!cleaned) return true;
  const normalized = cleaned.replace(/\s+/gu, " ").trim().toLowerCase();
  if (!normalized) return true;
  return AMBIENT_AUDIO_CUE_FILLERS.has(normalized);
}

/**
 * Rejects short non-CJK/non-Latin background-music ASR hallucinations
 * (e.g. stray Devanagari/Thai/symbol fragments <= 18 code points).
 */
export function isBackgroundMusicHallucinationPartial(
  cleaned: string,
): boolean {
  const codePoints = Array.from(cleaned);
  return (
    codePoints.length > 0 &&
    codePoints.length <= 18 &&
    !CJK_OR_LATIN_ALNUM_RE.test(cleaned)
  );
}

/**
 * Returns `true` when a cleaned partial is a bare filler word, a short
 * non-CJK/non-Latin hallucination, or an incomplete polite lead-in without
 * an actionable target yet.
 */
export function isIncompletePartialLeadIn(cleaned: string): boolean {
  if (!cleaned) return true;
  if (isBackgroundMusicHallucinationPartial(cleaned)) return true;
  const normalized = cleaned.replace(/\s+/gu, " ").trim().toLowerCase();
  if (STANDALONE_VOICE_FILLERS.has(normalized)) return true;
  const compactZh = normalized.replace(/\s+/gu, "");
  return (
    INCOMPLETE_PARTIAL_LEADIN_PREFIXES.has(normalized) ||
    INCOMPLETE_PARTIAL_LEADIN_PREFIXES.has(compactZh)
  );
}

/**
 * Strips leading/standalone voice filler syllables ("um", "uh", and Mandarin fillers)
 * and surrounding punctuation from a partial transcript.
 */
export function stripVoiceFillers(raw: string): string {
  // Never strip valid URL punctuation from a partial before comparison.
  const trimEdges = (text: string) =>
    /https?:\/\//iu.test(text)
      ? text.trim()
      : text.replace(EDGE_NOISE_RE, "").trim();
  let current = trimEdges(raw);
  for (let i = 0; i < 8; i += 1) {
    const next = trimEdges(current.replace(VOICE_FILLER_TOKEN_RE, ""));
    if (next === current) break;
    current = next;
  }
  return current;
}

export function normalizeSpeculativePartialText(cleaned: string): string {
  return cleaned.replace(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * Computes net character change between two normalized partial transcripts
 * (spec §18.1): length growth when `curr` extends `prev`, else Unicode
 * code-point Levenshtein edit distance.
 */
export function computePartialNetCharChange(
  prev: string,
  curr: string,
): number {
  if (prev === curr) return 0;
  const a = Array.from(prev);
  const b = Array.from(curr);
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let isPrefix = a.length <= b.length;
  if (isPrefix) {
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) {
        isPrefix = false;
        break;
      }
    }
    if (isPrefix) {
      return b.length - a.length;
    }
  }

  // Bounded Levenshtein distance (partials are short; cap to 512 code points).
  if (a.length > 512 || b.length > 512) {
    const lenDiff = Math.abs(b.length - a.length);
    let prefixMatch = 0;
    const minLen = Math.min(a.length, b.length);
    while (prefixMatch < minLen && a[prefixMatch] === b[prefixMatch]) {
      prefixMatch += 1;
    }
    return Math.max(lenDiff, a.length - prefixMatch + (b.length - prefixMatch));
  }

  const m = a.length;
  const n = b.length;
  let prevRow = new Int32Array(n + 1);
  let currRow = new Int32Array(n + 1);
  for (let j = 0; j <= n; j += 1) {
    prevRow[j] = j;
  }
  for (let i = 1; i <= m; i += 1) {
    currRow[0] = i;
    const ai = a[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const cost = ai === b[j - 1] ? 0 : 1;
      const del = (prevRow[j] ?? 0) + 1;
      const ins = (currRow[j - 1] ?? 0) + 1;
      const sub = (prevRow[j - 1] ?? 0) + cost;
      currRow[j] = Math.min(del, ins, sub);
    }
    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }
  return prevRow[n] ?? 0;
}

/**
 * Matches zero-model instant prep actions (`open_app`, `open_url`, `clear`)
 * using the OS-aware safe catalog from `voice/speculative-preact.ts`.
 */
export function matchInstantLiveCommand(
  text: string,
  platform: SpeculativePlatform = process.platform === "win32"
    ? "windows"
    : "macos",
): { readonly key: string; readonly command: LiveCommand } | undefined {
  const intent = requestedOpens(text, platform);
  if (intent.ambiguous || intent.surfaceOnly || intent.targets.length > 1)
    return undefined;
  const match = matchSpeculativeTier0(text, platform);
  if (match) {
    switch (match.kind) {
      case "overlay_clear":
        return {
          key: match.key,
          command: {
            verb: "clear",
            kind: "overlay",
            args: {},
            raw: "clear",
          },
        };
      case "open_app": {
        const app = match.action.target ?? match.action.args?.[0];
        if (!app || isProtectedInstantAppTarget(app)) return undefined;
        if (
          intent.targets[0] &&
          openCommandKey(
            { verb: "open_app", kind: "gui", args: { app }, raw: text },
            platform,
          ) !== openCommandKey(intent.targets[0], platform)
        )
          return undefined;
        return {
          key: match.key,
          command: {
            verb: "open_app",
            kind: "gui",
            args: { app },
            raw: `open_app ${quoteLiveArg(app)}`,
          },
        };
      }
      case "open_url": {
        const url = match.action.target ?? match.action.args?.[0];
        if (!url) return undefined;
        if (
          intent.targets[0] &&
          openCommandKey(
            { verb: "open_url", kind: "gui", args: { url }, raw: text },
            platform,
          ) !== openCommandKey(intent.targets[0], platform)
        )
          return undefined;
        return {
          key: match.key,
          command: {
            verb: "open_url",
            kind: "gui",
            args: { url },
            raw: `open_url ${quoteLiveArg(url)}`,
          },
        };
      }
    }
  }

  // Fallback to mid-sentence target-aware instant prep matcher (`grammar.ts`),
  // preserving the destructive-utterance and protected-app guards from Tier-0.
  if (isDestructiveOrIrreversibleUtterance(text)) {
    return undefined;
  }
  const prep = matchInstantPartialPrep(text, platform);
  if (!prep) return undefined;
  if (
    intent.targets[0] &&
    openCommandKey(prep, platform) !==
      openCommandKey(intent.targets[0], platform)
  )
    return undefined;
  if (prep.verb === "clear") {
    return { key: "clear:overlay", command: prep };
  }
  if (prep.verb === "open_app" && typeof prep.args.app === "string") {
    const rawApp = prep.args.app.trim();
    if (!rawApp || isProtectedInstantAppTarget(rawApp)) {
      return undefined;
    }
    const normalizedApp = rawApp.toLowerCase();
    return {
      key: `open_app:${platform}:${normalizedApp}`,
      command: prep,
    };
  }
  if (prep.verb === "open_url" && typeof prep.args.url === "string") {
    return {
      key: `open_url:${openUrlKey(prep.args.url)}`,
      command: prep,
    };
  }
  return undefined;
}

export class LiveTriggerRouter {
  #loop: LiveTriggerTarget | undefined;
  readonly #platform: SpeculativePlatform;
  readonly #params: LiveParams;
  readonly #metrics?: LiveMetricsSink;
  readonly #logger?: LiveLogger;
  readonly #clock: LiveClock;
  readonly #gate?: import("./types.js").ExecutionGate;
  readonly #instantExecutor?: (
    command: LiveCommand,
    partialText: string,
  ) => Promise<void> | void;
  readonly #onArchiveOnlyFrame?: (frame: LiveFrame, ratio: number) => void;
  readonly #queryUserSpeaking?: () => boolean;
  readonly #queryAsrInFlight?: () => boolean;
  readonly #queryEscPaused?: () => boolean;

  #userSpeaking = false;
  #asrInFlight = false;
  #escPaused = false;

  #lastLivePushAt = -Infinity;
  #lastWatchAt = -Infinity;
  #lastArchiveOnlyAt = -Infinity;
  #watchInFlight = false;
  #consecutiveWatchNoops = 0;
  #inputGeneration = 0;

  #utteranceId = 0;
  #stopGeneration = 0;
  #speculativeCount = 0;
  #speculativeInFlight = false;
  #queuedPartial: string | undefined;
  #lastSpeculativePartialNormalized: string | undefined;
  #lastLiveNoteSpeech: string | undefined;
  readonly #instantExecutedKeys = new Set<string>();
  #inFlightInstantPromise: Promise<void> | undefined;

  constructor(options: LiveTriggerRouterOptions = {}) {
    this.#loop = options.loop ?? options.target;
    this.#platform =
      options.platform ?? (process.platform === "win32" ? "windows" : "macos");
    this.#params = resolveLiveParams(options.params);
    this.#metrics = options.metrics;
    this.#logger = options.logger;
    this.#clock = options.clock ?? Date.now;
    this.#gate = options.executionGate;
    this.#instantExecutor = options.instantExecutor;
    this.#onArchiveOnlyFrame = options.onArchiveOnlyFrame;
    this.#queryUserSpeaking = options.isUserSpeaking;
    this.#queryAsrInFlight = options.isAsrInFlight;
    this.#queryEscPaused = options.isEscPaused;
  }

  bindTarget(loop: LiveTriggerTarget): void {
    this.#loop = loop;
  }

  setUserSpeaking(speaking: boolean): void {
    this.#userSpeaking = Boolean(speaking);
  }

  setAsrInFlight(inFlight: boolean): void {
    this.#asrInFlight = Boolean(inFlight);
  }

  setEscPaused(paused: boolean): void {
    this.#escPaused = Boolean(paused);
  }

  get isEscPaused(): boolean {
    return this.#escPaused || this.#queryEscPaused?.() === true;
  }

  get consecutiveWatchNoops(): number {
    return this.#consecutiveWatchNoops;
  }

  get speculativeRunsInUtterance(): number {
    return this.#speculativeCount;
  }

  get queuedPartial(): string | undefined {
    return this.#queuedPartial;
  }

  resetWatchBackoff(): void {
    this.#consecutiveWatchNoops = 0;
    this.#inputGeneration += 1;
  }

  onUtteranceStart(): void {
    this.#utteranceId += 1;
    this.#speculativeCount = 0;
    this.#queuedPartial = undefined;
    this.#lastSpeculativePartialNormalized = undefined;
    this.#lastLiveNoteSpeech = undefined;
    this.#instantExecutedKeys.clear();
    this.resetWatchBackoff();
  }

  /**
   * Cancels any queued speculative partial and resets in-utterance state on
   * explicit session stop or Esc killswitch so stale partials never re-fire.
   */
  onStop(): void {
    this.#stopGeneration += 1;
    this.#inFlightInstantPromise = undefined;
    this.#userSpeaking = false;
    this.#asrInFlight = false;
    this.onUtteranceStart();
  }

  onIngestedFrame(ingest: {
    readonly frame: LiveFrame;
    readonly deduplicated: boolean;
    readonly diffRatio: number;
    readonly prevFrame?: LiveFrame;
  }): LiveFrameRouteOutcome {
    if (this.#gate?.executionBlockedReason) return { action: "ignored" };
    if (ingest.deduplicated) {
      return { action: "skipped_threshold" };
    }
    if (!ingest.prevFrame) {
      return { action: "ignored" };
    }
    const displaySwitched =
      ingest.prevFrame.frameGen !== ingest.frame.frameGen ||
      (ingest.prevFrame.activeDisplayId !== undefined &&
        ingest.frame.activeDisplayId !== undefined &&
        ingest.prevFrame.activeDisplayId !== ingest.frame.activeDisplayId);
    if (displaySwitched && this.#loop?.state === "idle") {
      return { action: "skipped_threshold" };
    }
    return this.onFrame(ingest.frame, ingest.diffRatio);
  }

  onFrame(frame: LiveFrame, ratio: number): LiveFrameRouteOutcome {
    const loop = this.#loop;
    if (!loop) return { action: "ignored" };

    const now = this.#clock();
    const state = loop.state;

    // §11.1 Active task: stream live frame trajectory into the active turn.
    if (state === "running" || state === "speculative") {
      if (
        ratio >= this.#params.activeStreamMinChangeRatio &&
        now - this.#lastLivePushAt >= this.#params.activeStreamMinIntervalMs
      ) {
        this.#lastLivePushAt = now;
        this.#metrics?.increment("liveFramePushes");
        loop.pushLive({ frame, ratio });
        return { action: "pushed_live" };
      }
      return { action: "skipped_threshold" };
    }

    // §11.1 Idle: proactive silent screen watch with adaptive backoff (§3).
    if (state === "idle") {
      if (frame.secureInput) {
        return { action: "skipped_secure_input" };
      }
      if (this.#userSpeaking || this.#queryUserSpeaking?.() === true) {
        return { action: "skipped_speaking" };
      }
      if (this.#asrInFlight || this.#queryAsrInFlight?.() === true) {
        return { action: "skipped_asr" };
      }
      if (this.#escPaused || this.#queryEscPaused?.() === true) {
        return { action: "skipped_esc_paused" };
      }
      if (this.#watchInFlight) {
        return { action: "skipped_busy" };
      }
      if (
        loop.lastActionFinishedAt > 0 &&
        now - loop.lastActionFinishedAt < this.#params.watchPostActionCooldownMs
      ) {
        return { action: "skipped_cooldown" };
      }

      // After 6 consecutive watch noops: zero model call, archive-only at >= 0.18 max every 5s.
      if (
        this.#consecutiveWatchNoops >= this.#params.idleWatchArchiveOnlyNoops
      ) {
        if (
          ratio >= this.#params.idleWatchArchiveOnlyRatio &&
          now - this.#lastArchiveOnlyAt >=
            this.#params.idleWatchArchiveOnlyIntervalMs
        ) {
          this.#lastArchiveOnlyAt = now;
          this.#onArchiveOnlyFrame?.(frame, ratio);
          return { action: "archive_only" };
        }
        return { action: "skipped_backoff" };
      }

      const inBackoff =
        this.#consecutiveWatchNoops >= this.#params.idleWatchBackoffNoops;
      const minRatio = inBackoff
        ? this.#params.idleWatchBackoffRatio
        : this.#params.watchMinChangeRatio;
      const minInterval = inBackoff
        ? this.#params.idleWatchBackoffIntervalMs
        : this.#params.watchMinIntervalMs;

      if (ratio < minRatio || now - this.#lastWatchAt < minInterval) {
        return { action: inBackoff ? "skipped_backoff" : "skipped_threshold" };
      }

      this.#lastWatchAt = now;
      this.#watchInFlight = true;
      const generationAtSubmit = this.#inputGeneration;
      this.#metrics?.increment("proactiveWatchChecks");

      const watchPromise = loop
        .submitScreenWatch(frame, ratio)
        .then((completed) => {
          if (this.#inputGeneration === generationAtSubmit) {
            if (completed.status === "noop") {
              this.#consecutiveWatchNoops += 1;
            } else if (completed.status === "completed") {
              this.#consecutiveWatchNoops = 0;
            }
          }
          this.#logger?.info("skydive.live.watch", {
            ratio,
            result: completed.status,
            consecutiveNoops: this.#consecutiveWatchNoops,
          });
          return completed;
        })
        .finally(() => {
          this.#watchInFlight = false;
        });

      // Prevent unhandled rejection when callers fire `onFrame` synchronously.
      void watchPromise.catch(() => undefined);

      return { action: "submitted_watch", watchPromise };
    }

    return { action: "ignored" };
  }

  async onPartialTranscript(text: string): Promise<LivePartialRouteOutcome> {
    if (this.#gate?.executionBlockedReason) return { action: "cancelled" };
    if (text.trim().length > 0) {
      this.resetWatchBackoff();
    }

    const cleaned = stripVoiceFillers(text);
    const cleanedLen = Array.from(cleaned).length;
    if (
      cleanedLen < this.#params.speculativeMinChars ||
      isBackgroundMusicHallucinationPartial(cleaned) ||
      STANDALONE_VOICE_FILLERS.has(cleaned.toLowerCase())
    ) {
      return { action: "ignored_filler_or_short" };
    }

    const loop = this.#loop;
    if (!loop) {
      // Instant executor can still run in unit tests even without a loop bound.
      if (this.#instantExecutor) {
        const instant = matchInstantLiveCommand(cleaned, this.#platform);
        if (instant) {
          if (this.#instantExecutedKeys.has(instant.key)) {
            return {
              action: "deduplicated_instant",
              command: instant.command,
            };
          }
          this.#instantExecutedKeys.add(instant.key);
          if (!(await this.#runInstantTracked(instant.command, cleaned)))
            return { action: "cancelled" };
          return { action: "executed_instant", command: instant.command };
        }
      }
      return { action: "no_target" };
    }

    // §11.2 While a real task or proactive watch is running, partials push live speech notes.
    if (loop.state === "running" || loop.state === "watching") {
      if (this.#lastLiveNoteSpeech !== cleaned) {
        this.#lastLiveNoteSpeech = cleaned;
        loop.pushLive({ speech: cleaned });
      }
      return { action: "pushed_live_note" };
    }

    if (this.#speculativeCount >= this.#params.speculativeMaxPerUtterance) {
      return { action: "cap_reached" };
    }

    // §11.2 Zero-model instant prep matcher (open_app / open_url / clear).
    if (this.#instantExecutor) {
      const instant = matchInstantLiveCommand(cleaned, this.#platform);
      if (instant) {
        if (this.#instantExecutedKeys.has(instant.key)) {
          return {
            action: "deduplicated_instant",
            command: instant.command,
          };
        }
        this.#instantExecutedKeys.add(instant.key);
        this.#logger?.info("skydive.live.speculative", {
          chars: cleaned.length,
          result: "instant",
          verb: instant.command.verb,
        });
        if (!(await this.#runInstantTracked(instant.command, cleaned)))
          return { action: "cancelled" };
        return { action: "executed_instant", command: instant.command };
      }
    }

    // Block bare polite lead-ins ("你好帮我", "请帮我") and require >= 5 chars
    // on the first non-instant LLM speculative probe in an utterance.
    const firstAttemptMinChars = Math.max(
      this.#params.speculativeMinChars,
      this.#speculativeCount === 0 ? 5 : this.#params.speculativeMinChars,
    );
    if (
      isIncompletePartialLeadIn(cleaned) ||
      cleanedLen < firstAttemptMinChars
    ) {
      return { action: "ignored_filler_or_short" };
    }

    // §18.1 Subsequent non-instant speculative runs within the same utterance
    // require >= 4 characters of net change relative to the last triggered partial.
    const normalized = normalizeSpeculativePartialText(cleaned);
    if (
      this.#lastSpeculativePartialNormalized !== undefined &&
      computePartialNetCharChange(
        this.#lastSpeculativePartialNormalized,
        normalized,
      ) < this.#params.speculativeMinDeltaChars
    ) {
      return { action: "throttled_delta" };
    }

    // §11.2 Coalesce while a speculative step is already in flight.
    if (this.#speculativeInFlight || loop.state === "speculative") {
      this.#queuedPartial = cleaned;
      this.#logger?.info("skydive.live.speculative", {
        chars: cleaned.length,
        result: "queued",
      });
      return { action: "queued_speculative" };
    }

    const utteranceId = this.#utteranceId;
    const taskPromise = this.#launchSpeculative(loop, cleaned, utteranceId);
    return { action: "started_speculative", taskPromise };
  }

  async #runInstantTracked(
    command: LiveCommand,
    cleanedPartial: string,
  ): Promise<boolean> {
    if (!this.#instantExecutor) return false;
    const generation = this.#stopGeneration;
    const prev = this.#inFlightInstantPromise;
    const run = (async () => {
      if (prev) {
        await prev.catch(() => undefined);
      }
      if (generation === this.#stopGeneration)
        await this.#instantExecutor!(command, cleanedPartial);
    })();
    this.#inFlightInstantPromise = run;
    try {
      await run;
      return generation === this.#stopGeneration;
    } finally {
      if (this.#inFlightInstantPromise === run) {
        this.#inFlightInstantPromise = undefined;
      }
    }
  }

  async onFinalTranscript(
    text: string,
    maxTurns?: number,
    current?: () => boolean,
  ): Promise<LiveTaskCompletedEvent | undefined> {
    this.#userSpeaking = false;
    this.#asrInFlight = false;
    return this.#submitAfterInstant(text, "voice", maxTurns, current);
  }

  async onTypedText(
    text: string,
    maxTurns?: number,
    current?: () => boolean,
  ): Promise<LiveTaskCompletedEvent | undefined> {
    return this.#submitAfterInstant(text, "text", maxTurns, current);
  }

  async #submitAfterInstant(
    text: string,
    source: LiveTaskSource,
    maxTurns?: number,
    current?: () => boolean,
  ): Promise<LiveTaskCompletedEvent | undefined> {
    const generation = this.#stopGeneration;
    this.#lastSpeculativePartialNormalized = undefined;
    while (
      this.#inFlightInstantPromise &&
      generation === this.#stopGeneration
    ) {
      await this.#inFlightInstantPromise.catch(() => undefined);
    }
    // Undefined asks the host to submit a new task. Cancellation is terminal.
    if (generation !== this.#stopGeneration) {
      return {
        type: "task.completed",
        taskId: randomUUID(),
        kind: "task",
        status: "cancelled",
        reason: "user_stop",
        steps: 0,
        totalMs: 0,
        cacheHitRatio: 0,
      };
    }
    if (current?.() === false) {
      return {
        type: "task.completed",
        taskId: randomUUID(),
        kind: "task",
        status: "superseded",
        reason: "superseded_by_newer_task",
        steps: 0,
        totalMs: 0,
        cacheHitRatio: 0,
      };
    }
    this.onUtteranceStart();
    const trimmed = text.trim();
    if (!trimmed || !this.#loop) return undefined;
    return maxTurns === undefined
      ? this.#loop.submitTask(trimmed, source)
      : this.#loop.submitTask(trimmed, source, maxTurns);
  }

  #launchSpeculative(
    loop: LiveTriggerTarget,
    partialText: string,
    utteranceId: number,
  ): Promise<LiveTaskCompletedEvent> {
    this.#lastSpeculativePartialNormalized =
      normalizeSpeculativePartialText(partialText);
    this.#speculativeCount += 1;
    this.#speculativeInFlight = true;
    this.#metrics?.increment("speculativePrefetches");

    const promise = loop
      .submitPartial(partialText)
      .then((completed) => {
        this.#logger?.info("skydive.live.speculative", {
          chars: partialText.length,
          result: completed.status,
        });
        return completed;
      })
      .finally(() => {
        this.#speculativeInFlight = false;
        this.#drainQueuedPartial(loop, utteranceId);
      });

    void promise.catch(() => undefined);
    return promise;
  }

  #drainQueuedPartial(loop: LiveTriggerTarget, utteranceId: number): void {
    if (utteranceId !== this.#utteranceId) return;
    const next = this.#queuedPartial;
    if (!next) return;
    this.#queuedPartial = undefined;
    if (
      loop.state === "running" ||
      this.#speculativeCount >= this.#params.speculativeMaxPerUtterance
    ) {
      return;
    }
    const normalizedNext = normalizeSpeculativePartialText(next);
    if (
      this.#lastSpeculativePartialNormalized !== undefined &&
      computePartialNetCharChange(
        this.#lastSpeculativePartialNormalized,
        normalizedNext,
      ) < this.#params.speculativeMinDeltaChars
    ) {
      return;
    }
    void this.#launchSpeculative(loop, next, utteranceId);
  }
}
