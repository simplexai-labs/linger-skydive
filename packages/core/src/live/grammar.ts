/**
 * Streaming line parser for the live action grammar (spec §5).
 *
 * The Fast gear emits one command per line. `feed()` returns every command
 * whose line became complete with the given delta so the loop can dispatch it
 * while the rest of the reply is still streaming. Comments (`# …`) are kept
 * aside for the ledger, unknown lines are reported as parse errors, and
 * presentation noise (bullets, numbering, backticks, fences, XML-ish tags,
 * CRLF, reasoning blocks) is tolerated.
 */

import { isProtectedInstantAppTarget } from "../voice/speculative-preact.js";
import { normalizeLiveTargetOs, type LiveTargetOs } from "./prompts.js";

export { isProtectedInstantAppTarget };
import type {
  LiveCommand,
  LiveCommandArgValue,
  LiveCommandKind,
  LiveGrammarParser,
  LiveParseError,
} from "./types.js";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const LIVE_COLOR_PALETTE = [
  "coral",
  "rose",
  "amber",
  "gold",
  "sky",
  "mint",
  "violet",
  "white",
  "ink",
] as const;

export type LiveColorName = (typeof LIVE_COLOR_PALETTE)[number];

export const LIVE_DEFAULT_COLOR: LiveColorName = "coral";

/**
 * Maps common CSS / natural-language color names to the 9 canonical live
 * palette colors (`coral`, `rose`, `amber`, `gold`, `sky`, `mint`, `violet`,
 * `white`, `ink`).
 */
export const LIVE_COLOR_ALIASES: Readonly<Record<string, LiveColorName>> =
  Object.freeze({
    red: "coral",
    crimson: "coral",
    salmon: "coral",
    tomato: "coral",
    scarlet: "coral",
    pink: "rose",
    magenta: "rose",
    fuchsia: "rose",
    hotpink: "rose",
    orange: "amber",
    tangerine: "amber",
    yellow: "gold",
    blue: "sky",
    cyan: "sky",
    aqua: "sky",
    teal: "sky",
    azure: "sky",
    navy: "sky",
    indigo: "sky",
    green: "mint",
    lime: "mint",
    emerald: "mint",
    olive: "mint",
    purple: "violet",
    lavender: "violet",
    plum: "violet",
    lilac: "violet",
    black: "ink",
    gray: "ink",
    grey: "ink",
    charcoal: "ink",
    slate: "ink",
    silver: "ink",
    dark: "ink",
    white: "white",
  });

export const LIVE_WAIT_MIN_MS = 50;
export const LIVE_WAIT_MAX_MS = 2500;
export const LIVE_HOLD_KEY_MIN_MS = 50;
export const LIVE_HOLD_KEY_MAX_MS = 10_000;
export const LIVE_VISUAL_PRIMITIVE_MIN_TIMEOUT_MS = 100;
export const LIVE_VISUAL_PRIMITIVE_MAX_TIMEOUT_MS = 10_000;
export const LIVE_VISUAL_PRIMITIVE_DEFAULT_TIMEOUT_MS = 2_000;
export const LIVE_VISUAL_PRIMITIVE_MIN_HOLD_MS = 18;
export const LIVE_VISUAL_PRIMITIVE_MAX_HOLD_MS = 1_000;

export const LIVE_GRAMMAR_VERBS = [
  "say",
  "answer",
  "ask",
  "refuse",
  "open_app",
  "open_url",
  "switch_display",
  "window",
  "move",
  "click",
  "double_click",
  "right_click",
  "drag",
  "mouse_down",
  "mouse_up",
  "scroll",
  "type",
  "press",
  "hotkey",
  "hold_key",
  "hold_until",
  "trigger_once",
  "key_down",
  "key_up",
  "wait",
  "stroke",
  "circle",
  "ellipse",
  "box",
  "arrow",
  "pen",
  "marker",
  "label",
  "caption",
  "clear",
  "escalate",
  "noop",
  "done",
] as const;

export type LiveGrammarVerb = (typeof LIVE_GRAMMAR_VERBS)[number];

const VERB_SET: ReadonlySet<string> = new Set<string>(LIVE_GRAMMAR_VERBS);

/** Verbs that change held pointer/key state and need a `release all` safety net. */
export const LIVE_HELD_INPUT_VERBS: ReadonlySet<string> = new Set([
  "mouse_down",
  "mouse_up",
  "hold_key",
  "hold_until",
  "key_down",
  "key_up",
  "hold",
]);

/**
 * Verbs a speculative (partial-speech) run may execute (spec §9.3.3).
 * `circle` / `ellipse` are only safe in their overlay form (with `color=`).
 */
export const LIVE_SPECULATIVE_SAFE_VERBS: ReadonlySet<string> = new Set([
  "say",
  "open_app",
  "open_url",
  "switch_display",
  "window",
  "move",
  "scroll",
  "wait",
  "noop",
  "clear",
  "caption",
  "label",
  "pen",
  "marker",
  "circle",
  "ellipse",
  "box",
  "arrow",
]);

const VERB_ALIASES: Readonly<Record<string, LiveGrammarVerb>> = {
  double: "double_click",
  doubleclick: "double_click",
  dblclick: "double_click",
  rightclick: "right_click",
  leftclick: "click",
  mouseclick: "click",
  tap: "click",
  hover: "move",
  mousemove: "move",
  moveto: "move",
  swipe: "drag",
  openapp: "open_app",
  openurl: "open_url",
  switchdisplay: "switch_display",
  focus_display: "switch_display",
  focusdisplay: "switch_display",
  mousedown: "mouse_down",
  mouseup: "mouse_up",
  holdkey: "hold_key",
  keydown: "key_down",
  keyup: "key_up",
  hold: "key_down",
  release: "key_up",
  key: "press",
  keypress: "press",
  presskey: "press",
  shortcut: "hotkey",
  combo: "hotkey",
  write: "type",
  input: "type",
  typetext: "type",
  sleep: "wait",
  reply: "say",
  popup: "say",
  speak: "say",
  plan: "escalate",
  finish: "done",
  complete: "done",
  pass: "noop",
  path: "stroke",
  drawpath: "stroke",
  draw: "pen",
  inkpen: "pen",
  line: "pen",
  polyline: "pen",
  curve: "pen",
  rect: "box",
  rectangle: "box",
  highlight: "marker",
  inkmarker: "marker",
  annotate: "label",
  subtitle: "caption",
  clearink: "clear",
  clearoverlay: "clear",
  cleardraw: "clear",
};

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

export function isLiveGuiCommand(cmd: LiveCommand): boolean {
  return cmd.kind === "gui";
}

/** Single-line non-action terminal speech verbs (`answer` / `ask` / `refuse`). */
export function isTerminalReplyVerb(
  verb: string,
): verb is "answer" | "ask" | "refuse" {
  return verb === "answer" || verb === "ask" || verb === "refuse";
}

/** GUI command other than a pure wait (spec §9.5 post-action fresh frame). */
export function isLivePointerOrKeyboardAction(cmd: LiveCommand): boolean {
  return cmd.kind === "gui";
}

export function isLiveSpeculativeSafe(cmd: LiveCommand): boolean {
  if (!LIVE_SPECULATIVE_SAFE_VERBS.has(cmd.verb)) return false;
  if (cmd.verb === "circle" || cmd.verb === "ellipse") {
    return cmd.kind === "overlay";
  }
  return true;
}

/** +1 when the command presses and holds, -1 when it releases, 0 otherwise. */
export function liveHeldInputDelta(cmd: LiveCommand): -1 | 0 | 1 {
  if (
    cmd.verb === "mouse_down" ||
    cmd.verb === "key_down" ||
    cmd.verb === "hold"
  ) {
    return 1;
  }
  if (
    cmd.verb === "mouse_up" ||
    cmd.verb === "key_up" ||
    cmd.verb === "release"
  ) {
    return -1;
  }
  return 0;
}

export function isLivePaletteColor(value: string): value is LiveColorName {
  return (LIVE_COLOR_PALETTE as readonly string[]).includes(value);
}

/**
 * Resolves a canonical palette color or common CSS color alias to its
 * canonical `LiveColorName`, returning `undefined` for unrecognized tokens.
 */
export function resolveLiveColorName(value: string): LiveColorName | undefined {
  const lower = value
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim()
    .toLowerCase();
  if (!lower) return undefined;
  if (isLivePaletteColor(lower)) return lower;
  return LIVE_COLOR_ALIASES[lower];
}

/** Quote a string argument so it round-trips through the parser. */
export function quoteLiveArg(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ")}"`;
}

// ---------------------------------------------------------------------------
// Line normalisation
// ---------------------------------------------------------------------------

export type LiveLineOutcome =
  | { readonly type: "command"; readonly command: LiveCommand }
  | { readonly type: "comment"; readonly text: string }
  | { readonly type: "error"; readonly error: LiveParseError }
  | { readonly type: "ignored" };

const FENCE_RE = /^(?:```|~~~)/;
const HR_RE = /^(?:---+|\*\*\*+|___+)$/;
const WHOLE_TAG_RE = /^<\/?[a-zA-Z_|\uFF5C][\w:|.\uFF5C-]*(?:\s[^<>]*)?\/?>$/;
const LEADING_TAGS_RE =
  /^(?:<\/?[a-zA-Z_|\uFF5C][\w:|.\uFF5C-]*(?:\s[^<>]*)?\/?>\s*)+/;
const TRAILING_TAGS_RE =
  /(?:\s*<\/?[a-zA-Z_|\uFF5C][\w:|.\uFF5C-]*(?:\s[^<>]*)?\/?>)+$/;
