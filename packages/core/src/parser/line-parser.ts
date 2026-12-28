import {
  MAX_WAIT_MS,
  isClickPacingAction,
  isClickPacingArgs,
  type SkydiveCoordinateSpace,
} from "../protocol/types.js";

export type ParsedCommandCategory = "acting" | "guide" | "meta";

export type ActingVerb =
  | "move"
  | "click"
  | "double"
  | "drag"
  | "scroll"
  | "type"
  | "press"
  | "hold"
  | "release"
  | "steer"
  | "wait"
  | "confirm"
  | "open"
  | "focus"
  | "menu"
  | "set_value"
  | "select"
  | "scroll_to"
  | "inspect"
  | "window";

export type GuideVerb =
  | "point"
  | "circle"
  | "arrow"
  | "highlight"
  | "line"
  | "rect"
  | "fill"
  | "arc"
  | "polyline"
  | "platter"
  | "ink"
  | "step"
  | "label"
  | "clear";

export type MetaVerb = "task" | "files" | "say" | "note" | "answer" | "done";

export type SkydiveVerb = ActingVerb | GuideVerb | MetaVerb;

export interface ParsedCommand {
  readonly line: string;
  readonly verb: SkydiveVerb;
  readonly category: ParsedCommandCategory;
  readonly args: readonly (string | number)[];
  readonly elementIndex?: number;
  readonly targetPoint?: readonly [number, number];
  readonly rect?: readonly [number, number, number, number];
  readonly circleBounds?: true;
  readonly endPoint?: readonly [number, number];
  readonly points?: readonly (readonly [number, number])[];
  readonly angles?: readonly [number, number];
  readonly tool?: string;
  readonly inkGesture?: string;
  readonly inkColor?: string;
  readonly text?: string;
  readonly keys?: readonly string[];
  readonly waitMs?: number;
  readonly clickCount?: number;
  readonly stepNumber?: number;
  /** Total acknowledged presses requested, including this first press. */
  readonly followCount?: number;
  readonly followCue?: string;
  readonly followLabel?: string;
  readonly followPath?: readonly string[];
}

export interface LineParseSuccess {
  readonly ok: true;
  readonly command: ParsedCommand;
}

export interface LineParseFailure {
  readonly ok: false;
  readonly line: string;
  readonly code: string;
  readonly error: string;
}

export type LineParseOutcome = LineParseSuccess | LineParseFailure;

export interface LineParserOptions {
  readonly coordinateSpace?: SkydiveCoordinateSpace;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly follow?:
    | {
        readonly source: number;
        readonly button: number;
        readonly limit: number;
      }
    | { readonly visual: true; readonly limit: number }
    | { readonly path: true; readonly limit: number };
  /**
   * Enables Port B extended annotation verb aliases (`box`, `clearAnnotations`,
   * `clear_annotations`, `rectangle`, `callout`, `clear_ink`, `erase_all`) and
   * trailing/penultimate named-color stripping while preserving first-class
   * `rect` and `line` verbs. Defaults to `true` (`false` cleanly rolls back to
   * raw canonical annotation verbs and `#RRGGBB`-only colors).
   */
  readonly allowExtendedAnnotationAliases?: boolean;
}

interface Token {
  readonly value: string;
  readonly quoted: boolean;
}

function stripDsmlTags(rawLine: string): string {
  // Strip leaked DeepSeek/Qwen DSML tags using unicode escapes (no literal fullwidth chars).
  return rawLine
    .replace(/<\/?(?:\||\uFF5C)DSML(?:\||\uFF5C)[^>]*>/gi, "")
    .trim();
}

const STEER_KEY_ALIASES: Readonly<Record<string, string>> = {
  w: "w",
  a: "a",
  s: "s",
  d: "d",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
};

const STEER_OPPOSITE_PAIRS: readonly (readonly [string, string])[] = [
  ["w", "s"],
  ["a", "d"],
  ["up", "down"],
  ["left", "right"],
];

function stripTrailingInlineComment(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === "#" && i > 0 && (line[i - 1] === " " || line[i - 1] === "\t")) {
      const rest = line.slice(i);
      // Only strip trailing inline comments (`# comment`, `## note`, trailing `#`).
      // Preserve `#N` element refs, `#RRGGBB` colors, and literal placeholder refs
      // like `#N` so malformed placeholder refs surface cleanly to format rescue.
      if (/^#(?:\s|#|$)/.test(rest)) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line;
}

function isIgnorableLine(trimmed: string): boolean {
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) return true;
  if (trimmed.startsWith("//") || trimmed.startsWith("<!--")) return true;
  // Markdown headings or comment lines (`# Heading` or `# comment`), not `#N`.
  if (/^#(?:\s|#)/.test(trimmed)) return true;
  return false;
}

function preprocessLine(rawLine: string): string {
  let line = stripDsmlTags(rawLine);
  // Strip leaked LLM tool/stop control tags (e.g., Qwen `<tool_call>` or `<|im_end|>`).
  line = line
    .replace(
      /<\/?(?:tool_call|tool_response)>|<\|(?:im_end|im_start|endoftext)\|>/gi,
      "",
    )
    .trim();
  // Strip leading list markers like "- ", "* ", "1. ", "2) ".
  line = line.replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, "").trim();
  // Strip wrapping inline code backticks when the entire line is wrapped.
  if (line.length >= 2 && line.startsWith("`") && line.endsWith("`")) {
    line = line.slice(1, -1).trim();
  }
  // Typographic quotes inside a string belong to the user. Rewriting those
  // can corrupt typed text and even turn a verified completion into a retry.
  // Normalize typographic quotes BEFORE unwrapping native point tags so
  // typographic-quoted strings like `say “<|point|>[[602,707]]<|/point|>”` stay intact.
  line = line.replace(/"(?:[^"\\]|\\.)*"|[\u201C\u201D]/g, (token) =>
    token.startsWith('"') ? token : '"',
  );
  // Unwrap native point tags (e.g. DeepSeek `<|point|>[[x,y]]<|/point|>`) outside
  // quoted strings into plain `x y` coordinates (using unicode escape for U+FF5C).
  line = line
    .replace(
      /"(?:[^"\\]|\\.)*"|<[|\uFF5C]point[|\uFF5C]>\s*(?:[[({]+\s*)?(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)(?:\s*[\])}]+)?\s*<(?:\/[|\uFF5C]|[|\uFF5C]\/)point[|\uFF5C]>/gi,
      (token, x?: string, y?: string) =>
        token.startsWith('"') ? token : `${x ?? ""} ${y ?? ""}`,
    )
    .trim();
  // Strip trailing inline `# comment` outside quotes while preserving `#N` and `#RRGGBB`.
  line = stripTrailingInlineComment(line);
  // Convert call-style syntax `verb(arg1, arg2)` into `verb arg1 arg2`.
  const callMatch = /^([a-zA-Z_][a-zA-Z0-9_-]*)\((.*)\)$/.exec(line);
  if (callMatch?.[1] !== undefined && callMatch[2] !== undefined) {
    line = `${callMatch[1]} ${callMatch[2].trim()}`.trim();
  }
  return line;
}

