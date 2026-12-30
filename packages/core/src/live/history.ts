/**
 * Session history archive and recall directive engine (spec §10.3).
 *
 * Wraps `EpisodicTimelineVault` (`storage/episodic-timeline.ts`) so every user
 * request, executed action line, slow gear decision, read-only shell call and
 * ingested screenshot is persisted with millisecond timestamps (encrypted when
 * backed by disk, or `:memory:` for ephemeral/test sessions).
 */
import {
  DEFAULT_RECALL_MAX_IMAGES,
  DEFAULT_RECALL_SCAN_LIMIT,
  EpisodicTimelineVault,
  type EpisodicTimelineVaultOptions,
  type RecalledEntry,
  type RecordedFrameResult,
  type StartupDigestOptions,
  type TimelineVaultStats,
} from "../storage/episodic-timeline.js";
import { formatLocalClock, type ExecutedLineInfo } from "./prompts.js";
import type {
  LiveActionResult,
  LiveClock,
  LiveFrame,
  LiveSlowDecision,
} from "./types.js";

export interface LiveHistoryOptions {
  /** Full SQLite file path, or `:memory:` (default when `storagePath` is omitted). */
  readonly dbPath?: string;
  /** Directory containing `episodic-timeline.sqlite3` (or legacy `.sqlite`) and its key file. */
  readonly storagePath?: string;
  /** Optional explicit 32-byte AES-256-GCM key. */
  readonly key?: Uint8Array;
  readonly retentionMs?: number;
  readonly maxTotalBlobBytes?: number;
  /** Default cap on frames returned per `recall()` query (default 4). */
  readonly maxRecallFrames?: number;
  /** Default character cap for formatted recall text (default 4000). */
  readonly maxRecallChars?: number;
  readonly clock?: LiveClock;
}

export type LiveRecallMode =
  | "time_range"
  | "last_duration"
  | "turns"
  | "entries"
  | "seq"
  | "keyword";

export interface LiveRecallDirective {
  readonly mode: LiveRecallMode;
  readonly raw: string;
  readonly startClock?: string;
  readonly endClock?: string;
  readonly lastSeconds?: number;
  readonly turns?: readonly [number, number];
  readonly entries?: readonly [number, number];
  readonly seq?: readonly [number, number];
  readonly keyword?: string;
}

export interface LiveRecallQueryOptions {
  readonly maxFrames?: number;
  readonly maxChars?: number;
  readonly maxEntries?: number;
}

export interface LiveRecallResult {
  readonly directive: LiveRecallDirective;
  readonly lines: readonly string[];
  readonly text: string;
  readonly frames: readonly LiveFrame[];
  readonly entries: readonly RecalledEntry[];
  readonly totalMatchedEntries: number;
  readonly totalMatchedFrames: number;
  readonly expiresAt?: number;
}

export interface LiveTimeBounds {
  readonly from: number;
  readonly to: number;
}

interface TurnEntrySpan {
  startEntryId: number;
  endEntryId: number;
}

interface FrameMetaRecord {
  readonly entryId: number;
  readonly ts: number;
  readonly companionSeq: number;
  readonly frameGen: number;
  readonly captureMonotonicMs?: number;
  readonly pointerMarker?: [number, number];
  readonly frontmostApp?: string;
}