const DSML_INVOKE_INLINE_RE =
  /^<[|\uFF5C]DSML[|\uFF5C]\s*invoke\s+name=["']([A-Za-z_]+)["']\s*>?\s*/i;
const DSML_TAG_RE = /<\/?[|\uFF5C]DSML[|\uFF5C][^>]*>/gi;
const THINK_OPEN_RE = /<(think|thinking|reasoning)>/i;
const BULLET_RE = /^(?:[-*•+>]+\s+)+/;
const NUMBERING_RE = /^\(?\d{1,3}[.)]\s+/;
const ACTION_LABEL_RE = /^(?:action|command|cmd|step\s*\d*)\s*[:：]\s*/i;
const PROSE_COMMENT_PREFIX_RE =
  /^(?:thought|thinking|reasoning|observation|note|analysis|explanation|status)\s*[:：]/i;
const LEADING_CJK_RE =
  /^[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/u;
const FUNC_CALL_VERB_RE = /^([A-Za-z_][A-Za-z0-9_-]*)\((.*)\)$/;
const TOOL_CALL_JSON_RE = /^\{.*\}$/;

const STRING_ARG_VERBS: ReadonlySet<LiveGrammarVerb> = new Set<LiveGrammarVerb>(
  ["type", "say", "answer", "ask", "refuse", "done", "escalate"],
);

function isContractionWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
}

function isSingleQuoteOpenBoundary(src: string, index: number): boolean {
  if (index === 0) return true;
  const prev = src[index - 1]!;
  return /[\s=+([{,;]/.test(prev);
}

function findClosingSingleQuote(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (ch === "'" && !isContractionWordChar(src[i + 1])) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function startsWithQuotedOrKeyedArg(rawRest: string): boolean {
  const rest = normalizeQuotes(rawRest.trimStart());
  if (!rest) return false;
  if (rest.startsWith('"')) return true;
  if (rest.startsWith("'") && findClosingSingleQuote(rest, 0) !== -1) {
    return true;
  }
  const keyEq = /^[a-zA-Z_][\w-]*=(.*)$/.exec(rest);
  if (keyEq?.[1]) {
    const val = keyEq[1];
    if (val.startsWith('"')) return true;
    if (val.startsWith("'") && findClosingSingleQuote(val, 0) !== -1) {
      return true;
    }
  }
  return false;
}

/**
 * Strips `# <note>` attached directly to a valid `wait <duration>` line before
 * markup handling so notes never trigger `invalid_ms` or emit extra commands.
 */
function stripWaitNote(rawLine: string): string {
  const line = rawLine.replace(/\r/g, "").replace(/\u00a0/g, " ").trim();
  const hash = line.indexOf("#");
  if (hash <= 0 || !/[ \t]/.test(line[hash + 1] ?? "")) return line;
  const prefix = line.slice(0, hash).trim();
  const match = /^([a-z_]+)[ \t]+(.+)$/i.exec(prefix);
  return match &&
    resolveVerb(match[1]!) === "wait" &&
    parseWaitMs(match[2]!) !== undefined
    ? prefix
    : line;
}

/**
 * Strips trailing `# ...` inline comments outside single/double-quoted strings
 * while preserving `#RRGGBB` hex color literals and `#` inside unquoted
 * string-argument verbs (`type C# item #2`, `say Step #1 done`).
 */
function stripInlineComment(src: string): string {
  const headMatch = /^([A-Za-z_][A-Za-z0-9_-]*)(?:\s+(.*))?$/.exec(src);
  if (headMatch?.[1]) {
    const verb = resolveVerb(headMatch[1]);
    const rest = headMatch[2] ?? "";
    if (
      verb &&
      STRING_ARG_VERBS.has(verb) &&
      rest.length > 0 &&
      !startsWithQuotedOrKeyedArg(rest)
    ) {
      return src;
    }
  }

  const normQuotes = normalizeQuotes(src);
  let i = 0;
  while (i < src.length) {
    const ch = normQuotes[i]!;
    if (ch === '"') {
      i += 1;
      while (i < src.length) {
        if (normQuotes[i] === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (normQuotes[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'" && isSingleQuoteOpenBoundary(normQuotes, i)) {
      const closeIdx = findClosingSingleQuote(normQuotes, i);
      if (closeIdx !== -1) {
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "#" && i > 0 && /\s/.test(src[i - 1]!)) {
      if (/^#[0-9a-f]{6}(?:\s|$)/i.test(src.slice(i))) {
        i += 1;
        continue;
      }
      return src.slice(0, i).trimEnd();
    }
    if (
      ch === "/" &&
      normQuotes[i + 1] === "/" &&
      i > 0 &&
      /\s/.test(src[i - 1]!) &&
      /\s/.test(src.slice(0, i).trim())
    ) {
      return src.slice(0, i).trimEnd();
    }
    i += 1;
  }
  return src;
}

function stripStrayThinkCloseOutsideQuotes(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#") || THINK_OPEN_RE.test(line)) {
    return line;
  }
  const tagRe = /<\/(?:think|thinking|reasoning)>/gi;
  const match = tagRe.exec(line);
  if (!match) return line;
  const norm = normalizeQuotes(line);
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < match.index; i += 1) {
    const ch = norm[i]!;
    if (inDouble) {
      if (ch === "\\" && i + 1 < match.index) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\" && i + 1 < match.index) {
        i += 1;
      } else if (ch === "'" && !isContractionWordChar(norm[i + 1])) {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (
      ch === "'" &&
      isSingleQuoteOpenBoundary(norm, i) &&
      findClosingSingleQuote(norm, i) !== -1
    ) {
      inSingle = true;
    }
  }
  if (inDouble || inSingle) return line;
  return line.slice(match.index + match[0].length);
}

const NATIVE_POINT_TAG_RE =
  /<[|\uFF5C]point[|\uFF5C]>\s*(?:[[({]+\s*)?(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)(?:\s*[\])}]+)?\s*<(?:\/[|\uFF5C]|[|\uFF5C]\/)point[|\uFF5C]>/gi;

/**
 * Unwraps model-native point tags (e.g. DeepSeek `<|point|>[[602,707]]<|/point|>`)
 * outside quoted strings and unquoted string-argument verbs (`type`/`say`/`done`/
 * `escalate`) into plain `x y` coordinates so live Fast-gear actions parse cleanly.
 */
function unwrapNativePointTagsOutsideQuotes(src: string): string {
  if (!/point/i.test(src) || !src.includes("<")) return src;
  const headMatch = /^([A-Za-z_][A-Za-z0-9_-]*)(?:\s+(.*))?$/.exec(src);
  if (headMatch?.[1]) {
    const verb = resolveVerb(headMatch[1]);
    const rest = headMatch[2] ?? "";
    if (
      verb &&
      STRING_ARG_VERBS.has(verb) &&
      rest.length > 0 &&
      !startsWithQuotedOrKeyedArg(rest)
    ) {
      return src;
    }
  }

  const normQuotes = normalizeQuotes(src);
  let out = "";
  let plainStart = 0;
  let i = 0;
  const flushPlain = (end: number): void => {
    if (end <= plainStart) return;
    out += src.slice(plainStart, end).replace(NATIVE_POINT_TAG_RE, "$1 $2");
  };

  while (i < src.length) {
    const ch = normQuotes[i]!;
    if (ch === '"') {
      flushPlain(i);
      const quoteStart = i;
      i += 1;
      while (i < src.length) {
        if (normQuotes[i] === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (normQuotes[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += src.slice(quoteStart, i);
      plainStart = i;
      continue;
    }
    if (ch === "'" && isSingleQuoteOpenBoundary(normQuotes, i)) {
      const close = findClosingSingleQuote(normQuotes, i);
      if (close !== -1) {
        flushPlain(i);
        out += src.slice(i, close + 1);
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushPlain(src.length);
  return out;
}

/**
 * Strips presentation noise from one raw line. Returns `undefined` when the
 * line carries nothing executable (blank, fence marker, bare tag).
 */
export function normalizeLiveLine(rawLine: string): string | undefined {
  let line = stripWaitNote(rawLine);
  if (!line) return undefined;
  if (FENCE_RE.test(line) || HR_RE.test(line)) return undefined;
  line = stripStrayThinkCloseOutsideQuotes(line).trim();
  if (!line) return undefined;
  if (line.includes("DSML")) {
    line = line.replace(DSML_INVOKE_INLINE_RE, "$1 ");
    line = line.replace(DSML_TAG_RE, "").trim();
  }
  if (!line || WHOLE_TAG_RE.test(line)) return undefined;
  for (let i = 0; i < 4; i += 1) {
    const before = line;
    line = line
      .replace(LEADING_TAGS_RE, "")
      .replace(TRAILING_TAGS_RE, "")
      .trim();
    line = line.replace(BULLET_RE, "").replace(NUMBERING_RE, "").trim();
    if (line.startsWith("**") && line.endsWith("**") && line.length > 4) {
      line = line.slice(2, -2).trim();
    }
    if (line.startsWith("`") && line.endsWith("`") && line.length >= 2) {
      line = line.replace(/^`+/, "").replace(/`+$/, "").trim();
    }
    line = line.replace(ACTION_LABEL_RE, "").trim();
    if (
      !line ||
      FENCE_RE.test(line) ||
      HR_RE.test(line) ||
      WHOLE_TAG_RE.test(line)
    ) {
      return undefined;
    }
    if (line === before) break;
  }
  if (!line) return undefined;
  line = unwrapNativePointTagsOutsideQuotes(line).trim();
  if (!line) return undefined;
  // Normalize function-call style like `click(500, 300)` when the callee is a known verb.
  const fnMatch = FUNC_CALL_VERB_RE.exec(line);
  if (fnMatch && resolveVerb(fnMatch[1]!) !== undefined) {
    line = `${fnMatch[1]} ${fnMatch[2]}`.trim();
  }
  return line || undefined;
}

// ---------------------------------------------------------------------------
// Tokeniser
// ---------------------------------------------------------------------------

interface Token {
  readonly text: string;
  readonly quoted: boolean;
  /** For `key=value` tokens. */
  readonly key?: string;
}

interface TokenizeResult {
  readonly tokens: Token[];
  readonly unterminatedQuote: boolean;
}

function readQuoted(
  src: string,
  start: number,
): { value: string; end: number; terminated: boolean } {
  // src[start] is the opening quote.
  const quote = src[start]!;
  let value = "";
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      const next = src[i + 1]!;
      if (next === "n") value += "\n";
      else if (next === "t") value += "\t";
      else value += next;
      i += 2;
      continue;
    }
    if (ch === quote && (quote !== "'" || !isContractionWordChar(src[i + 1]))) {
      return { value, end: i + 1, terminated: true };
    }
    value += ch;
    i += 1;
  }
  return { value, end: i, terminated: false };
}

const QUOTE_CHARS = new Set(['"', "\u201c", "\u201d"]);

function normalizeQuotes(src: string): string {
  return src
    .replace(/[\u201c\u201d\u201e]/g, '"')
    .replace(/[\u2018\u2019]/g, "'");
}

function hasMatchingSingleQuote(src: string, start: number): boolean {
  if (!isSingleQuoteOpenBoundary(src, start)) return false;
  return findClosingSingleQuote(src, start) !== -1;
}

function tokenize(input: string): TokenizeResult {
  const src = normalizeQuotes(input);
  const tokens: Token[] = [];
  let unterminatedQuote = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (QUOTE_CHARS.has(ch) || (ch === "'" && hasMatchingSingleQuote(src, i))) {
      const q = readQuoted(src, i);
      tokens.push({ text: q.value, quoted: true });
      if (!q.terminated) unterminatedQuote = true;
      i = q.end;
      continue;
    }
    // Bare word, possibly key=value with a quoted value.
    let j = i;
    let word = "";
    let key: string | undefined;
    let quotedValue = false;
    while (j < src.length && src[j] !== " " && src[j] !== "\t") {
      const c = src[j]!;
      if (c === "=" && key === undefined && /^[a-zA-Z_][\w-]*$/.test(word)) {
        key = word.toLowerCase();
        word = "";
        j += 1;
        if (
          j < src.length &&
          (QUOTE_CHARS.has(src[j]!) ||
            (src[j] === "'" && hasMatchingSingleQuote(src, j)))
        ) {
          const q = readQuoted(src, j);
          word = q.value;
          quotedValue = true;
          if (!q.terminated) unterminatedQuote = true;
          j = q.end;
          break;
        }
        continue;
      }
      if (
        word.endsWith("+") &&
        (QUOTE_CHARS.has(c) || (c === "'" && hasMatchingSingleQuote(src, j)))
      ) {
        const q = readQuoted(src, j);
        if (!q.terminated) unterminatedQuote = true;
        const seg =
          q.value.length > 0 && q.value.trim() === "" ? "space" : q.value;
        word += seg;
        j = q.end;
        continue;
      }
      word += c;
      j += 1;
    }
    tokens.push(
      key !== undefined
        ? { text: word, quoted: quotedValue, key }
        : { text: word, quoted: false },
    );
    i = j;
  }
  return { tokens, unterminatedQuote };
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

class ArgError extends Error {}

function parseNumberToken(text: string): number | undefined {
  let cleaned = text.replace(/^[([{]+|[)\]},;]+$/g, "").trim();
  if (/^[-+]?\d+(?:\.\d+)?\.$/.test(cleaned)) {
    cleaned = cleaned.slice(0, -1);
  }
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : undefined;
}

/** Split tokens like `100,200`, `100;200`, `100，200`, or `(100, 200)` into separate numeric tokens. */
function expandNumericTokens(tokens: readonly Token[]): Token[] {
  const out: Token[] = [];
  for (const token of tokens) {
    if (token.quoted || token.key !== undefined) {
      out.push(token);
      continue;
    }
    const stripped = token.text.replace(/[()[\]{}]/g, "");
    if (/^[-+\d.,;，]+$/.test(stripped) && /[,;，]/.test(stripped)) {
      for (const part of stripped.split(/[,;，]+/)) {
        if (part.trim()) out.push({ text: part.trim(), quoted: false });
      }
      continue;
    }
    if (stripped !== token.text && stripped.length > 0) {
      out.push({ text: stripped, quoted: false });
      continue;
    }
    if (stripped.length === 0) continue;
    out.push(token);
  }
  return out;
}

function intAt(tokens: readonly Token[], index: number, name: string): number {
  const token = tokens[index];
  if (!token) throw new ArgError(`missing_${name}`);
  const value = parseNumberToken(token.text);
  if (value === undefined) throw new ArgError(`invalid_${name}`);
  return Math.round(value);
}

/**
 * Parses an `(x, y)` coordinate pair, scaling fractional `0..1` decimals
 * (e.g. `0.52 0.38`) onto the `0..1000` normalized grid.
 */
function coordPairAt(
  tokens: readonly Token[],
  xIndex: number,
  yIndex: number,
  xName: string,
  yName: string,
): [number, number] {
  const xTok = tokens[xIndex];
  if (!xTok) throw new ArgError(`missing_${xName}`);
  const yTok = tokens[yIndex];
  if (!yTok) throw new ArgError(`missing_${yName}`);
  const fx = parseNumberToken(xTok.text);
  if (fx === undefined) throw new ArgError(`invalid_${xName}`);
  const fy = parseNumberToken(yTok.text);
  if (fy === undefined) throw new ArgError(`invalid_${yName}`);
  const round2NonNegZero = (n: number): number => {
    const rounded = Number(n.toFixed(2));
    return rounded === 0 ? 0 : rounded;
  };
  if (
    xTok.text.includes(".") &&
    yTok.text.includes(".") &&
    fx >= 0 &&
    fx <= 1 &&
    fy >= 0 &&
    fy <= 1
  ) {
    return [round2NonNegZero(fx * 1000), round2NonNegZero(fy * 1000)];
  }
  return [round2NonNegZero(fx), round2NonNegZero(fy)];
}

function pointNumberList(tokens: readonly Token[], from: number): number[] {
  const cleanedTokens: Token[] = [];
  for (let i = from; i < tokens.length; i += 1) {
    const raw = tokens[i]!.text.replace(/->|→/g, "").trim();
    if (!raw || /^[MLQCSZHV]$/i.test(raw)) continue;
    const stripped = /^[MLQCS][+-]?\d+(?:\.\d+)?$/i.test(raw)
      ? raw.slice(1)
      : raw;
    cleanedTokens.push({ text: stripped, quoted: false });
  }
  const values: number[] = [];
  for (let i = 0; i < cleanedTokens.length; i += 2) {
    if (i + 1 >= cleanedTokens.length) {
      const single = parseNumberToken(cleanedTokens[i]!.text);
      if (single === undefined) throw new ArgError("invalid_point");
      values.push(Math.round(single));
      break;
    }
    const [px, py] = coordPairAt(cleanedTokens, i, i + 1, "point", "point");
    values.push(px, py);
  }
  return values;
}

function formatRawToken(token: Token): string {
  return token.key !== undefined ? `${token.key}=${token.text}` : token.text;
}

function optionalTextArg(
  positional: readonly Token[],
  from: number,
): string | undefined {
  const rest = positional.slice(from);
  if (rest.length === 0) return undefined;
  const first = rest[0];
  if (first && first.quoted && first.key === undefined && rest.length === 1) {
    return first.text;
  }
  return rest.map(formatRawToken).join(" ");
}

function requiredTextArg(
  positional: readonly Token[],
  from: number,
  name: string,
): string {
  const value = optionalTextArg(positional, from);
  if (value === undefined) throw new ArgError(`missing_${name}`);
  return value;
}

function parseTtlMs(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s)?$/i.exec(text.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = match[2]?.toLowerCase();
  const ms =
    unit === "ms"
      ? value
      : unit === "s"
        ? value * 1000
        : value >= 100
          ? value
          : value * 1000;
  return Math.max(0, Math.round(ms));
}

function parseWaitMs(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s)?$/i.exec(text.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  return match[2]?.toLowerCase() === "s" ? value * 1000 : value;
}

function resolveColorToken(text: string): string | undefined {
  const canonical = resolveLiveColorName(text);
  if (canonical) return canonical;
  const lower = text
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim()
    .toLowerCase();
  if (/^#[0-9a-f]{6}$/i.test(lower)) return lower;
  return undefined;
}

function parseColor(text: string): string {
  return resolveColorToken(text) ?? LIVE_DEFAULT_COLOR;
}

function parseOnOff(text: string): boolean {
  return /^(?:on|true|yes|1)$/i.test(text.trim());
}

function applyOptions(
  args: Record<string, LiveCommandArgValue>,
  options: readonly Token[],
): void {
  for (const option of options) {
    const key = option.key!;
    const value = option.text;
    switch (key) {
      case "color":
      case "colour":
        args.color = parseColor(value);
        break;
      case "bg":
        args.bg = parseOnOff(value);
        break;
      case "width": {
        const cleaned = value.trim().replace(/px$/i, "");
        const width = parseNumberToken(cleaned);
        if (width !== undefined && width > 0) {
          args.width = Math.max(1, Math.round(width));
        }
        break;
      }
      case "ttl": {
        const ttl = parseTtlMs(value);
        if (ttl !== undefined) args.ttlMs = ttl;
        break;
      }
      case "text":
      case "label":
        args.text = value;
        break;
      default: {
        const numeric = parseNumberToken(value);
        args[key] = numeric !== undefined ? numeric : value;
      }
    }
  }
}

const KEY_TOKEN_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  spacebar: "space",
  空格: "space",
  空格键: "space",
  回车: "enter",
  回车键: "enter",
  退格: "backspace",
  退格键: "backspace",
  删除键: "delete",
  esc键: "escape",
  tab键: "tab",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  uparrow: "up",
  downarrow: "down",
  leftarrow: "left",
  rightarrow: "right",
  方向上: "up",
  方向下: "down",
  方向左: "left",
  方向右: "right",
});

function normalizeSingleKeyToken(token: Token): string {
  if (token.quoted && token.text.length > 0 && token.text.trim() === "") {
    if (token.text.includes("\t")) return "tab";
    if (token.text.includes("\n") || token.text.includes("\r")) return "enter";
    return "space";
  }
  if (token.quoted && /\+[ ]+$/.test(token.text)) {
    return token.text.replace(/\+[ ]+$/, "+space");
  }
  return token.text;
}

function normalizeKeyPart(rawPart: string): string {
  const trimmed = rawPart.trim();
  if (!trimmed) return "";
  const alias = KEY_TOKEN_ALIASES[trimmed.toLowerCase()];
  return alias ?? trimmed;
}

/** One horizontal and one vertical movement key, never a shortcut or modifier. */
export function movementPair(key: string): [string, string] | undefined {
  const keys = key
    .toLowerCase()
    .split("+")
    .map((part) => normalizeKeyPart(part).toLowerCase());
  if (keys.length !== 2) return undefined;
  const [first, second] = keys as [string, string];
  if (
    (/^[ad]$/.test(first) && /^[ws]$/.test(second)) ||
    (/^[ws]$/.test(first) && /^[ad]$/.test(second)) ||
    (/^(left|right)$/.test(first) && /^(up|down)$/.test(second)) ||
    (/^(up|down)$/.test(first) && /^(left|right)$/.test(second))
  )
    return [first, second];
  return undefined;
}

const DISALLOWED_VISUAL_COMBO_MODIFIERS = new Set([
  "cmd",
  "command",
  "meta",
  "super",
  "win",
  "ctrl",
  "control",
  "opt",
  "option",
  "alt",
  "fn",
  "function",
]);

/** Validates 1 key or (when `allowCombo`) 2 distinct safe non-shortcut keys for visual primitives. */
function normalizeVisualKeySpec(
  token: Token | undefined,
  allowCombo: boolean,
): string | undefined {
  if (!token) return undefined;
  const raw = normalizeKeyCombo([token]);
  if (!raw) return undefined;
  const parts = raw
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > (allowCombo ? 2 : 1)) {
    return undefined;
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (/^(mouse|key|name)$/i.test(lower)) return undefined;
    if (parts.length > 1 && DISALLOWED_VISUAL_COMBO_MODIFIERS.has(lower)) {
      return undefined;
    }
    if (seen.has(lower)) return undefined;
    seen.add(lower);
    normalized.push(part);
  }
  return normalized.join("+");
}

function normalizeKeyCombo(tokens: readonly Token[]): string {
  return tokens
    .map(normalizeSingleKeyToken)
    .join("")
    .split("+")
    .map(normalizeKeyPart)
    .filter(Boolean)
    .join("+");
}

// ---------------------------------------------------------------------------
// Verb parsers
// ---------------------------------------------------------------------------

interface ParsedArgs {
  readonly verb?: LiveGrammarVerb;
  readonly kind: LiveCommandKind;
  readonly args: Record<string, LiveCommandArgValue>;
}

function parsePositiveHoldMs(text: string): number | undefined {
  const parsed = parseWaitMs(text);
  if (parsed === undefined || !(parsed > 0)) return undefined;
  return parsed;
}

function clampHoldKeyMs(ms: number): number {
  return Math.min(
    LIVE_HOLD_KEY_MAX_MS,
    Math.max(LIVE_HOLD_KEY_MIN_MS, Math.round(ms)),
  );
}

function requirePointCount(points: number[], min: number): void {
  if (points.length < min || points.length % 2 !== 0) {
    throw new ArgError("invalid_point_list");
  }
}

function optionMap(options: readonly Token[]): Map<string, Token> {
  const map = new Map<string, Token>();
  for (const opt of options) {
    if (opt.key) map.set(opt.key, opt);
  }
  return map;
}

function positionalOrNamedCoords(
  numeric: readonly Token[],
  optMap: ReadonlyMap<string, Token>,
  names: readonly string[],
): Token[] {
  if (numeric.length >= names.length) return [...numeric];
  const out = [...numeric];
  for (let i = out.length; i < names.length; i += 1) {
    const found = optMap.get(names[i]!);
    if (found) out.push({ text: found.text, quoted: false });
  }
  return out;
}

/**
 * Matches strictly `[followed by] done ["<summary>"]` after a quoted `say`.
 * Returns `""` for bare `done`, the quoted summary string, or `undefined`.
 */
function matchInlineDoneTail(tail: readonly Token[]): string | undefined {
  const isBare = (t: Token | undefined, word: string): boolean =>
    !!t && !t.quoted && t.key === undefined && t.text.toLowerCase() === word;
  const doneIdx = isBare(tail[0], "done")
    ? 0
    : isBare(tail[0], "followed") &&
        isBare(tail[1], "by") &&
        isBare(tail[2], "done")
      ? 2
      : -1;
  if (doneIdx === -1) return undefined;
  const after = tail.slice(doneIdx + 1);
  if (after.length === 0) return "";
  if (after.length === 1 && after[0]!.quoted && after[0]!.key === undefined) {
    return after[0]!.text;
  }
  return undefined;
}

/**
 * Splits `say "<quoted>" [followed by] done ["<quoted>"]` into separate `say`
 * and `done` lines so trailing completion is neither swallowed nor spoken aloud.
 */
function splitInlineSayDone(
  rawLine: string,
): readonly [string, string] | undefined {
  const normalized = normalizeLiveLine(rawLine);
  if (!normalized || normalized.startsWith("#")) return undefined;
  const line = stripInlineComment(normalized);
  if (!line || line.startsWith("#")) return undefined;
  const { tokens, unterminatedQuote } = tokenize(line);
  if (unterminatedQuote || tokens.length < 3) return undefined;
  const [head, speech, ...tail] = tokens;
  if (
    !head ||
    head.quoted ||
    head.key !== undefined ||
    resolveVerb(head.text) !== "say" ||
    !speech?.quoted ||
    speech.key !== undefined ||
    speech.text.trim().length === 0
  ) {
    return undefined;
  }
  const doneSummary = matchInlineDoneTail(tail);
  if (doneSummary === undefined) return undefined;
  return [
    `say ${JSON.stringify(speech.text)}`,
    doneSummary ? `done ${JSON.stringify(doneSummary)}` : "done",
  ];
}

function parseVerbArgs(
  verb: LiveGrammarVerb,
  allRest: readonly Token[],
  positionalRaw: readonly Token[],
  options: readonly Token[],
): ParsedArgs {
  const numeric = expandNumericTokens(positionalRaw);
  const optMap = optionMap(options);
  const args: Record<string, LiveCommandArgValue> = {};
  switch (verb) {
    case "say":
    case "answer":
    case "ask":
    case "refuse": {
      const rawSay =
        positionalRaw.length > 0
          ? positionalRaw[0]!.quoted &&
            positionalRaw.length > 1 &&
            (/^(?:\+|;|&&|done)$/i.test(positionalRaw[1]!.text.trim()) ||
              matchInlineDoneTail(positionalRaw.slice(1)) !== undefined)
            ? positionalRaw[0]!.text
            : requiredTextArg(allRest, 0, "text")
          : (optMap.get("text")?.text ??
            optMap.get("message")?.text ??
            optMap.get("reason")?.text ??
            requiredTextArg(allRest, 0, "text"));
      args.text = rawSay
        .replace(
          /\s*(?:\+|;|&&)\s*done(?:\s+(?:"[^"]*"|'[^']*'|\S+))?\s*$/i,
          "",
        )
        .trim();
      return { kind: "reply", args };
    }
    case "open_app":
      args.app =
        positionalRaw.length > 0
          ? requiredTextArg(allRest, 0, "app")
          : (optMap.get("app")?.text ??
            optMap.get("text")?.text ??
            requiredTextArg(allRest, 0, "app"));
      return { kind: "gui", args };
    case "open_url":
      args.url =
        positionalRaw.length > 0
          ? requiredTextArg(allRest, 0, "url")
          : (optMap.get("url")?.text ??
            optMap.get("text")?.text ??
            requiredTextArg(allRest, 0, "url"));
      return { kind: "gui", args };
    case "switch_display": {
      const rawTarget = (
        positionalRaw[0]?.text ??
        optMap.get("display")?.text ??
        optMap.get("id")?.text ??
        "next"
      )
        .trim()
        .replace(/^#/, "");
      const asNum = Number(rawTarget);
      args.display =
        rawTarget.length > 0 && Number.isInteger(asNum) && asNum > 0
          ? asNum
          : "next";
      return { kind: "gui", args };
    }
    case "window": {
      const SNAP_POSITION_ALIASES: Readonly<Record<string, string>> = {
        left: "left",
        far_left: "left",
        left_edge: "left",
        leftmost: "left",
        right: "right",
        far_right: "right",
        right_edge: "right",
        rightmost: "right",
        top: "top",
        top_edge: "top",
        bottom: "bottom",
        bottom_edge: "bottom",
        center: "center",
        centre: "center",
        middle: "center",
        top_left: "top_left",
        topleft: "top_left",
        upper_left: "top_left",
        top_right: "top_right",
        topright: "top_right",
        upper_right: "top_right",
        bottom_left: "bottom_left",
        bottomleft: "bottom_left",
        lower_left: "bottom_left",
        bottom_right: "bottom_right",
        bottomright: "bottom_right",
        lower_right: "bottom_right",
        left_half: "left_half",
        lefthalf: "left_half",
        half_left: "left_half",
        right_half: "right_half",
        righthalf: "right_half",
        half_right: "right_half",
        top_half: "top_half",
        tophalf: "top_half",
        half_top: "top_half",
        bottom_half: "bottom_half",
        bottomhalf: "bottom_half",
        half_bottom: "bottom_half",
        maximize: "maximize",
        maximise: "maximize",
        max: "maximize",
        full: "maximize",
        fill: "maximize",
      };
      const normalizeSnap = (raw: string | undefined): string | undefined => {
        if (!raw) return undefined;
        const key = raw
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_");
        return SNAP_POSITION_ALIASES[key];
      };
      const normalizeDir = (raw: string | undefined): string | undefined => {
        if (!raw) return undefined;
        const key = raw.trim().toLowerCase();
        if (
          key === "left" ||
          key === "right" ||
          key === "up" ||
          key === "down"
        ) {
          return key;
        }
        return undefined;
      };
      const joinTrailingApp = (
        tokens: readonly Token[],
      ): string | undefined => {
        const joined = tokens
          .map((t) => t.text.trim())
          .filter(Boolean)
          .join(" ")
          .trim();
        return joined.length > 0 ? joined : undefined;
      };
      const rawFirst = positionalRaw[0]?.text.trim().toLowerCase() ?? "";
      const explicitAppOpt = optMap.get("app")?.text.trim();
      const bareSnap = normalizeSnap(rawFirst);

      if (rawFirst === "snap" || bareSnap !== undefined) {
        const posToken =
          rawFirst === "snap"
            ? (positionalRaw[1]?.text ?? optMap.get("position")?.text)
            : rawFirst;
        const position = normalizeSnap(posToken);
        if (!position) throw new ArgError("invalid_window_position");
        args.op = "snap";
        args.position = position;
        const app =
          explicitAppOpt ||
          joinTrailingApp(positionalRaw.slice(rawFirst === "snap" ? 2 : 1));
        if (app) args.app = app;
        return { kind: "gui", args };
      }

      if (
        rawFirst === "scale" ||
        rawFirst === "shrink" ||
        rawFirst === "grow"
      ) {
        const rest = positionalRaw.slice(1);
        let idx = 0;
        const parseScaleNum = (tok: Token | undefined): number | undefined => {
          if (!tok || tok.quoted) return undefined;
          const cleaned = tok.text.trim().replace(/%$/, "");
          const val = parseNumberToken(cleaned);
          if (val === undefined || !(val > 0)) return undefined;
          return tok.text.trim().endsWith("%") ? val / 100 : val;
        };
        let sx = parseScaleNum(rest[idx]);
        if (sx !== undefined) {
          idx += 1;
        } else if (rawFirst === "shrink") {
          sx = 0.5;
        } else if (rawFirst === "grow") {
          sx = 1.25;
        } else {
          const optFactor = parseNumberToken(
            optMap.get("factor")?.text ?? optMap.get("scale")?.text ?? "",
          );
          if (optFactor === undefined || !(optFactor > 0)) {
            throw new ArgError("invalid_window_scale");
          }
          sx = optFactor;
        }
        let sy = parseScaleNum(rest[idx]);
        if (sy !== undefined) {
          idx += 1;
        } else {
          sy = sx;
        }
        if (rawFirst === "shrink") {
          sx = Math.min(0.99, Math.max(0.15, sx));
          sy = Math.min(0.99, Math.max(0.15, sy));
        } else if (rawFirst === "grow") {
          sx = Math.min(4.0, Math.max(1.01, sx));
          sy = Math.min(4.0, Math.max(1.01, sy));
        } else {
          sx = Math.min(4.0, Math.max(0.15, sx));
          sy = Math.min(4.0, Math.max(0.15, sy));
        }
        args.op = "scale";
        args.sx = Number(sx.toFixed(4));
        args.sy = Number(sy.toFixed(4));
        const app = explicitAppOpt || joinTrailingApp(rest.slice(idx));
        if (app) args.app = app;
        return { kind: "gui", args };
      }

      if (rawFirst === "nudge" || rawFirst === "move") {
        const rest = positionalRaw.slice(1);
        const dir = normalizeDir(
          rest[0]?.text ??
            optMap.get("direction")?.text ??
            optMap.get("dir")?.text,
        );
        if (!dir) throw new ArgError("invalid_window_direction");
        let idx = rest[0] ? 1 : 0;
        let percent = 15;
        if (rest[idx] && !rest[idx]!.quoted) {
          const cleaned = rest[idx]!.text.trim().replace(/%$/, "");
          const parsedPct = parseNumberToken(cleaned);
          if (parsedPct !== undefined && parsedPct > 0) {
            percent = Math.min(100, Math.max(1, Math.round(parsedPct)));
            idx += 1;
          }
        } else if (optMap.get("percent")) {
          const parsedPct = parseNumberToken(
            optMap.get("percent")!.text.trim().replace(/%$/, ""),
          );
          if (parsedPct !== undefined && parsedPct > 0) {
            percent = Math.min(100, Math.max(1, Math.round(parsedPct)));
          }
        }
        args.op = "nudge";
        args.direction = dir;
        args.percent = percent;
        const app = explicitAppOpt || joinTrailingApp(rest.slice(idx));
        if (app) args.app = app;
        return { kind: "gui", args };
      }

      if (
        rawFirst === "rect" ||
        rawFirst === "bounds" ||
        rawFirst === "resize"
      ) {
        const rest = positionalRaw.slice(1);
        const numTokens: Token[] = [];
        let appStartIdx = rest.length;
        for (let i = 0; i < rest.length; i += 1) {
          const tok = rest[i]!;
          if (numTokens.length < 4 && !tok.quoted) {
            const expanded = expandNumericTokens([tok]);
            if (
              expanded.length > 0 &&
              expanded.every((t) => parseNumberToken(t.text) !== undefined)
            ) {
              numTokens.push(...expanded);
              continue;
            }
          }
          appStartIdx = i;
          break;
        }
        const coords = positionalOrNamedCoords(numTokens, optMap, [
          "x",
          "y",
          "w",
          "h",
        ]);
        const [x, y] = coordPairAt(coords, 0, 1, "x", "y");
        const [w, h] = coordPairAt(coords, 2, 3, "w", "h");
        if (!(w > 0) || !(h > 0)) throw new ArgError("invalid_window_rect");
        args.op = "rect";
        args.x = x;
        args.y = y;
        args.width = w;
        args.height = h;
        const app = explicitAppOpt || joinTrailingApp(rest.slice(appStartIdx));
        if (app) args.app = app;
        return { kind: "gui", args };
      }

      throw new ArgError("invalid_window_op");
    }
    case "type":
      args.text =
        positionalRaw.length > 0
          ? requiredTextArg(allRest, 0, "text")
          : (optMap.get("text")?.text ?? requiredTextArg(allRest, 0, "text"));
      return { kind: "gui", args };
    case "move":
    case "double_click":
    case "right_click":
    case "mouse_down":
    case "mouse_up": {
      const coords = positionalOrNamedCoords(numeric, optMap, ["x", "y"]);
      const [x, y] = coordPairAt(coords, 0, 1, "x", "y");
      args.x = x;
      args.y = y;
      if (verb === "right_click") args.button = "right";
      return { kind: "gui", args };
    }
    case "click": {
      const coords = positionalOrNamedCoords(numeric, optMap, ["x", "y"]);
      const [x, y] = coordPairAt(coords, 0, 1, "x", "y");
      args.x = x;
      args.y = y;
      const button = (
        coords[2]?.text ?? optMap.get("button")?.text
      )?.toLowerCase();
      if (
        button !== undefined &&
        !["left", "right", "middle"].includes(button)
      ) {
        throw new ArgError("invalid_button");
      }
      args.button = button ?? "left";
      return { kind: "gui", args };
    }
    case "drag": {
      const splitArrowTokens: Token[] = [];
      for (const tok of positionalRaw) {
        if (tok.quoted) {
          splitArrowTokens.push(tok);
          continue;
        }
        for (const part of tok.text.split(/->|→/)) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          const lower = trimmed.toLowerCase();
          if (lower === "to" || lower === "from") continue;
          splitArrowTokens.push({ text: trimmed, quoted: false });
        }
      }
      const dragNumeric = expandNumericTokens(splitArrowTokens);
      const coords = positionalOrNamedCoords(dragNumeric, optMap, [
        "x1",
        "y1",
        "x2",
        "y2",
      ]);
      const [x1, y1] = coordPairAt(coords, 0, 1, "x1", "y1");
      const [x2, y2] = coordPairAt(coords, 2, 3, "x2", "y2");
      args.x1 = x1;
      args.y1 = y1;
      args.x2 = x2;
      args.y2 = y2;
      return { kind: "gui", args };
    }
    case "scroll": {
      const coords = positionalOrNamedCoords(numeric, optMap, [
        "x",
        "y",
        "dx",
        "dy",
      ]);
      const [x, y] = coordPairAt(coords, 0, 1, "x", "y");
      args.x = x;
      args.y = y;
      const dirToken = coords[2]?.text.toLowerCase();
      if (
        dirToken === "down" ||
        dirToken === "up" ||
        dirToken === "left" ||
        dirToken === "right"
      ) {
        const mag =
          coords[3] !== undefined ? Math.abs(intAt(coords, 3, "dy")) : 240;
        args.dx = dirToken === "right" ? mag : dirToken === "left" ? -mag : 0;
        args.dy = dirToken === "down" ? mag : dirToken === "up" ? -mag : 0;
      } else if (coords.length >= 4) {
        args.dx = intAt(coords, 2, "dx");
        args.dy = intAt(coords, 3, "dy");
      } else {
        args.dx = 0;
        args.dy = intAt(coords, 2, "dy");
      }
      return { kind: "gui", args };
    }
    case "press": {
      if (
        positionalRaw.length === 2 &&
        !positionalRaw[0]!.text.endsWith("+") &&
        !positionalRaw[1]!.text.startsWith("+")
      ) {
        const holdMs = parsePositiveHoldMs(positionalRaw[1]!.text);
        if (holdMs !== undefined) {
          const holdKey = normalizeKeyCombo([positionalRaw[0]!]);
          if (!holdKey) throw new ArgError("missing_key");
          args.key = holdKey;
          args.requestedMs = Math.round(holdMs);
          args.ms = clampHoldKeyMs(holdMs);
          return { verb: "hold_key", kind: "gui", args };
        }
      }
      const key =
        positionalRaw.length > 0
          ? normalizeKeyCombo(positionalRaw)
          : normalizeKeyCombo(
              optMap.get("key")
                ? [optMap.get("key")!]
                : optMap.get("keys")
                  ? [optMap.get("keys")!]
                  : [],
            );
      if (!key) throw new ArgError("missing_key");
      args.key = key;
      return { kind: "gui", args };
    }
    case "hotkey": {
      const keys =
        positionalRaw.length > 0
          ? normalizeKeyCombo(positionalRaw)
          : normalizeKeyCombo(
              optMap.get("keys")
                ? [optMap.get("keys")!]
                : optMap.get("key")
                  ? [optMap.get("key")!]
                  : [],
            );
      if (!keys) throw new ArgError("missing_keys");
      args.keys = keys;
      return { kind: "gui", args };
    }
    case "hold_key": {
      if (options.length > 0) throw new ArgError("unexpected_options");
      if (positionalRaw.length < 2) throw new ArgError("missing_ms");
      const firstLower = positionalRaw[0]!.text.trim().toLowerCase();
      if (firstLower === "mouse") {
        throw new ArgError("unsupported_hold_target");
      }
      const lastToken = positionalRaw[positionalRaw.length - 1]!;
      const holdMs = parsePositiveHoldMs(lastToken.text);
      if (holdMs === undefined) throw new ArgError("invalid_ms");
      const key = normalizeKeyCombo(positionalRaw.slice(0, -1));
      if (!key) throw new ArgError("missing_key");
      args.key = key;
      args.requestedMs = Math.round(holdMs);
      args.ms = clampHoldKeyMs(holdMs);
      return { kind: "gui", args };
    }
    case "hold_until":
    case "trigger_once": {
      const allowedOptions =
        verb === "hold_until"
          ? new Set([
              "key",
              "target",
              "bbox",
              "ref_target",
              "target2",
              "ref_bbox",
              "bbox2",
              "enter",
              "cross_x",
              "cross_y",
              "dist_lt",
              "gap_x_lt",
              "gap_y_lt",
              "dir",
              "direction",
              "timeout",
              "timeout_ms",
            ])
          : new Set([
              "key",
              "click",
              "target",
              "bbox",
              "ref_target",
              "target2",
              "ref_bbox",
              "bbox2",
              "enter",
              "cross_x",
              "cross_y",
              "dist_lt",
              "gap_x_lt",
              "gap_y_lt",
              "dir",
              "direction",
              "timeout",
              "timeout_ms",
              "hold_ms",
              "while_held",
            ]);
      for (const optKey of optMap.keys()) {
        if (!allowedOptions.has(optKey)) {
          throw new ArgError("unknown_option");
        }
      }
      if (
        (optMap.has("ref_target") && optMap.has("target2")) ||
        (optMap.has("ref_bbox") && optMap.has("bbox2")) ||
        (optMap.has("dir") && optMap.has("direction")) ||
        (optMap.has("timeout") && optMap.has("timeout_ms"))
      ) {
        throw new ArgError("conflicting_option_alias");
      }

      const parseTuple = (
        raw: string | undefined,
        expectedLen: number,
        errorCode: string,
      ): number[] => {
        if (!raw) throw new ArgError(errorCode);
        const parts = raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (parts.length !== expectedLen) throw new ArgError(errorCode);
        const nums: number[] = [];
        for (const p of parts) {
          const n = parseNumberToken(p);
          if (n === undefined || !Number.isFinite(n)) {
            throw new ArgError(errorCode);
          }
          nums.push(n);
        }
        return nums;
      };

      const targetTuple = parseTuple(
        optMap.get("target")?.text,
        2,
        "invalid_target",
      );
      if (targetTuple[0]! < 0 || targetTuple[1]! < 0) {
        throw new ArgError("invalid_target");
      }
      args.targetX = targetTuple[0]!;
      args.targetY = targetTuple[1]!;

      const bboxRaw = optMap.get("bbox")?.text;
      if (bboxRaw !== undefined) {
        const bbox = parseTuple(bboxRaw, 4, "invalid_bbox");
        if (bbox[2]! <= 0 || bbox[3]! <= 0) {
          throw new ArgError("invalid_bbox");
        }
        args.bbox = bbox;
      }

      const refTargetRaw =
        optMap.get("ref_target")?.text ?? optMap.get("target2")?.text;
      if (refTargetRaw !== undefined) {
        const refTuple = parseTuple(refTargetRaw, 2, "invalid_ref_target");
        if (refTuple[0]! < 0 || refTuple[1]! < 0) {
          throw new ArgError("invalid_ref_target");
        }
        args.refTargetX = refTuple[0]!;
        args.refTargetY = refTuple[1]!;
      }

      const refBboxRaw =
        optMap.get("ref_bbox")?.text ?? optMap.get("bbox2")?.text;
      if (refBboxRaw !== undefined) {
        if (refTargetRaw === undefined) {
          throw new ArgError("invalid_ref_bbox");
        }
        const refBbox = parseTuple(refBboxRaw, 4, "invalid_ref_bbox");
        if (refBbox[2]! <= 0 || refBbox[3]! <= 0) {
          throw new ArgError("invalid_ref_bbox");
        }
        args.refBbox = refBbox;
      }

      const enterRaw = optMap.get("enter")?.text;
      const crossXRaw = optMap.get("cross_x")?.text;
      const crossYRaw = optMap.get("cross_y")?.text;
      const distLtRaw = optMap.get("dist_lt")?.text;
      const gapXLtRaw = optMap.get("gap_x_lt")?.text;
      const gapYLtRaw = optMap.get("gap_y_lt")?.text;
      const condCount =
        (enterRaw !== undefined ? 1 : 0) +
        (crossXRaw !== undefined ? 1 : 0) +
        (crossYRaw !== undefined ? 1 : 0) +
        (distLtRaw !== undefined ? 1 : 0) +
        (gapXLtRaw !== undefined ? 1 : 0) +
        (gapYLtRaw !== undefined ? 1 : 0);
      if (condCount !== 1) throw new ArgError("invalid_condition");

      const isRelative =
        distLtRaw !== undefined ||
        gapXLtRaw !== undefined ||
        gapYLtRaw !== undefined;
      if (isRelative) {
        if (refTargetRaw === undefined) {
          throw new ArgError("missing_ref_target");
        }
        if (
          args.targetX === args.refTargetX &&
          args.targetY === args.refTargetY
        ) {
          throw new ArgError("identical_relative_targets");
        }
        if (optMap.has("dir") || optMap.has("direction")) {
          throw new ArgError("unexpected_direction");
        }
        const rawDist = distLtRaw ?? gapXLtRaw ?? gapYLtRaw!;
        const thresh = parseNumberToken(rawDist);
        if (thresh === undefined || !Number.isFinite(thresh) || thresh <= 0) {
          throw new ArgError("invalid_threshold");
        }
        args.condition =
          distLtRaw !== undefined
            ? "dist_lt"
            : gapXLtRaw !== undefined
              ? "gap_x_lt"
              : "gap_y_lt";
        args.threshold = thresh;
      } else {
        if (refTargetRaw !== undefined) {
          throw new ArgError("unexpected_ref_target");
        }
        if (enterRaw !== undefined) {
          if (optMap.has("dir") || optMap.has("direction")) {
            throw new ArgError("unexpected_direction");
          }
          const region = parseTuple(enterRaw, 4, "invalid_region");
          if (region[2]! <= 0 || region[3]! <= 0) {
            throw new ArgError("invalid_region");
          }
          args.condition = "enter";
          args.region = region;
        } else {
          const threshRaw = crossXRaw ?? crossYRaw!;
          const thresh = parseNumberToken(threshRaw);
          if (thresh === undefined || !Number.isFinite(thresh)) {
            throw new ArgError("invalid_threshold");
          }
          const start = crossXRaw !== undefined ? args.targetX : args.targetY;
          if (verb === "hold_until" && start === thresh) {
            throw new ArgError("target_already_on_stop_line");
          }
          args.condition = crossXRaw !== undefined ? "cross_x" : "cross_y";
          args.threshold = thresh;
          const dirRaw = (
            optMap.get("dir")?.text ?? optMap.get("direction")?.text
          )
            ?.trim()
            .toLowerCase();
          if (dirRaw !== undefined) {
            if (dirRaw === "inc" || dirRaw === "increasing") {
              args.direction = "increasing";
            } else if (dirRaw === "dec" || dirRaw === "decreasing") {
              args.direction = "decreasing";
            } else {
              throw new ArgError("invalid_direction");
            }
          }
        }
      }

      const timeoutToken =
        optMap.get("timeout")?.text ?? optMap.get("timeout_ms")?.text;
      let timeoutMs = LIVE_VISUAL_PRIMITIVE_DEFAULT_TIMEOUT_MS;
      if (timeoutToken !== undefined) {
        const parsedTimeout = parsePositiveHoldMs(timeoutToken);
        if (parsedTimeout === undefined) {
          throw new ArgError("invalid_timeout");
        }
        timeoutMs = Math.max(
          LIVE_VISUAL_PRIMITIVE_MIN_TIMEOUT_MS,
          Math.min(
            LIVE_VISUAL_PRIMITIVE_MAX_TIMEOUT_MS,
            Math.round(parsedTimeout),
          ),
        );
      }
      args.timeoutMs = timeoutMs;

      const holdMsToken = optMap.get("hold_ms")?.text;
      if (holdMsToken !== undefined) {
        if (verb !== "trigger_once") {
          throw new ArgError("unsupported_hold_ms");
        }
        const parsedHold = parsePositiveHoldMs(holdMsToken);
        if (parsedHold === undefined) {
          throw new ArgError("invalid_hold_ms");
        }
        args.holdMs = Math.max(
          LIVE_VISUAL_PRIMITIVE_MIN_HOLD_MS,
          Math.min(LIVE_VISUAL_PRIMITIVE_MAX_HOLD_MS, Math.round(parsedHold)),
        );
      }

      const whileHeldOpt = optMap.get("while_held");
      if (whileHeldOpt !== undefined) {
        if (verb !== "trigger_once") {
          throw new ArgError("unsupported_while_held");
        }
        const normalizedWhileHeld = normalizeVisualKeySpec(whileHeldOpt, true);
        if (!normalizedWhileHeld) {
          throw new ArgError("invalid_while_held");
        }
        args.whileHeld = normalizedWhileHeld;
      }

      const clickOpt = optMap.get("click")?.text;
      const keyOpt = optMap.get("key");
      // A visual action has one key (or safe 2-key combo on hold_until) or one click.
      if (
        optMap.size !== options.length ||
        positionalRaw.length > 1 ||
        (keyOpt && positionalRaw.length > 0)
      ) {
        throw new ArgError("ambiguous_trigger_action");
      }
      const keyToken = keyOpt ?? positionalRaw[0];
      if (clickOpt !== undefined) {
        if (verb === "hold_until") {
          throw new ArgError("unsupported_hold_target");
        }
        if (holdMsToken !== undefined) {
          throw new ArgError("unsupported_hold_ms");
        }
        if (keyToken) throw new ArgError("ambiguous_trigger_action");
        const clickPt = parseTuple(clickOpt, 2, "invalid_click");
        if (clickPt[0]! < 0 || clickPt[1]! < 0) {
          throw new ArgError("invalid_click");
        }
        args.clickX = clickPt[0]!;
        args.clickY = clickPt[1]!;
      } else {
        const key = normalizeVisualKeySpec(keyToken, verb === "hold_until");
        if (!key) {
          throw new ArgError(
            verb === "hold_until" ? "missing_key" : "missing_action",
          );
        }
        if (typeof args.whileHeld === "string") {
          const heldParts = args.whileHeld
            .toLowerCase()
            .split("+")
            .filter(Boolean);
          if (heldParts.includes(key.toLowerCase())) {
            throw new ArgError("duplicate_while_held_key");
          }
        }
        args.key = key;
      }
      return { kind: "gui", args };
    }
    case "key_down": {
      const firstLower = positionalRaw[0]?.text.trim().toLowerCase();
      if (firstLower === "mouse") {
        throw new ArgError("unsupported_hold_target");
      }
      if (
        positionalRaw.length === 2 &&
        !positionalRaw[0]!.text.endsWith("+") &&
        !positionalRaw[1]!.text.startsWith("+")
      ) {
        const holdMs = parsePositiveHoldMs(positionalRaw[1]!.text);
        if (holdMs !== undefined) {
          const holdKey = normalizeKeyCombo([positionalRaw[0]!]);
          if (!holdKey) throw new ArgError("missing_key");
          args.key = holdKey;
          args.requestedMs = Math.round(holdMs);
          args.ms = clampHoldKeyMs(holdMs);
          return { verb: "hold_key", kind: "gui", args };
        }
      }
      if (
        positionalRaw.length > 1 &&
        !positionalRaw.some((t) => t.text.includes("+"))
      ) {
        throw new ArgError("too_many_args");
      }
      const key = normalizeKeyCombo(positionalRaw);
      if (!key) throw new ArgError("missing_key");
      args.key = key;
      return { kind: "gui", args };
    }
    case "key_up": {
      const firstLower = positionalRaw[0]?.text.trim().toLowerCase();
      if (firstLower === "all" || firstLower === "mouse") {
        throw new ArgError("unsupported_release_target");
      }
      if (
        positionalRaw.length > 1 &&
        !positionalRaw.some((t) => t.text.includes("+"))
      ) {
        throw new ArgError("too_many_args");
      }
      const key = normalizeKeyCombo(positionalRaw);
      if (!key) throw new ArgError("missing_key");
      args.key = key;
      return { kind: "gui", args };
    }
    case "wait": {
      const raw =
        options.length === 0
          ? positionalRaw.map((t) => t.text).join(" ")
          : allRest.length === 1
            ? (optMap.get("ms")?.text ?? optMap.get("duration")?.text)
            : undefined;
      const requested = raw !== undefined ? parseWaitMs(raw) : undefined;
      if (requested === undefined) throw new ArgError("invalid_ms");
      args.requestedMs = Math.round(requested);
      args.ms = Math.min(
        LIVE_WAIT_MAX_MS,
        Math.max(LIVE_WAIT_MIN_MS, Math.round(requested)),
      );
      return { kind: "control", args };
    }
    case "stroke": {
      const points = pointNumberList(numeric, 0);
      requirePointCount(points, 4);
      args.points = points;
      applyOptions(args, options);
      return { kind: "gui", args };
    }
    case "pen":
    case "marker": {
      const points = pointNumberList(numeric, 0);
      requirePointCount(points, 4);
      args.points = points;
      applyOptions(args, options);
      args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: "overlay", args };
    }
    case "circle": {
      let circleNumeric =
        numeric.length >= 3
          ? numeric
          : positionalOrNamedCoords(numeric, optMap, ["cx", "cy", "r"]);
      let trailingColor: string | undefined;
      if (circleNumeric.length >= 4) {
        const last = circleNumeric[circleNumeric.length - 1]!;
        if (parseNumberToken(last.text) === undefined) {
          trailingColor = resolveColorToken(last.text);
          if (trailingColor !== undefined) {
            circleNumeric = circleNumeric.slice(0, -1);
          }
        }
      }
      const [cx, cy] = coordPairAt(circleNumeric, 0, 1, "cx", "cy");
      args.cx = cx;
      args.cy = cy;
      args.r = intAt(circleNumeric, 2, "r");
      if (circleNumeric.length > 3) {
        args.segments = intAt(circleNumeric, 3, "segments");
      }
      if (circleNumeric.length > 4) throw new ArgError("too_many_args");
      if (trailingColor !== undefined) {
        args.color = trailingColor;
      }
      const shapeOpts = options.filter(
        (o) => !["cx", "cy", "r"].includes(o.key ?? ""),
      );
      applyOptions(args, shapeOpts);
      const isOverlay =
        args.color !== undefined ||
        args.width !== undefined ||
        args.ttlMs !== undefined;
      if (isOverlay) args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: isOverlay ? "overlay" : "gui", args };
    }
    case "ellipse": {
      let ellipseNumeric =
        numeric.length >= 4
          ? numeric
          : positionalOrNamedCoords(numeric, optMap, ["cx", "cy", "rx", "ry"]);
      let trailingColor: string | undefined;
      if (ellipseNumeric.length >= 5) {
        const last = ellipseNumeric[ellipseNumeric.length - 1]!;
        if (parseNumberToken(last.text) === undefined) {
          trailingColor = resolveColorToken(last.text);
          if (trailingColor !== undefined) {
            ellipseNumeric = ellipseNumeric.slice(0, -1);
          }
        }
      }
      const [cx, cy] = coordPairAt(ellipseNumeric, 0, 1, "cx", "cy");
      args.cx = cx;
      args.cy = cy;
      args.rx = intAt(ellipseNumeric, 2, "rx");
      args.ry = intAt(ellipseNumeric, 3, "ry");
      if (ellipseNumeric.length > 4) {
        args.angle = intAt(ellipseNumeric, 4, "angle");
      }
      if (ellipseNumeric.length > 5) throw new ArgError("too_many_args");
      if (trailingColor !== undefined) {
        args.color = trailingColor;
      }
      const shapeOpts = options.filter(
        (o) => !["cx", "cy", "rx", "ry"].includes(o.key ?? ""),
      );
      applyOptions(args, shapeOpts);
      const isOverlay =
        args.color !== undefined ||
        args.width !== undefined ||
        args.ttlMs !== undefined;
      if (isOverlay) args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: isOverlay ? "overlay" : "gui", args };
    }
    case "box": {
      // box X Y W H [label] [color] [color= width= ttl=]
      let boxTokens =
        numeric.length >= 4
          ? numeric
          : positionalOrNamedCoords(numeric, optMap, ["x", "y", "w", "h"]);
      let trailingColor: string | undefined;
      let labelText: string | undefined;
      if (boxTokens.length >= 5) {
        const last = boxTokens[boxTokens.length - 1]!;
        if (!last.quoted && parseNumberToken(last.text) === undefined) {
          trailingColor = resolveColorToken(last.text);
          if (trailingColor !== undefined) {
            boxTokens = boxTokens.slice(0, -1);
          }
        }
      }
      if (boxTokens.length === 5 && boxTokens[4]!.quoted) {
        labelText = boxTokens[4]!.text;
        boxTokens = boxTokens.slice(0, 4);
      }
      if (boxTokens.length > 4) throw new ArgError("too_many_args");
      const [x, y] = coordPairAt(boxTokens, 0, 1, "x", "y");
      const [w, h] = coordPairAt(boxTokens, 2, 3, "w", "h");
      if (w <= 0) throw new ArgError("invalid_w");
      if (h <= 0) throw new ArgError("invalid_h");
      args.x = x;
      args.y = y;
      args.w = w;
      args.h = h;
      if (labelText !== undefined) args.text = labelText;
      if (trailingColor !== undefined) args.color = trailingColor;
      const boxOpts = options.filter(
        (o) => !["x", "y", "w", "h"].includes(o.key ?? ""),
      );
      applyOptions(args, boxOpts);
      args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: "overlay", args };
    }
    case "arrow": {
      // arrow X1 Y1 X2 Y2 [label] [color] [color= width= ttl=]
      let arrowTokens =
        numeric.length >= 4
          ? numeric
          : positionalOrNamedCoords(numeric, optMap, ["x1", "y1", "x2", "y2"]);
      let trailingColor: string | undefined;
      let labelText: string | undefined;
      if (arrowTokens.length >= 5) {
        const last = arrowTokens[arrowTokens.length - 1]!;
        if (!last.quoted && parseNumberToken(last.text) === undefined) {
          trailingColor = resolveColorToken(last.text);
          if (trailingColor !== undefined) {
            arrowTokens = arrowTokens.slice(0, -1);
          }
        }
      }
      if (arrowTokens.length === 5 && arrowTokens[4]!.quoted) {
        labelText = arrowTokens[4]!.text;
        arrowTokens = arrowTokens.slice(0, 4);
      }
      if (arrowTokens.length > 4) throw new ArgError("too_many_args");
      const [x1, y1] = coordPairAt(arrowTokens, 0, 1, "x1", "y1");
      const [x2, y2] = coordPairAt(arrowTokens, 2, 3, "x2", "y2");
      args.x1 = x1;
      args.y1 = y1;
      args.x2 = x2;
      args.y2 = y2;
      if (labelText !== undefined) args.text = labelText;
      if (trailingColor !== undefined) args.color = trailingColor;
      const arrowOpts = options.filter(
        (o) => !["x1", "y1", "x2", "y2"].includes(o.key ?? ""),
      );
      applyOptions(args, arrowOpts);
      args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: "overlay", args };
    }
    case "label": {
      // label X Y "text" (supports `100 200`, `100,200`, `(100, 200)`, `( 100 , 200 )`, and `0.5 0.3`)
      const coords: Token[] = [];
      let textStart = 0;
      while (textStart < positionalRaw.length && coords.length < 2) {
        const candidate = positionalRaw[textStart];
        if (!candidate) break;
        coords.push(...expandNumericTokens([candidate]));
        textStart += 1;
      }
      while (
        textStart < positionalRaw.length &&
        !positionalRaw[textStart]!.quoted &&
        /^[)\]},;]+$/.test(positionalRaw[textStart]!.text)
      ) {
        textStart += 1;
      }
      const [lx, ly] = coordPairAt(coords, 0, 1, "x", "y");
      args.x = lx;
      args.y = ly;
      args.text =
        textStart < positionalRaw.length
          ? requiredTextArg(positionalRaw, textStart, "text")
          : (optMap.get("text")?.text ??
            optMap.get("label")?.text ??
            requiredTextArg(positionalRaw, textStart, "text"));
      applyOptions(args, options);
      args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: "overlay", args };
    }
    case "caption":
      args.text =
        positionalRaw.length > 0
          ? requiredTextArg(positionalRaw, 0, "text")
          : (optMap.get("text")?.text ??
            optMap.get("label")?.text ??
            requiredTextArg(positionalRaw, 0, "text"));
      applyOptions(args, options);
      return { kind: "overlay", args };
    case "clear":
      return { kind: "overlay", args };
    case "escalate": {
      const reason = optionalTextArg(allRest, 0);
      if (reason !== undefined) args.reason = reason;
      return { kind: "control", args };
    }
    case "noop":
      return { kind: "control", args };
    case "done": {
      const summary = optionalTextArg(allRest, 0);
      if (summary !== undefined) args.summary = summary;
      return { kind: "control", args };
    }
  }
}

function resolveVerb(word: string): LiveGrammarVerb | undefined {
  const lower = word
    .toLowerCase()
    .replace(/[:;,]+$/, "")
    .replace(/-/g, "_");
  if (VERB_SET.has(lower)) return lower as LiveGrammarVerb;
  return VERB_ALIASES[lower.replace(/_/g, "")];
}

function toScalarString(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  return undefined;
}

function tryParseJsonActionLine(line: string): LiveLineOutcome | undefined {
  if (!TOOL_CALL_JSON_RE.test(line)) return undefined;
  if (/"(?:name|arguments)"/.test(line)) {
    return { type: "ignored" };
  }
  try {
    const obj: unknown = JSON.parse(line);
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      return undefined;
    }
    const rec = obj as Record<string, unknown>;
    if (typeof rec.verb !== "string") return undefined;
    const verb = resolveVerb(rec.verb);
    if (!verb) return undefined;
    const parts: string[] = [verb];
    if (
      verb === "click" ||
      verb === "move" ||
      verb === "double_click" ||
      verb === "right_click" ||
      verb === "mouse_down" ||
      verb === "mouse_up"
    ) {
      const x = toScalarString(rec.x);
      const y = toScalarString(rec.y);
      if (x !== undefined && y !== undefined) {
        parts.push(x, y);
        if (verb === "click" && typeof rec.button === "string") {
          parts.push(rec.button);
        }
      }
    } else if (verb === "drag" || verb === "arrow") {
      const x1 = toScalarString(rec.x1);
      const y1 = toScalarString(rec.y1);
      const x2 = toScalarString(rec.x2);
      const y2 = toScalarString(rec.y2);
      if (
        x1 !== undefined &&
        y1 !== undefined &&
        x2 !== undefined &&
        y2 !== undefined
      ) {
        parts.push(x1, y1, x2, y2);
      }
    } else if (verb === "box") {
      const x = toScalarString(rec.x);
      const y = toScalarString(rec.y);
      const w = toScalarString(rec.w ?? rec.width);
      const h = toScalarString(rec.h ?? rec.height);
      if (
        x !== undefined &&
        y !== undefined &&
        w !== undefined &&
        h !== undefined
      ) {
        parts.push(x, y, w, h);
      }
    } else if (verb === "scroll") {
      const x = toScalarString(rec.x);
      const y = toScalarString(rec.y);
      if (x !== undefined && y !== undefined) {
        parts.push(
          x,
          y,
          toScalarString(rec.dx) ?? "0",
          toScalarString(rec.dy) ?? "0",
        );
      }
    } else if (
      verb === "say" ||
      verb === "answer" ||
      verb === "ask" ||
      verb === "refuse" ||
      verb === "type" ||
      verb === "open_app" ||
      verb === "open_url" ||
      verb === "done" ||
      verb === "escalate"
    ) {
      const val = rec.text ?? rec.summary ?? rec.reason ?? rec.app ?? rec.url;
      if (typeof val === "string") parts.push(quoteLiveArg(val));
    } else if (verb === "press" || verb === "hotkey") {
      const val = rec.keys ?? rec.key;
      if (Array.isArray(val)) {
        const keys = val
          .map((item) =>
            typeof item === "string" && item.length > 0 && item.trim() === ""
              ? "space"
              : toScalarString(item),
          )
          .filter((s): s is string => s !== undefined);
        if (keys.length > 0) parts.push(keys.join("+"));
      } else if (typeof val === "string") {
        parts.push(val.length > 0 && val.trim() === "" ? "space" : val);
      }
    } else if (verb === "wait") {
      const ms = toScalarString(rec.ms);
      if (ms !== undefined) parts.push(ms);
    }
    const synthesized = parts.join(" ");
    if (synthesized === line) return undefined;
    return parseLiveLine(synthesized);
  } catch {
    return undefined;
  }
}

/**
 * Parses one already-split line. Stateless (fences / think blocks are tracked
 * by `LiveLineParser`).
 */
export function parseLiveLine(rawLine: string): LiveLineOutcome {
  const normalized = normalizeLiveLine(rawLine);
  if (normalized === undefined) return { type: "ignored" };
  if (normalized.startsWith("#")) {
    return { type: "comment", text: normalized };
  }
  if (
    PROSE_COMMENT_PREFIX_RE.test(normalized) ||
    LEADING_CJK_RE.test(normalized)
  ) {
    return { type: "comment", text: `# ${normalized}` };
  }
  const jsonOutcome = tryParseJsonActionLine(normalized);
  if (jsonOutcome !== undefined) return jsonOutcome;

  const line = stripInlineComment(normalized);
  if (!line) return { type: "ignored" };
  if (line.startsWith("#")) {
    return { type: "comment", text: line };
  }

  const { tokens, unterminatedQuote } = tokenize(line);
  const head = tokens[0];
  if (!head || head.quoted || head.key !== undefined) {
    return { type: "error", error: { raw: line, reason: "unknown_line" } };
  }
  const verb = resolveVerb(head.text);
  if (!verb) {
    return { type: "error", error: { raw: line, reason: "unknown_verb" } };
  }
  if (unterminatedQuote) {
    return {
      type: "error",
      error: { raw: line, reason: "unterminated_quote" },
    };
  }
  const rest = tokens.slice(1);
  const positional = rest.filter((t) => t.key === undefined);
  const options = rest.filter((t) => t.key !== undefined);
  try {
    const parsed = parseVerbArgs(verb, rest, positional, options);
    const effectiveVerb = parsed.verb ?? verb;
    return {
      type: "command",
      command: {
        verb: effectiveVerb,
        kind: parsed.kind,
        args: parsed.args,
        raw: line,
      },
    };
  } catch (err) {
    if (err instanceof ArgError) {
      return { type: "error", error: { raw: line, reason: err.message } };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Incremental parser
// ---------------------------------------------------------------------------

export interface LiveLineParserOptions {
  /** Called for every parse error as soon as it is detected. */
  readonly onError?: (error: LiveParseError) => void;
  /** Called for every comment line (`# …`, including `# state:` lines). */
  readonly onComment?: (text: string) => void;
  /** Max buffered characters for one unterminated line (defensive cap). */
  readonly maxLineChars?: number;
}

const DSML_BLOCK_INVOKE_RE =
  /<[|\uFF5C]DSML[|\uFF5C]\s*invoke\s+name=["']([A-Za-z_]+)["']\s*>([\s\S]*?)<\/[|\uFF5C]DSML[|\uFF5C]\s*invoke\s*>/i;
const DSML_PARAM_RE =
  /<[|\uFF5C]DSML[|\uFF5C]\s*parameter\s+name=["']([A-Za-z0-9_]+)["'][^>]*>([\s\S]*?)<\/[|\uFF5C]DSML[|\uFF5C]\s*parameter\s*>/gi;

function dsmlBlockToLine(verbRaw: string, inner: string): string | undefined {
  const params = new Map<string, string>();
  DSML_PARAM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DSML_PARAM_RE.exec(inner)) !== null) {
    const paramName = match[1]!.trim().toLowerCase();
    const rawVal = match[2]!;
    const trimmedVal = rawVal.trim();
    const effectiveVal =
      (paramName === "key" || paramName === "keys") &&
      rawVal.length > 0 &&
      trimmedVal === "" &&
      !rawVal.includes("\n")
        ? "space"
        : trimmedVal;
    params.set(paramName, effectiveVal);
  }
  const v = resolveVerb(verbRaw);
  if (!v) return undefined;
  if (
    (v === "click" ||
      v === "double_click" ||
      v === "right_click" ||
      v === "move" ||
      v === "mouse_down" ||
      v === "mouse_up") &&
    params.has("x") &&
    params.has("y")
  ) {
    return `${v} ${params.get("x")} ${params.get("y")}`;
  }
  if (
    (v === "drag" || v === "arrow") &&
    params.has("x1") &&
    params.has("y1") &&
    params.has("x2") &&
    params.has("y2")
  ) {
    return `${v} ${params.get("x1")} ${params.get("y1")} ${params.get("x2")} ${params.get("y2")}`;
  }
  if (
    v === "box" &&
    params.has("x") &&
    params.has("y") &&
    (params.has("w") || params.has("width")) &&
    (params.has("h") || params.has("height"))
  ) {
    return `box ${params.get("x")} ${params.get("y")} ${params.get("w") ?? params.get("width")} ${params.get("h") ?? params.get("height")}`;
  }
  if (v === "scroll" && params.has("x") && params.has("y")) {
    return `scroll ${params.get("x")} ${params.get("y")} ${params.get("dx") ?? "0"} ${params.get("dy") ?? "0"}`;
  }
  if (
    v === "type" ||
    v === "say" ||
    v === "answer" ||
    v === "ask" ||
    v === "refuse" ||
    v === "open_app" ||
    v === "open_url" ||
    v === "done" ||
    v === "escalate"
  ) {
    const val =
      params.get("text") ??
      params.get("url") ??
      params.get("app") ??
      params.get("message") ??
      params.values().next().value;
    if (val) return `${v} ${quoteLiveArg(val)}`;
  }
  if (v === "press" || v === "hotkey") {
    const val =
      params.get("keys") ?? params.get("key") ?? params.values().next().value;
    if (val) return `${v} ${val}`;
  }
  if (v === "wait") {
    const val =
      params.get("ms") ??
      params.get("duration") ??
      params.values().next().value ??
      "300";
    return `wait ${val}`;
  }
  if (v === "clear" || v === "noop") {
    return v;
  }
  return undefined;
}

export class LiveLineParser implements LiveGrammarParser {
  readonly #onError?: (error: LiveParseError) => void;
  readonly #onComment?: (text: string) => void;
  readonly #maxLineChars: number;
  #buffer = "";
  #dsmlBuffer = "";
  #inThink = false;
  #errors: LiveParseError[] = [];
  #comments: string[] = [];
  #commandCount = 0;

  constructor(options: LiveLineParserOptions = {}) {
    this.#onError = options.onError;
    this.#onComment = options.onComment;
    this.#maxLineChars = Math.max(256, options.maxLineChars ?? 8192);
  }

  get commandCount(): number {
    return this.#commandCount;
  }

  feed(delta: string): LiveCommand[] {
    if (!delta) return [];
    this.#buffer += delta;
    const out: LiveCommand[] = [];
    let nl = this.#buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.#buffer.slice(0, nl);
      this.#buffer = this.#buffer.slice(nl + 1);
      this.#consume(line, out);
      nl = this.#buffer.indexOf("\n");
    }
    if (this.#buffer.length > this.#maxLineChars) {
      const overflow = this.#buffer;
      this.#buffer = "";
      this.#reportError({
        raw: overflow.slice(0, 200),
        reason: "line_too_long",
      });
    }
    return out;
  }

  flush(): LiveCommand[] {
    const tail = this.#buffer;
    this.#buffer = "";
    const out: LiveCommand[] = [];
    if (tail.trim()) this.#consume(tail, out);
    if (this.#dsmlBuffer.trim()) {
      this.#drainDsmlBuffer(out);
      this.#dsmlBuffer = "";
    }
    this.#inThink = false;
    return out;
  }

  drainErrors(): LiveParseError[] {
    const errors = this.#errors;
    this.#errors = [];
    return errors;
  }

  drainComments(): string[] {
    const comments = this.#comments;
    this.#comments = [];
    return comments;
  }

  #drainDsmlBuffer(out: LiveCommand[]): void {
    while (true) {
      const m = DSML_BLOCK_INVOKE_RE.exec(this.#dsmlBuffer);
      if (!m) break;
      const synthesized = dsmlBlockToLine(m[1]!, m[2]!);
      if (synthesized) {
        const outcome = parseLiveLine(synthesized);
        if (outcome.type === "command") {
          this.#commandCount += 1;
          out.push(outcome.command);
        }
      }
      this.#dsmlBuffer = this.#dsmlBuffer.slice(m.index + m[0].length);
    }
  }

  #consume(rawLine: string, out: LiveCommand[]): void {
    let line = rawLine;
    // Reasoning blocks (`<think>…</think>`) are never executable.
    if (this.#inThink) {
      const close = /<\/(?:think|thinking|reasoning)>/i.exec(line);
      if (!close) return;
      this.#inThink = false;
      line = line.slice(close.index + close[0].length);
    }
    const open = THINK_OPEN_RE.exec(line);
    if (open) {
      const before = line.slice(0, open.index);
      const after = line.slice(open.index + open[0].length);
      const close = /<\/(?:think|thinking|reasoning)>/i.exec(after);
      if (close) {
        line = before + " " + after.slice(close.index + close[0].length);
      } else {
        this.#inThink = true;
        line = before;
      }
    } else {
      line = stripStrayThinkCloseOutsideQuotes(line);
    }
    const trimmed = line.trim();
    if (
      this.#dsmlBuffer.length > 0 ||
      (trimmed.includes("DSML") &&
        trimmed.includes("<") &&
        /invoke/i.test(trimmed) &&
        parseLiveLine(trimmed).type !== "command")
    ) {
      this.#dsmlBuffer += `${line}\n`;
      this.#drainDsmlBuffer(out);
      if (/calls>\s*$/i.test(trimmed) && trimmed.includes("</")) {
        this.#dsmlBuffer = "";
      }
      return;
    }
    const split = splitInlineSayDone(line);
    if (split) {
      for (const part of split) {
        const subOutcome = parseLiveLine(part);
        if (subOutcome.type === "command") {
          this.#commandCount += 1;
          out.push(subOutcome.command);
        } else if (subOutcome.type === "error") {
          this.#reportError(subOutcome.error);
        }
      }
      return;
    }
    const outcome = parseLiveLine(line);
    switch (outcome.type) {
      case "command":
        this.#commandCount += 1;
        out.push(outcome.command);
        return;
      case "comment":
        this.#comments.push(outcome.text);
        this.#onComment?.(outcome.text);
        return;
      case "error":
        this.#reportError(outcome.error);
        return;
      case "ignored":
        return;
    }
  }

  #reportError(error: LiveParseError): void {
    this.#errors.push(error);
    this.#onError?.(error);
  }
}

export function createLiveGrammarParser(
  options?: LiveLineParserOptions,
): LiveLineParser {
  return new LiveLineParser(options);
}

export interface LiveParsedText {
  readonly commands: LiveCommand[];
  readonly comments: string[];
  readonly errors: LiveParseError[];
}

/** One-shot parse of a complete reply. */
export function parseLiveText(text: string): LiveParsedText {
  const parser = new LiveLineParser();
  const commands = [...parser.feed(text), ...parser.flush()];
  return {
    commands,
    comments: parser.drainComments(),
    errors: parser.drainErrors(),
  };
}

/** Parses a single command line, returning `undefined` if it is not one. */
export function parseLiveCommand(line: string): LiveCommand | undefined {
  const outcome = parseLiveLine(line);
  return outcome.type === "command" ? outcome.command : undefined;
}

// ---------------------------------------------------------------------------
// Zero-LLM instant overlay clear & platform-aware partial prep (`71742ef`)
// ---------------------------------------------------------------------------

const INSTANT_CLEAR_PHRASE_RE =
  /^(?:请?(?:帮我)?(?:(?:清除|清空|清屏|擦掉|清掉|删掉)(?:一下)?(?:这朵花|这幅画|屏幕上的画|画笔|涂鸦|字幕|标注|画)|擦掉画)(?:一下)?|(?:please\s+)?clear\s+(?:the\s+)?(?:ink|drawing|overlay|captions|flower))[\s。.!！]*$/i;

const DESTRUCTIVE_PARTIAL_RE =
  /(?:删|清空|卸载|发送|发出|提交|付款|支付|关闭|退出|重启|关机|\b(?:delete|remove|rm|send|submit|pay|purchase|close|quit|exit|kill|shutdown)\b)/i;

const OPEN_VERB_RE =
  /(?:打开|启动|切到|切换|进入|回到|进一下|开一下|\b(?:open|launch|start|go to|visit|switch to)\b)/i;

const INSTANT_SITES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:bilibili|b站|哔哩哔哩|beli\s*beli)/i, "https://www.bilibili.com"],
  [/\bgithub\b/i, "https://github.com"],
  [/\barxiv\b/i, "https://arxiv.org"],
  [/(?:\byoutube\b|油管)/i, "https://www.youtube.com"],
  [/(?:\bgoogle\b|谷歌搜索)/i, "https://www.google.com"],
  [/(?:百度|\bbaidu\b)/i, "https://www.baidu.com"],
];

