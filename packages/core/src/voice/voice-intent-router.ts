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
        ) ||
        (busy && /^(?:never\s*mind|forget\s+it)$/iu.test(part))
      )
        return true;
      const phrase = part.replace(/\s+/gu, "");
      return (
        /^\u8bf7?(?:\u505c(?:\u6b62|\u4e0b|\u4e00\u4e0b)?|\u53d6\u6d88)(?:(?:\u5f53\u524d|\u8fd9\u4e2a)?\u4efb\u52a1)?$/u.test(
          phrase,
        ) ||
        (busy &&
          (/^\u8bf7?\u505c\u6b62\u5f53\u524d\u4efb\p{Script=Han}?$/u.test(
            phrase,
          ) ||
            /^(?:\u7b97\u4e86|\u4e0d\u7528\u4e86)$/u.test(phrase)))
      );
    })
  );
}

/**
 * Deterministic zero-latency ambient/backchannel filter.
 * Recognizes filler interjections, acknowledgements, and off-mic chatter
 * (e.g. "uh", "hmm", "yeah", "okay", "\u55ef", "\u54e6", "\u54c8\u54c8",
 * "\u597d\u7684", "\u8c22\u8c22") so speech_onset hold can silently release
 * and resume any active task without interrupting or invoking the planner.
 * Never call when dictation mode is active.
 */
