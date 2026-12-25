/**
 * Trigger router connecting continuous companion frames and streaming ASR
 * transcripts to the live loop (spec §11).
 */
import {
  isDestructiveOrIrreversibleUtterance,
  isProtectedInstantAppTarget,
  matchSpeculativeTier0,
  type SpeculativePlatform,
} from "../voice/speculative-preact.js";
import {
  blockVoicePartial,
  isLaunchFragment,
  isVoiceInterruption,
  readVoiceLaunch,
  VoiceLaunchGuard,
  type VoiceLaunch,
} from "../voice/launch-guard.js";
import { isSpokenStop } from "../voice/voice-intent-router.js";
import type { JevScorer } from "./decision-cascade.js";
import { controlRequest } from "./control.js";
import { classify } from "./control-intent.js";
import { validDistribution } from "./decision-cascade.js";
import {
  spokenRequest,
  unfinishedDirective,
  unfinishedPrefix,
} from "./spoken-request.js";
import { matchInstantPartialPrep, quoteLiveArg } from "./grammar.js";
import { resolveLiveParams, type LiveParams } from "./params.js";
import type {
  LiveClock,
  LiveCommand,
  LiveFrame,
  LiveLogger,
  LiveLoopState,
  LiveMetricsSink,
  LiveModel,
  LiveTaskCompletedEvent,
  LiveTaskSource,
} from "./types.js";

export type Submission =
  | { kind: "WAIT"; pending: "query" | "clarify" }
  | { kind: "ACT"; text: string }
  | { kind: "STOP"; takeover: boolean };

// Only this closed vocabulary may leave the device. Never send query
// fragments, arbitrary transcripts, window titles or AX values to JEV.
const independentNavigation =
  /^(?:回到上一页|返回上页|翻到下一页|往后翻|回到顶部|向下滚动|下一页|上一页)$/u;
const uncertain =
  /^(?:再|还是|先|就|要不)?(?:继续|接着|等等|等会儿?|重来|再来|别急|停一停|算了|下一步)(?:来|一下|试试|看看|一次|吧|呢)?$/u;