const INSTANT_APPS_BY_TARGET: Readonly<
  Record<LiveTargetOs, ReadonlyArray<readonly [RegExp, string]>>
> = Object.freeze({
  macos: [
    [/(?:vs\s*code|visual\s*studio\s*code)/i, "Visual Studio Code"],
    [/(?:谷歌浏览器|浏览器|\bchrome\b)/i, "Google Chrome"],
    [/\bsafari\b/i, "Safari"],
    [/(?:终端|\bterminal\b)/i, "Terminal"],
    [/(?:备忘录|\bnotes\b)/i, "Notes"],
    [/(?:计算器|\bcalculator\b)/i, "Calculator"],
    [/(?:微信|\bwechat\b)/i, "WeChat"],
    [/(?:飞书|\blark\b|\bfeishu\b)/i, "Lark"],
    [/(?:无边记|画板|白板|\bfreeform\b)/i, "Freeform"],
    [/(?:访达|\bfinder\b)/i, "Finder"],
    [/(?:邮件|\bmail\b)/i, "Mail"],
    [/(?:日历|\bcalendar\b)/i, "Calendar"],
  ],
  windows: [
    [/(?:vs\s*code|visual\s*studio\s*code)/i, "Visual Studio Code"],
    [/(?:谷歌浏览器|浏览器|\bchrome\b)/i, "Google Chrome"],
    [/(?:终端|\bterminal\b)/i, "Windows Terminal"],
    [/(?:记事本|备忘录|\bnotepad\b|\bnotes\b)/i, "Notepad"],
    [/(?:计算器|\bcalculator\b)/i, "Calculator"],
    [/(?:微信|\bwechat\b)/i, "WeChat"],
    [/(?:飞书|\blark\b|\bfeishu\b)/i, "Lark"],
    [/(?:画板|白板|画图|\bmspaint\b|\bpaint\b)/i, "Paint"],
    [/(?:访达|\bfinder\b)/i, "Explorer"],
  ],
  linux: [
    [/(?:vs\s*code|visual\s*studio\s*code)/i, "Visual Studio Code"],
    [/(?:谷歌浏览器|浏览器|\bchrome\b)/i, "Google Chrome"],
    [/(?:终端|\bterminal\b)/i, "Terminal"],
    [/(?:计算器|\bcalculator\b)/i, "Calculator"],
    [/(?:微信|\bwechat\b)/i, "WeChat"],
    [/(?:飞书|\blark\b|\bfeishu\b)/i, "Lark"],
    [/(?:访达|\bfinder\b)/i, "Files"],
  ],
  android: [
    [/(?:谷歌浏览器|浏览器|\bchrome\b)/i, "Google Chrome"],
    [/(?:计算器|\bcalculator\b)/i, "Calculator"],
    [/(?:微信|\bwechat\b)/i, "WeChat"],
    [/(?:飞书|\blark\b|\bfeishu\b)/i, "Lark"],
    [/(?:日历|\bcalendar\b)/i, "Calendar"],
    [/(?<![a-z])qq(?![a-z]|音乐)/i, "QQ"],
    [/(?:淘宝|\btaobao\b)/i, "Taobao"],
    [/京东/i, "JD"],
    [/(?:美团|\bmeituan\b)/i, "Meituan"],
    [/(?:抖音|\bdouyin\b)/i, "Douyin"],
    [/快手/i, "快手"],
    [/(?:小红书|\brednote\b)/i, "RedNote"],
    [/(?:高德地图|高德|\bamap\b)/i, "Amap"],
    [/(?:钉钉|\bdingtalk\b)/i, "DingTalk"],
    [/网易云音乐/i, "网易云音乐"],
  ],
});

