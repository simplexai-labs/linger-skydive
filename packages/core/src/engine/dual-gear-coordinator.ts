import {
  parseArbiterEnvelope,
  UnsafeProbeError,
  type ArbiterEnvelope,
  type ReadOnlyProbe,
  type WatchPatch,
} from "./arbiter-types.js";
import { detectActionCycle } from "./planner-loop.js";
import {
  UNTRUSTED_CONTEXT_CLOSE_FENCE,
  UNTRUSTED_CONTEXT_OPEN_FENCE,
} from "./prompt-composer.js";
import {
  ReadOnlyProbeExecutor,
  type ProbeExecutionResult,
} from "./readonly-probes.js";
import type { ReflectMode } from "./full-duplex-tuning.js";

export interface DualGearImageBlock {
  readonly mimeType: string;
  readonly base64Data: string;
  readonly label?: string;
}

export interface DualGearLedgerMessage {
  readonly role: "system" | "user" | "assistant";
  readonly text: string;
  readonly images?: readonly DualGearImageBlock[];
}

/**
 * Minimal append-only conversation ledger contract shared across Reflex and
 * Arbiter gears. Designed as a structural interface so it composes cleanly
 * with any KV-prefix-preserving ledger implementation.
 */
export interface DualGearLedger {
  getMessages(): readonly DualGearLedgerMessage[];
  appendUser(text: string, images?: readonly DualGearImageBlock[]): void;
  appendAssistant(text: string): void;
}

export class InMemoryDualGearLedger implements DualGearLedger {
  readonly #messages: DualGearLedgerMessage[] = [];

  constructor(systemPrompt?: string) {
    if (systemPrompt !== undefined) {
      this.#messages.push({ role: "system", text: systemPrompt });
    }
  }

  getMessages(): readonly DualGearLedgerMessage[] {
    return this.#messages;
  }

  appendUser(text: string, images?: readonly DualGearImageBlock[]): void {
    this.#messages.push(
      images && images.length > 0
        ? { role: "user", text, images }
        : { role: "user", text },
    );
  }

  appendAssistant(text: string): void {
    this.#messages.push({ role: "assistant", text });
  }
}

export type ReflexCommandKind = "gui" | "overlay" | "reply" | "control";

export type ReflexVerb =
  | "click"
  | "double_click"
  | "right_click"
  | "move"
  | "drag"
  | "mouse_down"
  | "mouse_up"
  | "scroll"
  | "type"
  | "press"
  | "hotkey"
  | "hold"
  | "release"
  | "open_app"
  | "open_url"
  | "wait"
  | "stroke"
  | "circle"
  | "ellipse"
  | "pen"
  | "marker"
  | "overlay_circle"
  | "overlay_ellipse"
  | "label"
  | "caption"
  | "clear"
  | "say"
  | "hand_off"
  | "noop"
  | "done";

export interface ReflexCommand {
  readonly verb: ReflexVerb;
  readonly kind: ReflexCommandKind;
  readonly rawLine: string;
  readonly args: readonly (string | number)[];
  readonly text?: string;
  readonly button?: "left" | "right" | "middle";
  readonly keys?: readonly string[];
  readonly waitMs?: number;
  readonly signature: string;
}

export interface ReflexParseSuccess {
  readonly ok: true;
  readonly command: ReflexCommand;
}

export interface ReflexParseFailure {
  readonly ok: false;
  readonly rawLine: string;
  readonly code: string;
  readonly error: string;
}

export type ReflexParseOutcome = ReflexParseSuccess | ReflexParseFailure;

export const OVERLAY_REFLEX_VERBS: ReadonlySet<ReflexVerb> = new Set([
  "pen",
  "marker",
  "overlay_circle",
  "overlay_ellipse",
  "label",
  "caption",
  "clear",
]);

const GUI_REFLEX_VERBS: ReadonlySet<ReflexVerb> = new Set([
  "click",
  "double_click",
  "right_click",
  "move",
  "drag",
  "mouse_down",
  "mouse_up",
  "scroll",
  "type",
  "press",
  "hotkey",
  "hold",
  "release",
  "open_app",
  "open_url",
  "wait",
  "stroke",
  "circle",
  "ellipse",
]);

const DRAG_GESTURE_VERBS: ReadonlySet<ReflexVerb> = new Set([
  "drag",
  "stroke",
  "circle",
  "ellipse",
]);

const FORBIDDEN_REFLEX_VERBS = new Set([
  "shell",
  "bash",
  "sh",
  "zsh",
  "exec",
  "cmd",
  "powershell",
  "delegate",
  "delegate_background",
  "delegate_pi",
  "run_background",
]);

const VERB_ALIAS_MAP: Readonly<Record<string, ReflexVerb>> = {
  double: "double_click",
  doubleclick: "double_click",
  dblclick: "double_click",
  rightclick: "right_click",
  rclick: "right_click",
  open: "open_app",
  sleep: "wait",
  pause: "wait",
  handoff: "hand_off",
  finish: "done",
  complete: "done",
};

interface LineToken {
  readonly value: string;
  readonly quoted: boolean;
}

function tokenizeReflexLine(rawLine: string): LineToken[] {
  const tokens: LineToken[] = [];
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
          else out += next;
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
      i += 1;
    }
    tokens.push({ value: rawLine.slice(start, i), quoted: false });
  }

  return tokens;
}

function isIgnorableReflexLine(trimmed: string): boolean {
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) return true;
  if (trimmed.startsWith("//") || trimmed.startsWith("<!--")) return true;
  if (/^#(?:\s|#|$)/.test(trimmed)) return true;
  return false;
}

function parseButtonToken(
  token: LineToken | undefined,
): "left" | "right" | "middle" | undefined {
  if (!token || token.quoted) return undefined;
  const lower = token.value.toLowerCase();
  if (lower === "left" || lower === "right" || lower === "middle") {
    return lower;
  }
  return undefined;
}

