import { LineParser } from "../parser/line-parser.js";
import type { SkydiveMode, StreamingCommandUpdate } from "../protocol/types.js";
import {
  isSensitiveOperation,
  normalizeShellObfuscation,
} from "../safety/safety-gate.js";

const LIVE_TYPING_LOOKBEHIND_CHARS = 24;

const STREAM_DANGEROUS_PREFIX_RE =
  /\b(?:rm|sudo|mkfs|dd|curl|wget|diskutil|csrutil|shutdown|reboot|halt|format|powershell|reg)\b/i;

const STREAM_ELEVATED_KEYWORD_RE =
  /\b(?:password|passphrase|token|secret|api_key|apikey|transfer|payment|delete|remove|confirm)\b/i;

// Count the same visible characters as the bilingual Guardian. Padding a split
// keyword with invisible characters must not push its prefix out of the buffer.
function liveTypingLimit(text: string): number {
  let start = text.length;
  let remaining = LIVE_TYPING_LOOKBEHIND_CHARS;
  while (start > 0 && remaining > 0) {
    const end = start;
    const code = text.charCodeAt(--start);
    if (
      code >= 0xdc00 &&
      code <= 0xdfff &&
      start > 0 &&
      (text.codePointAt(start - 1) ?? 0) > 0xffff
    )
      start--;
    if (!/[\s\p{Default_Ignorable_Code_Point}]/u.test(text.slice(start, end)))
      remaining--;
  }
  return start;
}

function isUnsafeForLiveTyping(text: string): boolean {
  if (text.includes("\n") || text.includes("\r")) return true;
  if (isSensitiveOperation(text) || STREAM_ELEVATED_KEYWORD_RE.test(text))
    return true;
  const normalized = normalizeShellObfuscation(text);
  return (
    STREAM_DANGEROUS_PREFIX_RE.test(normalized) ||
    STREAM_ELEVATED_KEYWORD_RE.test(normalized)
  );
}

export interface StreamingEmitterContext {
  readonly mode: SkydiveMode;
  readonly allowLiveTyping: boolean;
  readonly protectedApp: boolean;
  readonly secureInput: boolean;
  readonly hasHeldModifiers: boolean;
  readonly batchSeq: number;
  readonly inputCaptureMonotonicMs?: number;
  readonly inputCaptureNtpMs?: number;
  readonly toGlobalPoint?: (
    x: number,
    y: number,
  ) => { readonly x: number; readonly y: number };
}

export interface StreamingLineOutcome {
  readonly commandId: string;
  readonly streamedTypeHandled: boolean;
  readonly streamedText?: string;
  readonly cancelled: boolean;
  readonly updates: readonly StreamingCommandUpdate[];
}

interface ActiveStreamState {
  readonly commandId: string;
  readonly commandType: "type" | "ink" | "label";
  emittedRawChars: number;
  emittedPoints?: number;
  pendingSafeText: string;
  fullText: string;
  cancelled: boolean;
}

/**
 * Emits incremental `begin` / `delta` / `ready` / `cancelled` streaming updates
 * while strictly enforcing safety lookbehind screening on LiveTyping (`type "..."`).
 */
export class StreamingCommandEmitter {
  #lineBuffer = "";
  #suppressPreview = false;
  #active: ActiveStreamState | undefined;
  #idCounter = 0;
  #completedLineCount = 0;
  readonly #parser: LineParser;

  constructor(parser = new LineParser({ coordinateSpace: "pixels" })) {
    this.#parser = parser;
  }

  reset(): void {
    this.#lineBuffer = "";
    this.#suppressPreview = false;
    this.#active = undefined;
    this.#completedLineCount = 0;
  }

  get hasActiveStream(): boolean {
    return this.#active !== undefined && !this.#active.cancelled;
  }

  cancelActive(ctx: StreamingEmitterContext): StreamingCommandUpdate[] {
    if (!this.#active || this.#active.cancelled) {
      this.#active = undefined;
      return [];
    }
    const id = this.#active.commandId;
    const commandType = this.#active.commandType;
    this.#active.cancelled = true;
    this.#active = undefined;
    return [
      {
        op: "cancelled",
        command_id: id,
        command_type: commandType,
        batch_seq: ctx.batchSeq,
        input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
        input_capture_ntp_ms: ctx.inputCaptureNtpMs,
      },
    ];
  }

