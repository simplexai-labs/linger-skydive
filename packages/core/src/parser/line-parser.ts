import { MAX_WAIT_MS, type SkydiveCoordinateSpace } from "../protocol/types.js";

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
  | "wait"
  | "open"
  | "focus"
  | "inspect";

export type GuideVerb = "point" | "circle" | "arrow" | "highlight" | "clear";

export type MetaVerb = "say" | "note" | "done";

export type SkydiveVerb = ActingVerb | GuideVerb | MetaVerb;

export interface ParsedCommand {
  readonly line: string;
  readonly verb: SkydiveVerb;
  readonly category: ParsedCommandCategory;
  readonly args: readonly (string | number)[];
  readonly elementIndex?: number;
  readonly targetPoint?: readonly [number, number];
  readonly rect?: readonly [number, number, number, number];
  readonly endPoint?: readonly [number, number];
  readonly text?: string;
  readonly keys?: readonly string[];
  readonly waitMs?: number;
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
}

interface Token {
  readonly value: string;
  readonly quoted: boolean;
}

function tokenizeLine(rawLine: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = rawLine.length;

  while (i < len) {
    while (i < len && (rawLine[i] === " " || rawLine[i] === "\t")) {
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
      if (i < len && rawLine[i] !== " " && rawLine[i] !== "\t") {
        throw new Error("Unexpected trailing character after closing quote");
      }
      tokens.push({ value: out, quoted: true });
      continue;
    }

    const start = i;
    while (i < len && rawLine[i] !== " " && rawLine[i] !== "\t") {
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

function parseQuotedString(token: Token | undefined, label: string): string {
  if (!token || !token.quoted) {
    throw new Error(`Expected double-quoted string for ${label}`);
  }
  return token.value;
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

export class LineParser {
  #buffer = "";
  readonly #coordinateSpace: SkydiveCoordinateSpace;
  readonly #maxWidth: number;
  readonly #maxHeight: number;

  constructor(options: LineParserOptions = {}) {
    this.#coordinateSpace = options.coordinateSpace ?? "norm1000";
    this.#maxWidth =
      options.maxWidth ?? (this.#coordinateSpace === "norm1000" ? 1000 : 16384);
    this.#maxHeight =
      options.maxHeight ??
      (this.#coordinateSpace === "norm1000" ? 1000 : 16384);
  }

  push(chunk: string): LineParseOutcome[] {
    this.#buffer += chunk;
    const results: LineParseOutcome[] = [];

    let newlineIdx = this.#buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const raw = this.#buffer.slice(0, newlineIdx).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(newlineIdx + 1);
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        results.push(this.parseLine(trimmed));
      }
      newlineIdx = this.#buffer.indexOf("\n");
    }

    return results;
  }

  flush(): LineParseOutcome[] {
    const trimmed = this.#buffer.replace(/\r$/, "").trim();
    this.#buffer = "";
    if (trimmed.length === 0) return [];
    return [this.parseLine(trimmed)];
  }

  reset(): void {
    this.#buffer = "";
  }

  parseLine(rawLine: string): LineParseOutcome {
    const line = rawLine.trim();
    let tokens: Token[];
    try {
      tokens = tokenizeLine(line);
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

    const verb = head.value;
    try {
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
        this.#assertArity(args, 2, verb);
        const x = this.#assertX(parseFiniteNumber(args[0], "x"));
        const y = this.#assertY(parseFiniteNumber(args[1], "y"));
        return {
          line,
          verb,
          category: "acting",
          args: [x, y],
          targetPoint: [x, y],
        };
      }

      case "click": {
        if (args.length < 2 || args.length > 3) {
          throw new Error(`click expects 2 or 3 arguments, got ${args.length}`);
        }
        const x = this.#assertX(parseFiniteNumber(args[0], "x"));
        const y = this.#assertY(parseFiniteNumber(args[1], "y"));
        const buttonToken = args[2];
        let button = "left";
        if (buttonToken) {
          if (
            buttonToken.quoted ||
            (buttonToken.value !== "left" &&
              buttonToken.value !== "right" &&
              buttonToken.value !== "middle")
          ) {
            throw new Error(`Invalid mouse button: ${buttonToken.value}`);
          }
          button = buttonToken.value;
        }
        return {
          line,
          verb,
          category: "acting",
          args: [x, y, button],
          targetPoint: [x, y],
        };
      }

      case "double": {
        this.#assertArity(args, 2, verb);
        const x = this.#assertX(parseFiniteNumber(args[0], "x"));
        const y = this.#assertY(parseFiniteNumber(args[1], "y"));
        return {
          line,
          verb,
          category: "acting",
          args: [x, y],
          targetPoint: [x, y],
        };
      }

      case "drag": {
        this.#assertArity(args, 4, verb);
        const x1 = this.#assertX(parseFiniteNumber(args[0], "x1"));
        const y1 = this.#assertY(parseFiniteNumber(args[1], "y1"));
        const x2 = this.#assertX(parseFiniteNumber(args[2], "x2"));
        const y2 = this.#assertY(parseFiniteNumber(args[3], "y2"));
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
        const x = this.#assertX(parseFiniteNumber(args[0], "x"));
        const y = this.#assertY(parseFiniteNumber(args[1], "y"));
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

      case "press": {
        this.#assertArity(args, 1, verb);
        const arg = args[0];
        if (arg && !arg.quoted && arg.value.startsWith("#")) {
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

      case "done": {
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
        if (args.length === 2) {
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
        if (args.length === 3) {
          const x = this.#assertX(parseFiniteNumber(args[0], "x"));
          const y = this.#assertY(parseFiniteNumber(args[1], "y"));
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
        throw new Error(`point expects 2 or 3 arguments, got ${args.length}`);
      }

      case "circle": {
        this.#assertArity(args, 3, verb);
        const x = this.#assertX(parseFiniteNumber(args[0], "x"));
        const y = this.#assertY(parseFiniteNumber(args[1], "y"));
        const r = this.#assertDim(
          parseFiniteNumber(args[2], "r"),
          Math.max(this.#maxWidth, this.#maxHeight),
          "r",
        );
        return {
          line,
          verb,
          category: "guide",
          args: [x, y, r],
          targetPoint: [x, y],
          rect: [x - r, y - r, r * 2, r * 2],
        };
      }

      case "arrow": {
        this.#assertArity(args, 4, verb);
        const x1 = this.#assertX(parseFiniteNumber(args[0], "x1"));
        const y1 = this.#assertY(parseFiniteNumber(args[1], "y1"));
        const x2 = this.#assertX(parseFiniteNumber(args[2], "x2"));
        const y2 = this.#assertY(parseFiniteNumber(args[3], "y2"));
        return {
          line,
          verb,
          category: "guide",
          args: [x1, y1, x2, y2],
          targetPoint: [x1, y1],
          endPoint: [x2, y2],
        };
      }

      case "highlight": {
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
          category: "guide",
          args: [x, y, w, h],
          rect: [x, y, w, h],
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