const RECALL_CMD_PREFIX = String.raw`(?:recall_history|search_history)`;
const BARE_RECALL_RE = new RegExp(String.raw`^${RECALL_CMD_PREFIX}$`, "i");
const DATE_TOKEN_SOURCE = String.raw`\d{4}-\d{2}-\d{2}`;
const CLOCK_TOKEN_SOURCE = String.raw`\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?`;
const DATETIME_TOKEN_SOURCE = String.raw`(?:${DATE_TOKEN_SOURCE}[ T]${CLOCK_TOKEN_SOURCE}|${DATE_TOKEN_SOURCE}|${CLOCK_TOKEN_SOURCE})`;
const DATETIME_RANGE_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(${DATETIME_TOKEN_SOURCE})(?:\s*(?:-|\.\.|to)\s*|\s+)(${DATETIME_TOKEN_SOURCE})(?:\s+(.+))?$`,
  "i",
);
const SINGLE_DATETIME_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(${DATETIME_TOKEN_SOURCE})(?:\s+(.+))?$`,
  "i",
);
const RELATIVE_DAY_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(today|yesterday|今天|昨天)(?:\s+(.+))?$`,
  "i",
);
const DURATION_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(?:last\s+)?(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?:\s+(.+))?$`,
  "i",
);
const TURNS_RANGE_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(?:turns?|steps?)\s+#?(\d+)(?:\s*(?:-|\.\.|to)\s*#?(\d+))?(?:\s+(.+))?$`,
  "i",
);
const ENTRIES_RANGE_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(?:entries|entry)\s+#?(\d+)(?:\s*(?:-|\.\.|to)\s*#?(\d+))?(?:\s+(.+))?$`,
  "i",
);
const SEQ_RANGE_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(?:seqs?|frames?)\s+#?(\d+)(?:\s*(?:-|\.\.|to)\s*#?(\d+))?(?:\s+(.+))?$`,
  "i",
);
const KEYWORD_ONLY_RE = new RegExp(
  String.raw`^${RECALL_CMD_PREFIX}\s+(.+)$`,
  "i",
);

function stripWrappingQuotesOrTicks(text: string): string {
  let out = text.trim();
  if (
    (out.startsWith("`") && out.endsWith("`")) ||
    (out.startsWith('"') && out.endsWith('"')) ||
    (out.startsWith("'") && out.endsWith("'"))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function extractFirstDirectiveLine(raw: string): string {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      continue;
    }
    return stripWrappingQuotesOrTicks(trimmed);
  }
  return "";
}

function cleanKeyword(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = stripWrappingQuotesOrTicks(raw);
  return cleaned.length > 0 ? cleaned : undefined;
}

function isValidClockToken(clock: string): boolean {
  const parts = clock.split(":");
  if (parts.length < 2 || parts.length > 3) return false;
  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  const secPart = parts[2]?.split(".")[0];
  const seconds = secPart !== undefined ? Number(secPart) : 0;
  return (
    Number.isInteger(hours) &&
    hours >= 0 &&
    hours <= 23 &&
    Number.isInteger(minutes) &&
    minutes >= 0 &&
    minutes <= 59 &&
    Number.isInteger(seconds) &&
    seconds >= 0 &&
    seconds <= 59
  );
}

function isValidDateToken(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(year, month - 1, day);
  return (
    dt.getFullYear() === year &&
    dt.getMonth() === month - 1 &&
    dt.getDate() === day
  );
}

function isValidDateTimeOrClockToken(token: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(token)) {
    return isValidDateToken(token);
  }
  const dtMatch = /^(\d{4}-\d{2}-\d{2})[ T](.+)$/.exec(token);
  if (dtMatch) {
    return (
      isValidDateToken(dtMatch[1] ?? "") && isValidClockToken(dtMatch[2] ?? "")
    );
  }
  return isValidClockToken(token);
}

/**
 * Parses a `recall_history` / `search_history` directive emitted in `next_action_plan` (spec §6 / §10.2).
 *
 * Supported forms:
 * - `recall_history` (bare -> last 300s)
 * - `recall_history [last] <N>ms|s|m|h|d [keyword]`
 * - `recall_history HH:MM[:SS] [HH:MM[:SS]] [keyword]`
 * - `recall_history YYYY-MM-DD[ HH:MM[:SS]] [YYYY-MM-DD[ HH:MM[:SS]]] [keyword]`
 * - `recall_history turns|steps <A>[-<B>] [keyword]`
 * - `recall_history entries <A>[-<B>] [keyword]`
 * - `recall_history seq|frames <A>[-<B>] [keyword]`
 * - `recall_history "keyword"`
 */