export function isAmbientBackchannelOrNonCommand(
  text: string,
  activeTaskRunning: boolean,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.length > 48) return false;
  const cleaned = trimmed
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[,.!?\u2026\u3002\uff0c\uff01\uff1f\u3001~`'"()[\]{}\-_]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return true;

  // English backchannel / filler / laughter / gratitude (exact phrase only).
  if (
    /^(?:uh+|um+|er+|ah+|oh+|oo+h*|hm+|mm+|mhm|uh huh|ha(?:ha)+|he(?:he)+|lol|yeah|yep|yup|nope|ok|okay|sure|alright|right|cool|nice|great|got it|thanks|thank you|no worries)(?:\s+(?:yeah|ok|okay|sure|right|thanks|cool|nice))?$/iu.test(
      cleaned,
    )
  ) {
    return true;
  }

  const compact = cleaned.replaceAll(" ", "");
  // Chinese backchannel / filler / laughter / acknowledgements (exact phrase only).
  if (
    /^(?:\u55ef+|\u54e6+|\u5594+|\u554a+|\u5443+|\u989d+|\u8bf6+|\u54ce+|\u54ce\u5440|\u54ce\u54df|\u54c8{2,}|\u5475{2,}|\u563b{2,}|\u55ef\u54fc|\u597d\u7684|\u597d\u5427|\u597d\u4e86|\u597d\u5440|\u597d\u554a|\u884c|\u884c\u5427|\u53ef\u4ee5|\u6ca1\u4e8b|\u6ca1\u5173\u7cfb|\u6ca1\u95ee\u9898|\u8c22\u8c22|\u8c22\u4e86|\u591a\u8c22|\u54c7|\u54c7\u585e|\u77e5\u9053\u4e86|\u660e\u767d|\u660e\u767d\u4e86|\u6536\u5230|\u5bf9|\u5bf9\u7684|\u662f\u7684|\u662f\u5440)+$/u.test(
      compact,
    )
  ) {
    return true;
  }

  // While a task is actively running, isolated 1-character non-command noise
  // (excluding explicit stop/continue/key glyphs) should not hijack the task.
  if (
    activeTaskRunning &&
    compact.length === 1 &&
    !/^(?:\u505c|\u53d6|\u7ee7|[a-z0-9])$/iu.test(compact)
  ) {
    return true;
  }

  return false;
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
    /^(?:please )?(?:(?:open|launch) (.*?)(?: (?:no|actually|wait|wait no))? )?(?:do not|don['\u2019]t) (?:open|launch)(?: (.+))?$/u.exec(
      phrase,
    );
  if (!en) return false;
  const target = en[2] ?? "";
  return en[1] === undefined
    ? !/\b(?:open|launch)\b/u.test(target)
    : !target || target === "it" || target === "that" || target === en[1];
}

function hasPositiveSelfCorrectionPivot(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    /^.+?(?:[,.!?\u2026]+|\s+)(?:wait\s+no|no\s+wait|actually\s+no|sorry\s+no|no\s+instead)[,.\s]+(?:please\s+)?(?:click|press|tap|select|choose|activate|open|launch)\b.+$/iu.test(
      trimmed,
    ) ||
    /^.+?(?:[,.!?\u2026\u3002\uff0c\u3001]+|\s*)(?:\u4e0d\u5bf9|\u8bf4\u9519\u4e86|\u4e0d\u662f|\u7b49\u4e0b\u4e0d\u5bf9)[,.\s\uff0c\u3001]*(?:\u8bf7)?(?:\u70b9\u51fb|\u70b9|\u6309|\u9009\u62e9|\u6253\u5f00|\u542f\u52a8).+$/u.test(
      trimmed,
    )
  );
}

/**
 * Detects spoken retractions or negations of app launches OR UI control
 * activations (e.g. "open Calculator, actually don't open it", "click Save,
 * never mind", "click Save, no, don't click it") while returning `false` when
 * the speaker pivots to a different positive target ("click Save... wait no,
 * click Cancel").
 */
export function retractsSpokenAction(text: string): boolean {
  if (hasPositiveSelfCorrectionPivot(text)) return false;
  if (retractsSpokenLaunch(text)) return true;
  if (text.length > 256) return false;
  const phrase = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[,.!?\s\u2026\u3002\u3001\uff0c\uff01\uff1f]+/gu, " ")
    .trim();
  if (!phrase) return false;
  const compact = phrase.replaceAll(" ", "");

  // Chinese UI control retraction without replacement target (guarding against "click Cancel" / "\u70b9\u51fb\u53d6\u6d88")
  if (
    /^(?:\u8bf7)?(?:\u70b9\u51fb|\u70b9|\u6309|\u9009\u62e9|\u6fc0\u6d3b).+?(?:\u7b97\u4e86|\u53d6\u6d88\u64cd\u4f5c|\u4e0d\u7528\u4e86|\u522b\u70b9\u4e86|\u4e0d\u8981\u70b9\u4e86)$/u.test(
      compact,
    )
  ) {
    return true;
  }
  const zhAct =
    /^\u8bf7?(?:(?:\u70b9\u51fb|\u70b9|\u6309|\u9009\u62e9|\u6fc0\u6d3b)(.*?)(?:\u4e0d|\u7b49\u7b49|\u7b97\u4e86)?)?(?:\u5148)?(?:\u522b|\u4e0d\u8981)(?:\u70b9\u51fb|\u70b9|\u6309|\u9009\u62e9|\u6fc0\u6d3b)(.*)$/u.exec(
      compact,
    );
  if (zhAct) {
    const target = (zhAct[2] ?? "").replace(/\u4e86$/u, "");
    return !zhAct[1]
      ? !/(?:\u70b9\u51fb|\u70b9|\u6309|\u9009\u62e9|\u6fc0\u6d3b|\u6253\u5f00|\u542f\u52a8)/u.test(
          target,
        )
      : !target || target === "\u5b83" || target === zhAct[1];
  }

  // English UI control retraction without replacement target (never bare "cancel" which names a Cancel button)
  if (
    /^(?:please )?(?:click|press|tap|select|choose|activate) .+ (?:cancel that|never ?mind|forget it|actually (?:do not|don['\u2019]t))$/u.test(
      phrase,
    )
  ) {
    return true;
  }
  const enAct =
    /^(?:please )?(?:(?:click|press|tap|select|choose|activate) (.*?)(?: (?:no|actually|wait|wait no))? )?(?:do not|don['\u2019]t) (?:click|press|tap|select|choose|activate)(?: (.+))?$/u.exec(
      phrase,
    );
  if (!enAct) return false;
  const actTarget = enAct[2] ?? "";
  return enAct[1] === undefined
    ? !/\b(?:click|press|tap|select|choose|activate|open|launch)\b/u.test(
        actTarget,
      )
    : !actTarget ||
        actTarget === "it" ||
        actTarget === "that" ||
        actTarget === enAct[1];
}

/**
 * Normalizes a transcript for strict 3-way speculative reuse verification.
 * Always operates on the raw transcript so any mid-sentence self-correction or
 * extra qualification mismatches the partial pause transcript.
 */
export function normalizeTranscriptForSpeculativeReuse(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/[.!?\u3002\uff01\uff1f]+$/gu, "")
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

/**
 * Extracts the post-correction instruction when the speaker explicitly revises
 * an action mid-utterance (e.g. "click Save... wait no, click Cancel" ->
 * "click Cancel"), so the retracted prefix target cannot pollute final
 * candidate scoring. Never used to compare speculative vs final transcripts.
 */
export function extractEffectiveSpokenInstruction(text: string): string {
  const trimmed = text.trim();
  if (!trimmed || retractsSpokenAction(trimmed)) return trimmed;
  const enPivot =
    /^.+?(?:[,.!?\u2026]+|\s+)(?:wait\s+no|no\s+wait|actually\s+no|sorry\s+no|no\s+instead)[,.\s]+((?:please\s+)?(?:click|press|tap|select|choose|activate|open|launch)\b.+)$/iu.exec(
      trimmed,
    );
  if (enPivot?.[1]) {
    return enPivot[1].trim();
  }
  const zhPivot =
    /^.+?(?:[,.!?\u2026\u3002\uff0c\u3001]+|\s*)(?:\u4e0d\u5bf9|\u8bf4\u9519\u4e86|\u4e0d\u662f|\u7b49\u4e0b\u4e0d\u5bf9)[,.\s\uff0c\u3001]*((?:\u8bf7)?(?:\u70b9\u51fb|\u70b9|\u6309|\u9009\u62e9|\u6253\u5f00|\u542f\u52a8).+)$/u.exec(
      trimmed,
    );
  if (zhPivot?.[1]) {
    return zhPivot[1].trim();
  }
  return trimmed;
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

const CONVERSATIONAL_NON_ACTION_RE =
  /^(?:(?:hello|hi|hey|good (?:morning|afternoon|evening|night)|who are you|what(?:'s| is) your name|how are you|what time is it|what(?:'s| is) the weather|tell me a (?:joke|story)|can you hear me|testing(?: 1 2 3)?)\b|\u4f60\u597d(?:\u5440|\u554a)?|\u60a8\u597d|\u55e8|\u54c8\u55bd|\u65e9\u4e0a\u597d|\u4e0b\u5348\u597d|\u665a\u4e0a\u597d|\u4f60\u662f\u8c01|\u4f60\u53eb\u4ec0\u4e48(?:\u540d\u5b57)?|\u73b0\u5728\u51e0\u70b9(?:\u4e86)?|\u4eca\u5929(?:\u5929\u6c14|\u661f\u671f\u51e0|\u51e0\u53f7)|\u8bb2\u4e2a\u7b11\u8bdd|\u80fd\u542c\u5230(?:\u6211\u8bf4\u8bdd)?\u5417|\u5728\u5417)[\s,.!?\u3002\uff0c\uff01\uff1f]*$/iu;

const ZH_EXPLICIT_DESKTOP_ACTION_RE =
  /^(?:(?:\u8bf7|\u5e2e\u6211|\u8bf7\u5e2e\u6211|\u9ebb\u70e6(?:\u4f60)?|\u5e2e\u5fd9|\u5148|\u518d|\u63a5\u7740|\u73b0\u5728|\u7acb\u523b|\u9a6c\u4e0a|\u5feb|\u53bb|\u7ed9\u6211|\u66ff\u6211)[\s,\uff0c]*)*(?:(?:\u6253\u5f00|\u542f\u52a8|\u5f00\u542f|\u8fd0\u884c|\u5173\u95ed|\u5173\u6389|\u9000\u51fa|\u70b9\u51fb|\u70b9\u4e00\u4e0b|\u70b9\u5f00|\u5355\u51fb|\u53cc\u51fb|\u53f3\u952e|\u6309\u4f4f|\u62d6\u52a8|\u62d6\u62fd|\u62d6\u5230|\u79fb\u52a8\u5230?|\u6eda\u52a8|\u5f80\u4e0b\u7ffb|\u5f80\u4e0a\u7ffb|\u4e0b\u6ed1|\u4e0a\u6ed1|\u8f93\u5165|\u6253\u5b57|\u586b\u5165|\u586b\u5199|\u5199\u5165|\u6309\u4e0b|\u6309\u4e00\u4e0b|\u641c\u7d22|\u67e5\u627e|\u5207\u6362\u5230?|\u5207\u5230|\u5207\u56de|\u56de\u5230|\u805a\u7126|\u590d\u5236|\u7c98\u8d34|\u526a\u5207|\u5168\u9009|\u4fdd\u5b58|\u5220\u9664|\u65b0\u5efa|\u521b\u5efa|\u53d1\u9001|\u63d0\u4ea4|\u6700\u5927\u5316|\u6700\u5c0f\u5316|\u5237\u65b0|\u622a\u56fe|\u622a\u5c4f|\u653e\u5927|\u7f29\u5c0f|\u8ba1\u7b97|\u7b97\u4e00\u4e0b|\u7b97\u4e00\u7b97|\u770b(?:\u4e00)?\u4e0b\u5c4f\u5e55|\u770b\u770b\u5c4f\u5e55|\u770b\u5c4f\u5e55|\u5708\u51fa|\u6807\u51fa|\u9ad8\u4eae).+|\u628a.{1,40}(?:\u6253\u5f00|\u5173\u6389|\u5173\u95ed|\u9000\u51fa|\u70b9\u5f00|\u70b9\u51fb|\u62d6\u5230|\u79fb\u5230|\u586b\u5165|\u586b\u5199|\u8f93\u5165|\u6539\u6210|\u8bbe\u4e3a|\u53d1\u7ed9|\u4fdd\u5b58|\u5220\u9664).*|\u5728.{1,36}(?:\u91cc|\u4e2d|\u4e0a|\u5185)?\s*(?:\u8f93\u5165|\u641c\u7d22?|\u67e5\u627e|\u70b9\u51fb|\u70b9|\u6253\u5f00|\u5199|\u586b|\u7b97).+)$/u;

const EN_EXPLICIT_DESKTOP_ACTION_RE =
  /^(?:(?:please|can you|could you|would you|help me|go ahead and)\s+)*(?:open|launch|start|quit|close|click|tap|double[- ]click|right[- ]click|press|type|enter|fill|write|scroll|drag|move|switch\s+to|focus|search(?:\s+for)?|find|select|copy|paste|save|refresh|reload|maximize|minimize|calculate|compute|check\s+(?:the\s+|my\s+)?screen|look\s+at\s+(?:the\s+|my\s+)?screen|inspect\s+(?:the\s+|my\s+)?screen)\s+\S+/iu;

const PERMISSION_OR_META_HOWTO_RE =
  /^(?:\u5982\u4f55|\u600e\u4e48|\u4e3a\u4ec0\u4e48|\u89e3\u91ca|\u521a\u624d|\u4e0a\u4e00\u6761|\u4e4b\u524d|how (?:do|can|to)\b|what did\b|why\b|explain\b)|(?:\u8981?\u600e\u4e48(?:\u505a|\u5f00|\u5f00\u542f|\u6388\u6743|\u8bbe\u7f6e)|\u5982\u4f55(?:\u5f00\u542f|\u6388\u6743|\u8bbe\u7f6e)|\u5728\u54ea(?:\u91cc)?(?:\u5f00|\u5f00\u542f|\u6388\u6743|\u8bbe\u7f6e))/iu;

const READONLY_SCREEN_OVERRIDE_RE =
  /(?:\u4e0d\u8981\u64cd\u4f5c|\u522b\u64cd\u4f5c|\u4e0d\u8981\u70b9|\u53ea\u544a\u8bc9\u6211|without (?:clicking|acting|operating)|do not (?:click|act|operate))/iu;

const SCREEN_OBSERVATION_INTENT_RE =
  /(?:\u5c4f\u5e55\u4e0a|\u5c4f\u5e55\u4e2d|\u770b\u5c4f\u5e55|\u770b\u4e00?\u4e0b\u5c4f\u5e55|\u770b\u770b\u5c4f\u5e55|\u5f53\u524d\u7a97\u53e3|\u8bf7?\u5708\u51fa|\u5e2e\u6211\u5708|\u6807\u51fa|\u9ad8\u4eae|\u5728\u5c4f\u5e55|\u5f53\u524d\u9875\u9762)|\b(?:on (?:my |the )?screen|on[- ]screen|current window|circle|highlight|read (?:.*?\s+)?on (?:my |the )?screen|read (?:my |the )?screen|look at (?:my |the )?screen|check (?:my |the )?screen|inspect (?:my |the )?screen)\b/iu;

/**
 * Deterministic check for whether an utterance asks to inspect, read, or
 * visually annotate the live screen (requires Screen Recording, not necessarily
 * Accessibility actuation).
 */
export function hasScreenObservationIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (
    isAmbientBackchannelOrNonCommand(trimmed, false) ||
    isSpokenStop(trimmed, false) ||
    isSpokenContinue(trimmed) ||
    retractsSpokenAction(trimmed) ||
    CONVERSATIONAL_NON_ACTION_RE.test(trimmed) ||
    PERMISSION_OR_META_HOWTO_RE.test(trimmed)
  ) {
    return false;
  }
  return SCREEN_OBSERVATION_INTENT_RE.test(trimmed);
}

/**
 * Deterministic check for whether a final human voice transcript expresses an
 * explicit desktop GUI action or screen inspection request (used to prevent
 * false `missing_explicit_action_intent` denials when a Realtime LLM omits
 * `user_requested_action`, and to dispatch unambiguous GUI turns immediately on
 * final transcription without waiting 3-4s for cloud LLM tool-call generation).
 */
export function hasExplicitDesktopActionIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (
    isAmbientBackchannelOrNonCommand(trimmed, false) ||
    isSpokenStop(trimmed, false) ||
    isSpokenContinue(trimmed) ||
    retractsSpokenAction(trimmed) ||
    CONVERSATIONAL_NON_ACTION_RE.test(trimmed) ||
    PERMISSION_OR_META_HOWTO_RE.test(trimmed)
  ) {
    return false;
  }
  const effective = extractEffectiveSpokenInstruction(trimmed);
  if (
    PERMISSION_OR_META_HOWTO_RE.test(effective) ||
    READONLY_SCREEN_OVERRIDE_RE.test(effective)
  ) {
    return false;
  }
  return (
    ZH_EXPLICIT_DESKTOP_ACTION_RE.test(effective) ||
    EN_EXPLICIT_DESKTOP_ACTION_RE.test(effective)
  );
}

/** A weak STOP can be contradicted by an explicit replacement instruction.
 * Inspect the last clause only for positive evidence. Pass the entire final
 * to the planner so the rejected target and any constraints remain visible. */
export function hasSpokenReplacement(text: string): boolean {
  if (text.length > 256 || retractsSpokenAction(text)) return false;
  const spoken = text
    .normalize("NFKC")
    .trim()
    .replace(/[.!。]+$/u, "");
  const correction =
    /^[啊呃哦嗯,\s]*(?:不是|不对|说错了|我是说|(?:no|wait no|actually no)\b)/iu.exec(
      spoken,
    );
  if (!correction) return false;
  const rest = spoken.slice(correction[0].length);
  // Never turn a prohibition, retraction, quotation or question into input.
  if (
    /[“”"'‘’「」?]|不|别|停|取消|算了|等一下|结束|麦克风|关麦|吗|\b(?:no|not|never|stop|pause|cancel|abort|halt|wait|forget)\b/iu.test(
      rest,
    ) ||
    /输入|搜索|写下|复制|粘贴|翻译|发送|告诉他|\b(?:type|search|write|copy|paste|translate|send)\b/iu.test(
      rest,
    )
  )
    return false;
  // A separate affirmative clause is required. “不是打开” alone negates 打开.
  const clauses = rest.split(/[,。.!]+/u);
  if (clauses.length < 2) return false;
  const last = clauses.at(-1)?.trim();
  if (!last) return false;
  return (
    hasExplicitDesktopActionIntent(last) ||
    /^(?:你|请你)?(?:赶紧|赶快|马上|立刻|快点?|帮我)把.{2,40}(?:了|掉|起来|好)$/u.test(
      last,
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
 * Text-only language-agnostic voice pre-router. Tracks continuous dictation
 * mode and fails safe to `{ intent: "look" }` on any timeout, error, or
 * malformed output.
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

  get isConfigured(): boolean {
    if (this.#model) return true;
    const fallback = this.#getFallbackAdapter?.();
    return Boolean(
      fallback &&
      fallback.provider !== "fake" &&
      fallback.provider !== "codex-cli",
    );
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
      const ABORT_SENTINEL = Symbol("voice_router_aborted");
      let onRaceAbort: (() => void) | undefined;
      const abortPromise = new Promise<typeof ABORT_SENTINEL>((resolve) => {
        if (timeoutAbort.signal.aborted) {
          resolve(ABORT_SENTINEL);
          return;
        }
        onRaceAbort = () => resolve(ABORT_SENTINEL);
        timeoutAbort.signal.addEventListener("abort", onRaceAbort, {
          once: true,
        });
      });
      const classifyPromise = routerModel.classify(
        payload,
        VOICE_ROUTER_SYSTEM_PROMPT,
        timeoutAbort.signal,
      );
      // Prevent unhandled rejection if an abort-ignoring provider rejects later.
      classifyPromise.catch(() => {});
      const raw = await Promise.race([classifyPromise, abortPromise]);
      if (onRaceAbort) {
        timeoutAbort.signal.removeEventListener("abort", onRaceAbort);
      }
      if (raw === ABORT_SENTINEL || timeoutAbort.signal.aborted) {
        return fallback();
      }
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
    if (
      !adapter ||
      adapter.provider === "fake" ||
      adapter.provider === "codex-cli"
    )
      return undefined;
    return createVoiceRouterFromModelAdapter(adapter);
  }
}