/** Matches standalone natural-language or literal `clear` overlay requests. */
export function matchInstantLiveClear(text: string): LiveCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n")) return undefined;
  const direct = parseLiveCommand(trimmed);
  if (direct?.verb === "clear" && direct.kind === "overlay") return direct;
  if (INSTANT_CLEAR_PHRASE_RE.test(trimmed)) {
    return { verb: "clear", kind: "overlay", args: {}, raw: "clear" };
  }
  return undefined;
}

/**
 * Zero-LLM overlay clear or speculative reversible app/site pre-launch mid-sentence,
 * backed by per-target app keyword tables.
 */
export function matchInstantPartialPrep(
  partialText: string,
  target?: LiveTargetOs | (string & {}),
): LiveCommand | undefined {
  const text = partialText.trim();
  if (!text) return undefined;
  const clear = matchInstantLiveClear(text);
  if (clear) return clear;
  if (DESTRUCTIVE_PARTIAL_RE.test(text) || !OPEN_VERB_RE.test(text)) {
    return undefined;
  }
  for (const [pattern, url] of INSTANT_SITES) {
    if (pattern.test(text)) {
      return {
        verb: "open_url",
        kind: "gui",
        args: { url },
        raw: `open_url ${quoteLiveArg(url)}`,
      };
    }
  }
  const resolvedTarget =
    target !== undefined ? normalizeLiveTargetOs(target) : "macos";
  for (const [pattern, app] of INSTANT_APPS_BY_TARGET[resolvedTarget]) {
    if (pattern.test(text) && !isProtectedInstantAppTarget(app)) {
      return {
        verb: "open_app",
        kind: "gui",
        args: { app },
        raw: `open_app ${quoteLiveArg(app)}`,
      };
    }
  }
  return undefined;
}