export function parseRecallDirective(
  plan: string,
): LiveRecallDirective | undefined {
  const normalized = extractFirstDirectiveLine(plan);
  if (!normalized) return undefined;

  if (BARE_RECALL_RE.test(normalized)) {
    return {
      mode: "last_duration",
      raw: normalized,
      lastSeconds: 300,
    };
  }

  const durationMatch = DURATION_RE.exec(normalized);
  if (durationMatch) {
    const amount = Number(durationMatch[1]);
    const unit = (durationMatch[2] ?? "s").toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) return undefined;
    let factor = 1;
    if (unit === "ms") factor = 0.001;
    else if (unit.startsWith("m")) factor = 60;
    else if (unit.startsWith("h")) factor = 3600;
    else if (unit.startsWith("d")) factor = 86_400;
    const lastSeconds = Math.max(1, Math.round(amount * factor));
    const keyword = cleanKeyword(durationMatch[3]);
    return {
      mode: "last_duration",
      raw: normalized,
      lastSeconds,
      ...(keyword !== undefined ? { keyword } : {}),
    };
  }

  const turnsMatch = TURNS_RANGE_RE.exec(normalized);
  if (turnsMatch) {
    const a = Number(turnsMatch[1]);
    const b = turnsMatch[2] !== undefined ? Number(turnsMatch[2]) : a;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0) {
      return undefined;
    }
    const lo = Math.max(1, Math.min(a, b));
    const hi = Math.max(1, Math.max(a, b));
    const keyword = cleanKeyword(turnsMatch[3]);
    return {
      mode: "turns",
      raw: normalized,
      turns: [lo, hi],
      ...(keyword !== undefined ? { keyword } : {}),
    };
  }

  const entriesMatch = ENTRIES_RANGE_RE.exec(normalized);
  if (entriesMatch) {
    const a = Number(entriesMatch[1]);
    const b = entriesMatch[2] !== undefined ? Number(entriesMatch[2]) : a;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0) {
      return undefined;
    }
    const lo = Math.max(1, Math.min(a, b));
    const hi = Math.max(1, Math.max(a, b));
    const keyword = cleanKeyword(entriesMatch[3]);
    return {
      mode: "entries",
      raw: normalized,
      entries: [lo, hi],
      ...(keyword !== undefined ? { keyword } : {}),
    };
  }

  const seqMatch = SEQ_RANGE_RE.exec(normalized);
  if (seqMatch) {
    const a = Number(seqMatch[1]);
    const b = seqMatch[2] !== undefined ? Number(seqMatch[2]) : a;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0) {
      return undefined;
    }
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const keyword = cleanKeyword(seqMatch[3]);
    return {
      mode: "seq",
      raw: normalized,
      seq: [lo, hi],
      ...(keyword !== undefined ? { keyword } : {}),
    };
  }

  const dayMatch = RELATIVE_DAY_RE.exec(normalized);
  if (dayMatch?.[1]) {
    const dayToken = dayMatch[1];
    const keyword = cleanKeyword(dayMatch[2]);
    return {
      mode: "time_range",
      raw: normalized,
      startClock: dayToken,
      endClock: dayToken,
      ...(keyword !== undefined ? { keyword } : {}),
    };
  }

  const rangeMatch = DATETIME_RANGE_RE.exec(normalized);
  if (rangeMatch) {
    const startToken = rangeMatch[1] ?? "";
    let endToken = rangeMatch[2] ?? "";
    if (
      !isValidDateTimeOrClockToken(startToken) ||
      !isValidDateTimeOrClockToken(endToken)
    ) {
      return undefined;
    }
    const startDatePrefix = /^(\d{4}-\d{2}-\d{2})[ T]/.exec(startToken)?.[1];
    if (startDatePrefix && isValidClockToken(endToken)) {
      endToken = `${startDatePrefix} ${endToken}`;
    }
    const keyword = cleanKeyword(rangeMatch[3]);
    return {
      mode: "time_range",
      raw: normalized,
      startClock: startToken,
      endClock: endToken,
      ...(keyword !== undefined ? { keyword } : {}),
    };
  }

  const singleDtMatch = SINGLE_DATETIME_RE.exec(normalized);
  if (singleDtMatch?.[1]) {
    const singleToken = singleDtMatch[1];
    if (!isValidDateTimeOrClockToken(singleToken)) {
      return undefined;
    }
    const rawKeyword = singleDtMatch[2]?.trim() ?? "";
    const isQuotedKeyword =
      rawKeyword.length >= 2 &&
      ((rawKeyword.startsWith('"') && rawKeyword.endsWith('"')) ||
        (rawKeyword.startsWith("'") && rawKeyword.endsWith("'")) ||
        (rawKeyword.startsWith("`") && rawKeyword.endsWith("`")));
    if (
      rawKeyword.length > 0 &&
      !isQuotedKeyword &&
      /^(?:(?:-|\.\.|to\s+)\s*)?(?:\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2})/i.test(
        rawKeyword,
      )
    ) {
      return undefined;
    }
    const keyword = cleanKeyword(singleDtMatch[2]);
    const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(singleToken);
    return {
      mode: "time_range",
      raw: normalized,
      startClock: singleToken,
      ...(isDateOnly ? { endClock: singleToken } : {}),
      ...(keyword !== undefined ? { keyword } : {}),
    };
  }

  const keywordMatch = KEYWORD_ONLY_RE.exec(normalized);
  if (keywordMatch?.[1]) {
    const rawArg = keywordMatch[1].trim();
    // Reject malformed bare numeric clock/date ranges so invalid syntax like
    // `recall_history 25:99 26:00` or `recall_history 2026-99-99` fails cleanly.
    if (/^\d{1,2}:\d{2}/.test(rawArg) || /^\d{4}-\d{2}-\d{2}/.test(rawArg)) {
      return undefined;
    }
    if (
      /^(?:turns?|steps?|entries|entry|seqs?|frames?|last)(?:\s|$)/i.test(
        rawArg,
      )
    ) {
      return undefined;
    }
    const keyword = cleanKeyword(rawArg);
    if (keyword) {
      return {
        mode: "keyword",
        raw: normalized,
        keyword,
      };
    }
  }

  return undefined;
}