  pushChunk(
    chunk: string,
    ctx: StreamingEmitterContext,
  ): {
    readonly updates: readonly StreamingCommandUpdate[];
    readonly completedLines: readonly StreamingLineOutcome[];
  } {
    const updates: StreamingCommandUpdate[] = [];
    const completedLines: StreamingLineOutcome[] = [];

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      if (ch === "\n") {
        const hadNonEmptyLine = this.#lineBuffer.trim().length > 0;
        const outcome = this.#finalizeLine(ctx);
        if (outcome) {
          updates.push(...outcome.updates);
          completedLines.push(outcome);
        }
        if (hadNonEmptyLine) {
          this.#completedLineCount += 1;
        }
        this.#lineBuffer = "";
        continue;
      }
      if (ch === "\r") continue;
      this.#lineBuffer += ch;
      if (ctx.allowLiveTyping) this.#inspectLiveTyping(ctx, updates);
    }

    // Complete lines already reach ink.draw in the same chunk.
    if (this.#lineBuffer && this.#active?.commandType !== "type") {
      this.#previewInk(ctx, updates);
    }
    return { updates, completedLines };
  }

  flush(ctx: StreamingEmitterContext): {
    readonly updates: readonly StreamingCommandUpdate[];
    readonly completedLines: readonly StreamingLineOutcome[];
  } {
    const updates: StreamingCommandUpdate[] = [];
    const completedLines: StreamingLineOutcome[] = [];
    if (this.#lineBuffer.length > 0 || this.#active) {
      const outcome = this.#finalizeLine(ctx);
      if (outcome) {
        updates.push(...outcome.updates);
        completedLines.push(outcome);
      }
      this.#lineBuffer = "";
    }
    return { updates, completedLines };
  }

  #nextCommandId(): string {
    this.#idCounter += 1;
    return `stream-${this.#idCounter}`;
  }

  #inspectLiveTyping(
    ctx: StreamingEmitterContext,
    updates: StreamingCommandUpdate[],
  ): void {
    const trimmed = this.#lineBuffer.trimStart();

    // LiveTyping candidate (`type "..."`) — strictly safety-gated and restricted
    // to the first command line of an idle step so FIFO & confirm ordering can never be bypassed.
    const liveTypingEligible =
      ctx.allowLiveTyping &&
      this.#completedLineCount === 0 &&
      (ctx.mode === "drive" || ctx.mode === "background") &&
      !ctx.protectedApp &&
      !ctx.secureInput &&
      !ctx.hasHeldModifiers;

    if (liveTypingEligible && /^type\s+"/i.test(trimmed)) {
      const quoteStart = trimmed.indexOf('"');
      const rawInside = trimmed.slice(quoteStart + 1);

      if (!this.#active) {
        const commandId = this.#nextCommandId();
        this.#active = {
          commandId,
          commandType: "type",
          emittedRawChars: 0,
          pendingSafeText: "",
          fullText: "",
          cancelled: false,
        };
        updates.push({
          op: "begin",
          command_id: commandId,
          command_type: "type",
          batch_seq: ctx.batchSeq,
          input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
          input_capture_ntp_ms: ctx.inputCaptureNtpMs,
        });
      }

      if (this.#active.commandType !== "type" || this.#active.cancelled) return;

      // Cancel immediately if an escape newline (\n or \r) or dangerous shell stem appears.
      if (/\\[nr]/.test(rawInside)) {
        this.#active.cancelled = true;
        updates.push({
          op: "cancelled",
          command_id: this.#active.commandId,
          command_type: "type",
          batch_seq: ctx.batchSeq,
          input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
          input_capture_ntp_ms: ctx.inputCaptureNtpMs,
        });
        return;
      }

      // Stop streaming once closing unescaped quote arrives.
      const decoded = this.#decodePartialQuoted(rawInside);
      if (decoded.closed) return;

      this.#active.fullText = decoded.text;
      if (isUnsafeForLiveTyping(this.#active.fullText)) {
        this.#active.cancelled = true;
        updates.push({
          op: "cancelled",
          command_id: this.#active.commandId,
          command_type: "type",
          batch_seq: ctx.batchSeq,
          input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
          input_capture_ntp_ms: ctx.inputCaptureNtpMs,
        });
        return;
      }

      const safeLimit = liveTypingLimit(this.#active.fullText);
      if (safeLimit > this.#active.emittedRawChars) {
        const delta = this.#active.fullText.slice(
          this.#active.emittedRawChars,
          safeLimit,
        );
        this.#active.emittedRawChars = safeLimit;
        updates.push({
          op: "delta",
          command_id: this.#active.commandId,
          command_type: "type",
          batch_seq: ctx.batchSeq,
          input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
          input_capture_ntp_ms: ctx.inputCaptureNtpMs,
          append: delta,
        });
      }
    }
  }

  #previewInk(
    ctx: StreamingEmitterContext,
    updates: StreamingCommandUpdate[],
  ): void {
    if (this.#suppressPreview) return;
    if (ctx.mode === "dry-run" || ctx.protectedApp || ctx.secureInput) {
      this.#suppressPreview = true;
      updates.push(...this.cancelActive(ctx));
      return;
    }

    const line = this.#lineBuffer.trimStart();
    if (/^(polyline|ink\s+(?:pen[2-7]?|marker))\s/i.test(line)) {
      this.#previewStroke(line, ctx, updates);
      return;
    }
    const quoteStart = line.indexOf('"');
    if (!this.#active) {
      if (
        !/^(point|label|circle|arrow|line|platter|ink\s+text1|step)\s/i.test(
          line,
        )
      )
        return;
      const prefix = quoteStart < 0 ? line : line.slice(0, quoteStart);
      // A chunk boundary can split a coordinate. Only a token separator
      // closes the geometry, which must pass the final command's bounds.
      if (!/[ \t,]$/.test(prefix)) return;
      const parsed = this.#parser.parseLine(`${prefix}""`);
      if (!parsed.ok || !parsed.command.targetPoint) return;
      const { verb, targetPoint, endPoint, stepNumber } = parsed.command;
      const points: [number, number][] = [];
      for (const [x, y] of endPoint ? [targetPoint, endPoint] : [targetPoint]) {
        const pt = ctx.toGlobalPoint ? ctx.toGlobalPoint(x, y) : { x, y };
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;
        points.push([pt.x, pt.y]);
      }

      const commandType = verb === "label" ? "label" : "ink";
      const commandId = this.#nextCommandId();
      this.#active = {
        commandId,
        commandType,
        emittedRawChars: 0,
        pendingSafeText: "",
        fullText: "",
        cancelled: false,
      };
      updates.push({
        op: "begin",
        command_id: commandId,
        command_type: commandType,
        batch_seq: ctx.batchSeq,
        input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
        input_capture_ntp_ms: ctx.inputCaptureNtpMs,
        points,
        append: stepNumber === undefined ? undefined : `${stepNumber}. `,
      });
    }

    if (quoteStart < 0 || this.#active.cancelled) return;
    const decoded = this.#decodePartialQuoted(line.slice(quoteStart + 1));
    // A split surrogate pair cannot be decoded by the native JSON reader.
    const append = decoded.text
      .slice(this.#active.emittedRawChars)
      .replace(/[\uD800-\uDBFF]$/, "");
    if (!append) return;
    this.#active.emittedRawChars += append.length;
    updates.push({
      op: "delta",
      command_id: this.#active.commandId,
      command_type: this.#active.commandType,
      batch_seq: ctx.batchSeq,
      input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
      input_capture_ntp_ms: ctx.inputCaptureNtpMs,
      append,
    });
  }

  #previewStroke(
    line: string,
    ctx: StreamingEmitterContext,
    updates: StreamingCommandUpdate[],
  ): void {
    // Ignore the unfinished token, even if it currently looks like a number.
    const closed = line
      .replace(/[^\s,]+$/, "")
      .trim()
      .split(/[\s,]+/);
    if (!closed.at(-1)) closed.pop();
    const header = closed[0]?.toLowerCase() === "ink" ? 2 : 1;
    if ((closed.length - header) % 2) closed.pop();
    if (closed.length - header < 4) return;
    const emitted = this.#active?.emittedPoints ?? 0;
    if ((closed.length - header) / 2 <= emitted) return;
    const parsed = this.#parser.parseLine(closed.join(" "));
    if (!parsed.ok || !parsed.command.points) {
      this.#suppressPreview = true;
      updates.push(...this.cancelActive(ctx));
      return;
    }
    const points: [number, number][] = [];
    for (const [x, y] of parsed.command.points.slice(emitted)) {
      const pt = ctx.toGlobalPoint ? ctx.toGlobalPoint(x, y) : { x, y };
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
        this.#suppressPreview = true;
        updates.push(...this.cancelActive(ctx));
        return;
      }
      points.push([pt.x, pt.y]);
    }
    this.#active ??= {
      commandId: this.#nextCommandId(),
      commandType: "ink",
      emittedRawChars: 0,
      pendingSafeText: "",
      fullText: "",
      cancelled: false,
    };
    this.#active.emittedPoints = parsed.command.points.length;
    updates.push({
      op: emitted ? "delta" : "begin",
      command_id: this.#active.commandId,
      command_type: "ink",
      batch_seq: ctx.batchSeq,
      input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
      input_capture_ntp_ms: ctx.inputCaptureNtpMs,
      points,
    });
  }

  #finalizeLine(
    ctx: StreamingEmitterContext,
  ): StreamingLineOutcome | undefined {
    this.#suppressPreview = false;
    const active = this.#active;
    this.#active = undefined;
    if (!active) return undefined;

    if (active.cancelled) {
      return {
        commandId: active.commandId,
        streamedTypeHandled: false,
        cancelled: true,
        updates: [],
      };
    }

    const updates: StreamingCommandUpdate[] = [];
    if (active.commandType === "type") {
      const trimmed = this.#lineBuffer.trim();
      const quoteStart = trimmed.indexOf('"');
      const decoded =
        quoteStart >= 0
          ? this.#decodePartialQuoted(trimmed.slice(quoteStart + 1))
          : { text: "", closed: false };

      if (!decoded.closed || isUnsafeForLiveTyping(decoded.text)) {
        updates.push({
          op: "cancelled",
          command_id: active.commandId,
          command_type: "type",
          batch_seq: ctx.batchSeq,
          input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
          input_capture_ntp_ms: ctx.inputCaptureNtpMs,
        });
        return {
          commandId: active.commandId,
          streamedTypeHandled: false,
          cancelled: true,
          updates,
        };
      }

      if (decoded.text.length > active.emittedRawChars) {
        updates.push({
          op: "delta",
          command_id: active.commandId,
          command_type: "type",
          batch_seq: ctx.batchSeq,
          input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
          input_capture_ntp_ms: ctx.inputCaptureNtpMs,
          append: decoded.text.slice(active.emittedRawChars),
        });
      }
      updates.push({
        op: "ready",
        command_id: active.commandId,
        command_type: "type",
        batch_seq: ctx.batchSeq,
        input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
        input_capture_ntp_ms: ctx.inputCaptureNtpMs,
      });
      return {
        commandId: active.commandId,
        streamedTypeHandled: true,
        streamedText: decoded.text,
        cancelled: false,
        updates,
      };
    }

    // Only the checked ink.draw owns the final mark. A ready preview
    // would leave another layer on screen and trigger a fresh capture.
    updates.push({
      op: "cancelled",
      command_id: active.commandId,
      command_type: active.commandType,
      batch_seq: ctx.batchSeq,
      input_capture_monotonic_ms: ctx.inputCaptureMonotonicMs,
      input_capture_ntp_ms: ctx.inputCaptureNtpMs,
    });
    return {
      commandId: active.commandId,
      streamedTypeHandled: false,
      cancelled: false,
      updates,
    };
  }

  #decodePartialQuoted(raw: string): {
    readonly text: string;
    readonly closed: boolean;
  } {
    let out = "";
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (ch === "\\") {
        if (i + 1 >= raw.length) break;
        const next = raw[i + 1]!;
        if (next === '"') out += '"';
        else if (next === "\\") out += "\\";
        else if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === "'") out += "'";
        else out += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        return { text: out, closed: true };
      }
      out += ch;
    }
    return { text: out, closed: false };
  }
}
