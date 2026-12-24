/**
 * Trigger router connecting continuous companion frames and streaming ASR
 * transcripts to the live loop (spec §11).
 */
import {
  isDestructiveOrIrreversibleUtterance,
  matchSpeculativeTier0,
  type SpeculativePlatform,
} from "../voice/speculative-preact.js";
import type { VoicePartialData } from "../protocol/types.js";
import {
  ClauseTracker,
  finalVoiceClause,
  reviseWeekday,
} from "../voice/clause-tracker.js";
import {
  VoiceLaunchGuard,
  type VoiceConfirmation,
  blockedVoicePartial,
  routeVoiceLaunch,
  type VoiceLaunchRoute,
} from "../voice/launch-guard.js";
import { matchInstantPartialPrep, quoteLiveArg } from "./grammar.js";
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
    confirmed?: LiveCommand,
  ): Promise<LiveTaskCompletedEvent>;
  interruptForVoice?(): Promise<void>;
  supersededVoice?(): LiveTaskCompletedEvent;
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
  readonly loop?: LiveTriggerTarget;
  readonly target?: LiveTriggerTarget;
  readonly confirmLaunch?: VoiceConfirmation;
  readonly canDispatchVoice?: () => boolean;
  readonly platform?: SpeculativePlatform;
  readonly params?: Partial<LiveParams>;
  readonly metrics?: LiveMetricsSink;
  readonly logger?: LiveLogger;
  readonly clock?: LiveClock;
  /** Zero-model instant executor for unambiguous `open_app` / `open_url` / `clear` partials. */
  readonly instantExecutor?: (
    command: LiveCommand,
    partialText: string,
    signal: AbortSignal,
  ) => Promise<boolean | void> | void;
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
  | "ignored_filler_or_short"
  | "throttled_delta"
  | "pushed_live_note"
  | "cap_reached"
  | "executed_instant"
  | "deduplicated_instant"
  | "queued_speculative"
  | "started_speculative"
  | "awaiting_confirmation"
  | "blocked_partial"
  | "stale_partial"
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
  let current = raw.replace(EDGE_NOISE_RE, "").trim();
  for (let i = 0; i < 8; i += 1) {
    const next = current
      .replace(VOICE_FILLER_TOKEN_RE, "")
      .replace(EDGE_NOISE_RE, "")
      .trim();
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
        if (!app) return undefined;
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

  // Fallback to mid-sentence target-aware instant prep matcher (`grammar.ts`).
  const prep = matchInstantPartialPrep(text, platform);
  if (!prep) return undefined;
  if (prep.verb === "clear") {
    return { key: "clear:overlay", command: prep };
  }
  if (prep.verb === "open_app" && typeof prep.args.app === "string") {
    return {
      key: `open_app:${platform}:${prep.args.app.toLowerCase()}`,
      command: prep,
    };
  }
  if (prep.verb === "open_url" && typeof prep.args.url === "string") {
    return {
      key: `open_url:${prep.args.url.toLowerCase()}`,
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
  readonly #instantExecutor?: (
    command: LiveCommand,
    partialText: string,
    signal: AbortSignal,
  ) => Promise<boolean | void> | void;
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

  readonly #launchGuard: VoiceLaunchGuard;
  readonly #canDispatch: () => boolean;
  #clauses = new ClauseTracker();
  #revision = 0;
  #lastText = "";
  #lastApp?: string;
  #receipt?: { app: string; command: LiveCommand };
  #instantAbort?: AbortController;
  #cutover?: Promise<void>;
  #interrupted = false;
  #utteranceId = 0;
  #speculativeCount = 0;
  #speculativeInFlight = false;
  #queuedPartial: string | undefined;
  #lastSpeculativePartialNormalized: string | undefined;
  #lastLiveNoteSpeech: string | undefined;
  readonly #instantExecutedKeys = new Set<string>();
  #inFlightInstantPromise: Promise<void> | undefined;

  constructor(options: LiveTriggerRouterOptions = {}) {
    this.#launchGuard = new VoiceLaunchGuard(options.confirmLaunch);
    this.#canDispatch = options.canDispatchVoice ?? (() => true);
    this.#loop = options.loop ?? options.target;
    this.#platform =
      options.platform ?? (process.platform === "win32" ? "windows" : "macos");
    this.#params = resolveLiveParams(options.params);
    this.#metrics = options.metrics;
    this.#logger = options.logger;
    this.#clock = options.clock ?? Date.now;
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
    if (paused) this.#launchGuard.cancel();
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
    this.#launchGuard.cancel();
    this.#instantAbort?.abort();
    this.#instantAbort = undefined;
    this.#clauses = new ClauseTracker();
    this.#revision = 0;
    this.#lastText = "";
    this.#lastApp = undefined;
    this.#receipt = undefined;
    this.#interrupted = false;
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
    this.#userSpeaking = false;
    this.#asrInFlight = false;
    this.onUtteranceStart();
  }

  onIngestedFrame(ingest: {
    readonly frame: LiveFrame;
    readonly deduplicated: boolean;
    readonly diffRatio: number;
  }): LiveFrameRouteOutcome {
    if (ingest.deduplicated) {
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

  async onPartialTranscript(
    text: string,
    snapshot?: VoicePartialData,
  ): Promise<LivePartialRouteOutcome> {
    const cleaned = stripVoiceFillers(text);
    const cleanedLen = Array.from(cleaned).length;
    this.resetWatchBackoff();
    const loop = this.#loop;
    const generation = this.#utteranceId;
    const update = this.#clauses.accept({
      utterance_id: generation + 1,
      revision: snapshot?.revision ?? ++this.#revision,
      audio_end_ms: snapshot?.audio_end_ms ?? this.#clock(),
      text: cleaned,
    });
    if (!update) return { action: "stale_partial" };
    if (!cleaned || isBackgroundMusicHallucinationPartial(cleaned)) {
      this.#launchGuard.cancel();
      return { action: "ignored_filler_or_short" };
    }
    const previous = this.#lastText;
    this.#lastText = cleaned;
    const clause = update.clause.prep
      ? update.clause
      : finalVoiceClause(cleaned, previous);
    const cue =
      clause.control !== "listen" ||
      (clause.corrected &&
        /^(?:等等|等一下|先停|不对|改成|换成|改为|hold on|wait|actually|i meant)|不对|说错了|改成|换成|改为|[，, ](?:actually|instead|i meant)\b/iu.test(
          cleaned,
        ));
    // Seal the old task immediately, even for a two-character cue with no new
    // target yet. Clear queued speculation before its finally handler runs.
    if (cue) {
      this.#queuedPartial = undefined;
      if (!this.#interrupted) {
        this.#interrupted =
          loop?.state === "running" || loop?.state === "stopping";
        if (loop?.interruptForVoice && loop.state !== "idle") {
          this.#cutover = loop.interruptForVoice();
        }
      }
    }
    const route = routeVoiceLaunch(text.trim(), clause);
    if (
      clause.control !== "listen" ||
      blockedVoicePartial.test(text) ||
      isDestructiveOrIrreversibleUtterance(text) ||
      /算了|先停|停一下|暂停|\b(?:stop|cancel)\b/iu.test(cleaned)
    ) {
      this.#launchGuard.cancel();
      this.#queuedPartial = undefined;
      this.#instantAbort?.abort();
      return { action: "blocked_partial" };
    }
    if (
      cleanedLen < this.#params.speculativeMinChars ||
      STANDALONE_VOICE_FILLERS.has(cleaned.toLowerCase())
    ) {
      this.#launchGuard.cancel();
      return { action: "ignored_filler_or_short" };
    }
    if (loop?.state === "running" && (!cue || !loop.interruptForVoice)) {
      this.#launchGuard.cancel();
      if (this.#lastLiveNoteSpeech !== cleaned) {
        this.#lastLiveNoteSpeech = cleaned;
        loop.pushLive({ speech: cleaned });
      }
      return { action: "pushed_live_note" };
    }
    if (this.#instantExecutor && route) {
      this.#queuedPartial = undefined;
      if (!this.#canDispatch()) {
        this.#launchGuard.cancel();
        return { action: "blocked_partial" };
      }
      const instant = matchInstantLiveCommand(
        "open " + route.app,
        this.#platform,
      );
      if (!instant || instant.command.verb !== "open_app") {
        this.#launchGuard.cancel();
        return { action: "blocked_partial" };
      }
      if (this.#lastApp === route.app) {
        this.#launchGuard.cancel();
        return { action: "deduplicated_instant", command: instant.command };
      }
      if (this.#lastApp && !cue) {
        this.#launchGuard.cancel();
        return { action: "blocked_partial" };
      }
      const commit = () =>
        this.#commitLaunch(route, instant.command, cleaned, generation);
      // A confirmed audio revision or an explicit takeover can run now.
      // Otherwise arm a cancellable timer even if ASR never sends a second partial.
      if (
        route.kind === "confirm" ||
        (!update.stable && !(cue && this.#interrupted))
      ) {
        this.#launchGuard.observe(
          cleaned,
          route,
          () => {
            if (
              this.#escPaused ||
              this.#queryEscPaused?.() ||
              this.#loop?.state === "running" ||
              this.#loop?.state === "stopping"
            )
              return;
            void commit();
          },
          !cue && !!clause.rest,
        );
        return { action: "awaiting_confirmation" };
      }
      this.#launchGuard.cancel();
      return commit();
    }
    this.#launchGuard.cancel();
    if (
      loop &&
      this.#speculativeCount >= this.#params.speculativeMaxPerUtterance
    ) {
      return { action: "cap_reached" };
    }
    // Other platform apps/sites retain the exact catalog path. Never search
    // arbitrary sentences for app names (quoted examples and multiple apps).
    if (
      clause.prep?.kind === "app" ||
      (clause.corrected && !cue && this.#lastApp)
    ) {
      return { action: "blocked_partial" };
    }
    const exact = matchSpeculativeTier0(cleaned, this.#platform);
    const embeddedTarget =
      /^(?:请|帮我|你需要)?在(.{1,32}?)打开(?:这个|当前|我的)?(?:文件|项目|文档|页面)$/iu.exec(
        cleaned,
      )?.[1] ??
      /^(?:请|帮我|麻烦)?打开(.{1,32}?)(?:看个视频|查资料|搜索一下)$/iu.exec(
        cleaned,
      )?.[1];
    const catalogText = embeddedTarget ? "open " + embeddedTarget : cleaned;
    const instant =
      this.#instantExecutor &&
      (exact || matchSpeculativeTier0(catalogText, this.#platform))
        ? matchInstantLiveCommand(catalogText, this.#platform)
        : undefined;
    if (instant) {
      if (this.#instantExecutedKeys.has(instant.key))
        return { action: "deduplicated_instant", command: instant.command };
      this.#instantExecutedKeys.add(instant.key);
      await this.#runInstantTracked(instant.command, cleaned);
      return { action: "executed_instant", command: instant.command };
    }
    if (!loop) return { action: "no_target" };
    if (
      cue ||
      /打开|启动|切换?到|调出来|\b(?:launch|open|switch to)\b/iu.test(cleaned)
    ) {
      this.#queuedPartial = undefined;
      return { action: "blocked_partial" };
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

  async #commitLaunch(
    route: VoiceLaunchRoute,
    command: LiveCommand,
    text: string,
    generation: number,
  ): Promise<LivePartialRouteOutcome> {
    if (
      generation !== this.#utteranceId ||
      this.#lastApp === route.app ||
      !this.#canDispatch()
    )
      return { action: "stale_partial" };
    this.#lastApp = route.app;
    this.#receipt = undefined;
    const ok = await this.#runInstantTracked(command, text, () => {
      if (generation === this.#utteranceId && this.#lastApp === route.app)
        this.#receipt = { app: route.app, command };
    });
    if (ok && generation === this.#utteranceId && this.#lastApp === route.app) {
      return { action: "executed_instant", command };
    }
    return { action: "blocked_partial" };
  }

  async #runInstantTracked(
    command: LiveCommand,
    cleanedPartial: string,
    onConfirmed?: () => void,
  ): Promise<boolean> {
    const executor = this.#instantExecutor;
    if (!executor) return false;
    const prev = this.#inFlightInstantPromise;
    const cutover = this.#cutover;
    this.#instantAbort?.abort();
    const abort = (this.#instantAbort = new AbortController());
    let ok = false;
    const run = (async () => {
      if (prev) await prev;
      if (cutover) await cutover;
      if (abort.signal.aborted || !this.#canDispatch()) return;
      ok =
        (await executor(command, cleanedPartial, abort.signal)) !== false &&
        !abort.signal.aborted;
      // Publish the receipt before resolving the same promise awaited by the
      // final transcript, even when the executor is still busy at endpoint.
      if (ok) onConfirmed?.();
    })().catch(() => {
      this.#logger?.warn?.("skydive.live.instant_failed", {});
    });
    this.#inFlightInstantPromise = run;
    try {
      await run;
      return ok;
    } finally {
      if (this.#inFlightInstantPromise === run)
        this.#inFlightInstantPromise = undefined;
    }
  }

  async onFinalTranscript(
    text: string,
  ): Promise<LiveTaskCompletedEvent | undefined> {
    this.#userSpeaking = false;
    this.#asrInFlight = false;
    this.#launchGuard.cancel();
    this.#queuedPartial = undefined;
    const generation = this.#utteranceId;
    if (this.#inFlightInstantPromise) await this.#inFlightInstantPromise;
    const trimmed = text.trim();
    if (!trimmed || !this.#loop) {
      this.onUtteranceStart();
      return undefined;
    }
    if (generation !== this.#utteranceId) return this.#loop.supersededVoice?.();
    const final = reviseWeekday(trimmed, this.#lastText);
    const clause = finalVoiceClause(
      final,
      this.#lastText,
      this.#receipt
        ? JSON.stringify({ kind: "app", app: this.#receipt.app })
        : undefined,
    );
    const route = routeVoiceLaunch(final, clause);
    // A final may be the first complete target (or the first explicit edit).
    // Only use locally grounded standalone launches, never indirect guesses.
    if (
      this.#lastText &&
      this.#instantExecutor &&
      route?.kind === "rule" &&
      !clause.rest &&
      !isDestructiveOrIrreversibleUtterance(trimmed) &&
      this.#lastApp !== route.app &&
      this.#canDispatch()
    ) {
      const instant = matchInstantLiveCommand(
        "open " + route.app,
        this.#platform,
      );
      if (instant?.command.verb === "open_app") {
        if (this.#loop.interruptForVoice && this.#loop.state !== "idle") {
          this.#cutover = this.#loop.interruptForVoice();
        }
        await this.#commitLaunch(route, instant.command, final, generation);
        if (generation !== this.#utteranceId)
          return this.#loop.supersededVoice?.();
      }
    }
    const receipt = this.#receipt;
    this.onUtteranceStart();
    if (
      receipt &&
      route?.app === receipt.app &&
      !blockedVoicePartial.test(trimmed)
    ) {
      if (clause.rest) return this.#loop.submitTask(clause.rest, "voice");
      return this.#loop.submitTask(final, "voice", receipt.command);
    }
    return this.#loop.submitTask(final, "voice");
  }

  async onTypedText(text: string): Promise<LiveTaskCompletedEvent | undefined> {
    this.#launchGuard.cancel();
    this.#lastSpeculativePartialNormalized = undefined;
    if (this.#inFlightInstantPromise) {
      await this.#inFlightInstantPromise.catch(() => undefined);
    }
    this.onUtteranceStart();
    const trimmed = text.trim();
    if (!trimmed || !this.#loop) return undefined;
    return this.#loop.submitTask(trimmed, "text");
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