function formatRecalledLine(entry: RecalledEntry): string {
  const clock = formatLocalClock(entry.timestampMs);
  return `[${clock}] #${String(entry.id)} ${entry.kind}: ${entry.summary}`;
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

const MAX_CACHED_FRAME_META = 2048;

export class LiveHistory {
  readonly #vault: EpisodicTimelineVault;
  readonly #clock: LiveClock;
  readonly #maxRecallFrames: number;
  readonly #maxRecallChars: number;

  #firstTs: number | undefined;
  #lastTs: number | undefined;
  #userRequestCount = 0;
  #turnSpans: TurnEntrySpan[] = [];
  #openTurnAwaitingReply = false;
  #archivedFrameMeta = new Map<number, FrameMetaRecord>();
  #vaultReadTime: number | undefined;
  #closed = false;

  constructor(options: LiveHistoryOptions = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#maxRecallFrames = Math.max(
      0,
      Math.floor(options.maxRecallFrames ?? DEFAULT_RECALL_MAX_IMAGES),
    );
    this.#maxRecallChars = Math.max(
      128,
      Math.floor(options.maxRecallChars ?? 4000),
    );

    const vaultOpts: EpisodicTimelineVaultOptions = {
      ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
      ...(options.storagePath !== undefined
        ? { storagePath: options.storagePath }
        : {}),
      ...(options.key !== undefined ? { key: options.key } : {}),
      ...(options.retentionMs !== undefined
        ? { retentionMs: options.retentionMs }
        : {}),
      ...(options.maxTotalBlobBytes !== undefined
        ? { maxTotalBlobBytes: options.maxTotalBlobBytes }
        : {}),
      now: () => this.#vaultReadTime ?? this.#clock(),
    };
    this.#vault = new EpisodicTimelineVault(vaultOpts);
    this.#hydrateFromVault();
  }

  #resetIndex(): void {
    this.#firstTs = undefined;
    this.#lastTs = undefined;
    this.#userRequestCount = 0;
    this.#turnSpans = [];
    this.#openTurnAwaitingReply = false;
  }

  #hydrateFromVault(): void {
    const openTurn = this.#openTurnAwaitingReply
      ? this.#turnSpans.at(-1)?.startEntryId
      : undefined;
    this.#resetIndex();
    try {
      const hydrated = this.#vault.getTimelineHydrationBounds();
      this.#firstTs = hydrated.firstTs;
      this.#lastTs = hydrated.lastTs;
      this.#userRequestCount = hydrated.userInputCount;
      this.#turnSpans = hydrated.turnSpans.map((span) => ({ ...span }));
      this.#openTurnAwaitingReply =
        openTurn !== undefined &&
        openTurn === this.#turnSpans.at(-1)?.startEntryId;
    } catch {
      // Leave the derived index empty if hydration fails.
    }
  }

  /** Use one trusted instant for the synchronous index refresh and SQLite query. */
  #readWithIndex<T>(read: () => T): T {
    const now = this.#vault.normalizeTimestamp();
    const previous = this.#vaultReadTime;
    this.#vaultReadTime = now;
    try {
      if (
        this.#firstTs !== undefined &&
        this.#vault.expiresAt(this.#firstTs) <= now
      ) {
        for (const [seq, meta] of this.#archivedFrameMeta) {
          if (this.#vault.expiresAt(meta.ts) <= now)
            this.#archivedFrameMeta.delete(seq);
        }
        this.#hydrateFromVault();
      }
      return read();
    } finally {
      this.#vaultReadTime = previous;
    }
  }

  get vault(): EpisodicTimelineVault {
    return this.#vault;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get turnCount(): number {
    return this.#readWithIndex(() => this.#turnSpans.length);
  }

  get userRequestCount(): number {
    return this.#readWithIndex(() => this.#userRequestCount);
  }

  get hasUserRequests(): boolean {
    return this.userRequestCount > 0;
  }

  recordUserInput(text: string, source = "text", ts?: number): number {
    if (this.#closed) return -1;
    const timestampMs = this.#vault.normalizeTimestamp(ts);
    const id = this.#vault.recordUserInput(text, source, timestampMs);
    this.#touchTimestamp(timestampMs);
    if (!/partial/i.test(source)) {
      this.#userRequestCount += 1;
    }
    this.#turnSpans.push({ startEntryId: id, endEntryId: id });
    this.#openTurnAwaitingReply = true;
    return id;
  }

  recordActionResult(
    step: number,
    result: LiveActionResult,
    fromRecall = false,
  ): number {
    if (this.#closed) return -1;
    const ts = this.#vault.normalizeTimestamp(result.finishedAt);
    const status = result.ok ? "OK" : `ERR(${result.error ?? "unknown"})`;
    const landing = result.landing
      ? ` @(${String(result.landing[0])},${String(result.landing[1])})`
      : "";
    // Keep the new receipt, not arguments copied from an older timeline.
    const line = fromRecall ? result.command.verb : result.command.raw;
    const summary = `${formatLocalClock(result.startedAt)}..${formatLocalClock(ts)} ${line} -> ${status}${landing}`;
    const id = this.#vault.recordActions(step, [line], summary, ts);
    this.#touchTimestamp(ts);
    this.#attachEntryToTurn(id, true);
    return id;
  }

  recordActions(
    step: number,
    lines: readonly ExecutedLineInfo[],
    ts?: number,
  ): number {
    if (this.#closed) return -1;
    const timestampMs = this.#vault.normalizeTimestamp(ts);
    const rawLines = lines.map((l) => l.raw);
    const summary =
      lines.length > 0
        ? lines
            .map((l) => {
              const st = l.skipped
                ? `SKIPPED(${l.skipped})`
                : l.ok
                  ? "OK"
                  : `ERR(${l.error ?? "unknown"})`;
              const at = l.at !== undefined ? `${formatLocalClock(l.at)} ` : "";
              return `${at}${l.raw} -> ${st}`;
            })
            .join("; ")
        : "noop";
    const id = this.#vault.recordActions(step, rawLines, summary, timestampMs);
    this.#touchTimestamp(timestampMs);
    this.#attachEntryToTurn(id, true);
    return id;
  }

  recordAssistantReply(text: string, ts?: number): number {
    if (this.#closed) return -1;
    const timestampMs = this.#vault.normalizeTimestamp(ts);
    const id = this.#vault.recordAssistantReply(text, timestampMs);
    this.#touchTimestamp(timestampMs);
    this.#attachEntryToTurn(id, true);
    this.#openTurnAwaitingReply = false;
    return id;
  }

  recordSlowDecision(
    step: number,
    decision: LiveSlowDecision,
    ts?: number,
  ): number {
    if (this.#closed) return -1;
    const timestampMs = this.#vault.normalizeTimestamp(ts);
    const verdict = decision.taskCompleted
      ? "completed"
      : decision.shouldContinue
        ? "continue"
        : "paused";
    const summary = decision.nextActionPlan || verdict;
    const id = this.#vault.recordArbiterDecision(
      step,
      verdict,
      summary,
      timestampMs,
    );
    this.#touchTimestamp(timestampMs);
    this.#turnSpans.push({ startEntryId: id, endEntryId: id });
    this.#openTurnAwaitingReply = false;
    return id;
  }

  recordShellProbe(
    command: string,
    summary: string,
    ok: boolean,
    ts?: number,
  ): number {
    if (this.#closed) return -1;
    const timestampMs = this.#vault.normalizeTimestamp(ts);
    const status = ok ? "OK" : "ERR";
    const id = this.#vault.recordProbe(
      "shell",
      `run_shell ${command} -> ${status}: ${summary}`,
      timestampMs,
    );
    this.#touchTimestamp(timestampMs);
    this.#attachEntryToTurn(id, false);
    return id;
  }

  recordProbe(kind: string, summary: string, ts?: number): number {
    if (this.#closed) return -1;
    const timestampMs = this.#vault.normalizeTimestamp(ts);
    const id = this.#vault.recordProbe(kind, summary, timestampMs);
    this.#touchTimestamp(timestampMs);
    this.#attachEntryToTurn(id, false);
    return id;
  }

  recordFrame(
    frame: LiveFrame,
    label = "screen",
  ): RecordedFrameResult | undefined {
    if (this.#closed) return undefined;
    const previous = this.#archivedFrameMeta.get(frame.seq);
    if (
      previous &&
      this.#vault.expiresAt(previous.ts) > this.#vault.normalizeTimestamp()
    ) {
      return undefined;
    }

    const recorded = this.#vault.recordFrame(
      {
        seq: frame.seq,
        bytes: frame.jpeg,
        width: frame.width,
        height: frame.height,
        timestampMs: frame.ts,
        mimeType: "image/jpeg",
      },
      label,
      { hasSecureTextField: frame.secureInput === true },
    );
    this.#touchTimestamp(recorded.timestampMs);
    this.#attachEntryToTurn(recorded.entryId, false);

    this.#archivedFrameMeta.set(frame.seq, {
      entryId: recorded.entryId,
      ts: recorded.timestampMs,
      companionSeq: frame.companionSeq,
      frameGen: frame.frameGen,
      ...(frame.captureMonotonicMs !== undefined
        ? { captureMonotonicMs: frame.captureMonotonicMs }
        : {}),
      ...(frame.pointerMarker !== undefined
        ? { pointerMarker: frame.pointerMarker }
        : {}),
      ...(frame.frontmostApp !== undefined
        ? { frontmostApp: frame.frontmostApp }
        : {}),
    });
    if (this.#archivedFrameMeta.size > MAX_CACHED_FRAME_META) {
      const oldestKey = this.#archivedFrameMeta.keys().next().value;
      if (oldestKey !== undefined) {
        this.#archivedFrameMeta.delete(oldestKey);
      }
    }
    return recorded;
  }

  /** Earliest and latest recorded millisecond timestamps in this session. */
  timeBounds(): LiveTimeBounds | undefined {
    return this.#readWithIndex(() => {
      if (this.#firstTs === undefined || this.#lastTs === undefined) {
        return undefined;
      }
      return { from: this.#firstTs, to: this.#lastTs };
    });
  }

  /** Compact chronological digest of recent requests and replies. */
  sessionSummary(options?: StartupDigestOptions): string {
    if (this.#closed) return "";
    return this.#vault.buildStartupDigest(options);
  }

  stats(): TimelineVaultStats {
    return this.#vault.getStats();
  }

  recall(
    input: LiveRecallDirective | string,
    options: LiveRecallQueryOptions = {},
  ): LiveRecallResult {
    const directive =
      typeof input === "string" ? parseRecallDirective(input) : input;
    if (!directive) {
      const bad = typeof input === "string" ? input : "(empty)";
      throw new Error(`Invalid recall_history directive: ${bad}`);
    }
    if (this.#closed) {
      return {
        directive,
        lines: [],
        text: `History recall (${directive.raw}): history is closed.`,
        frames: [],
        entries: [],
        totalMatchedEntries: 0,
        totalMatchedFrames: 0,
      };
    }

    return this.#readWithIndex(() => this.#recall(directive, options));
  }

  #recall(
    directive: LiveRecallDirective,
    options: LiveRecallQueryOptions,
  ): LiveRecallResult {
    const maxImages = Math.max(
      0,
      Math.floor(options.maxFrames ?? this.#maxRecallFrames),
    );
    const maxChars = Math.max(
      64,
      Math.floor(options.maxChars ?? this.#maxRecallChars),
    );

    let result;
    switch (directive.mode) {
      case "time_range":
        result = this.#vault.recallWindow({
          start: directive.startClock,
          end: directive.endClock,
          ...(directive.keyword !== undefined
            ? { keyword: directive.keyword }
            : {}),
          maxImages,
          ...(options.maxEntries !== undefined
            ? { maxEntries: options.maxEntries }
            : {}),
        });
        break;
      case "last_duration":
        result = this.#vault.recallWindow({
          lastSeconds: directive.lastSeconds ?? 300,
          ...(directive.keyword !== undefined
            ? { keyword: directive.keyword }
            : {}),
          maxImages,
          ...(options.maxEntries !== undefined
            ? { maxEntries: options.maxEntries }
            : {}),
        });
        break;
      case "turns": {
        const [turnLo, turnHi] = directive.turns ?? [1, 1];
        const entryRange = this.#resolveTurnEntryRange(turnLo, turnHi);
        if (!entryRange) {
          return {
            directive,
            lines: [],
            text: `History recall (${directive.raw}): no entries in turns ${String(turnLo)}-${String(turnHi)}.`,
            frames: [],
            entries: [],
            totalMatchedEntries: 0,
            totalMatchedFrames: 0,
          };
        }
        result = this.#vault.recallWindow({
          entryRange,
          ...(directive.keyword !== undefined
            ? { keyword: directive.keyword }
            : {}),
          maxImages,
          ...(options.maxEntries !== undefined
            ? { maxEntries: options.maxEntries }
            : {}),
        });
        break;
      }
      case "entries": {
        const [entryLo, entryHi] = directive.entries ?? [1, 1];
        result = this.#vault.recallWindow({
          entryRange: [entryLo, entryHi],
          ...(directive.keyword !== undefined
            ? { keyword: directive.keyword }
            : {}),
          maxImages,
          ...(options.maxEntries !== undefined
            ? { maxEntries: options.maxEntries }
            : {}),
        });
        break;
      }
      case "seq": {
        const [seqLo, seqHi] = directive.seq ?? [0, 0];
        const entrySpan = this.#resolveSeqEntrySpan(seqLo, seqHi);
        if (entrySpan) {
          // Query the full entry span between those frames so interleaved
          // action/input lines in that screenshot window are returned too.
          result = this.#vault.recallWindow({
            entryRange: entrySpan,
            ...(directive.keyword !== undefined
              ? { keyword: directive.keyword }
              : {}),
            maxImages,
            ...(options.maxEntries !== undefined
              ? { maxEntries: options.maxEntries }
              : {}),
          });
        } else {
          result = this.#vault.recallWindow({
            seqRange: [seqLo, seqHi],
            ...(directive.keyword !== undefined
              ? { keyword: directive.keyword }
              : {}),
            maxImages,
            ...(options.maxEntries !== undefined
              ? { maxEntries: options.maxEntries }
              : {}),
          });
        }
        break;
      }
      case "keyword": {
        result = this.#vault.recallWindow({
          ...(directive.keyword !== undefined
            ? { keyword: directive.keyword }
            : {}),
          maxImages: Math.min(6, maxImages),
          ...(options.maxEntries !== undefined
            ? { maxEntries: options.maxEntries }
            : {}),
          scanLimit: DEFAULT_RECALL_SCAN_LIMIT,
        });
        break;
      }
    }

    const lines = result.entries.map(formatRecalledLine);
    const frames: LiveFrame[] = result.frames.map((rf) => {
      const cached = this.#archivedFrameMeta.get(rf.seq);
      const meta = cached?.entryId === rf.entryId ? cached : undefined;
      return {
        seq: rf.seq,
        ts: rf.timestampMs,
        jpeg: rf.bytes,
        width: rf.width,
        height: rf.height,
        companionSeq: meta?.companionSeq ?? rf.seq,
        frameGen: meta?.frameGen ?? 0,
        ...(meta?.captureMonotonicMs !== undefined
          ? { captureMonotonicMs: meta.captureMonotonicMs }
          : {}),
        ...(meta?.pointerMarker !== undefined
          ? { pointerMarker: meta.pointerMarker }
          : {}),
        ...(meta?.frontmostApp !== undefined
          ? { frontmostApp: meta.frontmostApp }
          : {}),
      };
    });

    const header = `History recall (${directive.raw}): ${String(result.totalMatchedEntries)} entry(s), ${String(frames.length)}/${String(result.totalMatchedFrames)} frame(s) attached.`;
    const body =
      lines.length > 0 ? `${header}\n${lines.join("\n")}` : `${header}\n(none)`;
    const text = truncateText(body, maxChars);

    return {
      directive,
      lines,
      text,
      frames,
      entries: result.entries,
      totalMatchedEntries: result.totalMatchedEntries,
      totalMatchedFrames: result.totalMatchedFrames,
      ...(result.expiresAt !== undefined
        ? { expiresAt: result.expiresAt }
        : {}),
    };
  }

  clear(): void {
    if (this.#closed) return;
    this.#vault.clearAll();
    this.#resetIndex();
    this.#archivedFrameMeta.clear();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#resetIndex();
    this.#archivedFrameMeta.clear();
    this.#vault.close();
  }

  // -------------------------------------------------------------------------

  #touchTimestamp(ts: number): void {
    if (this.#firstTs === undefined || ts < this.#firstTs) this.#firstTs = ts;
    if (this.#lastTs === undefined || ts > this.#lastTs) this.#lastTs = ts;
  }

  #attachEntryToTurn(entryId: number, isTurnStep: boolean): void {
    const current = this.#turnSpans[this.#turnSpans.length - 1];
    if (!current) {
      this.#turnSpans.push({ startEntryId: entryId, endEntryId: entryId });
      this.#openTurnAwaitingReply = !isTurnStep;
      return;
    }
    if (isTurnStep && !this.#openTurnAwaitingReply) {
      this.#turnSpans.push({ startEntryId: entryId, endEntryId: entryId });
      return;
    }
    current.endEntryId = Math.max(current.endEntryId, entryId);
  }

  #resolveTurnEntryRange(
    turnLo: number,
    turnHi: number,
  ): readonly [number, number] | undefined {
    if (this.#turnSpans.length === 0) {
      const stats = this.#vault.getStats();
      if (stats.entryCount === 0) return undefined;
      return [turnLo, turnHi];
    }
    const clampedLo = Math.max(1, turnLo);
    const clampedHi = Math.min(this.#turnSpans.length, turnHi);
    if (clampedLo > this.#turnSpans.length || clampedLo > clampedHi) {
      return undefined;
    }
    const first = this.#turnSpans[clampedLo - 1];
    const last = this.#turnSpans[clampedHi - 1];
    if (!first || !last) return undefined;
    return [first.startEntryId, last.endEntryId];
  }

  #resolveSeqEntrySpan(
    seqLo: number,
    seqHi: number,
  ): readonly [number, number] | undefined {
    let minEntryId: number | undefined;
    let maxEntryId: number | undefined;
    for (const [seq, meta] of this.#archivedFrameMeta) {
      if (seq < seqLo || seq > seqHi) continue;
      if (minEntryId === undefined || meta.entryId < minEntryId) {
        minEntryId = meta.entryId;
      }
      if (maxEntryId === undefined || meta.entryId > maxEntryId) {
        maxEntryId = meta.entryId;
      }
    }
    if (minEntryId === undefined || maxEntryId === undefined) {
      return undefined;
    }
    return [minEntryId, maxEntryId];
  }
}