function parseNumberToken(token: LineToken | undefined, label: string): number {
  if (!token || token.quoted) {
    throw new Error(`Expected numeric ${label}`);
  }
  const value = Number(token.value);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid number for ${label}: ${token.value}`);
  }
  return value;
}

/**
 * Incremental streaming line parser for the Dual-Gear `<gear:reflex>` DSL.
 * Emits parsed commands immediately on newline boundaries so execution begins
 * while tokens are still arriving.
 */
export class ReflexLineParser {
  #buffer = "";
  #inThinkBlock = false;

  push(chunk: string): ReflexParseOutcome[] {
    this.#buffer += chunk;
    const outcomes: ReflexParseOutcome[] = [];

    let newlineIndex = this.#buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.#buffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(newlineIndex + 1);
      this.#consumeRawLine(rawLine, outcomes);
      newlineIndex = this.#buffer.indexOf("\n");
    }

    return outcomes;
  }

  flush(): ReflexParseOutcome[] {
    const rawLine = this.#buffer.replace(/\r$/, "");
    this.#buffer = "";
    const outcomes: ReflexParseOutcome[] = [];
    this.#consumeRawLine(rawLine, outcomes);
    return outcomes;
  }

  reset(): void {
    this.#buffer = "";
    this.#inThinkBlock = false;
  }

  #consumeRawLine(raw: string, out: ReflexParseOutcome[]): void {
    let remaining = raw;
    while (remaining.length > 0) {
      if (this.#inThinkBlock) {
        const closeIdx = remaining.toLowerCase().indexOf("</think>");
        if (closeIdx === -1) return;
        remaining = remaining.slice(closeIdx + "</think>".length);
        this.#inThinkBlock = false;
        continue;
      }
      const openIdx = remaining.toLowerCase().indexOf("<think>");
      if (openIdx === -1) break;
      const before = remaining.slice(0, openIdx).trim();
      if (!isIgnorableReflexLine(before)) {
        out.push(this.parseLine(before));
      }
      remaining = remaining.slice(openIdx + "<think>".length);
      this.#inThinkBlock = true;
    }

    const trimmed = remaining.trim();
    if (!isIgnorableReflexLine(trimmed)) {
      out.push(this.parseLine(trimmed));
    }
  }

  parseLine(rawLine: string): ReflexParseOutcome {
    const line = rawLine.trim();
    let tokens: LineToken[];
    try {
      tokens = tokenizeReflexLine(line);
    } catch (error) {
      return {
        ok: false,
        rawLine: line,
        code: "MALFORMED_QUOTES",
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const head = tokens[0];
    if (!head || head.quoted) {
      return {
        ok: false,
        rawLine: line,
        code: "UNKNOWN_VERB",
        error: "Command line must start with an unquoted verb",
      };
    }

    const rawVerb = head.value.toLowerCase();
    if (FORBIDDEN_REFLEX_VERBS.has(rawVerb)) {
      return {
        ok: false,
        rawLine: line,
        code: "FORBIDDEN_COMMAND",
        error: `Forbidden verb "${rawVerb}" cannot be executed by Reflex`,
      };
    }

    const mappedVerb = (VERB_ALIAS_MAP[rawVerb] ?? rawVerb) as ReflexVerb;
    const kind: ReflexCommandKind | undefined = OVERLAY_REFLEX_VERBS.has(
      mappedVerb,
    )
      ? "overlay"
      : GUI_REFLEX_VERBS.has(mappedVerb)
        ? "gui"
        : mappedVerb === "say"
          ? "reply"
          : mappedVerb === "done" ||
              mappedVerb === "hand_off" ||
              mappedVerb === "noop"
            ? "control"
            : undefined;

    if (!kind) {
      return {
        ok: false,
        rawLine: line,
        code: "UNKNOWN_VERB",
        error: `Unknown Reflex verb: ${rawVerb}`,
      };
    }

    try {
      const command = this.#buildCommand(
        mappedVerb,
        kind,
        line,
        tokens.slice(1),
      );
      return { ok: true, command };
    } catch (error) {
      return {
        ok: false,
        rawLine: line,
        code: "INVALID_ARGUMENTS",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  #buildCommand(
    verb: ReflexVerb,
    kind: ReflexCommandKind,
    rawLine: string,
    args: readonly LineToken[],
  ): ReflexCommand {
    switch (verb) {
      case "click": {
        if (args.length < 2 || args.length > 3) {
          throw new Error("click expects x y [button]");
        }
        const x = parseNumberToken(args[0], "x");
        const y = parseNumberToken(args[1], "y");
        const button = args[2] ? parseButtonToken(args[2]) : "left";
        if (!button) {
          throw new Error(`Invalid mouse button: ${args[2]?.value ?? ""}`);
        }
        return {
          verb,
          kind,
          rawLine,
          args: [x, y, button],
          button,
          signature: `click:${x},${y},${button}`,
        };
      }

      case "double_click":
      case "right_click": {
        if (args.length !== 2) {
          throw new Error(`${verb} expects x y`);
        }
        const x = parseNumberToken(args[0], "x");
        const y = parseNumberToken(args[1], "y");
        const button = verb === "right_click" ? "right" : "left";
        return {
          verb,
          kind,
          rawLine,
          args: [x, y],
          button,
          signature: `${verb}:${x},${y}`,
        };
      }

      case "move": {
        if (args.length < 2 || args.length > 3) {
          throw new Error("move expects x y [speed]");
        }
        const x = parseNumberToken(args[0], "x");
        const y = parseNumberToken(args[1], "y");
        const speed = args[2] ? parseNumberToken(args[2], "speed") : undefined;
        const parsedArgs = speed !== undefined ? [x, y, speed] : [x, y];
        return {
          verb,
          kind,
          rawLine,
          args: parsedArgs,
          signature: `move:${parsedArgs.join(",")}`,
        };
      }

      case "drag": {
        if (args.length !== 4) {
          throw new Error("drag expects x1 y1 x2 y2");
        }
        const x1 = parseNumberToken(args[0], "x1");
        const y1 = parseNumberToken(args[1], "y1");
        const x2 = parseNumberToken(args[2], "x2");
        const y2 = parseNumberToken(args[3], "y2");
        return {
          verb,
          kind,
          rawLine,
          args: [x1, y1, x2, y2],
          button: "left",
          signature: `drag:${x1},${y1},${x2},${y2}`,
        };
      }

      case "mouse_down":
      case "mouse_up": {
        if (args.length === 0) {
          return {
            verb,
            kind,
            rawLine,
            args: ["left"],
            button: "left",
            signature: `${verb}:left`,
          };
        }
        if (args.length === 1) {
          const button = parseButtonToken(args[0]);
          if (!button) {
            throw new Error(`${verb} expects [x y] [left|right|middle]`);
          }
          return {
            verb,
            kind,
            rawLine,
            args: [button],
            button,
            signature: `${verb}:${button}`,
          };
        }
        if (args.length === 2 || args.length === 3) {
          const x = parseNumberToken(args[0], "x");
          const y = parseNumberToken(args[1], "y");
          const button = args[2] ? parseButtonToken(args[2]) : "left";
          if (!button) {
            throw new Error(`Invalid mouse button: ${args[2]?.value ?? ""}`);
          }
          return {
            verb,
            kind,
            rawLine,
            args: [x, y, button],
            button,
            signature: `${verb}:${x},${y},${button}`,
          };
        }
        throw new Error(`${verb} expects 0 to 3 arguments`);
      }

      case "scroll": {
        if (args.length === 2) {
          const dx = parseNumberToken(args[0], "dx");
          const dy = parseNumberToken(args[1], "dy");
          return {
            verb,
            kind,
            rawLine,
            args: [dx, dy],
            signature: `scroll:${dx},${dy}`,
          };
        }
        if (args.length === 4) {
          const x = parseNumberToken(args[0], "x");
          const y = parseNumberToken(args[1], "y");
          const dx = parseNumberToken(args[2], "dx");
          const dy = parseNumberToken(args[3], "dy");
          return {
            verb,
            kind,
            rawLine,
            args: [x, y, dx, dy],
            signature: `scroll:${x},${y},${dx},${dy}`,
          };
        }
        throw new Error("scroll expects dx dy or x y dx dy");
      }

      case "type":
      case "open_app":
      case "open_url":
      case "say": {
        if (args.length !== 1 || !args[0]?.quoted) {
          throw new Error(`${verb} expects a single double-quoted string`);
        }
        const text = args[0].value;
        return {
          verb,
          kind,
          rawLine,
          args: [text],
          text,
          signature: `${verb}:${JSON.stringify(text)}`,
        };
      }

      case "press":
      case "hotkey":
      case "hold":
      case "release": {
        if (args.length !== 1 || !args[0] || args[0].quoted) {
          throw new Error(`${verb} expects a single unquoted key or combo`);
        }
        const keys = args[0].value
          .split("+")
          .map((k) => k.trim().toLowerCase())
          .filter((k) => k.length > 0);
        if (keys.length === 0) {
          throw new Error(`${verb} key combo cannot be empty`);
        }
        return {
          verb,
          kind,
          rawLine,
          args: [keys.join("+")],
          keys,
          signature: `${verb}:${keys.join("+")}`,
        };
      }

      case "wait": {
        if (args.length !== 1) {
          throw new Error("wait expects duration in milliseconds");
        }
        const waitMs = parseNumberToken(args[0], "waitMs");
        if (waitMs < 0) {
          throw new Error("wait duration must be non-negative");
        }
        return {
          verb,
          kind,
          rawLine,
          args: [waitMs],
          waitMs,
          signature: `wait:${waitMs}`,
        };
      }

      case "done":
      case "hand_off": {
        if (args.length === 0) {
          return {
            verb,
            kind,
            rawLine,
            args: [],
            signature: verb,
          };
        }
        if (args.length === 1 && args[0]?.quoted) {
          return {
            verb,
            kind,
            rawLine,
            args: [args[0].value],
            text: args[0].value,
            signature: `${verb}:${JSON.stringify(args[0].value)}`,
          };
        }
        throw new Error(`${verb} expects 0 or 1 quoted string argument`);
      }

      case "noop":
      case "clear": {
        if (args.length !== 0) {
          throw new Error(`${verb} expects no arguments`);
        }
        return {
          verb,
          kind,
          rawLine,
          args: [],
          signature: verb,
        };
      }

      case "label": {
        if (args.length < 3 || args.length > 4) {
          throw new Error('label expects x y "text" [color]');
        }
        const x = parseNumberToken(args[0], "x");
        const y = parseNumberToken(args[1], "y");
        if (!args[2]?.quoted) {
          throw new Error("label text must be double-quoted");
        }
        const text = args[2].value;
        const parsedArgs: (string | number)[] =
          args[3] !== undefined ? [x, y, text, args[3].value] : [x, y, text];
        return {
          verb,
          kind,
          rawLine,
          args: parsedArgs,
          text,
          signature: `label:${x},${y},${JSON.stringify(text)}`,
        };
      }

      case "caption": {
        if (args.length === 1 && args[0]?.quoted) {
          return {
            verb,
            kind,
            rawLine,
            args: [args[0].value],
            text: args[0].value,
            signature: `caption:${JSON.stringify(args[0].value)}`,
          };
        }
        if (args.length === 3 && args[2]?.quoted) {
          const x = parseNumberToken(args[0], "x");
          const y = parseNumberToken(args[1], "y");
          return {
            verb,
            kind,
            rawLine,
            args: [x, y, args[2].value],
            text: args[2].value,
            signature: `caption:${x},${y},${JSON.stringify(args[2].value)}`,
          };
        }
        throw new Error('caption expects "text" or x y "text"');
      }

      case "pen":
      case "marker":
      case "stroke": {
        const hasTrailingColor =
          args.length >= 5 &&
          !args[args.length - 1]?.quoted &&
          /^#[0-9a-f]{6}$/i.test(args[args.length - 1]?.value ?? "");
        const coordTokens = hasTrailingColor ? args.slice(0, -1) : args;
        if (coordTokens.length < 4 || coordTokens.length % 2 !== 0) {
          throw new Error(
            `${verb} expects at least two (x, y) coordinate pairs`,
          );
        }
        const nums = coordTokens.map((tok, idx) =>
          parseNumberToken(tok, `coord[${idx}]`),
        );
        const parsedArgs: (string | number)[] = hasTrailingColor
          ? [...nums, args[args.length - 1]!.value]
          : nums;
        return {
          verb,
          kind,
          rawLine,
          args: parsedArgs,
          signature: `${verb}:${nums.join(",")}`,
        };
      }

      case "circle":
      case "overlay_circle":
      case "ellipse":
      case "overlay_ellipse": {
        const minNumeric =
          verb === "ellipse" || verb === "overlay_ellipse" ? 4 : 3;
        if (args.length < minNumeric) {
          throw new Error(`${verb} expects at least ${minNumeric} numbers`);
        }
        const nums: number[] = [];
        let label: string | undefined;
        const extras: string[] = [];
        for (let i = 0; i < args.length; i += 1) {
          const tok = args[i]!;
          if (i < minNumeric) {
            nums.push(parseNumberToken(tok, `arg[${i}]`));
          } else if (tok.quoted) {
            label = tok.value;
            extras.push(tok.value);
          } else {
            extras.push(tok.value);
          }
        }
        return {
          verb,
          kind,
          rawLine,
          args: [...nums, ...extras],
          ...(label !== undefined ? { text: label } : {}),
          signature: `${verb}:${nums.join(",")}`,
        };
      }
    }
  }
}

export interface ArbiterModelResponse {
  readonly content: string;
  readonly reasoning?: string;
}

export interface DualGearModelDriver {
  streamReflex(
    messages: readonly DualGearLedgerMessage[],
    signal: AbortSignal,
  ): AsyncIterable<string>;
  evaluateArbiter(
    messages: readonly DualGearLedgerMessage[],
    signal: AbortSignal,
  ): Promise<ArbiterModelResponse>;
  rescueArbiterJson?(
    messages: readonly DualGearLedgerMessage[],
    reasoning: string,
    signal: AbortSignal,
  ): Promise<string>;
}

export interface ActionExecutionResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly detail?: string;
}

export interface ScreenObservation {
  readonly text: string;
  readonly images?: readonly DualGearImageBlock[];
  readonly hasActiveMotion?: boolean;
}

export interface HeldInputState {
  readonly mouseButtons: readonly string[];
  readonly keys: readonly string[];
  readonly inDrag: boolean;
}

export interface DualGearActionExecutor {
  execute(
    command: ReflexCommand,
    signal: AbortSignal,
  ): Promise<ActionExecutionResult>;
  releaseHeldInputs(state: HeldInputState): Promise<void> | void;
  observe(signal: AbortSignal): Promise<ScreenObservation>;
}

export interface DualGearEventSink {
  onAssistantReply?(text: string): void;
  onCommandDispatched?(command: ReflexCommand): void;
  onCommandCompleted?(
    command: ReflexCommand,
    result: ActionExecutionResult,
  ): void;
  onArbiterVerdict?(envelope: ArbiterEnvelope): void;
  onProbeExecuted?(probe: ReadOnlyProbe, result: ProbeExecutionResult): void;
  onIdleAfterTask?(): Promise<void> | void;
}

export interface DualGearCoordinatorOptions {
  readonly ledger: DualGearLedger;
  readonly driver: DualGearModelDriver;
  readonly executor: DualGearActionExecutor;
  readonly probeExecutor?: ReadOnlyProbeExecutor;
  readonly sink?: DualGearEventSink;
  readonly fastBurstMaxSteps?: number;
  readonly maxStepsPerTask?: number;
  readonly maxProbeRounds?: number;
  readonly maxMotionWaits?: number;
  readonly reflectMode?: ReflectMode;
}

export interface RunTaskOptions {
  readonly signal?: AbortSignal;
  readonly initialObservation?: ScreenObservation;
  readonly isProactiveWatchTurn?: boolean;
}

export interface ExecutedActionEntry {
  readonly command: ReflexCommand;
  readonly result: ActionExecutionResult;
}

export type DualGearTaskStatus =
  | "complete"
  | "blocked"
  | "aborted"
  | "max_steps";

export interface DualGearTaskResult {
  readonly status: DualGearTaskStatus;
  readonly totalSteps: number;
  readonly arbiterCalls: number;
  readonly probeRounds: number;
  readonly utterance?: string;
  readonly milestones: readonly string[];
  readonly watchPatch?: WatchPatch;
  readonly executedActions: readonly ExecutedActionEntry[];
  readonly error?: string;
}

interface BurstStepOutcome {
  readonly aborted: boolean;
  readonly executed: readonly ExecutedActionEntry[];
  readonly executedLines: readonly string[];
  readonly parseErrors: readonly ReflexParseFailure[];
  readonly sawDone: boolean;
  readonly sawHandOff: boolean;
  readonly sawError: boolean;
  readonly errorDetail?: string;
  readonly sawCyclePeriod: number;
  readonly guiActionsInStep: number;
  readonly overlayActionsInStep: number;
  readonly replyActionsInStep: number;
  readonly lastReplyText?: string;
  readonly doneText?: string;
}

class AsyncCommandQueue {
  readonly #items: ReflexCommand[] = [];
  #closed = false;
  #waiter: (() => void) | undefined;

  push(item: ReflexCommand): void {
    if (this.#closed) return;
    this.#items.push(item);
    this.#wake();
  }

  close(): void {
    this.#closed = true;
    this.#wake();
  }

  async next(): Promise<ReflexCommand | undefined> {
    while (this.#items.length === 0) {
      if (this.#closed) return undefined;
      await new Promise<void>((resolve) => {
        this.#waiter = resolve;
      });
    }
    return this.#items.shift();
  }

  #wake(): void {
    const resolve = this.#waiter;
    this.#waiter = undefined;
    resolve?.();
  }
}

function wrapUntrustedObservation(obs: ScreenObservation): string {
  return [
    UNTRUSTED_CONTEXT_OPEN_FENCE,
    obs.text,
    UNTRUSTED_CONTEXT_CLOSE_FENCE,
  ].join("\n");
}

function formatReceipts(entries: readonly ExecutedActionEntry[]): string {
  if (entries.length === 0) return "(no actions executed)";
  return entries
    .map(
      (entry) =>
        `${entry.command.rawLine} => ok=${String(entry.result.ok)}${entry.result.error ? ` error=${entry.result.error}` : ""}`,
    )
    .join("\n");
}

function makeSayCommand(text: string): ReflexCommand {
  const rawLine = `say ${JSON.stringify(text)}`;
  return {
    verb: "say",
    kind: "reply",
    rawLine,
    args: [text],
    text,
    signature: `say:${JSON.stringify(text)}`,
  };
}

/**
 * Clean-room Dual-Gear (`Reflex` + `Arbiter`) Coordinator orchestrating:
 * - Fast zero-CoT streaming Reflex bursts with concurrent FIFO command
 *   dispatch as lines arrive;
 * - Atomic pointer/key hold cleanup on abort or error;
 * - Lossless interrupt commits preserving append-only ledger alternation;
 * - Low-thinking Arbiter verification with thinking-overflow JSON rescue and
 *   bounded read-only probes.
 */
export class DualGearCoordinator {
  readonly #ledger: DualGearLedger;
  readonly #driver: DualGearModelDriver;
  readonly #executor: DualGearActionExecutor;
  readonly #probeExecutor: ReadOnlyProbeExecutor;
  readonly #sink: DualGearEventSink | undefined;
  readonly #fastBurstMaxSteps: number;
  readonly #maxStepsPerTask: number;
  readonly #maxProbeRounds: number;
  readonly #maxMotionWaits: number;
  readonly #reflectMode: ReflectMode;

  constructor(options: DualGearCoordinatorOptions) {
    this.#ledger = options.ledger;
    this.#driver = options.driver;
    this.#executor = options.executor;
    this.#probeExecutor = options.probeExecutor ?? new ReadOnlyProbeExecutor();
    this.#sink = options.sink;
    this.#fastBurstMaxSteps = options.fastBurstMaxSteps ?? 12;
    this.#maxStepsPerTask = options.maxStepsPerTask ?? 36;
    this.#maxProbeRounds = options.maxProbeRounds ?? 12;
    this.#maxMotionWaits = options.maxMotionWaits ?? 5;
    this.#reflectMode = options.reflectMode ?? "always";
  }

  get fastBurstMaxSteps(): number {
    return this.#fastBurstMaxSteps;
  }

  get maxStepsPerTask(): number {
    return this.#maxStepsPerTask;
  }

  get maxProbeRounds(): number {
    return this.#maxProbeRounds;
  }

  get reflectMode(): ReflectMode {
    return this.#reflectMode;
  }

  async runTask(
    userTask: string,
    options: RunTaskOptions = {},
  ): Promise<DualGearTaskResult> {
    const internalAbort = new AbortController();
    const signal = options.signal ?? internalAbort.signal;

    const heldMouseButtons = new Set<string>();
    const heldKeys = new Set<string>();
    let inDrag = false;

    const releaseHoldsIfAny = async (): Promise<void> => {
      if (heldMouseButtons.size === 0 && heldKeys.size === 0 && !inDrag) {
        return;
      }
      const snapshot: HeldInputState = {
        mouseButtons: [...heldMouseButtons],
        keys: [...heldKeys],
        inDrag,
      };
      heldMouseButtons.clear();
      heldKeys.clear();
      inDrag = false;
      await this.#executor.releaseHeldInputs(snapshot);
    };

    const allExecutedActions: ExecutedActionEntry[] = [];
    let totalSteps = 0;
    let burstSteps = 0;
    let arbiterCalls = 0;
    let probeRounds = 0;
    let latestMilestones: readonly string[] = [];
    let latestWatchPatch: WatchPatch | undefined;
    let guiSignatures: string[] = [];
    let consecutiveMotionWaits = 0;
    let totalGuiActionsInBurst = 0;
    let totalOverlayActionsInBurst = 0;
    let allOverlaySucceededInBurst = true;

    let currentObservation: ScreenObservation =
      options.initialObservation ?? (await this.#executor.observe(signal));

    if (signal.aborted) {
      return {
        status: "aborted",
        totalSteps: 0,
        arbiterCalls: 0,
        probeRounds: 0,
        milestones: [],
        executedActions: [],
      };
    }

    this.#ledger.appendUser(
      [
        "<gear:reflex>",
        `Task: ${userTask}`,
        wrapUntrustedObservation(currentObservation),
      ].join("\n"),
      currentObservation.images,
    );

    let finishedNormally = false;

    try {
      while (true) {
        if (signal.aborted) {
          await releaseHoldsIfAny();
          return {
            status: "aborted",
            totalSteps,
            arbiterCalls,
            probeRounds,
            milestones: latestMilestones,
            executedActions: allExecutedActions,
          };
        }

        const stepOutcome = await this.#runReflexStep({
          signal,
          currentObservation,
          heldMouseButtons,
          heldKeys,
          getInDrag: () => inDrag,
          setInDrag: (value) => {
            inDrag = value;
          },
          guiSignatures,
          getConsecutiveMotionWaits: () => consecutiveMotionWaits,
          setConsecutiveMotionWaits: (value) => {
            consecutiveMotionWaits = value;
          },
        });

        allExecutedActions.push(...stepOutcome.executed);
        totalGuiActionsInBurst += stepOutcome.guiActionsInStep;
        totalOverlayActionsInBurst += stepOutcome.overlayActionsInStep;
        if (
          stepOutcome.executed.some(
            (e) => e.command.kind === "overlay" && !e.result.ok,
          )
        ) {
          allOverlaySucceededInBurst = false;
        }

        if (stepOutcome.aborted || signal.aborted) {
          const interruptedBody =
            stepOutcome.executedLines.length > 0
              ? `${stepOutcome.executedLines.join("\n")}\n# interrupted`
              : "# interrupted";
          this.#ledger.appendAssistant(interruptedBody);
          await releaseHoldsIfAny();
          return {
            status: "aborted",
            totalSteps,
            arbiterCalls,
            probeRounds,
            milestones: latestMilestones,
            executedActions: allExecutedActions,
          };
        }

        const committedAssistant =
          stepOutcome.executedLines.length > 0
            ? stepOutcome.executedLines.join("\n")
            : "noop";
        this.#ledger.appendAssistant(committedAssistant);

        const stepIncrement = Math.max(
          1,
          stepOutcome.guiActionsInStep + stepOutcome.overlayActionsInStep,
        );
        totalSteps += stepIncrement;
        burstSteps += stepIncrement;

        const isOverlayOnlySuccess =
          !stepOutcome.sawHandOff &&
          !stepOutcome.sawError &&
          totalGuiActionsInBurst === 0 &&
          totalOverlayActionsInBurst > 0 &&
          allOverlaySucceededInBurst;

        if (isOverlayOnlySuccess) {
          finishedNormally = true;
          return {
            status: "complete",
            totalSteps,
            arbiterCalls,
            probeRounds,
            utterance: stepOutcome.lastReplyText,
            milestones: latestMilestones,
            executedActions: allExecutedActions,
          };
        }

        const isPureNonGuiReply =
          !stepOutcome.sawHandOff &&
          !stepOutcome.sawError &&
          totalGuiActionsInBurst === 0 &&
          totalOverlayActionsInBurst === 0 &&
          stepOutcome.replyActionsInStep > 0;

        if (isPureNonGuiReply) {
          finishedNormally = true;
          return {
            status: "complete",
            totalSteps,
            arbiterCalls,
            probeRounds,
            utterance: stepOutcome.lastReplyText,
            milestones: latestMilestones,
            executedActions: allExecutedActions,
          };
        }

        let escalationReason: string | undefined;
        if (stepOutcome.sawHandOff) {
          escalationReason = "hand_off";
        } else if (stepOutcome.sawError) {
          escalationReason = `execution_error:${stepOutcome.errorDetail ?? "unknown"}`;
        } else if (stepOutcome.sawCyclePeriod > 0) {
          escalationReason = `repeating_cycle:period=${stepOutcome.sawCyclePeriod}`;
        } else if (stepOutcome.sawDone) {
          escalationReason = "reflex_claimed_done";
        } else if (totalSteps >= this.#maxStepsPerTask) {
          escalationReason = `max_steps_reached:${totalSteps}`;
        } else if (burstSteps >= this.#fastBurstMaxSteps) {
          escalationReason = `fast_burst_limit_reached:${burstSteps}`;
        } else if (
          stepOutcome.executed.length === 0 &&
          stepOutcome.parseErrors.length > 0
        ) {
          escalationReason = `parse_error:${stepOutcome.parseErrors[0]?.code ?? "unknown"}`;
        }

        if (escalationReason && this.#reflectMode !== "always") {
          const isErrorEscalation =
            stepOutcome.sawHandOff ||
            stepOutcome.sawError ||
            stepOutcome.sawCyclePeriod > 0 ||
            (stepOutcome.executed.length === 0 &&
              stepOutcome.parseErrors.length > 0);
          if (this.#reflectMode === "never") {
            if (stepOutcome.sawDone && !isErrorEscalation) {
              finishedNormally = true;
              return {
                status: "complete",
                totalSteps,
                arbiterCalls,
                probeRounds,
                utterance: stepOutcome.lastReplyText ?? stepOutcome.doneText,
                milestones: latestMilestones,
                executedActions: allExecutedActions,
              };
            }
            if (
              !isErrorEscalation &&
              totalSteps < this.#maxStepsPerTask &&
              burstSteps >= this.#fastBurstMaxSteps
            ) {
              burstSteps = 0;
              escalationReason = undefined;
            } else if (
              totalSteps >= this.#maxStepsPerTask &&
              !isErrorEscalation
            ) {
              finishedNormally = true;
              return {
                status: "max_steps",
                totalSteps,
                arbiterCalls,
                probeRounds,
                utterance: stepOutcome.lastReplyText ?? stepOutcome.doneText,
                milestones: latestMilestones,
                executedActions: allExecutedActions,
              };
            } else {
              finishedNormally = true;
              return {
                status: "blocked",
                totalSteps,
                arbiterCalls,
                probeRounds,
                milestones: latestMilestones,
                executedActions: allExecutedActions,
                error: escalationReason,
              };
            }
          } else if (this.#reflectMode === "on_error") {
            if (stepOutcome.sawDone && !isErrorEscalation) {
              finishedNormally = true;
              return {
                status: "complete",
                totalSteps,
                arbiterCalls,
                probeRounds,
                utterance: stepOutcome.lastReplyText ?? stepOutcome.doneText,
                milestones: latestMilestones,
                executedActions: allExecutedActions,
              };
            }
            if (
              !isErrorEscalation &&
              totalSteps < this.#maxStepsPerTask &&
              burstSteps >= this.#fastBurstMaxSteps
            ) {
              burstSteps = 0;
              escalationReason = undefined;
            }
          }
        }

        if (!escalationReason) {
          currentObservation = await this.#executor.observe(signal);
          if (signal.aborted) {
            await releaseHoldsIfAny();
            return {
              status: "aborted",
              totalSteps,
              arbiterCalls,
              probeRounds,
              milestones: latestMilestones,
              executedActions: allExecutedActions,
            };
          }
          this.#ledger.appendUser(
            [
              "<gear:reflex>",
              "Receipts:",
              formatReceipts(stepOutcome.executed),
              wrapUntrustedObservation(currentObservation),
            ].join("\n"),
            currentObservation.images,
          );
          continue;
        }

        // Release any dangling held inputs before escalating to Arbiter.
        await releaseHoldsIfAny();

        // Capture fresh visual evidence before Arbiter verification whenever GUI actions ran.
        if (stepOutcome.guiActionsInStep > 0) {
          currentObservation = await this.#executor.observe(signal);
          if (signal.aborted) {
            return {
              status: "aborted",
              totalSteps,
              arbiterCalls,
              probeRounds,
              milestones: latestMilestones,
              executedActions: allExecutedActions,
            };
          }
        }

        this.#ledger.appendUser(
          [
            "<gear:arbiter>",
            `Escalation reason: ${escalationReason}`,
            "Recent receipts:",
            formatReceipts(stepOutcome.executed),
            wrapUntrustedObservation(currentObservation),
          ].join("\n"),
          currentObservation.images,
        );

        const arbiterOutcome = await this.#runArbiterPhase({
          signal,
          isProactiveWatchTurn: options.isProactiveWatchTurn,
          getArbiterCalls: () => arbiterCalls,
          incrementArbiterCalls: () => {
            arbiterCalls += 1;
          },
          getProbeRounds: () => probeRounds,
          incrementProbeRounds: () => {
            probeRounds += 1;
          },
        });

        if (arbiterOutcome.aborted || signal.aborted) {
          return {
            status: "aborted",
            totalSteps,
            arbiterCalls,
            probeRounds,
            milestones: latestMilestones,
            executedActions: allExecutedActions,
          };
        }

        if (arbiterOutcome.blockedError) {
          finishedNormally = true;
          return {
            status: "blocked",
            totalSteps,
            arbiterCalls,
            probeRounds,
            milestones: latestMilestones,
            executedActions: allExecutedActions,
            error: arbiterOutcome.blockedError,
          };
        }

        const envelope = arbiterOutcome.envelope!;
        latestMilestones = envelope.milestones;
        if (envelope.watchPatch !== undefined) {
          latestWatchPatch = envelope.watchPatch;
        }

        if (envelope.verdict === "complete" || envelope.verdict === "blocked") {
          if (envelope.utterance) {
            const sayCmd = makeSayCommand(envelope.utterance);
            this.#sink?.onCommandDispatched?.(sayCmd);
            const sayResult = await this.#executor.execute(sayCmd, signal);
            this.#sink?.onCommandCompleted?.(sayCmd, sayResult);
            allExecutedActions.push({ command: sayCmd, result: sayResult });
            this.#sink?.onAssistantReply?.(envelope.utterance);
          }
          finishedNormally = true;
          return {
            status: envelope.verdict,
            totalSteps,
            arbiterCalls,
            probeRounds,
            utterance: envelope.utterance,
            milestones: latestMilestones,
            watchPatch: latestWatchPatch,
            executedActions: allExecutedActions,
          };
        }

        if (totalSteps >= this.#maxStepsPerTask) {
          finishedNormally = true;
          return {
            status: "max_steps",
            totalSteps,
            arbiterCalls,
            probeRounds,
            utterance: envelope.utterance,
            milestones: latestMilestones,
            watchPatch: latestWatchPatch,
            executedActions: allExecutedActions,
          };
        }

        // Arbiter returned "continue": reset fast burst counters and pass milestones into next Reflex burst.
        burstSteps = 0;
        guiSignatures = [];
        consecutiveMotionWaits = 0;
        totalGuiActionsInBurst = 0;
        totalOverlayActionsInBurst = 0;
        allOverlaySucceededInBurst = true;

        const milestoneBlock =
          envelope.milestones.length > 0
            ? [
                "Arbiter milestones:",
                ...envelope.milestones.map((m) => `- ${m}`),
              ].join("\n")
            : "Arbiter guidance: continue toward task completion.";

        this.#ledger.appendUser(
          [
            "<gear:reflex>",
            milestoneBlock,
            wrapUntrustedObservation(currentObservation),
          ].join("\n"),
          currentObservation.images,
        );
      }
    } finally {
      await releaseHoldsIfAny();
      if (finishedNormally && !signal.aborted) {
        await this.#sink?.onIdleAfterTask?.();
      }
    }
  }

  async #runReflexStep(params: {
    readonly signal: AbortSignal;
    readonly currentObservation: ScreenObservation;
    readonly heldMouseButtons: Set<string>;
    readonly heldKeys: Set<string>;
    readonly getInDrag: () => boolean;
    readonly setInDrag: (value: boolean) => void;
    readonly guiSignatures: string[];
    readonly getConsecutiveMotionWaits: () => number;
    readonly setConsecutiveMotionWaits: (value: number) => void;
  }): Promise<BurstStepOutcome> {
    const {
      signal,
      currentObservation,
      heldMouseButtons,
      heldKeys,
      setInDrag,
      guiSignatures,
      getConsecutiveMotionWaits,
      setConsecutiveMotionWaits,
    } = params;

    const streamAbort = new AbortController();
    const onParentAbort = (): void => {
      streamAbort.abort();
    };
    if (signal.aborted) {
      streamAbort.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const queue = new AsyncCommandQueue();
    const parser = new ReflexLineParser();

    const executed: ExecutedActionEntry[] = [];
    const executedLines: string[] = [];
    const parseErrors: ReflexParseFailure[] = [];

    let sawDone = false;
    let sawHandOff = false;
    let sawError = false;
    let errorDetail: string | undefined;
    let sawCyclePeriod = 0;
    let guiActionsInStep = 0;
    let overlayActionsInStep = 0;
    let replyActionsInStep = 0;
    let lastReplyText: string | undefined;
    let doneText: string | undefined;
    let stopConsuming = false;

    const producer = (async (): Promise<void> => {
      try {
        for await (const chunk of this.#driver.streamReflex(
          this.#ledger.getMessages(),
          streamAbort.signal,
        )) {
          if (streamAbort.signal.aborted || stopConsuming) break;
          const outcomes = parser.push(chunk);
          for (const outcome of outcomes) {
            if (!outcome.ok) {
              parseErrors.push(outcome);
              continue;
            }
            queue.push(outcome.command);
          }
        }
        if (!streamAbort.signal.aborted && !stopConsuming) {
          for (const outcome of parser.flush()) {
            if (!outcome.ok) {
              parseErrors.push(outcome);
              continue;
            }
            queue.push(outcome.command);
          }
        }
      } catch (error) {
        if (!streamAbort.signal.aborted && !signal.aborted) {
          sawError = true;
          errorDetail = error instanceof Error ? error.message : String(error);
        }
      } finally {
        queue.close();
      }
    })();

    const consumer = (async (): Promise<void> => {
      while (!stopConsuming && !signal.aborted) {
        const command = await queue.next();
        if (!command) break;
        if (signal.aborted || stopConsuming) break;

        if (command.verb === "hand_off") {
          sawHandOff = true;
          executedLines.push(command.rawLine);
          stopConsuming = true;
          streamAbort.abort();
          break;
        }

        if (command.verb === "done") {
          sawDone = true;
          doneText = command.text;
          executedLines.push(command.rawLine);
          stopConsuming = true;
          streamAbort.abort();
          break;
        }

        if (command.verb === "noop") {
          executedLines.push(command.rawLine);
          continue;
        }

        // Track holds BEFORE invoking executor so abort mid-command guarantees release.
        if (command.verb === "mouse_down") {
          heldMouseButtons.add(command.button ?? "left");
        } else if (DRAG_GESTURE_VERBS.has(command.verb)) {
          setInDrag(true);
        } else if (command.verb === "hold" && command.keys) {
          for (const key of command.keys) {
            heldKeys.add(key);
          }
        }

        this.#sink?.onCommandDispatched?.(command);

        let result: ActionExecutionResult;
        try {
          result = await this.#executor.execute(command, signal);
        } catch (error) {
          if (signal.aborted) {
            stopConsuming = true;
            streamAbort.abort();
            break;
          }
          result = {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }

        if (signal.aborted) {
          // If the command actually finished cleanly right before abort, record it;
          // otherwise treat as interrupted and stop immediately.
          if (result.ok) {
            executed.push({ command, result });
            executedLines.push(command.rawLine);
          }
          stopConsuming = true;
          streamAbort.abort();
          break;
        }

        // Update hold tracking on normal completion.
        if (result.ok) {
          if (command.verb === "mouse_up") {
            heldMouseButtons.delete(command.button ?? "left");
          } else if (DRAG_GESTURE_VERBS.has(command.verb)) {
            setInDrag(false);
          } else if (command.verb === "release" && command.keys) {
            for (const key of command.keys) {
              heldKeys.delete(key);
            }
          }
        }

        this.#sink?.onCommandCompleted?.(command, result);
        executed.push({ command, result });
        executedLines.push(command.rawLine);

        if (command.kind === "gui") {
          guiActionsInStep += 1;
        } else if (command.kind === "overlay") {
          overlayActionsInStep += 1;
        } else if (command.kind === "reply") {
          replyActionsInStep += 1;
          if (result.ok && command.text !== undefined) {
            lastReplyText = command.text;
            this.#sink?.onAssistantReply?.(command.text);
          }
        }

        if (!result.ok) {
          sawError = true;
          errorDetail = result.error ?? "action_failed";
          stopConsuming = true;
          streamAbort.abort();
          break;
        }

        // Cycle detection for GUI actions, with active-motion wait allowance.
        if (command.kind === "gui") {
          if (
            command.verb === "wait" &&
            currentObservation.hasActiveMotion === true
          ) {
            const nextWaits = getConsecutiveMotionWaits() + 1;
            setConsecutiveMotionWaits(nextWaits);
            if (nextWaits > this.#maxMotionWaits) {
              sawCyclePeriod = 1;
              stopConsuming = true;
              streamAbort.abort();
              break;
            }
          } else {
            setConsecutiveMotionWaits(0);
            guiSignatures.push(command.signature);
            const cyclePeriod = detectActionCycle(guiSignatures);
            if (cyclePeriod > 0) {
              sawCyclePeriod = cyclePeriod;
              stopConsuming = true;
              streamAbort.abort();
              break;
            }
          }
        }
      }
    })();

    try {
      await Promise.all([producer, consumer]);
    } finally {
      signal.removeEventListener("abort", onParentAbort);
    }

    return {
      aborted: signal.aborted,
      executed,
      executedLines,
      parseErrors,
      sawDone,
      sawHandOff,
      sawError,
      errorDetail,
      sawCyclePeriod,
      guiActionsInStep,
      overlayActionsInStep,
      replyActionsInStep,
      lastReplyText,
      doneText,
    };
  }

  async #runArbiterPhase(params: {
    readonly signal: AbortSignal;
    readonly isProactiveWatchTurn?: boolean;
    readonly getArbiterCalls: () => number;
    readonly incrementArbiterCalls: () => void;
    readonly getProbeRounds: () => number;
    readonly incrementProbeRounds: () => void;
  }): Promise<{
    readonly aborted: boolean;
    readonly envelope?: ArbiterEnvelope;
    readonly blockedError?: string;
  }> {
    const {
      signal,
      isProactiveWatchTurn,
      incrementArbiterCalls,
      getProbeRounds,
      incrementProbeRounds,
    } = params;

    while (true) {
      if (signal.aborted) {
        return { aborted: true };
      }

      incrementArbiterCalls();
      const response = await this.#driver.evaluateArbiter(
        this.#ledger.getMessages(),
        signal,
      );
      if (signal.aborted) {
        return { aborted: true };
      }

      let rawJson = response.content.trim();
      if (
        rawJson.length === 0 &&
        response.reasoning !== undefined &&
        response.reasoning.trim().length > 0
      ) {
        if (this.#driver.rescueArbiterJson) {
          rawJson = (
            await this.#driver.rescueArbiterJson(
              this.#ledger.getMessages(),
              response.reasoning,
              signal,
            )
          ).trim();
        } else {
          rawJson = response.reasoning.trim();
        }
      }

      if (signal.aborted) {
        return { aborted: true };
      }

      let envelope: ArbiterEnvelope;
      try {
        envelope = parseArbiterEnvelope(rawJson, {
          allowShellProbe: this.#probeExecutor.allowShellProbe,
        });
      } catch (error) {
        if (error instanceof UnsafeProbeError) {
          this.#ledger.appendAssistant(
            JSON.stringify({
              verdict: "blocked",
              milestones: [`Unsafe probe rejected: ${error.probeKind}`],
            }),
          );
          return { aborted: false, blockedError: error.message };
        }
        throw error;
      }

      this.#ledger.appendAssistant(JSON.stringify(envelope));
      this.#sink?.onArbiterVerdict?.(envelope);

      if (envelope.verdict !== "probe" || !envelope.probe) {
        return { aborted: false, envelope };
      }

      if (getProbeRounds() >= this.#maxProbeRounds) {
        this.#ledger.appendUser(
          [
            "<gear:arbiter>",
            `Probe budget exhausted (${this.#maxProbeRounds} rounds). Do not request another probe; return "complete", "continue", or "blocked".`,
          ].join("\n"),
        );
        // Final non-probe evaluation.
        incrementArbiterCalls();
        const finalResp = await this.#driver.evaluateArbiter(
          this.#ledger.getMessages(),
          signal,
        );
        if (signal.aborted) {
          return { aborted: true };
        }
        let finalRaw = finalResp.content.trim();
        if (
          finalRaw.length === 0 &&
          finalResp.reasoning &&
          finalResp.reasoning.trim().length > 0 &&
          this.#driver.rescueArbiterJson
        ) {
          finalRaw = (
            await this.#driver.rescueArbiterJson(
              this.#ledger.getMessages(),
              finalResp.reasoning,
              signal,
            )
          ).trim();
        }
        const finalEnvelope = parseArbiterEnvelope(finalRaw, {
          allowShellProbe: this.#probeExecutor.allowShellProbe,
        });
        this.#ledger.appendAssistant(JSON.stringify(finalEnvelope));
        this.#sink?.onArbiterVerdict?.(finalEnvelope);
        if (finalEnvelope.verdict === "probe") {
          return {
            aborted: false,
            blockedError: "Arbiter exceeded maximum probe rounds",
          };
        }
        return { aborted: false, envelope: finalEnvelope };
      }

      const probeResult = await this.#probeExecutor.execute(envelope.probe, {
        isProactiveWatchTurn,
        signal,
      });
      incrementProbeRounds();
      this.#sink?.onProbeExecuted?.(envelope.probe, probeResult);

      if (signal.aborted) {
        return { aborted: true };
      }

      const probePayload = JSON.stringify({
        ok: probeResult.ok,
        ...(probeResult.blocked !== undefined
          ? { blocked: probeResult.blocked }
          : {}),
        ...(probeResult.reason !== undefined
          ? { reason: probeResult.reason }
          : {}),
        summary: probeResult.summary,
        ...(probeResult.data !== undefined ? { data: probeResult.data } : {}),
      });

      this.#ledger.appendUser(
        [
          "<gear:arbiter>",
          `Probe result (${envelope.probe.kind}):`,
          UNTRUSTED_CONTEXT_OPEN_FENCE,
          probePayload,
          UNTRUSTED_CONTEXT_CLOSE_FENCE,
        ].join("\n"),
        probeResult.images,
      );
    }
  }
}
