import type { SkydiveMode } from "../protocol/types.js";
import {
  isAmbientBackchannelOrNonCommand,
  isSpokenStop,
} from "./voice-intent-router.js";

export const DEFAULT_UTTERANCE_ECHO_WINDOW_MS = 3_000 as const;
export const DEFAULT_AWAITING_ANSWER_WINDOW_MS = 8_000 as const;

export type UtteranceTriageDecisionKind =
  | "stop"
  | "drop"
  | "soft_steer"
  | "hard_steer"
  | "new_task";

export type UtteranceTriageReason =
  | "empty_utterance"
  | "spoken_stop"
  | "inactive_or_non_drive"
  | "dictation_passthrough"
  | "tts_echo"
  | "awaiting_user_answer"
  | "ambient_backchannel"
  | "correction_lexicon"
  | "active_task_soft_steer";

/**
 * Strict explicit correction lexicon (Track U1).
 * Intentionally excludes generic action verbs ("点", "打开", "搜索", "圈",
 * "click", "open", "search", "circle") so bystander remarks like "圈得挺好"
 * never falsely trigger hard preemption.
 */
export const STRICT_CORRECTION_LEXICON = Object.freeze([
  "不对",
  "不是",
  "错了",
  "换成",
  "改成",
  "改为",
  "换一个",
  "别",
  "先别",
  "等一下",
  "等等",
  "重新",
  "no",
  "wait",
  "instead",
  "actually",
  "not that",
] as const);

const EN_CORRECTION_RE = /\b(?:no|wait|instead|actually|not\s+that)\b/iu;
const ZH_MULTI_CORRECTION_RE =
  /(?:不对|不是|错了|换成|改成|改为|换一个|先别|等一下|等等|重新)/u;
const ZH_NON_IMPERATIVE_BIE_COMPOUNDS_RE =
  /(?:特别|别人|识别|区别|告别|个别|分别|级别|性别|类别|鉴别|辨别|道别|久别)/gu;

/**
 * Returns `true` iff `text` contains an explicit correction cue from
 * `STRICT_CORRECTION_LEXICON`.
 */
export function hasCorrectionLexicon(text: string): boolean {
  const norm = text.normalize("NFKC").toLowerCase().trim();
  if (!norm) return false;
  if (EN_CORRECTION_RE.test(norm) || ZH_MULTI_CORRECTION_RE.test(norm)) {
    return true;
  }
  const stripped = norm.replace(ZH_NON_IMPERATIVE_BIE_COMPOUNDS_RE, "");
  return stripped.includes("别");
}