const STANDALONE_LEADING_FILLER_RE =
  /^(?:(?:u+m+|u+h+|e+r+m*|h+m+m*|a+h+|o+h+|like|well|so|okay|ok|hey|hi|hello|yo|please|pls|just|actually)\b|(?:嗯+|呃+|额+|啊+|哦+|唉+|唉+|喂+|那个|就是|然后|好的|好吧|你好|您好|嗨|哈喽))[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a~～…-]*/iu;

const STANDALONE_EDGE_PUNCT_RE =
  /^[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a~～…-]+|[\s,.\u3002\uff0c!\uff01?\uff1f\u3001;:\uff1b\uff1a~～…-]+$/gu;

const STANDALONE_COMPOUND_CLAUSE_RE =
  /\b(?:and|then|after|before|while|to\s+[a-z]+|search|find|type|write|click|press|calculate|compute|check)\b|(?:然后|并且|再|接着|顺便|之后|帮我算|算一下|计算一下|算\s*[\d(（]|搜|搜索|查一下|查询|输入|点击|点一下|发消息|发送|看看)/iu;

const STANDALONE_OPEN_EN_RE =
  /^(?:(?:please|pls|can\s+you|could\s+you|would\s+you|will\s+you|help\s+me(?:\s+to)?)\s+)*(?:open|launch|start|switch\s+to|go\s+to|visit)\s+(?:up\s+)?(?:the\s+)?(.+?)(?:\s+(?:app|application|website|site|page|please))?$/iu;

const STANDALONE_OPEN_ZH_RE =
  /^(?:请|帮我|请帮我|麻烦|麻烦帮我|给我)*(?:打开|启动|切到|切换到|进入|开一下)(?:一下)?\s*(.+?)(?:\s*(?:一下|应用|软件|程序|app))?[吧啊呢哦呀嘛]?$/iu;

const STANDALONE_OPEN_BA_ZH_RE =
  /^(?:请|帮我|请帮我|麻烦|麻烦帮我|给我)*把\s*(.+?)\s*(?:打开|启动)(?:一下)?[吧啊呢哦呀嘛]?$/iu;

const STANDALONE_SITE_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  {
    bilibili: "https://www.bilibili.com",
    b站: "https://www.bilibili.com",
    哔哩哔哩: "https://www.bilibili.com",
    "beli beli": "https://www.bilibili.com",
    github: "https://github.com",
    arxiv: "https://arxiv.org",
    youtube: "https://www.youtube.com",
    油管: "https://www.youtube.com",
    google: "https://www.google.com",
    谷歌: "https://www.google.com",
    谷歌搜索: "https://www.google.com",
    baidu: "https://www.baidu.com",
    百度: "https://www.baidu.com",
    gmail: "https://mail.google.com",
    wikipedia: "https://www.wikipedia.org",
    linear: "https://linear.app",
    figma: "https://www.figma.com",
    zhihu: "https://www.zhihu.com",
    知乎: "https://www.zhihu.com",
  },
);