function tokenizeLine(rawLine: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = rawLine.length;

  while (i < len) {
    while (
      i < len &&
      (rawLine[i] === " " || rawLine[i] === "\t" || rawLine[i] === ",")
    ) {
      i += 1;
    }
    if (i >= len) break;

    if (rawLine[i] === '"') {
      i += 1;
      let out = "";
      let closed = false;
      while (i < len) {
        const ch = rawLine[i]!;
        if (ch === "\\") {
          if (i + 1 >= len) {
            throw new Error("Trailing backslash inside quoted string");
          }
          const next = rawLine[i + 1]!;
          if (next === '"') out += '"';
          else if (next === "\\") out += "\\";
          else if (next === "n") out += "\n";
          else if (next === "r") out += "\r";
          else if (next === "t") out += "\t";
          else if (next === "'") out += "'";
          else {
            throw new Error(`Unsupported escape sequence \\${next}`);
          }
          i += 2;
          continue;
        }
        if (ch === '"') {
          closed = true;
          i += 1;
          break;
        }
        out += ch;
        i += 1;
      }
      if (!closed) {
        throw new Error("Unterminated quoted string");
      }
      if (
        i < len &&
        rawLine[i] !== " " &&
        rawLine[i] !== "\t" &&
        rawLine[i] !== ","
      ) {
        throw new Error("Unexpected trailing character after closing quote");
      }
      tokens.push({ value: out, quoted: true });
      continue;
    }

    const start = i;
    while (
      i < len &&
      rawLine[i] !== " " &&
      rawLine[i] !== "\t" &&
      rawLine[i] !== ","
    ) {
      if (rawLine[i] === '"') {
        throw new Error("Unexpected quote inside unquoted token");
      }
      i += 1;
    }
    tokens.push({ value: rawLine.slice(start, i), quoted: false });
  }

  return tokens;
}