// Strictly utterance-initial broadcast / video intro & outro salutations.
// Never match mid-sentence narrative clauses (e.g. "很多人喜欢", "where people browse")
// that can appear inside legitimate idle user search commands.
const IDLE_MEDIA_OR_NARRATIVE_CHATTER_RE =
  /^(?:欢迎(?:收看|收听|来到|回到)|各位(?:观众|朋友|网友)|大家好[，,\s]*欢迎|感谢(?:收看|观看)|本期(?:节目|视频|测评)|welcome\s+(?:back\s+)?to\s+(?:our|my|the)\b|thanks\s+for\s+(?:watching|tuning\s+in)\b|don['’]?t\s+forget\s+to\s+like\s+and\s+subscribe\b)/iu;

export function isIdleBroadcastOrNarrativeNonCommand(raw: string): boolean {
  return IDLE_MEDIA_OR_NARRATIVE_CHATTER_RE.test(raw.trim());
}

function isSingleCharNoise(raw: string): boolean {
  const compact = normalizeCompactForEcho(raw);
  return Array.from(compact).length <= 1;
}

const ZH_STOP_OR_CORRECTION_PREFIX_RE =
  /^(?:请|不|别|先|等|换|改|重|停|取|算|错)/u;
const EN_STOP_OR_CORRECTION_PREFIX_RE =
  /^(?:please|skydive|stop|canc\w*|abor\w*|halt\w*|no|not|wait\w*|inst\w*|actu\w*|neve\w*|forg\w*)(?:\s+(?:skydive|that|it|now|this|the|mind))?$/iu;

/**
 * Checks whether an in-progress partial ASR transcript could still evolve into
 * a `"stop"` or `"hard_steer"` command (Track U3/U4).
 *
 * Once a partial has >= 2 characters / words that neither match nor prefix any
 * stop or `STRICT_CORRECTION_LEXICON` phrase (and the agent is not awaiting a
 * user confirmation/question reply), the TS speech gate can release queued
 * irreversible actions early (< 250 ms) instead of waiting for the full
 * multi-second bystander sentence to finish.
 */
export function mayPartialBecomeStopOrHardSteer(
  partialText: string,
  ctx: Pick<
    UtteranceTriageContext,
    | "pendingConfirm"
    | "lastSayText"
    | "lastSayAtMs"
    | "nowMs"
    | "questionWindowMs"
  >,
): boolean {
  if (isAwaitingUserAnswer(ctx)) return true;
  const trimmed = partialText.trim();
  if (!trimmed) return true;
  if (isSpokenStop(trimmed, true) || isSpokenStop(trimmed, false)) {
    return true;
  }
  if (hasCorrectionLexicon(trimmed)) {
    return true;
  }
  const cleaned = trimmed
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const compact = cleaned.replaceAll(" ", "");
  if (!compact) return true;
  // A 1-character onset fragment (e.g. SenseVoice decoding the initial 180ms
  // consonant burst of "不对" as Latin "B." or "Wait" as "W.") lacks enough
  // phonetic context to rule out a stop/correction command yet — unless it is
  // already a clear non-stop backchannel filler ("嗯", "哦", "啊").
  if (
    Array.from(compact).length <= 1 &&
    !isAmbientBackchannelOrNonCommand(compact, true)
  ) {
    return true;
  }
  if (
    Array.from(compact).length <= 2 &&
    ZH_STOP_OR_CORRECTION_PREFIX_RE.test(compact)
  ) {
    return true;
  }
  if (
    cleaned.split(" ").length <= 2 &&
    EN_STOP_OR_CORRECTION_PREFIX_RE.test(cleaned)
  ) {
    return true;
  }
  return false;
}

export interface UtteranceTriageContext {
  readonly activeTaskRunning: boolean;
  readonly mode: SkydiveMode;
  readonly dictationActive?: boolean;
  readonly pendingConfirm?: boolean;
  readonly lastSayText?: string;
  readonly lastSayAtMs?: number;
  readonly nowMs: number;
  readonly echoWindowMs?: number;
  readonly questionWindowMs?: number;
}

export interface UtteranceTriageResult {
  readonly decision: UtteranceTriageDecisionKind;
  readonly reason: UtteranceTriageReason;
}

function normalizeCompactForEcho(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function characterBigramDice(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const n = counts.get(bg) ?? 0;
    if (n > 0) {
      intersection += 1;
      counts.set(bg, n - 1);
    }
  }
  return (2 * intersection) / (a.length - 1 + (b.length - 1));
}

/**
 * Checks whether a final ASR transcript arriving shortly after an agent `say`
 * utterance is residual speaker echo of that spoken reply.
 */
export function isRecentAgentSayEcho(params: {
  readonly transcript: string;
  readonly lastSayText?: string;
  readonly lastSayAtMs?: number;
  readonly nowMs: number;
  readonly echoWindowMs?: number;
}): boolean {
  const { lastSayText, lastSayAtMs, nowMs } = params;
  if (!lastSayText || lastSayAtMs === undefined) return false;
  const windowMs = params.echoWindowMs ?? DEFAULT_UTTERANCE_ECHO_WINDOW_MS;
  const ageMs = nowMs - lastSayAtMs;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > windowMs) {
    return false;
  }
  const normTranscript = normalizeCompactForEcho(params.transcript);
  const normSay = normalizeCompactForEcho(lastSayText);
  if (normTranscript.length < 2 || normSay.length < 2) return false;
  if (normTranscript === normSay) return true;
  if (
    normTranscript.length >= 4 &&
    normSay.length >= 4 &&
    (normSay.includes(normTranscript) || normTranscript.includes(normSay))
  ) {
    return true;
  }
  if (normTranscript.length >= 4 && normSay.length >= 4) {
    return characterBigramDice(normTranscript, normSay) >= 0.78;
  }
  return false;
}

/**
 * Checks whether the agent is waiting for an answer from the user (either a
 * pending confirmation gate or a recent `say` ending with `?` / `？`).
 */
export function isAwaitingUserAnswer(params: {
  readonly pendingConfirm?: boolean;
  readonly lastSayText?: string;
  readonly lastSayAtMs?: number;
  readonly nowMs: number;
  readonly questionWindowMs?: number;
}): boolean {
  if (params.pendingConfirm === true) return true;
  const { lastSayText, lastSayAtMs, nowMs } = params;
  if (!lastSayText || lastSayAtMs === undefined) return false;
  const windowMs = params.questionWindowMs ?? DEFAULT_AWAITING_ANSWER_WINDOW_MS;
  const ageMs = nowMs - lastSayAtMs;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > windowMs) {
    return false;
  }
  return /[?？]\s*["'”’)\]]*\s*$/u.test(lastSayText.trim());
}

/**
 * Pure zero-I/O final-utterance triage during live desktop execution.
 *
 * - Never invokes a secondary classifier LLM (preserving TTFT & prefix cache).
 * - Checks explicit stop/cancel phrases BEFORE ambient backchannel rules.
 * - Drops 3 s speaker-echo transcripts and off-mic filler without killing or
 *   persisting into the active task.
 * - Preserves short affirmative/negative answers when awaiting a user reply.
 * - Defaults all ambiguous active-Drive utterances to `"steer"` (never `"drop"`).
 */
export function triageUtterance(
  text: string,
  ctx: UtteranceTriageContext,
): UtteranceTriageResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { decision: "drop", reason: "empty_utterance" };
  }

  if (ctx.dictationActive === true) {
    if (isSpokenStop(trimmed, false)) {
      return { decision: "stop", reason: "spoken_stop" };
    }
    return {
      decision:
        ctx.activeTaskRunning && ctx.mode === "drive"
          ? "hard_steer"
          : "new_task",
      reason: "dictation_passthrough",
    };
  }

  if (isSpokenStop(trimmed, ctx.activeTaskRunning)) {
    return { decision: "stop", reason: "spoken_stop" };
  }

  if (
    isRecentAgentSayEcho({
      transcript: trimmed,
      lastSayText: ctx.lastSayText,
      lastSayAtMs: ctx.lastSayAtMs,
      nowMs: ctx.nowMs,
      echoWindowMs: ctx.echoWindowMs,
    })
  ) {
    return { decision: "drop", reason: "tts_echo" };
  }

  if (!ctx.activeTaskRunning || ctx.mode !== "drive") {
    if (
      isAmbientBackchannelOrNonCommand(trimmed, true) ||
      isSingleCharNoise(trimmed) ||
      (!ctx.activeTaskRunning && isIdleBroadcastOrNarrativeNonCommand(trimmed))
    ) {
      return { decision: "drop", reason: "ambient_backchannel" };
    }
    return { decision: "new_task", reason: "inactive_or_non_drive" };
  }

  if (
    isAwaitingUserAnswer({
      pendingConfirm: ctx.pendingConfirm,
      lastSayText: ctx.lastSayText,
      lastSayAtMs: ctx.lastSayAtMs,
      nowMs: ctx.nowMs,
      questionWindowMs: ctx.questionWindowMs,
    })
  ) {
    return { decision: "hard_steer", reason: "awaiting_user_answer" };
  }

  if (
    isAmbientBackchannelOrNonCommand(trimmed, true) ||
    isSingleCharNoise(trimmed)
  ) {
    return { decision: "drop", reason: "ambient_backchannel" };
  }

  if (hasCorrectionLexicon(trimmed)) {
    return { decision: "hard_steer", reason: "correction_lexicon" };
  }

  return { decision: "soft_steer", reason: "active_task_soft_steer" };
}
