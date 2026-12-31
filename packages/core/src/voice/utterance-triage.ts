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
  | "active_task_supersede"
  | "dictation_passthrough"
  | "tts_echo"
  | "awaiting_user_answer"
  | "ambient_backchannel";

function isSingleCharNoise(raw: string): boolean {
  const compact = normalizeCompactForEcho(raw);
  return Array.from(compact).length <= 1;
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

const AWAITING_USER_ANSWER_PROMPT_RE =
  /(?:[?？]|(?:请告诉我(?:你要|你想|哪|要|具体|是否|一下(?:要|哪))|请确认(?:一下|是否|要|哪)|请选择|请说明(?:你要|你想|哪|具体)|告诉我(?:你要|你想|哪|要选|要打开)|要打开哪|要选哪|please\s+(?:tell\s+me|confirm|choose|select|specify)\s+(?:which|what|whether|the\s+|one\b)|please\s+let\s+me\s+know\s+(?:which|what|whether))[^。.?？]{0,40}[。.!?？]?)\s*["'”’)\]]*\s*$/iu;

/**
 * Checks whether the agent is waiting for an answer from the user (either a
 * pending confirmation gate, a recent `say` ending with `?` / `？`, or an
 * explicit clarification/choice prompt).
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
  return AWAITING_USER_ANSWER_PROMPT_RE.test(lastSayText.trim());
}

/**
 * Deterministic zero-I/O final-utterance triage for the non-JEV voice path,
 * using a model-first design plus three non-semantic guards:
 *
 * - Keeps 0ms explicit spoken stop (`isSpokenStop`), 3s TTS speaker-echo drop
 *   (`isRecentAgentSayEcho`), and 8s awaiting-answer / confirmation preservation
 *   (`isAwaitingUserAnswer`) ahead of minimal filler filtering.
 * - Avoids brittle semantic regex routing (no correction-keyword lexicon and
 *   no active-task downgrade to low-priority `soft_steer`).
 * - Routes every remaining non-filler utterance directly to `"new_task"` so the
 *   main VLM supersedes the active turn and interprets intent from the shared
 *   KV-cache conversation history.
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

  if (!normalizeCompactForEcho(trimmed)) {
    return { decision: "drop", reason: "empty_utterance" };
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

  if (
    isAwaitingUserAnswer({
      pendingConfirm: ctx.pendingConfirm,
      lastSayText: ctx.lastSayText,
      lastSayAtMs: ctx.lastSayAtMs,
      nowMs: ctx.nowMs,
      questionWindowMs: ctx.questionWindowMs,
    })
  ) {
    return {
      decision:
        ctx.activeTaskRunning && ctx.mode === "drive"
          ? "hard_steer"
          : "new_task",
      reason: "awaiting_user_answer",
    };
  }

  if (
    isAmbientBackchannelOrNonCommand(trimmed, true) ||
    isSingleCharNoise(trimmed)
  ) {
    return { decision: "drop", reason: "ambient_backchannel" };
  }

  return {
    decision: "new_task",
    reason:
      ctx.activeTaskRunning && ctx.mode === "drive"
        ? "active_task_supersede"
        : "inactive_or_non_drive",
  };
}
