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

export const LIVE_GRAMMAR_VERBS = [
  "say",
  "open_app",
  "open_url",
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
  "key_down",
  "key_up",
  "wait",
  "stroke",
  "circle",
  "ellipse",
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
]);

const VERB_ALIASES: Readonly<Record<string, LiveGrammarVerb>> = {
  double: "double_click",
  doubleclick: "double_click",
  dblclick: "double_click",
  rightclick: "right_click",
  openapp: "open_app",
  openurl: "open_url",
  mousedown: "mouse_down",
  mouseup: "mouse_up",
  holdkey: "hold_key",
  keydown: "key_down",
  keyup: "key_up",
  hold: "key_down",
  release: "key_up",
  key: "press",
  keypress: "press",
  sleep: "wait",
};

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

export function isLiveGuiCommand(cmd: LiveCommand): boolean {
  return cmd.kind === "gui";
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
const WHOLE_TAG_RE = /^<\/?[a-zA-Z_|][\w:|.-]*(?:\s[^<>]*)?\/?>$/;
const LEADING_TAGS_RE = /^(?:<\/?[a-zA-Z_|][\w:|.-]*(?:\s[^<>]*)?\/?>\s*)+/;
const TRAILING_TAGS_RE = /(?:\s*<\/?[a-zA-Z_|][\w:|.-]*(?:\s[^<>]*)?\/?>)+$/;
const THINK_OPEN_RE = /<(think|thinking|reasoning)>/i;
const BULLET_RE = /^(?:[-*•+]\s+)+/;
const NUMBERING_RE = /^\(?\d{1,3}[.)]\s+/;
const TOOL_CALL_JSON_RE = /^\{.*\}$/;

/**
 * Strips presentation noise from one raw line. Returns `undefined` when the
 * line carries nothing executable (blank, fence marker, bare tag).
 */
export function normalizeLiveLine(rawLine: string): string | undefined {
  let line = rawLine.replace(/\r/g, "").replace(/\u00a0/g, " ").trim();
  if (!line) return undefined;
  if (FENCE_RE.test(line)) return undefined;
  if (WHOLE_TAG_RE.test(line)) return undefined;
  for (let i = 0; i < 4; i += 1) {
    const before = line;
    line = line
      .replace(LEADING_TAGS_RE, "")
      .replace(TRAILING_TAGS_RE, "")
      .trim();
    line = line.replace(BULLET_RE, "").replace(NUMBERING_RE, "").trim();
    if (line.startsWith("`") && line.endsWith("`") && line.length >= 2) {
      line = line.replace(/^`+/, "").replace(/`+$/, "").trim();
    }
    if (!line || FENCE_RE.test(line) || WHOLE_TAG_RE.test(line)) {
      return undefined;
    }
    if (line === before) break;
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
    if (ch === quote) {
      return { value, end: i + 1, terminated: true };
    }
    value += ch;
    i += 1;
  }
  return { value, end: i, terminated: false };
}

const QUOTE_CHARS = new Set(['"', "\u201c", "\u201d"]);

function normalizeQuotes(src: string): string {
  return src.replace(/[\u201c\u201d]/g, '"');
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
    if (QUOTE_CHARS.has(ch)) {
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
        if (j < src.length && QUOTE_CHARS.has(src[j]!)) {
          const q = readQuoted(src, j);
          word = q.value;
          quotedValue = true;
          if (!q.terminated) unterminatedQuote = true;
          j = q.end;
          break;
        }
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
  const cleaned = text.replace(/^[([{]+|[)\]},;]+$/g, "").trim();
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : undefined;
}

/** Split tokens like `100,200` or `(100, 200)` into separate numeric tokens. */
function expandNumericTokens(tokens: readonly Token[]): Token[] {
  const out: Token[] = [];
  for (const token of tokens) {
    if (token.quoted || token.key !== undefined) {
      out.push(token);
      continue;
    }
    const stripped = token.text.replace(/[()[\]{}]/g, "");
    if (/^[-+\d.,]+$/.test(stripped) && stripped.includes(",")) {
      for (const part of stripped.split(",")) {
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

function numberList(tokens: readonly Token[], from: number): number[] {
  const values: number[] = [];
  for (let i = from; i < tokens.length; i += 1) {
    const value = parseNumberToken(tokens[i]!.text);
    if (value === undefined) throw new ArgError("invalid_point");
    values.push(Math.round(value));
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
  // Bare numbers are seconds (e.g. `ttl=5`); an explicit `ms` suffix is ms.
  const ms = unit === "ms" ? value : value * 1000;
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
        const width = parseNumberToken(value);
        if (width !== undefined) args.width = Math.max(1, Math.round(width));
        break;
      }
      case "ttl": {
        const ttl = parseTtlMs(value);
        if (ttl !== undefined) args.ttlMs = ttl;
        break;
      }
      default: {
        const numeric = parseNumberToken(value);
        args[key] = numeric !== undefined ? numeric : value;
      }
    }
  }
}

function normalizeKeyCombo(tokens: readonly Token[]): string {
  return tokens
    .map((t) => t.text)
    .join("")
    .split("+")
    .map((part) => part.trim())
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

function parseVerbArgs(
  verb: LiveGrammarVerb,
  allRest: readonly Token[],
  positionalRaw: readonly Token[],
  options: readonly Token[],
): ParsedArgs {
  const numeric = expandNumericTokens(positionalRaw);
  const args: Record<string, LiveCommandArgValue> = {};
  switch (verb) {
    case "say":
      args.text = requiredTextArg(allRest, 0, "text");
      return { kind: "reply", args };
    case "open_app":
      args.app = requiredTextArg(allRest, 0, "app");
      return { kind: "gui", args };
    case "open_url":
      args.url = requiredTextArg(allRest, 0, "url");
      return { kind: "gui", args };
    case "type":
      args.text = requiredTextArg(allRest, 0, "text");
      return { kind: "gui", args };
    case "move":
    case "double_click":
    case "right_click":
    case "mouse_down":
    case "mouse_up":
      args.x = intAt(numeric, 0, "x");
      args.y = intAt(numeric, 1, "y");
      if (verb === "right_click") args.button = "right";
      return { kind: "gui", args };
    case "click": {
      args.x = intAt(numeric, 0, "x");
      args.y = intAt(numeric, 1, "y");
      const button = numeric[2]?.text.toLowerCase();
      if (button !== undefined && !["left", "right", "middle"].includes(button)) {
        throw new ArgError("invalid_button");
      }
      args.button = button ?? "left";
      return { kind: "gui", args };
    }
    case "drag":
      args.x1 = intAt(numeric, 0, "x1");
      args.y1 = intAt(numeric, 1, "y1");
      args.x2 = intAt(numeric, 2, "x2");
      args.y2 = intAt(numeric, 3, "y2");
      return { kind: "gui", args };
    case "scroll": {
      args.x = intAt(numeric, 0, "x");
      args.y = intAt(numeric, 1, "y");
      if (numeric.length >= 4) {
        args.dx = intAt(numeric, 2, "dx");
        args.dy = intAt(numeric, 3, "dy");
      } else {
        args.dx = 0;
        args.dy = intAt(numeric, 2, "dy");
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
      const key = normalizeKeyCombo(positionalRaw);
      if (!key) throw new ArgError("missing_key");
      args.key = key;
      return { kind: "gui", args };
    }
    case "hotkey": {
      const keys = normalizeKeyCombo(positionalRaw);
      if (!keys) throw new ArgError("missing_keys");
      args.keys = keys;
      return { kind: "gui", args };
    }
    case "hold_key": {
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
      const raw = positionalRaw[0]?.text;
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
      const points = numberList(numeric, 0);
      requirePointCount(points, 4);
      args.points = points;
      applyOptions(args, options);
      return { kind: "gui", args };
    }
    case "pen":
    case "marker": {
      const points = numberList(numeric, 0);
      requirePointCount(points, 4);
      args.points = points;
      applyOptions(args, options);
      args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: "overlay", args };
    }
    case "circle": {
      let circleNumeric = numeric;
      let trailingColor: string | undefined;
      if (numeric.length >= 4) {
        const last = numeric[numeric.length - 1]!;
        if (parseNumberToken(last.text) === undefined) {
          trailingColor = resolveColorToken(last.text);
          if (trailingColor !== undefined) {
            circleNumeric = numeric.slice(0, -1);
          }
        }
      }
      args.cx = intAt(circleNumeric, 0, "cx");
      args.cy = intAt(circleNumeric, 1, "cy");
      args.r = intAt(circleNumeric, 2, "r");
      if (circleNumeric.length > 3) {
        args.segments = intAt(circleNumeric, 3, "segments");
      }
      if (circleNumeric.length > 4) throw new ArgError("too_many_args");
      if (trailingColor !== undefined) {
        args.color = trailingColor;
      }
      applyOptions(args, options);
      return { kind: args.color !== undefined ? "overlay" : "gui", args };
    }
    case "ellipse": {
      let ellipseNumeric = numeric;
      let trailingColor: string | undefined;
      if (numeric.length >= 5) {
        const last = numeric[numeric.length - 1]!;
        if (parseNumberToken(last.text) === undefined) {
          trailingColor = resolveColorToken(last.text);
          if (trailingColor !== undefined) {
            ellipseNumeric = numeric.slice(0, -1);
          }
        }
      }
      args.cx = intAt(ellipseNumeric, 0, "cx");
      args.cy = intAt(ellipseNumeric, 1, "cy");
      args.rx = intAt(ellipseNumeric, 2, "rx");
      args.ry = intAt(ellipseNumeric, 3, "ry");
      if (ellipseNumeric.length > 4) {
        args.angle = intAt(ellipseNumeric, 4, "angle");
      }
      if (ellipseNumeric.length > 5) throw new ArgError("too_many_args");
      if (trailingColor !== undefined) {
        args.color = trailingColor;
      }
      applyOptions(args, options);
      return { kind: args.color !== undefined ? "overlay" : "gui", args };
    }
    case "label": {
      // label X Y "text" (supports `100 200` and `100,200`)
      const coords: Token[] = [];
      let textStart = 0;
      while (textStart < positionalRaw.length && coords.length < 2) {
        const candidate = positionalRaw[textStart];
        if (!candidate) break;
        coords.push(...expandNumericTokens([candidate]));
        textStart += 1;
      }
      args.x = intAt(coords, 0, "x");
      args.y = intAt(coords, 1, "y");
      args.text = requiredTextArg(positionalRaw, textStart, "text");
      applyOptions(args, options);
      args.color ??= LIVE_DEFAULT_COLOR;
      return { kind: "overlay", args };
    }
    case "caption":
      args.text = requiredTextArg(positionalRaw, 0, "text");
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

/**
 * Parses one already-split line. Stateless (fences / think blocks are tracked
 * by `LiveLineParser`).
 */
export function parseLiveLine(rawLine: string): LiveLineOutcome {
  const line = normalizeLiveLine(rawLine);
  if (line === undefined) return { type: "ignored" };
  if (line.startsWith("#")) {
    return { type: "comment", text: line };
  }
  if (TOOL_CALL_JSON_RE.test(line) && /"(?:name|arguments)"/.test(line)) {
    return { type: "ignored" };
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

export class LiveLineParser implements LiveGrammarParser {
  readonly #onError?: (error: LiveParseError) => void;
  readonly #onComment?: (text: string) => void;
  readonly #maxLineChars: number;
  #buffer = "";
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
