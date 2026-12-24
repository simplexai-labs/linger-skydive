import type { VoicePartialData } from "../protocol/types.js";

// Only affirmative, whole clauses may yield preparatory actions. Never turn
// a substring of a URL, a dictation, or a quoted example into an OS command.
const apps = new Map<string, string>([
  ["\u65e5\u5386", "Calendar"],
  ["calendar", "Calendar"],
  ["\u5907\u5fd8\u5f55", "Notes"],
  ["notes", "Notes"],
  ["\u8ba1\u7b97\u5668", "Calculator"],
  ["calculator", "Calculator"],
  ["\u8bbf\u8fbe", "Finder"],
  ["finder", "Finder"],
  ["\u90ae\u4ef6", "Mail"],
  ["mail", "Mail"],
  ["\u5fae\u4fe1", "WeChat"],
  ["wechat", "WeChat"],
  ["\u98de\u4e66", "Lark"],
  ["lark", "Lark"],
  ["safari", "Safari"],
  ["\u6d4f\u89c8\u5668", "Google Chrome"],
  ["\u8c37\u6b4c\u6d4f\u89c8\u5668", "Google Chrome"],
  ["chrome", "Google Chrome"],
  ["google chrome", "Google Chrome"],
  ["vs code", "Visual Studio Code"],
  ["visual studio code", "Visual Studio Code"],
]);
// Reuse the exact local aliases when building the closed-set model question.
export const voiceAppCriteria: Readonly<Record<string, string>> =
  Object.fromEntries(
    [...new Set(apps.values())].map((app) => [
      app,
      [...apps]
        .filter(([, name]) => name === app)
        .map(([alias]) => alias)
        .join(" / "),
    ]),
  );
// Closed-set grounding for less literal requests. The classifier still has
// to decide if this is a launch. Never select a name by substring or list order.
export function indirectVoiceApp(raw: string): string | undefined {
  if (raw.length > 128) return;
  const text = raw
    .trim()
    .replace(/[。.!！]+$/u, "")
    .trim();
  const name =
    /^(?:(?:\u8bf7|\u9ebb\u70e6\u4f60?|\u5e2e\u6211|\u7ed9\u6211|\u80fd\u4e0d\u80fd|\u53ef\u4ee5|\u5e2e\u5fd9|\u8bf7\u4f60|\u5148)\s*){0,3}(?:\u628a|\u5c06)?\s*(.+?)\s*(?:\u6253\u5f00|\u542f\u52a8|\u8c03\u51fa\u6765|\u8c03\u5230\u524d\u53f0|\u5207\u5230\u524d\u53f0|\u5524\u8d77)(?:\u4e00\u4e0b)?(?:\u597d\u5417|\u5427|\u5417)?$/u.exec(
      text,
    )?.[1] ??
    /^(?:(?:\u8bf7|\u9ebb\u70e6\u4f60?|\u5e2e\u6211|\u7ed9\u6211|\u80fd\u4e0d\u80fd|\u53ef\u4ee5|\u8bf7\u4f60|\u5148)\s*){1,3}(?:\u6253\u5f00|\u542f\u52a8|\u8c03\u51fa|\u5207\u5230|\u5524\u8d77)\s*(.+?)$/u.exec(
      text,
    )?.[1] ??
    /^(?:can you |could you |would you |please )?(?:please )?(?:bring up|pull up|switch to|open|launch) (.+?)$/iu.exec(
      text,
    )?.[1];
  return name ? apps.get(name.trim().toLowerCase()) : undefined;
}

// A new verb immediately after a *known, complete* app target also
// separates clauses when the recognizer emits no punctuation.
function markAppBoundary(text: string): string {
  const match =
    /^((?:\u8bf7(?:\u5e2e\u6211)?|\u5e2e\u6211)?(?:\u6253\u5f00|\u542f\u52a8|\u5207\u6362\u5230|\u5207\u5230)\s*)(.+?)(\u5e2e\u6211(?:\u67e5|\u627e|\u641c|\u770b)|\u67e5\u627e|\u641c\u7d22|\u67e5\u770b|\u627e\u4e00\u4e0b|\u770b\u770b|\u663e\u793a)(.+)$/u.exec(
      text,
    );
  if (!match || !apps.has(match[2]!.trim().toLowerCase())) return text;
  return match[1]! + match[2]! + "，" + match[3]! + match[4]!;
}

const boundary =
  /(?:[，,。；;、]+|\u7136\u540e|\u63a5\u7740|\u518d(?=\u5e2e|\u628a|\u67e5|\u6253|\u641c|\u70b9|\u627e|\u770b)|\b(?:and then|and|then)\b)\s*/iu;