function parseFiniteNumber(token: Token | undefined, label: string): number {
  if (!token || token.quoted) {
    throw new Error(`Expected numeric ${label}`);
  }
  const num = Number(token.value);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid number for ${label}: ${token.value}`);
  }
  return num;
}

function parseElementRef(token: Token | undefined): number {
  if (!token || token.quoted) {
    throw new Error("Expected #N element reference");
  }
  const match = /^#([1-9]\d*)$/.exec(token.value);
  if (!match?.[1]) {
    throw new Error(`Invalid element reference: ${token.value}`);
  }
  const idx = Number(match[1]);
  if (!Number.isSafeInteger(idx) || idx < 1) {
    throw new Error(`Invalid element index: ${token.value}`);
  }
  return idx;
}

function isElementRefToken(token: Token | undefined): boolean {
  return Boolean(token && !token.quoted && token.value.startsWith("#"));
}

function parseQuotedString(token: Token | undefined, label: string): string {
  if (!token || !token.quoted) {
    throw new Error(`Expected double-quoted string for ${label}`);
  }
  return token.value;
}

function parseMouseButton(
  token: Token | undefined,
): "left" | "right" | "middle" {
  if (!token || token.quoted) {
    throw new Error("Expected mouse button (left|right|middle)");
  }
  const lower = token.value.toLowerCase();
  if (lower !== "left" && lower !== "right" && lower !== "middle") {
    throw new Error(`Invalid mouse button: ${token.value}`);
  }
  return lower;
}

function parseClickCount(token: Token): number | undefined {
  if (token.quoted) return undefined;
  const match = /^x([1-3])$/i.exec(token.value);
  if (!match?.[1]) return undefined;
  return Number(match[1]);
}

function parseKeyCombo(token: Token | undefined): readonly string[] {
  if (!token || token.quoted || token.value.length === 0) {
    throw new Error("Expected key or key+key combo");
  }
  const parts = token.value.split("+");
  if (parts.some((p) => p.length === 0)) {
    throw new Error(`Malformed key combo: ${token.value}`);
  }
  return parts.map((p) => p.toLowerCase());
}

function parseSingleKey(token: Token | undefined): string {
  if (!token || token.quoted || token.value.length === 0) {
    throw new Error("Expected key name");
  }
  if (token.value.includes("+")) {
    throw new Error(`Expected single key, got combo: ${token.value}`);
  }
  return token.value.toLowerCase();
}

const ANNOTATION_COLORS = new Map([
  ["red", "#ff0000"],
  ["orange", "#ffa500"],
  ["yellow", "#ffff00"],
  ["green", "#008000"],
  ["blue", "#0000ff"],
  ["purple", "#800080"],
  ["pink", "#ffc0cb"],
  ["white", "#ffffff"],
  ["black", "#000000"],
]);

const EXTENDED_ANNOTATION_COLORS = new Map([
  ...ANNOTATION_COLORS,
  ["cyan", "#00ffff"],
  ["magenta", "#ff00ff"],
  ["teal", "#008080"],
  ["gray", "#808080"],
  ["grey", "#808080"],
  ["gold", "#ffd700"],
  ["amber", "#ffbf00"],
  ["lime", "#00ff00"],
  ["indigo", "#4b0082"],
  ["violet", "#ee82ee"],
]);

const CORE_VERB_ALIASES: Readonly<Record<string, string>> = {
  double_click: "double",
  doubleclick: "double",
  dblclick: "double",
  right_click: "right_click",
  rightclick: "right_click",
  rclick: "right_click",
  hotkey: "press",
  key: "press",
  shortcut: "press",
  keypress: "press",
  write: "type",
  input: "type",
  type_text: "type",
  sleep: "wait",
  pause: "wait",
  finish: "done",
  complete: "done",
  launch: "open",
  switch: "open",
};

const EXTENDED_ANNOTATION_ALIASES: Readonly<Record<string, string>> = {
  box: "highlight",
  rectangle: "rect",
  callout: "platter",
  clearannotations: "clear",
  clear_annotations: "clear",
  clearink: "clear",
  clear_ink: "clear",
  erase_all: "clear",
};

export class LineParser {
  #buffer = "";
  #inThinkBlock = false;
  readonly #coordinateSpace: SkydiveCoordinateSpace;
  readonly #maxWidth: number;
  readonly #maxHeight: number;
  readonly #follow: LineParserOptions["follow"];
  readonly #allowExtendedAnnotationAliases: boolean;

  constructor(options: LineParserOptions = {}) {
    this.#follow = options.follow;
    this.#coordinateSpace = options.coordinateSpace ?? "norm1000";
    this.#maxWidth =
      options.maxWidth ?? (this.#coordinateSpace === "norm1000" ? 1000 : 16384);
    this.#maxHeight =
      options.maxHeight ??
      (this.#coordinateSpace === "norm1000" ? 1000 : 16384);
    this.#allowExtendedAnnotationAliases =
      options.allowExtendedAnnotationAliases ?? true;
  }

  push(chunk: string): LineParseOutcome[] {
    this.#buffer += chunk;
    const results: LineParseOutcome[] = [];

    let newlineIdx = this.#buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const raw = this.#buffer.slice(0, newlineIdx).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(newlineIdx + 1);
      this.#consumeRawLine(raw, results);
      newlineIdx = this.#buffer.indexOf("\n");
    }

    return results;
  }

  flush(): LineParseOutcome[] {
    const raw = this.#buffer.replace(/\r$/, "");
    this.#buffer = "";
    const results: LineParseOutcome[] = [];
    this.#consumeRawLine(raw, results);
    return results;
  }

  reset(): void {
    this.#buffer = "";
    this.#inThinkBlock = false;
  }

  #consumeRawLine(raw: string, results: LineParseOutcome[]): void {
    let remaining = raw;
    while (remaining.length > 0) {
      if (this.#inThinkBlock) {
        const closeIdx = remaining.toLowerCase().indexOf("</think>");
        if (closeIdx === -1) {
          return;
        }
        remaining = remaining.slice(closeIdx + "</think>".length);
        this.#inThinkBlock = false;
        continue;
      }
      const openIdx = remaining.toLowerCase().indexOf("<think>");
      if (openIdx === -1) {
        break;
      }
      const before = stripDsmlTags(remaining.slice(0, openIdx));
      if (!isIgnorableLine(before)) {
        results.push(this.parseLine(before));
      }
      remaining = remaining.slice(openIdx + "<think>".length);
      this.#inThinkBlock = true;
    }

    const trimmed = stripDsmlTags(remaining);
    if (!isIgnorableLine(trimmed)) {
      results.push(this.parseLine(trimmed));
    }
  }

  // A single unquoted reference is safe to quote only for the non-acting
  // terminal reply. Never repair a coordinate, target or executable line.
  repairDone(parsed: LineParseOutcome): LineParseOutcome {
    if (parsed.ok) return parsed;
    const word = /^done[ \t]+([\p{L}\p{N}][\p{L}\p{M}\p{N}._-]{0,127})$/u.exec(
      parsed.line,
    )?.[1];
    return word ? this.parseLine("done " + JSON.stringify(word)) : parsed;
  }

  parseLine(rawLine: string): LineParseOutcome {
    const line = preprocessLine(rawLine);
    let tokens: Token[];
    try {
      // The label after ':' is display text, never another command or token.
      const colon = /^confirm[ \t]+/i.test(line) ? line.indexOf(":") : -1;
      tokens = tokenizeLine(colon < 0 ? line : line.slice(0, colon));
    } catch (error) {
      return {
        ok: false,
        line,
        code: "MALFORMED_QUOTES",
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const head = tokens[0];
    if (!head || head.quoted) {
      return {
        ok: false,
        line,
        code: "UNKNOWN_VERB",
        error: "Command line must start with an unquoted verb",
      };
    }

    const rawVerb = head.value.toLowerCase();
    if (
      rawVerb === "delegate_background" ||
      rawVerb === "delegate" ||
      rawVerb === "delegate_pi" ||
      rawVerb === "run_background" ||
      rawVerb === "exec" ||
      rawVerb === "shell" ||
      rawVerb === "bash"
    ) {
      return {
        ok: false,
        line,
        code: "FORBIDDEN_UNTRUSTED_DELEGATION",
        error: `Background delegation cannot be authorized by planner/VLM output (${rawVerb}); structured verified_user_turn DelegationRequest required [D1-02]`,
      };
    }
    const verb =
      CORE_VERB_ALIASES[rawVerb] ??
      (this.#allowExtendedAnnotationAliases
        ? EXTENDED_ANNOTATION_ALIASES[rawVerb]
        : undefined) ??
      rawVerb;
    try {
      const last = tokens.at(-1);
      // Strip a named color before parsing coordinates. A fourth numeric
      // argument to circle denotes bounds, while a quoted color is a label.
      if (
        this.#allowExtendedAnnotationAliases &&
        /^(circle|arrow|line|rect|fill|highlight|point|step|label)$/.test(verb)
      ) {
        const minColorIndex = verb === "step" ? 3 : 2;
        const candidateIndices = last?.quoted
          ? [tokens.length - 2]
          : [tokens.length - 1];
        for (const colorIndex of candidateIndices) {
          const token = tokens[colorIndex];
          const inkColor =
            colorIndex >= minColorIndex && token && !token.quoted
              ? EXTENDED_ANNOTATION_COLORS.get(token.value.toLowerCase())
              : undefined;
          if (inkColor) {
            const args = tokens.slice(1);
            args.splice(colorIndex - 1, 1);
            const command = this.#parseCommand(line, verb, args);
            return { ok: true, command: { ...command, inkColor } };
          }
        }
      }
      const colored =
        last &&
        !last.quoted &&
        /^#[0-9a-f]{6}$/i.test(last.value) &&
        (/^(point|step|highlight|rect|fill|arrow|line|polyline|circle|arc|label)$/.test(
          verb,
        ) ||
          (verb === "ink" &&
            /^(pen[2-7]?|marker|text1)$/i.test(tokens[1]?.value ?? "")));
      // A six-digit numeric token can also be an AX handle. Preserve that form.
      if (colored && tokens.length > (verb === "step" ? 3 : 2)) {
        const command = this.#parseCommand(line, verb, tokens.slice(1, -1));
        return { ok: true, command: { ...command, inkColor: last.value } };
      }
      const command = this.#parseCommand(line, verb, tokens.slice(1));
      return { ok: true, command };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.startsWith("Unknown verb")
        ? "UNKNOWN_VERB"
        : message.includes("wait")
          ? "WAIT_OUT_OF_RANGE"
          : message.includes("out of range")
            ? "COORDINATE_OUT_OF_RANGE"
            : "INVALID_ARGUMENTS";
      return { ok: false, line, code, error: message };
    }
  }

  #assertX(x: number): number {
    if (x < 0 || x > this.#maxWidth) {
      throw new Error(`X coordinate out of range [0, ${this.#maxWidth}]: ${x}`);
    }
    return x;
  }

  #assertY(y: number): number {
    if (y < 0 || y > this.#maxHeight) {
      throw new Error(
        `Y coordinate out of range [0, ${this.#maxHeight}]: ${y}`,
      );
    }
    return y;
  }

  #assertDim(val: number, max: number, label: string): number {
    if (val <= 0 || val > max) {
      throw new Error(`${label} out of range (0, ${max}]: ${val}`);
    }
    return val;
  }

  #parseCoordinatePair(
    xToken: Token | undefined,
    yToken: Token | undefined,
    xLabel = "x",
    yLabel = "y",
  ): readonly [number, number] {
    let x = parseFiniteNumber(xToken, xLabel);
    let y = parseFiniteNumber(yToken, yLabel);
    if (
      xToken &&
      yToken &&
      !xToken.quoted &&
      !yToken.quoted &&
      xToken.value.includes(".") &&
      yToken.value.includes(".") &&
      x >= 0 &&
      x <= 1 &&
      y >= 0 &&
      y <= 1
    ) {
      if (this.#coordinateSpace === "norm1000") {
        x = Math.round(x * 1000);
        y = Math.round(y * 1000);
      } else if (this.#maxWidth > 1 && this.#maxHeight > 1) {
        x = Math.round(x * this.#maxWidth);
        y = Math.round(y * this.#maxHeight);
      }
    }
    return [this.#assertX(x), this.#assertY(y)];
  }

  #assertArity(args: readonly Token[], expected: number, verb: string): void {
    if (args.length !== expected) {
      throw new Error(
        `${verb} expects ${expected} arguments, got ${args.length}`,
      );
    }
  }

  #parseCommand(
    line: string,
    verb: string,
    args: readonly Token[],
  ): ParsedCommand {
    switch (verb) {
      case "move": {
        if (args.length !== 2 && args.length !== 3) {
          throw new Error("move expects x y [speed]");
        }
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        const speed = args[2] && parseFiniteNumber(args[2], "move speed");
        if (speed !== undefined && speed < 1) {
          throw new Error("move speed must be at least 1 point per second");
        }
        return {
          line,
          verb,
          category: "acting",
          args: speed === undefined ? [x, y] : [x, y, speed],
          targetPoint: [x, y],
        };
      }

      case "right_click": {
        if (args.length === 1 && isElementRefToken(args[0])) {
          const elementIndex = parseElementRef(args[0]);
          return {
            line,
            verb: "click",
            category: "acting",
            args: [`#${elementIndex}`, "right"],
            elementIndex,
            clickCount: 1,
          };
        }
        this.#assertArity(args, 2, "right_click");
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        return {
          line,
          verb: "click",
          category: "acting",
          args: [x, y, "right"],
          targetPoint: [x, y],
          clickCount: 1,
        };
      }

      case "click": {
        if (isElementRefToken(args[0])) {
          if (args.length < 1 || args.length > 3) {
            throw new Error(
              `click #N expects 1 to 3 arguments, got ${args.length}`,
            );
          }
          const elementIndex = parseElementRef(args[0]);
          let button: "left" | "right" | "middle" = "left";
          let clickCount = 1;
          for (const extra of args.slice(1)) {
            const count = parseClickCount(extra);
            if (count !== undefined) {
              clickCount = count;
            } else {
              button = parseMouseButton(extra);
            }
          }
          return {
            line,
            verb: clickCount === 2 && button === "left" ? "double" : "click",
            category: "acting",
            args: [`#${elementIndex}`, button],
            elementIndex,
            clickCount,
          };
        }

        if (args.length < 2 || args.length > 4) {
          throw new Error(`click expects 2 to 4 arguments, got ${args.length}`);
        }
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        let button: "left" | "right" | "middle" = "left";
        let clickCount = 1;
        for (const extra of args.slice(2)) {
          const count = parseClickCount(extra);
          if (count !== undefined) {
            clickCount = count;
          } else {
            button = parseMouseButton(extra);
          }
        }
        return {
          line,
          verb: clickCount === 2 && button === "left" ? "double" : "click",
          category: "acting",
          args: [x, y, button],
          targetPoint: [x, y],
          clickCount,
        };
      }

      case "double": {
        if (args.length === 1 && isElementRefToken(args[0])) {
          const elementIndex = parseElementRef(args[0]);
          return {
            line,
            verb,
            category: "acting",
            args: [`#${elementIndex}`],
            elementIndex,
            clickCount: 2,
          };
        }
        this.#assertArity(args, 2, verb);
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        return {
          line,
          verb,
          category: "acting",
          args: [x, y],
          targetPoint: [x, y],
          clickCount: 2,
        };
      }

      case "drag": {
        this.#assertArity(args, 4, verb);
        const [x1, y1] = this.#parseCoordinatePair(
          args[0],
          args[1],
          "x1",
          "y1",
        );
        const [x2, y2] = this.#parseCoordinatePair(
          args[2],
          args[3],
          "x2",
          "y2",
        );
        return {
          line,
          verb,
          category: "acting",
          args: [x1, y1, x2, y2],
          targetPoint: [x1, y1],
          endPoint: [x2, y2],
        };
      }

      case "scroll": {
        this.#assertArity(args, 4, verb);
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        const dx = parseFiniteNumber(args[2], "dx");
        const dy = parseFiniteNumber(args[3], "dy");
        if (Math.abs(dx) > 5000 || Math.abs(dy) > 5000) {
          throw new Error(`scroll delta out of range: ${dx}, ${dy}`);
        }
        return {
          line,
          verb,
          category: "acting",
          args: [x, y, dx, dy],
          targetPoint: [x, y],
        };
      }

      case "type": {
        if (args.length === 1) {
          const text = parseQuotedString(args[0], "text");
          if (text.length === 0) {
            throw new Error("type text must not be empty");
          }
          return {
            line,
            verb,
            category: "acting",
            args: [text],
            text,
          };
        }
        if (args.length === 2) {
          const elementIndex = parseElementRef(args[0]);
          const text = parseQuotedString(args[1], "text");
          if (text.length === 0) {
            throw new Error("type text must not be empty");
          }
          return {
            line,
            verb,
            category: "acting",
            args: [`#${elementIndex}`, text],
            elementIndex,
            text,
          };
        }
        throw new Error(`type expects 1 or 2 arguments, got ${args.length}`);
      }

      case "path": {
        const offer = this.#follow;
        if (
          !offer ||
          !("path" in offer) ||
          args.length < 2 ||
          args.length > offer.limit
        )
          throw new Error("Expected a bounded navigation path");
        const button = parseElementRef(args[0]);
        const names = args
          .slice(1)
          .map((token) => parseQuotedString(token, "destination"));
        if (
          names.some((name) => !name.trim() || name.length > 80) ||
          new Set(names).size !== names.length
        )
          throw new Error("Expected distinct destination names");
        return {
          ...this.#parseCommand(`click #${button}`, "click", [args[0]!]),
          followCount: args.length,
          followPath: names,
        };
      }
      case "follow": {
        const offer = this.#follow;
        if (!offer || "path" in offer)
          throw new Error("Follow unavailable on this observation");
        this.#assertArity(args, "visual" in offer ? 5 : 3, verb);
        const count = parseFiniteNumber(args.at(-1), "press count");
        if (!Number.isSafeInteger(count) || count < 2 || count > offer.limit)
          throw new Error("Invalid follow count");
        if ("visual" in offer) {
          const cue = parseQuotedString(args[2], "visible heading");
          const label = parseQuotedString(args[3], "visible choice");
          if (!label || !cue.includes(label) || cue.length > 160)
            throw new Error("Expected an exact label from the heading");
          const click = this.#parseCommand(line, "click", args.slice(0, 2));
          if (!click.targetPoint) throw new Error("Expected a visible choice");
          return {
            ...click,
            line: `click ${click.targetPoint.join(" ")}`,
            followCue: cue,
            followLabel: label,
            followCount: count,
          };
        }
        const source = parseElementRef(args[0]);
        const button = parseElementRef(args[1]);
        if (source !== offer.source || button !== offer.button)
          throw new Error("Invalid follow binding or press count");
        return {
          ...this.#parseCommand(`click #${button}`, "click", [args[1]!]),
          followCount: count,
        };
      }

      case "press": {
        this.#assertArity(args, 1, verb);
        const arg = args[0];
        if (isElementRefToken(arg)) {
          const elementIndex = parseElementRef(arg);
          return {
            line,
            verb,
            category: "acting",
            args: [`#${elementIndex}`],
            elementIndex,
          };
        }
        const keys = parseKeyCombo(arg);
        return {
          line,
          verb,
          category: "acting",
          args: [keys.join("+")],
          keys,
        };
      }

      case "hold": {
        if (
          args.length >= 1 &&
          args.length <= 2 &&
          !args[0]?.quoted &&
          args[0]?.value.toLowerCase() === "mouse"
        ) {
          const button = args[1] ? parseMouseButton(args[1]) : "left";
          return {
            line,
            verb,
            category: "acting",
            args: ["mouse", button],
            keys: [`mouse:${button}`],
          };
        }
        this.#assertArity(args, 1, verb);
        const key = parseSingleKey(args[0]);
        return {
          line,
          verb,
          category: "acting",
          args: [key],
          keys: [key],
        };
      }

      case "release": {
        if (
          args.length >= 1 &&
          args.length <= 2 &&
          !args[0]?.quoted &&
          args[0]?.value.toLowerCase() === "mouse"
        ) {
          const button = args[1] ? parseMouseButton(args[1]) : "left";
          return {
            line,
            verb,
            category: "acting",
            args: ["mouse", button],
            keys: [`mouse:${button}`],
          };
        }
        this.#assertArity(args, 1, verb);
        const key = parseSingleKey(args[0]);
        return {
          line,
          verb,
          category: "acting",
          args: [key],
          keys: [key],
        };
      }

      case "steer": {
        if (args.length < 1 || args.length > 2) {
          throw new Error("steer expects 1-2 movement keys or none");
        }
        if (
          args.length === 1 &&
          !args[0]?.quoted &&
          /^(?:none|stop|off)$/i.test(args[0]?.value.trim() ?? "")
        ) {
          return {
            line,
            verb,
            category: "acting",
            args: ["none"],
            keys: [],
          };
        }
        const rawTokens: string[] = [];
        if (
          args.length === 1 &&
          !args[0]?.quoted &&
          args[0]?.value.includes("+")
        ) {
          rawTokens.push(...args[0].value.split("+"));
        } else {
          for (const arg of args) {
            if (arg.quoted) {
              throw new Error("steer keys must not be quoted");
            }
            rawTokens.push(arg.value);
          }
        }
        if (rawTokens.length < 1 || rawTokens.length > 2) {
          throw new Error("steer expects 1-2 movement keys or none");
        }
        const keys: string[] = [];
        for (const raw of rawTokens) {
          const canonical = STEER_KEY_ALIASES[raw.trim().toLowerCase()];
          if (!canonical) {
            throw new Error(
              `steer only accepts movement keys (w, a, s, d, up, down, left, right) or none: ${raw}`,
            );
          }
          if (!keys.includes(canonical)) {
            keys.push(canonical);
          }
        }
        for (const [a, b] of STEER_OPPOSITE_PAIRS) {
          if (keys.includes(a) && keys.includes(b)) {
            throw new Error(
              `steer cannot combine opposite directions: ${a} and ${b}`,
            );
          }
        }
        return {
          line,
          verb,
          category: "acting",
          args: keys,
          keys,
        };
      }

      case "confirm": {
        if (/^confirm[ \t]+cancel$/i.test(line)) {
          return { line, verb, category: "acting", args: ["cancel"] };
        }
        const colon = line.indexOf(":");
        const action = colon < 0 ? "" : line.slice(colon + 1).trim();
        const body = colon < 0 ? line : line.slice(0, colon).trimEnd();
        const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
        if (
          /[\r\n]/.test(line) ||
          !/^confirm[ \t]+[^\s,]+[ \t]+[^\s,]+(?:[ \t]*,[ \t]*|[ \t]+)[^\s,]+$/i.test(
            body,
          ) ||
          args.length !== 3 ||
          args.some((token) => token.quoted || !decimal.test(token.value))
        ) {
          throw new Error(
            "Expected confirm MILLISECONDS X,Y [: ACTION] or confirm cancel",
          );
        }
        const ms = parseFiniteNumber(args[0], "milliseconds");
        // Absolute picture coordinates, even when both values are below one.
        const x = this.#assertX(parseFiniteNumber(args[1], "x"));
        const y = this.#assertY(parseFiniteNumber(args[2], "y"));
        const pause = [
          ms,
          x,
          y,
          isClickPacingAction(action) ? action : "continue",
        ] as const;
        if (!isClickPacingArgs(pause)) {
          throw new Error("Invalid confirm duration or absolute target");
        }
        return {
          line,
          verb,
          category: "acting",
          args: pause,
          waitMs: ms,
          targetPoint: [x, y],
        };
      }

      case "wait": {
        this.#assertArity(args, 1, verb);
        const ms = parseFiniteNumber(args[0], "wait ms");
        if (ms < 0 || ms > MAX_WAIT_MS) {
          throw new Error(
            `wait duration out of range [0, ${MAX_WAIT_MS}]: ${ms}`,
          );
        }
        return {
          line,
          verb,
          category: "acting",
          args: [ms],
          waitMs: ms,
        };
      }

      case "open": {
        this.#assertArity(args, 1, verb);
        const app = parseQuotedString(args[0], "app");
        if (app.trim().length === 0) {
          throw new Error("open app name must not be empty");
        }
        return {
          line,
          verb,
          category: "acting",
          args: [app],
          text: app,
        };
      }

      case "focus": {
        this.#assertArity(args, 1, verb);
        const elementIndex = parseElementRef(args[0]);
        return {
          line,
          verb,
          category: "acting",
          args: [`#${elementIndex}`],
          elementIndex,
        };
      }

      case "menu": {
        this.#assertArity(args, 1, verb);
        const menuPath = parseQuotedString(args[0], "menu path");
        if (menuPath.trim().length === 0) {
          throw new Error("menu path must not be empty");
        }
        return {
          line,
          verb,
          category: "acting",
          args: [menuPath],
          text: menuPath,
        };
      }

      case "set_value": {
        this.#assertArity(args, 2, verb);
        const elementIndex = parseElementRef(args[0]);
        const value = parseQuotedString(args[1], "value");
        return {
          line,
          verb,
          category: "acting",
          args: [`#${elementIndex}`, value],
          elementIndex,
          text: value,
        };
      }

      case "select":
      case "scroll_to": {
        this.#assertArity(args, 1, verb);
        const elementIndex = parseElementRef(args[0]);
        return {
          line,
          verb,
          category: "acting",
          args: [`#${elementIndex}`],
          elementIndex,
        };
      }

      case "inspect": {
        this.#assertArity(args, 4, verb);
        const x = this.#assertX(parseFiniteNumber(args[0], "x"));
        const y = this.#assertY(parseFiniteNumber(args[1], "y"));
        const w = this.#assertDim(
          parseFiniteNumber(args[2], "w"),
          this.#maxWidth,
          "w",
        );
        const h = this.#assertDim(
          parseFiniteNumber(args[3], "h"),
          this.#maxHeight,
          "h",
        );
        return {
          line,
          verb,
          category: "acting",
          args: [x, y, w, h],
          rect: [x, y, w, h],
        };
      }

      case "say": {
        this.#assertArity(args, 1, verb);
        const text = parseQuotedString(args[0], "say text");
        return {
          line,
          verb,
          category: "meta",
          args: [text],
          text,
        };
      }

      case "task":
      case "files": {
        if (!args[0] || args.length > 5 || args[0].quoted)
          throw new Error("Invalid memory command arguments");
        const action = args[0].value;
        if (verb === "files") {
          parseQuotedString(args[1], "virtual path or patch");
          if (["write", "append", "search"].includes(action))
            parseQuotedString(args[2], "file text");
          if (action === "write" || action === "append")
            this.#assertArity(args, 3, action);
          if (action === "patch") this.#assertArity(args, 2, action);
        } else if (action === "request" || action === "title") {
          parseQuotedString(args[action === "request" ? 1 : 2], "task title");
        }
        return {
          line,
          verb,
          category: "meta",
          args: args.map((token) => token.value),
        };
      }

      case "note": {
        this.#assertArity(args, 1, verb);
        const text = parseQuotedString(args[0], "note text");
        return {
          line,
          verb,
          category: "meta",
          args: [text],
          text,
        };
      }

      case "answer": {
        this.#assertArity(args, 1, verb);
        const text = parseQuotedString(args[0], "answer text");
        return {
          line,
          verb,
          category: "meta",
          args: [text],
          text,
        };
      }

      case "done": {
        if (args.length === 0) {
          return {
            line,
            verb,
            category: "meta",
            args: ["Done"],
            text: "Done",
          };
        }
        this.#assertArity(args, 1, verb);
        const summary = parseQuotedString(args[0], "done summary");
        return {
          line,
          verb,
          category: "meta",
          args: [summary],
          text: summary,
        };
      }

      case "point": {
        if (args.length === 1 && isElementRefToken(args[0])) {
          const elementIndex = parseElementRef(args[0]);
          return {
            line,
            verb,
            category: "guide",
            args: [`#${elementIndex}`],
            elementIndex,
          };
        }
        if (args.length === 2 && isElementRefToken(args[0])) {
          const elementIndex = parseElementRef(args[0]);
          const label = parseQuotedString(args[1], "label");
          return {
            line,
            verb,
            category: "guide",
            args: [`#${elementIndex}`, label],
            elementIndex,
            text: label,
          };
        }
        if (args.length === 2) {
          const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
          return {
            line,
            verb,
            category: "guide",
            args: [x, y],
            targetPoint: [x, y],
          };
        }
        if (args.length === 3) {
          const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
          const label = parseQuotedString(args[2], "label");
          return {
            line,
            verb,
            category: "guide",
            args: [x, y, label],
            targetPoint: [x, y],
            text: label,
          };
        }
        throw new Error(`point expects 1 to 3 arguments, got ${args.length}`);
      }

      case "circle": {
        // Four numbers locate opposite corners. A quoted fourth argument
        // remains the label of a center/radius command.
        if ((args.length === 4 || args.length === 5) && !args[3]?.quoted) {
          const [left, top] = this.#parseCoordinatePair(args[0], args[1]);
          const [right, bottom] = this.#parseCoordinatePair(args[2], args[3]);
          const label = args[4]
            ? parseQuotedString(args[4], "label")
            : undefined;
          if (right <= left || bottom <= top)
            throw new Error("Circle bounds must enclose a positive area");
          return {
            line,
            verb,
            category: "guide",
            args: label
              ? [left, top, right, bottom, label]
              : [left, top, right, bottom],
            text: label,
            circleBounds: true,
            targetPoint: [(left + right) / 2, (top + bottom) / 2],
            rect: [left, top, right - left, bottom - top],
          };
        }
        if (isElementRefToken(args[0])) {
          if (args.length < 1 || args.length > 2) {
            throw new Error(
              `circle #N expects 1 or 2 arguments, got ${args.length}`,
            );
          }
          const elementIndex = parseElementRef(args[0]);
          const label = args[1]
            ? parseQuotedString(args[1], "label")
            : undefined;
          return {
            line,
            verb,
            category: "guide",
            args: label ? [`#${elementIndex}`, label] : [`#${elementIndex}`],
            elementIndex,
            text: label,
          };
        }
        if (args.length < 3 || args.length > 4) {
          throw new Error(
            `circle expects 3 or 4 arguments, got ${args.length}`,
          );
        }
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        const r = this.#assertDim(
          parseFiniteNumber(args[2], "r"),
          Math.max(this.#maxWidth, this.#maxHeight),
          "r",
        );
        const label = args[3] ? parseQuotedString(args[3], "label") : undefined;
        return {
          line,
          verb,
          category: "guide",
          args: label ? [x, y, r, label] : [x, y, r],
          targetPoint: [x, y],
          rect: [x - r, y - r, r * 2, r * 2],
          text: label,
        };
      }

      case "ink":
      case "polyline": {
        const tool = verb === "ink" ? parseSingleKey(args[0]) : undefined;
        if (
          tool &&
          !/^(pen[2-7]?|marker|eraser|text1|selection|bg)$/.test(tool)
        ) {
          throw new Error("Unsupported ink tool");
        }
        const gesture =
          tool && !args[1]?.quoted ? args[1]?.value.toLowerCase() : undefined;
        if (tool === "bg") {
          const color = args[2]?.value;
          if (
            (gesture !== "on" && gesture !== "off") ||
            args.length > 3 ||
            (color !== undefined &&
              (gesture !== "on" || !/^#[0-9a-f]{6}$/i.test(color)))
          ) {
            throw new Error("Expected ink bg on [color] or ink bg off");
          }
          return {
            line,
            verb,
            category: "guide",
            tool,
            inkGesture: gesture,
            inkColor: color,
            args: color ? [tool, gesture, color] : [tool, gesture],
          };
        }
        if (
          tool === "selection" &&
          gesture &&
          /^(copy|cut|paste|move|off)$/.test(gesture)
        ) {
          const count = args.length - 2;
          if (
            gesture === "move"
              ? count !== 2 && count !== 4
              : gesture === "paste"
                ? count !== 0 && count !== 2
                : count !== 0
          ) {
            throw new Error("Invalid selection gesture coordinates");
          }
          const points: (readonly [number, number])[] = [];
          for (let i = 2; i < args.length; i += 2) {
            points.push(this.#parseCoordinatePair(args[i], args[i + 1]));
          }
          return {
            line,
            verb,
            category: "guide",
            tool,
            inkGesture: gesture,
            points,
            args: [tool, gesture, ...points.flat()],
            targetPoint: points[0],
            endPoint: points.at(-1),
          };
        }
        if (tool === "text1") {
          this.#assertArity(args, 4, verb);
          const targetPoint = this.#parseCoordinatePair(args[1], args[2]);
          const text = parseQuotedString(args[3], "ink text");
          return {
            line,
            verb,
            category: "guide",
            tool,
            text,
            targetPoint,
            points: [targetPoint],
            args: [tool, ...targetPoint, text],
          };
        }
        const phase =
          gesture && /^(stroke|hold|lift|move|down)$/.test(gesture)
            ? gesture
            : undefined;
        const tokens = tool ? args.slice(phase ? 2 : 1) : args;
        const minimum = tool === "selection" ? 6 : tool ? 2 : 4;
        if (
          tokens.length < minimum ||
          tokens.length > 512 ||
          tokens.length % 2 ||
          (tool === "selection" && phase && phase !== "stroke")
        ) {
          throw new Error("Expected up to 256 complete coordinate pairs");
        }
        const points: (readonly [number, number])[] = [];
        for (let i = 0; i < tokens.length; i += 2) {
          points.push(this.#parseCoordinatePair(tokens[i], tokens[i + 1]));
        }
        return {
          line,
          verb,
          category: "guide",
          tool,
          points,
          inkGesture: phase,
          args: tool
            ? [tool, ...(phase ? [phase] : []), ...points.flat()]
            : points.flat(),
          targetPoint: points[0],
          endPoint: points.at(-1),
        };
      }

      case "arc": {
        this.#assertArity(args, 5, verb);
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        const radius = this.#assertDim(
          parseFiniteNumber(args[2], "r"),
          Math.max(this.#maxWidth, this.#maxHeight),
          "r",
        );
        const start = parseFiniteNumber(args[3], "start");
        const end = parseFiniteNumber(args[4], "end");
        if (Math.abs(start) > 360 || Math.abs(end) > 360 || start === end) {
          throw new Error(
            "Arc angles must be distinct degrees between -360 and 360",
          );
        }
        return {
          line,
          verb,
          category: "guide",
          args: [x, y, radius, start, end],
          targetPoint: [x, y],
          rect: [x - radius, y - radius, radius * 2, radius * 2],
          angles: [start, end],
        };
      }

      case "line":
      case "arrow": {
        if (args.length < 4 || args.length > 5) {
          throw new Error(`arrow expects 4 or 5 arguments, got ${args.length}`);
        }
        const [x1, y1] = this.#parseCoordinatePair(
          args[0],
          args[1],
          "x1",
          "y1",
        );
        const [x2, y2] = this.#parseCoordinatePair(
          args[2],
          args[3],
          "x2",
          "y2",
        );
        const label = args[4] ? parseQuotedString(args[4], "label") : undefined;
        return {
          line,
          verb,
          category: "guide",
          args: label ? [x1, y1, x2, y2, label] : [x1, y1, x2, y2],
          targetPoint: [x1, y1],
          endPoint: [x2, y2],
          text: label,
        };
      }

      case "rect":
      case "fill":
      case "highlight": {
        if (isElementRefToken(args[0])) {
          if (args.length < 1 || args.length > 2) {
            throw new Error(
              `highlight #N expects 1 or 2 arguments, got ${args.length}`,
            );
          }
          const elementIndex = parseElementRef(args[0]);
          const label = args[1]
            ? parseQuotedString(args[1], "label")
            : undefined;
          return {
            line,
            verb,
            category: "guide",
            args: label ? [`#${elementIndex}`, label] : [`#${elementIndex}`],
            elementIndex,
            text: label,
          };
        }
        if (args.length < 4 || args.length > 5) {
          throw new Error(
            `highlight expects 4 or 5 arguments, got ${args.length}`,
          );
        }
        const x = this.#assertX(parseFiniteNumber(args[0], "x"));
        const y = this.#assertY(parseFiniteNumber(args[1], "y"));
        const w = this.#assertDim(
          parseFiniteNumber(args[2], "w"),
          this.#maxWidth,
          "w",
        );
        const h = this.#assertDim(
          parseFiniteNumber(args[3], "h"),
          this.#maxHeight,
          "h",
        );
        const label = args[4] ? parseQuotedString(args[4], "label") : undefined;
        return {
          line,
          verb,
          category: "guide",
          args: label ? [x, y, w, h, label] : [x, y, w, h],
          rect: [x, y, w, h],
          text: label,
        };
      }

      case "step": {
        if (args.length < 2 || args.length > 4) {
          throw new Error(`step expects 2 to 4 arguments, got ${args.length}`);
        }
        const k = parseFiniteNumber(args[0], "step number");
        if (!Number.isInteger(k) || k < 1 || k > 99) {
          throw new Error(`step number out of range [1, 99]: ${k}`);
        }
        if (isElementRefToken(args[1])) {
          const elementIndex = parseElementRef(args[1]);
          const label = args[2]
            ? parseQuotedString(args[2], "label")
            : undefined;
          return {
            line,
            verb,
            category: "guide",
            args: label
              ? [k, `#${elementIndex}`, label]
              : [k, `#${elementIndex}`],
            elementIndex,
            stepNumber: k,
            text: label,
          };
        }
        if (args.length < 3) {
          throw new Error(`step expects K X Y ["label"]`);
        }
        const [x, y] = this.#parseCoordinatePair(args[1], args[2]);
        const label = args[3] ? parseQuotedString(args[3], "label") : undefined;
        return {
          line,
          verb,
          category: "guide",
          args: label ? [k, x, y, label] : [k, x, y],
          targetPoint: [x, y],
          stepNumber: k,
          text: label,
        };
      }

      case "platter":
      case "label": {
        if (args.length === 2 && isElementRefToken(args[0])) {
          const elementIndex = parseElementRef(args[0]);
          const text = parseQuotedString(args[1], "label text");
          return {
            line,
            verb,
            category: "guide",
            args: [`#${elementIndex}`, text],
            elementIndex,
            text,
          };
        }
        this.#assertArity(args, 3, verb);
        const [x, y] = this.#parseCoordinatePair(args[0], args[1]);
        const text = parseQuotedString(args[2], "label text");
        return {
          line,
          verb,
          category: "guide",
          args: [x, y, text],
          targetPoint: [x, y],
          text,
        };
      }

      case "clear": {
        this.#assertArity(args, 0, verb);
        return {
          line,
          verb,
          category: "guide",
          args: [],
        };
      }

      default:
        throw new Error(`Unknown verb: ${verb}`);
    }
  }
}