export interface LiveTriggerTarget {
  readonly state: LiveLoopState;
  readonly lastActionFinishedAt: number;
  submitTask(
    text: string,
    source?: LiveTaskSource,
    prepared?: VoiceLaunch,
    expectedControlPid?: number,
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
  readonly platform?: SpeculativePlatform;
  readonly params?: Partial<LiveParams>;
  readonly metrics?: LiveMetricsSink;
  readonly logger?: LiveLogger;
  readonly clock?: LiveClock;
  readonly canDispatchVoice?: () => boolean;
  readonly fallbackModel?: () => LiveModel;
  /** Return true only for a confirmed instant action. Void executors cannot trim a goal. */
  readonly instantExecutor?: (
    command: LiveCommand,
    partialText: string,
    signal: AbortSignal,
  ) => Promise<void | boolean> | void | boolean;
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
  | "blocked_partial"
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
        if (!app || isProtectedInstantAppTarget(app)) return undefined;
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

  // Fallback to mid-sentence target-aware instant prep matcher (`grammar.ts`),
  // preserving the destructive-utterance and protected-app guards from Tier-0.
  if (isDestructiveOrIrreversibleUtterance(text)) {
    return undefined;
  }
  const prep = matchInstantPartialPrep(text, platform);
  if (!prep) return undefined;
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
  readonly #instantExecutor: LiveTriggerRouterOptions["instantExecutor"];
  readonly #canDispatchVoice?: () => boolean;
  readonly #fallbackModel?: () => LiveModel;
  readonly #launchGuard = new VoiceLaunchGuard();
  #instantAbort?: AbortController;
  #cutover?: Promise<void>;
  #openedApp?: string;
  #confirmedApp?: string;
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

  // The final owns the decision, not the next VAD segment. An onset
  // freezes delivery until confirmed speech supersedes it or noise clears.
  #classifying?: {
    controller: AbortController;
    held: boolean;
    flush: () => void;
  };
  // A single final may be retained locally across one adjacent VAD onset.
  #pendingPhrase?: {
    prefix: string;
    expiry: ReturnType<typeof setTimeout>;
    scope: string;
    at: number;
    onsetBudget: number;
    web: boolean;
    started?: number;
  };
  #utteranceId = 0;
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
    this.#instantExecutor = options.instantExecutor;
    this.#canDispatchVoice = options.canDispatchVoice;
    this.#fallbackModel = options.fallbackModel;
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
    if (paused) this.onStop();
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

  #cancelClassification(reason = "cleared") {
    const ac = this.#classifying?.controller;
    if (!ac) return;
    this.#classifying = undefined;
    ac.abort();
    // No transcript, AX title, user query or scope key in diagnostics.
    this.#logger?.info("skydive.live.submission_cancelled", { reason });
  }

  /** Synchronous for explicit commands. A late scorer cannot submit a task. */
  routeFinal(
    text: string,
    scope: () => string,
    score: JevScorer | undefined,
    commit: (choice: Submission) => void,
    spokenStop?: boolean,
    stableTarget?: () => string,
    nextSegmentActive = false,
  ) {
    this.#cancelClassification("new_final");
    const raw = text.trim().replace(/[。！!.]+$/u, "");
    const control = controlRequest(raw, true);
    if (
      (spokenStop ?? isSpokenStop(text, this.#loop?.state === "running")) ||
      control?.kind === "stop"
    ) {
      this.onStop();
      commit({ kind: "STOP", takeover: /我来|我接管|我自己来/u.test(raw) });
      return;
    }
    const bound = scope();
    const pending = this.#pendingPhrase;
    const operation = spokenRequest(raw);
    // Never start the first half of a local action without a trustworthy
    // surface, even when there is no safe scope in which to keep the text.
    if (!bound && (unfinishedPrefix(operation) || unfinishedDirective(raw))) {
      this.onStop();
      commit({ kind: "WAIT", pending: "clarify" });
      return;
    }
    // A fragment with a lost owner may belong to a private query. It cannot
    // be lifted into a new task merely because the user changed windows.
    if (
      pending &&
      pending.scope !== bound &&
      !control &&
      !operation &&
      !isVoiceInterruption(raw) &&
      !readVoiceLaunch(raw, this.#platform) &&
      !/^(?:点击|打开|按下|切换|切到|click |open |press )/iu.test(raw)
    ) {
      this.onStop();
      commit({ kind: "WAIT", pending: "clarify" });
      return;
    }
    if (
      !control &&
      bound &&
      pending &&
      pending.scope === bound &&
      pending.started !== undefined &&
      this.#clock() >= pending.started &&
      this.#clock() - pending.started <= 4000 &&
      (uncertain.test(raw) || independentNavigation.test(raw))
    ) {
      this.clearPendingPhrase();
      const ac = new AbortController();
      const stable = stableTarget?.();
      const wait: Submission = { kind: "WAIT", pending: "clarify" };
      const startedAt = this.#clock();
      let result: Submission | undefined;
      const flush = () => {
        const pending = this.#classifying;
        if (
          pending?.controller !== ac ||
          pending.held ||
          !result ||
          ac.signal.aborted
        )
          return;
        // Consume before callbacks. A callback can synchronously stop the
        // session, enqueue a newer final, or change the active window.
        this.#classifying = undefined;
        ac.abort();
        const current = scope();
        const age = this.#clock() - startedAt;
        if (
          !current ||
          age < 0 ||
          age > 2400 ||
          (current !== bound &&
            !(result.kind === "ACT" && stable && stableTarget?.() === stable))
        ) {
          this.#logger?.info("skydive.live.submission_cancelled", {
            reason: current !== bound ? "scope_changed" : "expired",
          });
          commit(wait);
          return;
        }
        commit(result);
      };
      this.#classifying = { controller: ac, held: false, flush };
      const finish = (decision: Submission) => {
        if (result || ac.signal.aborted) return;
        result = decision;
        flush();
      };
      // Retain at most one result until a short sound has been resolved.
      // No final can run on a timer while the user is still speaking.
      const expiry = setTimeout(() => {
        if (this.#classifying?.controller !== ac) return;
        if (this.#classifying.held)
          this.#cancelClassification("speech_timeout");
        else finish(wait);
      }, 2400);
      expiry.unref?.();
      ac.signal.addEventListener("abort", () => clearTimeout(expiry), {
        once: true,
      });
      const criteria = {
        WAIT: "缺少动作或仅要求等待",
        ACT: "有明确独立目标的动作，包括移动或页面导航",
        STOP: "明确终止任务",
      };
      const instructions =
        "只看本句能否独立操作。方向、翻页、页面导航等有明确动作或目的地的请求是独立指令。只说继续、重来、等待或语义不明时等待。明确取消则停止。";
      const accept = (choice?: string) => {
        if (choice === "STOP" && /停|算了/u.test(raw))
          finish({ kind: "STOP", takeover: false });
        else if (choice === "ACT" && independentNavigation.test(raw))
          finish({ kind: "ACT", text });
        else finish(wait);
      };
      // A scorer that ignores abort must not win against a later fallback.
      // Both model tiers receive only this public, closed vocabulary.
      const scoring = new AbortController();
      let settled = false;
      const fallback = () => {
        if (settled || ac.signal.aborted) return;
        settled = true;
        scoring.abort();
        if (
          !this.#fallbackModel ||
          !independentNavigation.test(raw) ||
          !scope()
        )
          return finish(wait);
        void classify(
          raw,
          criteria,
          instructions,
          undefined,
          this.#fallbackModel(),
          ac.signal,
        )
          .then((r) => accept(r?.choice))
          .catch(() => finish(wait));
      };
      if (!score) fallback();
      else {
        const deadline = setTimeout(fallback, 240);
        deadline.unref?.();
        ac.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(deadline);
            scoring.abort();
          },
          { once: true },
        );
        void Promise.resolve()
          .then(() => {
            scoring.signal.throwIfAborted();
            return score(
              {
                state: { app: "待补全指令", goal: raw },
                instructions,
                criteria,
              },
              scoring.signal,
            );
          })
          .then(({ choice, probabilities }) => {
            if (settled || ac.signal.aborted) return;
            if (
              !Object.hasOwn(criteria, choice) ||
              !validDistribution(criteria, probabilities) ||
              probabilities[choice]! < 0.9
            )
              return fallback();
            settled = true;
            accept(choice);
          })
          .catch(fallback)
          .finally(() => clearTimeout(deadline));
      }
      return;
    }
    const request = this.resolveSpokenPhrase(text, bound, nextSegmentActive);
    commit(
      request === undefined
        ? { kind: "WAIT", pending: "query" }
        : { kind: "ACT", text: request },
    );
  }

  clearPendingPhrase(): void {
    this.#cancelClassification();
    clearTimeout(this.#pendingPhrase?.expiry);
    this.#pendingPhrase = undefined;
  }

  /** Only the local hands-free final callback may join two utterances. */
  resolveSpokenPhrase(
    text: string,
    scope: string,
    nextSegmentActive = false,
  ): string | undefined {
    const pending = this.#pendingPhrase;
    this.clearPendingPhrase();
    if (!scope || this.#escPaused || text.length > 100 || /[\r\n]/u.test(text))
      return text;
    const now = this.#clock();
    // Only an adjacent continuation can drop a separate hesitation. Validate
    // the remaining phrase against all the usual command and privacy checks.
    const fragment = pending
      ? text.replace(/^\s*(?:嗯+|呃+)[,，]\s*/u, "")
      : text;
    const raw = fragment
      .trim()
      .replace(/[。.!！]+$/u, "")
      .trim();
    const request = spokenRequest(raw);
    const prefix = unfinishedPrefix(request) ?? unfinishedDirective(raw);
    if (prefix) {
      this.onStop();
      // Never submit on a timer. Drop retained text even if no more VAD arrives.
      const expiry = setTimeout(() => {
        if (this.#pendingPhrase?.expiry === expiry)
          this.#pendingPhrase = undefined;
      }, 5200);
      expiry.unref?.();
      this.#pendingPhrase = {
        scope,
        at: now,
        // A bare directive retains no private operand. Allow a brief
        // hesitation before the destination, within the same hard expiry.
        onsetBudget: request ? 1200 : 1800,
        // ASR may finalize segment N after the onset of N+1. Only live
        // VAD counts here, never the speech hold for the previous segment.
        started: nextSegmentActive ? now : undefined,
        web: !!request?.web,
        prefix,
        expiry,
      };
      return;
    }
    if (
      !pending ||
      pending.scope !== scope ||
      pending.started === undefined ||
      now < pending.started ||
      now - pending.at > 5200 ||
      now - pending.started > 4000
    )
      return text;
    // A mixed-language noun phrase can begin with the English launch
    // verb. Keep rejecting actual launches, including "Open <app>".
    const topic =
      pending.web &&
      /^open [a-z0-9.+_-]+ *的[\p{Script=Han}]{1,16}$/iu.test(raw) &&
      !readVoiceLaunch(raw, this.#platform);
    // Keep the actual final ASR spelling. A new action, correction, question
    // or sensitive fragment must never be turned into a search.
    if (
      pending.prefix.length + text.length > 100 ||
      !/^[\p{L}\p{N}][\p{L}\p{N} .+_-]{0,63}$/u.test(raw) ||
      !/\p{L}/u.test(raw) ||
      (!topic && /^open\b/iu.test(raw)) ||
      !!request ||
      !!controlRequest(raw, true) ||
      uncertain.test(raw) ||
      independentNavigation.test(raw) ||
      isIncompletePartialLeadIn(raw) ||
      isVoiceInterruption(raw) ||
      blockVoicePartial(text, raw) ||
      /^(?:嗯|呃|哦|好[的了吧]?$|谢谢|不用|不|别|停|先|等|撤|算了|取消|重来|换|改|搜|查|请|帮我|你|我要|刚才|然后|再|点|打开|关闭|切|启动|圈|滚|滑|拖|按|输入|写|发送|复制|粘贴|删除|怎么|为什么|什么|能否|可以|\b(?:stop|no|wait|cancel|click|close|type|scroll|search|find|press|switch|instead|actually|please|why|what|how)\b)/iu.test(
        raw,
      ) ||
      /(?:密码|口令|验证码|密钥|身份证|银行卡|电话|password|secret|token|api.?key|\d{6}|吗$|呢$)/iu.test(
        raw,
      )
    )
      return text;
    this.#logger?.info("skydive.live.voice_phrase_joined", {
      gapMs: pending.started - pending.at,
      transcriptionMs: now - pending.started,
    });
    return pending.prefix + fragment;
  }

  // Only a confirmed non-speech event can release a parked result. It
  // cannot recreate a cancelled result or extend a pending phrase window.
  resolveNoise() {
    // A dismissed partial must not launch anything after the hold ends.
    this.#launchGuard.finish();
    this.#instantAbort?.abort();
    this.#queuedPartial = undefined;
    if (this.#pendingPhrase) this.#pendingPhrase.started = undefined;
    const decision = this.#classifying;
    if (decision?.held) {
      decision.held = false;
      decision.flush();
    }
  }

  // Companion RMS and host VAD can report the same onset. Count only a
  // VAD start as a new segment, keep pending finals across either signal.
  onSpeechHold(): void {
    if (this.#classifying) this.#classifying.held = true;
    this.#instantAbort?.abort();
    this.#launchGuard.finish();
  }

  onUtteranceStart(): void {
    if (this.#classifying) this.#classifying.held = true;
    const pending = this.#pendingPhrase;
    if (pending) {
      const now = this.#clock();
      if (
        pending.started !== undefined ||
        now < pending.at ||
        now - pending.at > pending.onsetBudget
      )
        this.clearPendingPhrase();
      else pending.started = now;
    }
    this.#utteranceId += 1;
    this.#launchGuard.finish();
    this.#instantAbort?.abort();
    this.#cutover = undefined;
    this.#openedApp = undefined;
    this.#confirmedApp = undefined;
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
    this.#cancelClassification("stop");
    this.clearPendingPhrase();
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
    if (ingest.deduplicated) {
      return { action: "skipped_threshold" };
    }
    if (!ingest.prevFrame) {
      return { action: "ignored" };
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
      if (
        this.#classifying ||
        (this.#pendingPhrase && this.#clock() - this.#pendingPhrase.at <= 5200)
      )
        return { action: "skipped_busy" };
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
    if (text.trim().length > 0) {
      this.resetWatchBackoff();
    }

    if (this.#pendingPhrase || this.#classifying || this.#escPaused) {
      if (isVoiceInterruption(stripVoiceFillers(text))) this.onStop();
      return { action: "blocked_partial" };
    }
    const cleaned = stripVoiceFillers(text);
    const cleanedLen = Array.from(cleaned).length;
    const loop = this.#loop;
    const interrupt = isVoiceInterruption(cleaned);
    const request = spokenRequest(text);
    const blocked =
      blockVoicePartial(text, cleaned) ||
      !!request?.web ||
      !!unfinishedPrefix(request) ||
      !!unfinishedDirective(text);
    const launch =
      !blocked && this.#instantExecutor
        ? readVoiceLaunch(cleaned, this.#platform)
        : undefined;

    // Short cues ("等等", "停") must arrive before the length/noise filter.
    // Drop the queue before aborting: the old promise drains it in finally.
    if (blocked || interrupt || launch) {
      this.#queuedPartial = undefined;
      if (
        loop &&
        (loop.state === "speculative" ||
          loop.state === "watching" ||
          (interrupt && loop.state === "running"))
      ) {
        this.#cutover = loop.interruptForVoice?.();
      }
    }
    if (!launch) {
      this.#launchGuard.finish();
      if (!this.#openedApp) this.#instantAbort?.abort();
    }
    if (blocked || (interrupt && !launch) || !this.#voiceAllowed()) {
      this.#instantAbort?.abort();
      return { action: "blocked_partial" };
    }
    if (
      cleanedLen < this.#params.speculativeMinChars ||
      isBackgroundMusicHallucinationPartial(cleaned) ||
      STANDALONE_VOICE_FILLERS.has(cleaned.toLowerCase())
    ) {
      return { action: "ignored_filler_or_short" };
    }

    // §11.2 While a real task is running, partials push live speech notes.
    if (
      (loop?.state === "running" || loop?.state === "watching") &&
      !(interrupt && this.#cutover)
    ) {
      this.#launchGuard.finish();
      if (this.#lastLiveNoteSpeech !== cleaned) {
        this.#lastLiveNoteSpeech = cleaned;
        loop.pushLive({ speech: cleaned });
      }
      return { action: "pushed_live_note" };
    }

    if (this.#instantExecutor && launch) {
      const command: LiveCommand = {
        verb: "open_app",
        kind: "gui",
        args: { app: launch.app },
        raw: `open_app ${quoteLiveArg(launch.app)}`,
      };
      if (this.#openedApp === launch.app) {
        this.#launchGuard.finish();
        return { action: "deduplicated_instant", command };
      }
      // After dispatch only a spoken correction may start another app early.
      if (this.#openedApp && !launch.corrected) {
        this.#launchGuard.finish();
        return { action: "blocked_partial" };
      }
      return this.#runInstantTracked(command, cleaned, launch);
    }
    if (this.#instantExecutor) {
      const instant = matchInstantLiveCommand(cleaned, this.#platform);
      // A substring match is not sufficient evidence for an app launch.
      if (instant && instant.command.verb !== "open_app") {
        if (this.#instantExecutedKeys.has(instant.key)) {
          return { action: "deduplicated_instant", command: instant.command };
        }
        this.#instantExecutedKeys.add(instant.key);
        return this.#runInstantTracked(instant.command, cleaned);
      }
      if (isLaunchFragment(cleaned) && !isIncompletePartialLeadIn(cleaned)) {
        this.#queuedPartial = undefined;
        return { action: "blocked_partial" };
      }
    }
    if (!loop) return { action: "no_target" };
    if (this.#speculativeCount >= this.#params.speculativeMaxPerUtterance) {
      return { action: "cap_reached" };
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

  #voiceAllowed(): boolean {
    return (
      !this.#escPaused &&
      !this.#queryEscPaused?.() &&
      this.#canDispatchVoice?.() !== false
    );
  }

  async #runInstantTracked(
    command: LiveCommand,
    cleaned: string,
    launch?: VoiceLaunch,
  ): Promise<LivePartialRouteOutcome> {
    const previous = this.#inFlightInstantPromise;
    const cutover = this.#cutover;
    const guard = launch ? this.#launchGuard.observe(launch) : undefined;
    this.#instantAbort?.abort();
    const controller = new AbortController();
    this.#instantAbort = controller;
    const { signal } = controller;
    let executed = false;
    const run = (async () => {
      if (previous) await previous;
      if (guard && !(await guard)) return;
      if (cutover) await cutover;
      if (
        signal.aborted ||
        !this.#voiceAllowed() ||
        this.#loop?.state === "running" ||
        this.#loop?.state === "stopping"
      )
        return;
      this.#openedApp = launch?.app;
      this.#confirmedApp = undefined;
      this.#logger?.info("skydive.live.speculative", {
        chars: cleaned.length,
        result: "instant",
        verb: command.verb,
      });
      const ok = await this.#instantExecutor!(command, cleaned, signal);
      executed = ok !== false && !signal.aborted;
      if (ok === true && !signal.aborted) this.#confirmedApp = launch?.app;
    })().catch(() => {
      this.#logger?.warn?.("skydive.live.instant_failed", {
        verb: command.verb,
      });
    });
    this.#inFlightInstantPromise = run;
    try {
      await run;
      return {
        action: executed ? "executed_instant" : "blocked_partial",
        command,
      };
    } finally {
      if (this.#inFlightInstantPromise === run) {
        this.#inFlightInstantPromise = undefined;
        this.#instantAbort = undefined;
      }
    }
  }

  async onFinalTranscript(
    text: string,
  ): Promise<LiveTaskCompletedEvent | undefined> {
    this.#userSpeaking = false;
    this.#asrInFlight = false;
    this.#queuedPartial = undefined;
    const generation = this.#utteranceId;
    const trimmed = text.trim();
    const cleaned = stripVoiceFillers(trimmed);
    const candidate = readVoiceLaunch(cleaned, this.#platform);
    const launch =
      candidate &&
      !blockVoicePartial(candidate.rest ? cleaned : trimmed, cleaned)
        ? candidate
        : undefined;
    // A matching final can release the timer immediately. Never initiate a
    // new action from a final-only match or infer success from dispatch.
    const released = this.#launchGuard.finish(launch?.app);
    if (!released && this.#openedApp && launch?.app !== this.#openedApp)
      this.#instantAbort?.abort();
    if (this.#inFlightInstantPromise) await this.#inFlightInstantPromise;
    if (generation !== this.#utteranceId)
      return this.#loop?.supersededVoice?.();
    const prepared =
      launch && launch.app === this.#confirmedApp ? launch : undefined;
    this.onUtteranceStart();
    if (!trimmed || !this.#loop) return undefined;
    return this.#loop.submitTask(trimmed, "voice", prepared);
  }

  async onTypedText(
    text: string,
    expectedControlPid?: number,
  ): Promise<LiveTaskCompletedEvent | undefined> {
    this.clearPendingPhrase();
    this.onUtteranceStart();
    const generation = this.#utteranceId;
    if (this.#inFlightInstantPromise) await this.#inFlightInstantPromise;
    if (generation !== this.#utteranceId)
      return this.#loop?.supersededVoice?.();
    const trimmed = text.trim();
    if (!trimmed || !this.#loop) return undefined;
    if (expectedControlPid !== undefined)
      return this.#loop.submitTask(
        trimmed,
        "text",
        undefined,
        expectedControlPid,
      );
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