const correction =
  /(?:\u4e0d\u5bf9(?!\u52b2)|\u8bf4\u9519\u4e86|\u6539\u6210|\u6362\u6210|\u6362\u5230|\u6539\u4e3a|\u5e94\u8be5\u662f|\b(?:actually|instead|i meant|switch to)\b)[\s,，。]*/iu;
const unsafe =
  /[「」“”"‘’]|\u4e0d\u8981|\u522b|\u4e0d\u8bb8|\u7981\u6b62|\u4e0d\u7528|\u5047\u5982|\u5982\u679c|\u8f93\u5165|\u542c\u5199|\u5199\u4e0b|\u8f6c\u8ff0|\u4ed6\u8bf4|\u5979\u8bf4|\u53d6\u6d88|\u6682\u505c|\u505c\u6b62|\u7b49\u4e00\u4e0b|\u7b49\u4f1a|\u5148\u505c|\u4e0d\u662f|\u522b\u53d1|(?:^|\s)(?:no|not|never|stop|cancel|wait|don't|do not|type|dictate|if)\b/iu;
const clean = (s: string) =>
  s
    .trim()
    .replace(/[\s,.!?，。！？]+$/gu, "")
    .trim();

export type Prep =
  | { kind: "app"; app: string }
  | { kind: "search"; label: string };
export interface VoiceClause {
  control: "stop" | "hold" | "listen";
  corrected: boolean;
  prep?: Prep;
  rest: string;
  text: string;
}

// An interruption can arrive on its own or in the same packet as the
// replacement. Only match the beginning of a spoken command.
function interruptionTail(text: string): string | undefined {
  const cue =
    /^(?:(?:please\s+)?(?:i(?:'ve)?\s+changed\s+my\s+mind\b|never\s+mind\b|hold\s+on\b(?!\s+to\b)|wait\b(?!\s+(?:for|until|to)\b)|stop(?=$|[,.:;!?\u2013\u2014-]))|\u8bf7?(?:\u7b49\u4e00\u4e0b|\u7b49\u4e00\u7b49|\u7b49\u7b49(?!\u7b49|\u770b)|\u5148\u505c\u4e00\u4e0b|\u5148\u505c|\u505c\u4e00\u4e0b|\u6682\u505c\u4e00\u4e0b|\u6682\u505c|\u4e0d\u5bf9))/iu.exec(
      text,
    );
  return cue &&
    !/^(?:\u4e0d\u5bf9\u52b2|\u7b49\u7b49\u770b|\u6682\u505c\u64ad\u653e|\u6682\u505c\u97f3\u4e50)/u.test(
      text,
    )
    ? text
        .slice(cue[0].length)
        .replace(/^[\s,，。.!！?？:：;；、\u2013\u2014-]+/u, "")
    : undefined;
}

export function readVoiceClause(raw: string): VoiceClause {
  const text = markAppBoundary(clean(raw));
  const result: VoiceClause = {
    control: "listen",
    corrected: false,
    text,
    rest: "",
  };
  if (
    /^(?:\u8bf7|\u5e2e\u6211)?(?:\u505c|\u505c\u6b62(?:\u64cd\u4f5c)?|\u505c\u4e0b|\u53d6\u6d88(?:\u64cd\u4f5c)?|\u7b97\u4e86|stop(?: skydive)?|cancel|abort)$/iu.test(
      text,
    )
  )
    return { ...result, control: "stop" };
  const tail = interruptionTail(text);
  if (tail !== undefined) {
    if (!tail) return { ...result, control: "hold", corrected: true };
    // Preserve the entire replacement for the planner. Only a standalone
    // known preparation may bypass it. Don't authorize a nested quotation.
    if (
      interruptionTail(tail) === undefined &&
      /^(?:(?:\u8bf7|\u5e2e\u6211|\u5148|\u518d|please\s+)){0,3}(?:\u6253\u5f00|\u542f\u52a8|\u5207\u5230|\u5207\u6362\u5230|open\s|launch\s|focus\s|\u70b9\u51fb\u641c\u7d22\u6846)/iu.test(
        tail,
      )
    ) {
      const next = readVoiceClause(tail.replace(/^(?:\u5148|\u518d)/u, ""));
      if (next.prep && !next.rest) return { ...next, corrected: true };
    }
    return { ...result, corrected: true };
  }
  if (
    /^(?:\u8f93\u5165|\u5199\u4e0b|\u542c\u5199|\u8bf7(?:\u5e2e\u6211)?\u8f93\u5165|type\b|dictate\b)/iu.test(
      text,
    ) ||
    /[「」“”"‘’]/u.test(text)
  )
    return result;
  const replacement =
    /^(?:\u4e0d\u8981|\u522b|\u4e0d\u662f|\u5148\u522b)(?:\u6253\u5f00|\u5207\u5230)?[^，,。]+[，,。]\s*(?:\u8bf7|\u5e2e\u6211)?(?:\u6362\u6210|\u6539\u6210|\u6253\u5f00|\u5207\u5230)\s*([^，,。]+)$/u.exec(
      text,
    );
  if (replacement) {
    const app = apps.get(replacement[1]!.trim().toLowerCase());
    if (app) return { ...result, corrected: true, prep: { kind: "app", app } };
  }
  const pieces = text.split(correction);
  const corrected = pieces.length > 1;
  const last = pieces.at(-1)!.trim();
  if (
    /(?:^|[，,。 ]|\u7136\u540e)(?:\u7b49\u4e00\u4e0b|\u5148\u505c|\u505c\u4e00\u4e0b|\u7b49\u7b49|\u6682\u505c|\u5148\u522b|\u4e0d\u5bf9|wait|stop|hold on)$/iu.test(
      text,
    ) ||
    (corrected && !last) ||
    /^(?:\u4e0d\u8981|\u522b|\u4e0d\u662f|\u5148\u522b|don't\b|do not\b)[^，,。；;]*$/iu.test(
      text,
    )
  ) {
    return { ...result, control: "hold", corrected: true };
  }
  // Preserve an already opened app when a correction only edits the tail.
  const firstBoundary = boundary.exec(text);
  const firstCorrection = correction.exec(text);
  if (
    firstBoundary &&
    (!firstCorrection || firstBoundary.index < firstCorrection.index)
  ) {
    const first = readVoiceClause(text.slice(0, firstBoundary.index));
    const tail = clean(
      text
        .slice(firstBoundary.index + firstBoundary[0].length)
        .replace(
          /^(?:\u7136\u540e|\u63a5\u7740|\u518d|and then\b|then\b)\s*/iu,
          "",
        ),
    );
    if (
      first.prep &&
      tail &&
      !/^(?:\u4e0d\u5bf9|\u8bf4\u9519\u4e86|\u6539\u6210|\u6539\u4e3a|\u6362\u6210|\u4e0d\u662f|\u4e0d\u8981|\u522b\u6253\u5f00|actually|instead)/iu.test(
        tail,
      )
    ) {
      return {
        ...result,
        prep: first.prep,
        rest: tail,
        corrected: corrected || unsafe.test(tail),
      };
    }
  }
  if (unsafe.test(text))
    return {
      ...result,
      corrected:
        corrected ||
        /\u4e0d\u8981|\u522b|\u4e0d\u662f|\u6682\u505c|\u53d6\u6d88|\u505c\u6b62|\u7b49\u4e00\u4e0b/u.test(
          text,
        ),
    };
  const part = corrected ? last : text;
  const split = boundary.exec(part);
  const head = (split ? part.slice(0, split.index) : part)
    .normalize("NFKC")
    .trim()
    .replace(/^(?:\u8bf7(?:\u5e2e\u6211)?|\u5e2e\u6211|please\s+)\s*/iu, "");
  const rest = split
    ? clean(
        part
          .slice(split.index + split[0].length)
          .replace(
            /^(?:\u7136\u540e|\u63a5\u7740|\u518d|and then\b|then\b)\s*/iu,
            "",
          ),
      )
    : "";
  const open =
    /^(?:\u6253\u5f00|\u5207\u6362\u5230|\u5207\u5230|\u542f\u52a8|open\s+|launch\s+)\s*(.+)$/iu.exec(
      head,
    );
  const revisingApp =
    corrected &&
    /^(?:\u8bf7|\u5e2e\u6211|please\s+)?(?:\u6253\u5f00|\u542f\u52a8|\u5207\u5230|\u5207\u6362\u5230|open\s+|launch\s+)/iu.test(
      text,
    );
  const app =
    !corrected || revisingApp
      ? apps.get((open?.[1] ?? (revisingApp ? head : "")).trim().toLowerCase())
      : undefined;
  if (app)
    return {
      ...result,
      corrected,
      prep: { kind: "app", app },
      rest,
      text: part,
    };
  // Even with visual grounding the only permissible target is a search field.
  if (
    !corrected &&
    /^(?:\u70b9(?:\u51fb|\u4e00\u4e0b)?|\u805a\u7126|\u9009\u4e2d|focus\s+|click\s+)(?:\u5de6\u8fb9\u7684?|\u53f3\u8fb9\u7684?|\u4e0a\u9762(?:\u7684)?|the\s+)?(?:\u641c\u7d22\u6846|search (?:box|field))$/iu.test(
      head,
    )
  )
    return { ...result, prep: { kind: "search", label: head }, rest };
  return { ...result, corrected };
}

// Correct a date without discarding the person or the rest of the goal.
// For other edits keep the full context for the normal planner.
export function reviseWeekday(text: string, prior?: string): string {
  if (/\u8f93\u5165|\u542c\u5199|\u5199\u4e0b|[“”"「」]/u.test(text))
    return text;
  const change =
    /(?:\u4e0d\u5bf9[,，。\s]*(?:\u6539\u6210|\u6539\u4e3a|\u6362\u6210|\u662f)?|\u6539\u6210|\u6539\u4e3a|\u6362\u6210)\s*((?:\u5468|\u661f\u671f)[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929])(?:\u7684)?/u.exec(
      text,
    );
  if (!change) return text;
  const before =
    clean(
      text.slice(0, change.index).replace(/\u4e0d\u5bf9[，,。\s]*$/u, ""),
    ) || prior;
  if (
    !before ||
    (before.match(
      /(?:\u5468|\u661f\u671f)[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]/gu,
    )?.length ?? 0) !== 1 ||
    /\u8f93\u5165|\u542c\u5199|[“”"「」]/u.test(before)
  )
    return text;
  return (
    before.replace(
      /(?:\u5468|\u661f\u671f)[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]/u,
      change[1]!,
    ) + text.slice(change.index + change[0].length)
  );
}

export function finalVoiceClause(
  text: string,
  previous?: string,
  dispatchedKey?: string,
): VoiceClause {
  // Cohere sometimes revises the opening verb to a homophone at final.
  // Only reconcile an already dispatched app. Never authorize a new action.
  if (
    dispatchedKey &&
    text.startsWith("\u5927\u5f00") &&
    !correction.test(text)
  ) {
    const match = readVoiceClause("\u6253\u5f00" + text.slice(2));
    if (
      match.prep?.kind === "app" &&
      JSON.stringify(match.prep) === dispatchedKey
    )
      return match;
  }
  if (previous && readVoiceClause(previous).prep?.kind === "app") {
    const change =
      /^(?:\u4e0d\u5bf9[，,\s]*)?(?:\u6539\u6210|\u6362\u6210|\u6539\u4e3a)\s*/u.exec(
        text,
      );
    if (change) {
      const amended = readVoiceClause(
        "\u6253\u5f00" + text.slice(change[0].length),
      );
      if (amended.prep?.kind === "app") return { ...amended, corrected: true };
    }
  }
  return readVoiceClause(text);
}

export class ClauseTracker {
  #id = 0;
  #revision = 0;
  #closed = false;
  #start = 0;
  #samples = 0;
  #key = "";
  #end = 0;

  get currentId(): number {
    return this.#id;
  }
  close(id = this.#id): boolean {
    if (id < this.#id || (id === this.#id && this.#closed)) return false;
    this.#id = id;
    this.#closed = true;
    return true;
  }

  accept(s: VoicePartialData, source: "native" | "pcm" = "native") {
    const fresh = s.utterance_id > this.#id;
    if (
      !fresh &&
      (s.utterance_id !== this.#id ||
        this.#closed ||
        s.revision <= this.#revision ||
        s.audio_end_ms < this.#end)
    )
      return;
    const clause = readVoiceClause(s.text);
    const key =
      clause.prep && !(clause.corrected && clause.rest)
        ? JSON.stringify(clause.prep)
        : "";
    const changed = fresh || this.#key !== key;
    if (changed) {
      this.#start = s.audio_end_ms;
      this.#samples = 1;
    } else if (s.audio_end_ms > this.#end) {
      this.#samples++;
    }
    // Re-decoding the same bare app across a short pause can precede
    // "actually ...". Ask for one more snapshot unless the clause advanced.
    const barePcmApp =
      source === "pcm" &&
      clause.prep?.kind === "app" &&
      !clause.corrected &&
      !clause.rest &&
      !boundary.test(clause.text);
    this.#id = s.utterance_id;
    this.#closed = false;
    this.#revision = s.revision;
    this.#end = s.audio_end_ms;
    this.#key = key;
    return {
      clause,
      changed,
      fresh,
      key,
      stable:
        !!key &&
        s.audio_end_ms - this.#start >= 160 &&
        (!barePcmApp || this.#samples >= 3),
    };
  }
}