const STANDALONE_APPS_BY_TARGET: Readonly<
  Record<LiveTargetOs, Readonly<Record<string, string>>>
> = Object.freeze({
  macos: Object.freeze({
    calculator: "Calculator",
    计算器: "Calculator",
    safari: "Safari",
    chrome: "Google Chrome",
    "google chrome": "Google Chrome",
    谷歌浏览器: "Google Chrome",
    浏览器: "Google Chrome",
    browser: "Google Chrome",
    edge: "Microsoft Edge",
    "microsoft edge": "Microsoft Edge",
    vscode: "Visual Studio Code",
    "vs code": "Visual Studio Code",
    "visual studio code": "Visual Studio Code",
    terminal: "Terminal",
    终端: "Terminal",
    notes: "Notes",
    备忘录: "Notes",
    finder: "Finder",
    访达: "Finder",
    wechat: "WeChat",
    微信: "WeChat",
    lark: "Lark",
    feishu: "Feishu",
    飞书: "Lark",
    freeform: "Freeform",
    无边记: "Freeform",
    画板: "Freeform",
    白板: "Freeform",
    mail: "Mail",
    邮件: "Mail",
    calendar: "Calendar",
    日历: "Calendar",
    slack: "Slack",
    spotify: "Spotify",
    notion: "Notion",
    music: "Music",
    messages: "Messages",
  }),
  windows: Object.freeze({
    calculator: "Calculator",
    "calc.exe": "Calculator",
    计算器: "Calculator",
    chrome: "Google Chrome",
    "chrome.exe": "Google Chrome",
    "google chrome": "Google Chrome",
    谷歌浏览器: "Google Chrome",
    浏览器: "Google Chrome",
    browser: "Google Chrome",
    edge: "Microsoft Edge",
    "msedge.exe": "Microsoft Edge",
    "microsoft edge": "Microsoft Edge",
    vscode: "Visual Studio Code",
    code: "Visual Studio Code",
    "code.exe": "Visual Studio Code",
    "vs code": "Visual Studio Code",
    "visual studio code": "Visual Studio Code",
    terminal: "Windows Terminal",
    "windows terminal": "Windows Terminal",
    wt: "Windows Terminal",
    "wt.exe": "Windows Terminal",
    终端: "Windows Terminal",
    notepad: "Notepad",
    "notepad.exe": "Notepad",
    notes: "Notepad",
    记事本: "Notepad",
    备忘录: "Notepad",
    explorer: "Explorer",
    "explorer.exe": "Explorer",
    "file explorer": "Explorer",
    文件资源管理器: "Explorer",
    资源管理器: "Explorer",
    访达: "Explorer",
    wechat: "WeChat",
    "wechat.exe": "WeChat",
    微信: "WeChat",
    lark: "Lark",
    "lark.exe": "Lark",
    feishu: "Feishu",
    飞书: "Lark",
    paint: "Paint",
    mspaint: "Paint",
    "mspaint.exe": "Paint",
    画图: "Paint",
    画板: "Paint",
    白板: "Paint",
  }),
  linux: Object.freeze({
    calculator: "Calculator",
    计算器: "Calculator",
    chrome: "Google Chrome",
    "google chrome": "Google Chrome",
    谷歌浏览器: "Google Chrome",
    浏览器: "Google Chrome",
    browser: "Google Chrome",
    vscode: "Visual Studio Code",
    "vs code": "Visual Studio Code",
    "visual studio code": "Visual Studio Code",
    terminal: "Terminal",
    终端: "Terminal",
    files: "Files",
    finder: "Files",
    访达: "Files",
    wechat: "WeChat",
    微信: "WeChat",
    lark: "Lark",
    feishu: "Feishu",
    飞书: "Lark",
  }),
  android: Object.freeze({
    calculator: "Calculator",
    计算器: "Calculator",
    chrome: "Google Chrome",
    "google chrome": "Google Chrome",
    谷歌浏览器: "Google Chrome",
    浏览器: "Google Chrome",
    wechat: "WeChat",
    微信: "WeChat",
    lark: "Lark",
    feishu: "Feishu",
    飞书: "Lark",
    calendar: "Calendar",
    日历: "Calendar",
    qq: "QQ",
    taobao: "Taobao",
    淘宝: "Taobao",
    jd: "JD",
    京东: "JD",
    meituan: "Meituan",
    美团: "Meituan",
    douyin: "Douyin",
    抖音: "Douyin",
    快手: "快手",
    rednote: "RedNote",
    小红书: "RedNote",
    amap: "Amap",
    高德: "Amap",
    高德地图: "Amap",
    dingtalk: "DingTalk",
    钉钉: "DingTalk",
    网易云音乐: "网易云音乐",
  }),
});

function normalizeStandaloneHttpUrl(rawTarget: string): string | undefined {
  const trimmed = rawTarget.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z]{2,})+(?:\/[^\s]*)?$/i.test(
          trimmed,
        )
      ? `https://${trimmed}`
      : undefined;
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return undefined;
    }
    if (!parsed.hostname || !parsed.hostname.includes(".")) {
      return undefined;
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function stripStandaloneFillers(raw: string): string {
  let current = raw.replace(STANDALONE_EDGE_PUNCT_RE, "").trim();
  for (let i = 0; i < 8; i += 1) {
    const next = current
      .replace(STANDALONE_LEADING_FILLER_RE, "")
      .replace(STANDALONE_EDGE_PUNCT_RE, "")
      .trim();
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Matches ONLY unambiguous single-intent standalone commands (`clear`,
 * `open_app`, `open_url`) where the entire utterance contains no follow-up
 * instructions (never matches compound tasks like "打开计算器算 55+55").
 */
export function matchStandaloneInstantCommand(
  text: string,
  target?: LiveTargetOs | (string & {}),
): LiveCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n")) return undefined;

  const clear = matchInstantLiveClear(trimmed);
  if (clear) return clear;

  if (DESTRUCTIVE_PARTIAL_RE.test(trimmed)) return undefined;

  if (/^(?:open_app|open_url)\s+/i.test(trimmed)) {
    const direct = parseLiveCommand(trimmed);
    if (direct?.verb === "open_app" && typeof direct.args.app === "string") {
      const rawApp = direct.args.app.trim();
      if (!rawApp || isProtectedInstantAppTarget(rawApp)) {
        return undefined;
      }
      return direct;
    }
    if (direct?.verb === "open_url" && typeof direct.args.url === "string") {
      const safeUrl = normalizeStandaloneHttpUrl(direct.args.url);
      if (!safeUrl) return undefined;
      return {
        verb: "open_url",
        kind: "gui",
        args: { url: safeUrl },
        raw: `open_url ${quoteLiveArg(safeUrl)}`,
      };
    }
  }

  const cleaned = stripStandaloneFillers(trimmed);
  if (!cleaned || STANDALONE_COMPOUND_CLAUSE_RE.test(cleaned)) {
    return undefined;
  }

  const openMatch =
    STANDALONE_OPEN_EN_RE.exec(cleaned) ??
    STANDALONE_OPEN_BA_ZH_RE.exec(cleaned) ??
    STANDALONE_OPEN_ZH_RE.exec(cleaned);
  if (!openMatch?.[1]) return undefined;

  const rawTarget = openMatch[1]
    .replace(STANDALONE_EDGE_PUNCT_RE, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!rawTarget || STANDALONE_COMPOUND_CLAUSE_RE.test(rawTarget)) {
    return undefined;
  }

  const lowerTarget = rawTarget.toLowerCase();
  if (isProtectedInstantAppTarget(rawTarget)) {
    return undefined;
  }

  const resolvedTarget =
    target !== undefined ? normalizeLiveTargetOs(target) : "macos";
  const app = STANDALONE_APPS_BY_TARGET[resolvedTarget][lowerTarget];
  if (app && !isProtectedInstantAppTarget(app)) {
    return {
      verb: "open_app",
      kind: "gui",
      args: { app },
      raw: `open_app ${quoteLiveArg(app)}`,
    };
  }

  const site = STANDALONE_SITE_ALIASES[lowerTarget];
  if (site) {
    return {
      verb: "open_url",
      kind: "gui",
      args: { url: site },
      raw: `open_url ${quoteLiveArg(site)}`,
    };
  }

  const explicitUrl = normalizeStandaloneHttpUrl(rawTarget);
  if (explicitUrl) {
    return {
      verb: "open_url",
      kind: "gui",
      args: { url: explicitUrl },
      raw: `open_url ${quoteLiveArg(explicitUrl)}`,
    };
  }

  return undefined;
}
