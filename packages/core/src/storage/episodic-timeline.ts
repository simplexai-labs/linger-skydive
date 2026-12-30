import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  CapturedFrame,
  CapturedFrameMimeType,
} from "../perception/temporal-frame-pipeline.js";
import { isProtectedBundleId } from "../protocol/index.js";

export const DEFAULT_TIMELINE_RETENTION_MS = 72 * 60 * 60 * 1000;
export const DEFAULT_MAX_TOTAL_BLOB_BYTES = 256 * 1024 * 1024;
export const DEFAULT_RECALL_MAX_IMAGES = 4;
export const HARD_CAP_RECALL_IMAGES = 6;
export const DEFAULT_RECALL_SCAN_LIMIT = 5_000;
export const DEFAULT_STARTUP_DIGEST_MAX_TURNS = 12;
export const DEFAULT_STARTUP_DIGEST_MAX_CHARS = 2400;
const AUTO_PRUNE_INSERT_INTERVAL = 200;
const IDLE_PRUNE_INTERVAL_MS = 60_000;
const PRUNE_BATCH_SIZE = 500;

const VAULT_APPLICATION_ID = 1280525652; // "LSET"
const VAULT_SCHEMA_VERSION = 1;
const KEY_CHECK_SENTINEL = "episodic-timeline-v1";
const GCM_OVERHEAD_BYTES = 28; // 12-byte IV + 16-byte auth tag

export const PROTECTED_WINDOWS_PROCESS_NAMES: readonly string[] = [
  "CredentialUIBroker.exe",
  "consent.exe",
  "LogonUI.exe",
  "1Password.exe",
  "KeePass.exe",
  "Bitwarden.exe",
];

const PROTECTED_WINDOWS_PROCESS_SET = new Set<string>(
  PROTECTED_WINDOWS_PROCESS_NAMES.flatMap((name) => {
    const lower = name.toLowerCase();
    const stem = lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
    return [lower, stem];
  }),
);

export interface DesktopPrivacyContext {
  readonly bundleId?: string;
  readonly processName?: string;
  readonly windowTitle?: string;
  readonly hasSecureTextField?: boolean;
}

/**
 * Pre-persist privacy redaction gate. Returns true when a captured screen
 * belongs to a protected macOS bundle ID, a protected Windows credential or
 * password manager process, or contains an active secure text input field.
 */
export function isProtectedDesktopTarget(
  context?: DesktopPrivacyContext | null,
): boolean {
  if (!context) {
    return false;
  }
  if (context.hasSecureTextField === true) {
    return true;
  }
  if (isProtectedBundleId(context.bundleId)) {
    return true;
  }
  if (context.processName) {
    const trimmed = context.processName.trim();
    if (trimmed.length > 0) {
      const normalized = trimmed.replace(/\\/g, "/");
      const base = normalized
        .slice(normalized.lastIndexOf("/") + 1)
        .toLowerCase();
      if (PROTECTED_WINDOWS_PROCESS_SET.has(base)) {
        return true;
      }
    }
  }
  return false;
}

export type TimelineEntryKind =
  | "user_input"
  | "actions"
  | "arbiter_decision"
  | "assistant_reply"
  | "frame"
  | "probe";

export interface UserInputPayload {
  readonly kind: "user_input";
  readonly text: string;
  readonly source: string;
  readonly partial: boolean;
}

export interface ActionsPayload {
  readonly kind: "actions";
  readonly step: number;
  readonly rawLines: readonly string[];
  readonly summary: string;
}

export interface ArbiterDecisionPayload {
  readonly kind: "arbiter_decision";
  readonly step: number;
  readonly verdict: string;
  readonly summary: string;
}

export interface AssistantReplyPayload {
  readonly kind: "assistant_reply";
  readonly text: string;
}

export interface FramePayload {
  readonly kind: "frame";
  readonly seq: number;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly mimeType: CapturedFrameMimeType;
  readonly redacted: boolean;
  readonly byteCount: number;
  readonly redactionReason?: string;
}

export interface ProbePayload {
  readonly kind: "probe";
  readonly probeKind: string;
  readonly summary: string;
}

export type TimelineEntryPayload =
  | UserInputPayload
  | ActionsPayload
  | ArbiterDecisionPayload
  | AssistantReplyPayload
  | FramePayload
  | ProbePayload;

export interface RecordedFrameResult {
  readonly entryId: number;
  readonly timestampMs: number;
  readonly seq: number;
  readonly redacted: boolean;
  readonly byteCount: number;
}

export interface TimelinePruneResult {
  readonly expiredEntriesDeleted: number;
  readonly evictedBlobsCount: number;
  readonly evictedBlobBytes: number;
  readonly remainingBlobBytes: number;
}

export interface TimelineVaultStats {
  readonly entryCount: number;
  readonly blobCount: number;
  readonly totalBlobBytes: number;
}

export interface StartupDigestOptions {
  readonly maxTurns?: number;
  readonly maxChars?: number;
}

export interface TimelineDigestLine {
  readonly text: string;
  readonly expiresAt: number;
}

export interface RecallWindowOptions {
  readonly start?: number | string | Date;
  readonly end?: number | string | Date;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly lastSeconds?: number;
  readonly entryRange?: readonly [number, number];
  readonly seqRange?: readonly [number, number];
  readonly keyword?: string;
  readonly maxImages?: number;
  readonly maxEntries?: number;
  /** Maximum lightweight metadata rows scanned when no explicit entryRange/seqRange is set (default 5000). */
  readonly scanLimit?: number;
  readonly nowMs?: number;
}

export interface TimelineHydrationBounds {
  readonly firstTs?: number;
  readonly lastTs?: number;
  readonly maxEntryId: number;
  readonly userInputCount: number;
  readonly turnSpans: ReadonlyArray<{
    readonly startEntryId: number;
    readonly endEntryId: number;
  }>;
}

export interface RecalledEntry {
  readonly id: number;
  readonly sessionId: string;
  readonly timestampMs: number;
  readonly kind: TimelineEntryKind;
  readonly summary: string;
  readonly seq?: number;
  readonly redacted?: boolean;
  readonly byteCount?: number;
  readonly details: TimelineEntryPayload;
}

export interface RecalledFrame {
  readonly entryId: number;
  readonly seq: number;
  readonly timestampMs: number;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly mimeType: CapturedFrameMimeType;
  readonly bytes: Uint8Array;
}

export interface RecallWindowResult {
  readonly startTs: number;
  readonly endTs: number;
  readonly rangeDesc: string;
  readonly totalMatchedEntries: number;
  readonly totalMatchedFrames: number;
  readonly entries: readonly RecalledEntry[];
  readonly frames: readonly RecalledFrame[];
  /** Earliest expiry among the rows contributing to this result. */
  readonly expiresAt?: number;
  formatText(maxChars?: number): string;
}

export interface EpisodicTimelineVaultOptions {
  /** Full path to the SQLite database file, or `:memory:`. Takes precedence over `storagePath`. */
  readonly dbPath?: string;
  /** Persistent private directory where `episodic-timeline.sqlite3` (or legacy `.sqlite`) and its `.key` file are stored. */
  readonly storagePath?: string;
  /** Optional explicit 32-byte AES-256-GCM encryption key (avoids creating a sibling `.key` file). */
  readonly key?: Uint8Array;
  /** Entry retention TTL in milliseconds (default 72h). */
  readonly retentionMs?: number;
  /** Maximum cumulative plaintext frame blob bytes retained (default 256MB). */
  readonly maxTotalBlobBytes?: number;
  /** Clock provider override for deterministic testing. */
  readonly now?: () => number;
}

const SCHEMA = `
CREATE TABLE vault_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  schema_version INTEGER NOT NULL,
  key_check BLOB NOT NULL
);
CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  aad_nonce TEXT NOT NULL UNIQUE,
  timestamp_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('user_input','actions','arbiter_decision','assistant_reply','frame','probe')),
  frame_seq INTEGER,
  payload_sealed BLOB NOT NULL,
  blob_bytes INTEGER NOT NULL DEFAULT 0 CHECK(blob_bytes >= 0),
  redacted INTEGER NOT NULL DEFAULT 0 CHECK(redacted IN (0, 1))
);
CREATE INDEX idx_entries_ts ON entries(timestamp_ms, id);
CREATE INDEX idx_entries_kind_ts ON entries(kind, timestamp_ms DESC, id DESC);
CREATE INDEX idx_entries_seq ON entries(frame_seq) WHERE frame_seq IS NOT NULL;
CREATE TABLE frame_blobs (
  entry_id INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
  timestamp_ms INTEGER NOT NULL,
  byte_count INTEGER NOT NULL CHECK(byte_count > 0),
  sealed BLOB NOT NULL CHECK(length(sealed) = byte_count + ${GCM_OVERHEAD_BYTES})
);
CREATE INDEX idx_blobs_oldest ON frame_blobs(timestamp_ms ASC, entry_id ASC);
PRAGMA application_id=${VAULT_APPLICATION_ID};
PRAGMA user_version=${VAULT_SCHEMA_VERSION};
`;

function assertPrivateFile(file: string) {
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
  ) {
    throw new Error("UNSAFE_TIMELINE_FILE");
  }
  return stat;
}

function prepareVaultKey(file: string, explicitKey?: Uint8Array): Buffer {
  if (explicitKey !== undefined) {
    if (explicitKey.byteLength !== 32) {
      throw new Error("INVALID_TIMELINE_KEY");
    }
    if (file !== ":memory:") {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      if (!existsSync(file)) {
        closeSync(openSync(file, "ax", 0o600));
      }
      assertPrivateFile(file);
    }
    return Buffer.from(explicitKey);
  }
  if (file === ":memory:") {
    return randomBytes(32);
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const keyPath = `${file}.key`;
  if (!existsSync(file)) {
    closeSync(openSync(file, "ax", 0o600));
  }
  const dbStat = assertPrivateFile(file);
  if (!existsSync(keyPath)) {
    if (dbStat.size !== 0) {
      throw new Error("MISSING_TIMELINE_KEY");
    }
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: "wx" });
  }
  if (assertPrivateFile(keyPath).size !== 32) {
    throw new Error("INVALID_TIMELINE_KEY");
  }
  const key = readFileSync(keyPath);
  if (key.length !== 32) {
    throw new Error("INVALID_TIMELINE_KEY");
  }
  return key;
}

function describeRedactionReason(
  context?: DesktopPrivacyContext | null,
): string {
  if (!context) {
    return "protected_target";
  }
  if (context.hasSecureTextField) {
    return "secure_text_field";
  }
  if (isProtectedBundleId(context.bundleId)) {
    return "protected_bundle_id";
  }
  return "protected_process";
}

function formatEntrySummary(payload: TimelineEntryPayload): string {
  switch (payload.kind) {
    case "user_input":
      return `[${payload.source}${payload.partial ? ":partial" : ""}] ${payload.text}`;
    case "actions": {
      const lines =
        payload.rawLines.length > 0 ? ` (${payload.rawLines.join("; ")})` : "";
      return `step ${payload.step}: ${payload.summary}${lines}`;
    }
    case "arbiter_decision":
      return `step ${payload.step} [${payload.verdict}]: ${payload.summary}`;
    case "assistant_reply":
      return payload.text;
    case "frame":
      return payload.redacted
        ? `[REDACTED frame seq=${payload.seq}] ${payload.label}`
        : `frame seq=${payload.seq} (${payload.width}x${payload.height}): ${payload.label}`;
    case "probe":
      return `[${payload.probeKind}] ${payload.summary}`;
  }
}

function extractSearchableText(payload: TimelineEntryPayload): string {
  switch (payload.kind) {
    case "user_input":
      return `${payload.source} ${payload.text}`.toLowerCase();
    case "actions":
      return `${payload.summary} ${payload.rawLines.join(" ")}`.toLowerCase();
    case "arbiter_decision":
      return `${payload.verdict} ${payload.summary}`.toLowerCase();
    case "assistant_reply":
      return payload.text.toLowerCase();
    case "frame":
      return `${payload.label} seq=${payload.seq} ${payload.redacted ? "redacted" : ""}`.toLowerCase();
    case "probe":
      return `${payload.probeKind} ${payload.summary}`.toLowerCase();
  }
}

function parseTimeBound(
  value: number | string | Date,
  bound: "start" | "end",
  referenceNowMs: number,
): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid numeric recall timestamp: ${value}`);
    }
    return Math.trunc(value);
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new Error("Invalid Date recall timestamp");
    }
    return ms;
  }

  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  const ref = new Date(referenceNowMs);

  if (lower === "today" || trimmed === "今天") {
    return new Date(
      ref.getFullYear(),
      ref.getMonth(),
      ref.getDate(),
      bound === "start" ? 0 : 23,
      bound === "start" ? 0 : 59,
      bound === "start" ? 0 : 59,
      bound === "start" ? 0 : 999,
    ).getTime();
  }

  if (lower === "yesterday" || trimmed === "昨天") {
    return new Date(
      ref.getFullYear(),
      ref.getMonth(),
      ref.getDate() - 1,
      bound === "start" ? 0 : 23,
      bound === "start" ? 0 : 59,
      bound === "start" ? 0 : 59,
      bound === "start" ? 0 : 999,
    ).getTime();
  }

  const timeOnly = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(
    trimmed,
  );
  if (timeOnly) {
    const hours = Number(timeOnly[1]);
    const minutes = Number(timeOnly[2]);
    const hasSeconds = timeOnly[3] !== undefined;
    const seconds = hasSeconds
      ? Number(timeOnly[3])
      : bound === "start"
        ? 0
        : 59;
    const rawMs = timeOnly[4];
    const ms =
      rawMs !== undefined
        ? Number(rawMs.padEnd(3, "0"))
        : bound === "start"
          ? 0
          : 999;
    if (hours > 23 || minutes > 59 || seconds > 59) {
      throw new Error(`Invalid time-of-day recall timestamp: ${trimmed}`);
    }
    return new Date(
      ref.getFullYear(),
      ref.getMonth(),
      ref.getDate(),
      hours,
      minutes,
      seconds,
      ms,
    ).getTime();
  }

  const localDateTime =
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/.exec(
      trimmed,
    );
  if (localDateTime) {
    const year = Number(localDateTime[1]);
    const month = Number(localDateTime[2]);
    const day = Number(localDateTime[3]);
    const hasTime = localDateTime[4] !== undefined;
    const hours = hasTime
      ? Number(localDateTime[4])
      : bound === "start"
        ? 0
        : 23;
    const minutes = hasTime
      ? Number(localDateTime[5])
      : bound === "start"
        ? 0
        : 59;
    const hasSeconds = localDateTime[6] !== undefined;
    const seconds = hasSeconds
      ? Number(localDateTime[6])
      : bound === "start"
        ? 0
        : 59;
    const rawMs = localDateTime[7];
    const ms =
      rawMs !== undefined
        ? Number(rawMs.padEnd(3, "0"))
        : bound === "start"
          ? 0
          : 999;
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hours > 23 ||
      minutes > 59 ||
      seconds > 59
    ) {
      throw new Error(`Invalid local date/time recall timestamp: ${trimmed}`);
    }
    const date = new Date(year, month - 1, day, hours, minutes, seconds, ms);
    if (
      !Number.isFinite(date.getTime()) ||
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day
    ) {
      throw new Error(`Invalid local date/time recall timestamp: ${trimmed}`);
    }
    return date.getTime();
  }

  const parsedIso = Date.parse(trimmed);
  if (!Number.isFinite(parsedIso)) {
    throw new Error(`Unrecognized recall timestamp format: ${trimmed}`);
  }
  return parsedIso;
}

function evenlySampleItems<T>(items: readonly T[], maxCount: number): T[] {
  const limit = Math.floor(maxCount);
  if (limit <= 0 || items.length === 0) {
    return [];
  }
  if (items.length <= limit) {
    return [...items];
  }
  if (limit === 1) {
    const last = items[items.length - 1];
    return last !== undefined ? [last] : [];
  }
  const result: T[] = [];
  const lastIndex = items.length - 1;
  for (let k = 0; k < limit; k++) {
    const idx = Math.round((k * lastIndex) / (limit - 1));
    const item = items[idx];
    if (item !== undefined) {
      result.push(item);
    }
  }
  return result;
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 3) {
    return text.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

interface RawEntryRow {
  readonly id: number;
  readonly session_id: string;
  readonly aad_nonce: string;
  readonly timestamp_ms: number;
  readonly kind: TimelineEntryKind;
  readonly frame_seq: number | null;
  readonly payload_sealed: Uint8Array;
  readonly blob_bytes: number;
  readonly redacted: number;
}

interface DecryptedRow {
  readonly row: RawEntryRow;
  readonly payload: TimelineEntryPayload;
  readonly entry: RecalledEntry;
}

/**
 * AES-256-GCM encrypted SQLite episodic timeline vault built on Node's native
 * `node:sqlite` (`DatabaseSync`) in WAL mode. Zero plaintext user text or raw
 * image bytes are ever written to disk.
 */
function resolveStorageVaultDbPath(storagePath: string): string {
  const primary = path.join(storagePath, "episodic-timeline.sqlite3");
  if (existsSync(primary)) {
    return primary;
  }
  const legacy = path.join(storagePath, "episodic-timeline.sqlite");
  if (existsSync(legacy)) {
    return legacy;
  }
  return primary;
}

function resolveExplicitVaultDbPath(dbPath: string): string {
  if (dbPath === ":memory:") return dbPath;
  try {
    if (existsSync(dbPath) && statSync(dbPath).isDirectory()) {
      return resolveStorageVaultDbPath(dbPath);
    }
  } catch {
    // Non-existent file path; DatabaseSync will create it after parent check.
  }
  return dbPath;
}

export class EpisodicTimelineVault {
  readonly path: string;
  readonly sessionId = randomUUID();
  readonly #sql: DatabaseSync;
  readonly #key: Buffer;
  readonly #retentionMs: number;
  readonly #maxTotalBlobBytes: number;
  readonly #now: () => number;
  readonly #payloadCache = new Map<number, TimelineEntryPayload>();
  #oldestCachedTs = Infinity;
  #pruneTimer: ReturnType<typeof setTimeout> | undefined;
  #insertsSincePrune = 0;
  #closed = false;

  constructor(options: EpisodicTimelineVaultOptions = {}) {
    this.path =
      (options.dbPath !== undefined
        ? resolveExplicitVaultDbPath(options.dbPath)
        : undefined) ??
      (options.storagePath && options.storagePath !== ":memory:"
        ? resolveStorageVaultDbPath(options.storagePath)
        : ":memory:");
    if (!this.path) {
      throw new Error("MISSING_TIMELINE_DATABASE_PATH");
    }

    this.#retentionMs = Math.max(
      1,
      Math.floor(options.retentionMs ?? DEFAULT_TIMELINE_RETENTION_MS),
    );
    this.#maxTotalBlobBytes = Math.max(
      0,
      Math.floor(options.maxTotalBlobBytes ?? DEFAULT_MAX_TOTAL_BLOB_BYTES),
    );
    const clock = options.now ?? (() => Date.now());
    this.#now = () => {
      const now = clock();
      if (!Number.isFinite(now)) throw new Error("INVALID_TIMELINE_CLOCK");
      return Math.trunc(now);
    };

    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) {
      throw new Error(
        "EpisodicTimelineVault requires Node >= 22.13 node:sqlite",
      );
    }

    this.#key = prepareVaultKey(this.path, options.key);
    this.#sql = new sqlite.DatabaseSync(this.path);

    try {
      this.#sql.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;");
      // Only schema creation needs the writer lock. Check the version again
      // inside the transaction in case another opener initialized it first.
      const readVersion = this.#sql.prepare("PRAGMA user_version");
      this.#sql.exec(
        readVersion.get()?.user_version === 0 ? "BEGIN IMMEDIATE" : "BEGIN",
      );
      const version = readVersion.get()?.user_version;

      if (version === 0) {
        if (
          this.#sql.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() ||
          this.#sql.prepare("PRAGMA application_id").get()?.application_id !== 0
        ) {
          throw new Error("UNSUPPORTED_TIMELINE_DATABASE");
        }
        this.#sql.exec(SCHEMA);
        this.#sql
          .prepare(
            "INSERT INTO vault_meta(singleton, schema_version, key_check) VALUES(1, ?, ?)",
          )
          .run(
            VAULT_SCHEMA_VERSION,
            this.#sealJson("vault:key_check", KEY_CHECK_SENTINEL),
          );
      } else {
        if (
          version !== VAULT_SCHEMA_VERSION ||
          this.#sql.prepare("PRAGMA application_id").get()?.application_id !==
            VAULT_APPLICATION_ID
        ) {
          throw new Error("UNSUPPORTED_TIMELINE_DATABASE");
        }
        const meta = this.#sql
          .prepare("SELECT key_check FROM vault_meta WHERE singleton=1")
          .get();
        if (
          this.#openJson<string>("vault:key_check", meta?.key_check) !==
          KEY_CHECK_SENTINEL
        ) {
          throw new Error("INVALID_TIMELINE_KEY");
        }
      }

      this.#sql.exec("COMMIT; PRAGMA journal_mode=WAL;");
      if (version !== 0) this.#autoPrune();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  recordUserInput(text: string, source: string, timestampMs?: number): number {
    this.#assertOpen();
    const ts = this.normalizeTimestamp(timestampMs);
    const normalizedSource = source.trim() || "typed";
    const partial = /partial/i.test(normalizedSource);
    const payload: UserInputPayload = {
      kind: "user_input",
      text,
      source: normalizedSource,
      partial,
    };
    return this.#insertEntry("user_input", ts, null, payload, 0, false);
  }

  recordActions(
    step: number,
    rawLines: readonly string[],
    summary: string,
    timestampMs?: number,
  ): number {
    this.#assertOpen();
    const ts = this.normalizeTimestamp(timestampMs);
    const payload: ActionsPayload = {
      kind: "actions",
      step,
      rawLines: [...rawLines],
      summary,
    };
    return this.#insertEntry("actions", ts, null, payload, 0, false);
  }

  recordArbiterDecision(
    step: number,
    verdict: string,
    summary: string,
    timestampMs?: number,
  ): number {
    this.#assertOpen();
    const ts = this.normalizeTimestamp(timestampMs);
    const payload: ArbiterDecisionPayload = {
      kind: "arbiter_decision",
      step,
      verdict,
      summary,
    };
    return this.#insertEntry("arbiter_decision", ts, null, payload, 0, false);
  }

  recordAssistantReply(text: string, timestampMs?: number): number {
    this.#assertOpen();
    const ts = this.normalizeTimestamp(timestampMs);
    const payload: AssistantReplyPayload = {
      kind: "assistant_reply",
      text,
    };
    return this.#insertEntry("assistant_reply", ts, null, payload, 0, false);
  }

  recordProbe(kind: string, summary: string, timestampMs?: number): number {
    this.#assertOpen();
    const ts = this.normalizeTimestamp(timestampMs);
    const payload: ProbePayload = {
      kind: "probe",
      probeKind: kind,
      summary,
    };
    return this.#insertEntry("probe", ts, null, payload, 0, false);
  }

  recordFrame(
    frame: CapturedFrame,
    label: string,
    privacyContext?: DesktopPrivacyContext,
  ): RecordedFrameResult {
    this.#assertOpen();
    const ts = this.normalizeTimestamp(frame.timestampMs);
    const isProtected = isProtectedDesktopTarget(privacyContext);

    if (isProtected) {
      const payload: FramePayload = {
        kind: "frame",
        seq: frame.seq,
        label,
        width: frame.width,
        height: frame.height,
        mimeType: frame.mimeType,
        redacted: true,
        byteCount: 0,
        redactionReason: describeRedactionReason(privacyContext),
      };
      const entryId = this.#insertEntry(
        "frame",
        ts,
        frame.seq,
        payload,
        0,
        true,
      );
      return {
        entryId,
        timestampMs: ts,
        seq: frame.seq,
        redacted: true,
        byteCount: 0,
      };
    }

    const rawBytes = frame.bytes;
    const rawByteCount = rawBytes.byteLength;
    const canPersistBlob =
      rawByteCount > 0 && rawByteCount <= this.#maxTotalBlobBytes;
    const storedByteCount = canPersistBlob ? rawByteCount : 0;

    const payload: FramePayload = {
      kind: "frame",
      seq: frame.seq,
      label,
      width: frame.width,
      height: frame.height,
      mimeType: frame.mimeType,
      redacted: false,
      byteCount: storedByteCount,
    };

    const aadNonce = randomUUID();
    const sealedPayload = this.#sealJson(`entry:${aadNonce}:frame`, payload);
    const sealedBlob = canPersistBlob
      ? this.#sealBytes(`blob:${aadNonce}`, rawBytes)
      : null;

    const entryId = this.#inTransaction(() => {
      const res = this.#sql
        .prepare(
          `INSERT INTO entries(session_id, aad_nonce, timestamp_ms, kind, frame_seq, payload_sealed, blob_bytes, redacted)
           VALUES(?, ?, ?, 'frame', ?, ?, ?, 0)`,
        )
        .run(
          this.sessionId,
          aadNonce,
          ts,
          frame.seq,
          sealedPayload,
          storedByteCount,
        );
      const id = Number(res.lastInsertRowid);
      if (sealedBlob) {
        this.#sql
          .prepare(
            `INSERT INTO frame_blobs(entry_id, timestamp_ms, byte_count, sealed)
             VALUES(?, ?, ?, ?)`,
          )
          .run(id, ts, storedByteCount, sealedBlob);
        this.#enforceBlobCapInTransaction();
      }
      return id;
    });

    this.#maybeAutoPrune();

    return {
      entryId,
      timestampMs: ts,
      seq: frame.seq,
      redacted: false,
      byteCount: storedByteCount,
    };
  }

  pruneExpired(nowMs?: number): TimelinePruneResult {
    this.#assertOpen();
    this.#insertsSincePrune = 0;
    const cutoffTs = this.#cutoff(Math.min(nowMs ?? Infinity, this.#now()));

    return this.#inTransaction(() => {
      const deleted = this.#sql
        .prepare("DELETE FROM entries WHERE timestamp_ms <= ?")
        .run(cutoffTs);
      const capStats = this.#enforceBlobCapInTransaction();
      return {
        expiredEntriesDeleted: Number(deleted.changes),
        evictedBlobsCount: capStats.evictedBlobsCount,
        evictedBlobBytes: capStats.evictedBlobBytes,
        remainingBlobBytes: capStats.remainingBlobBytes,
      };
    });
  }

  /**
   * Decrypts recent non-partial user requests and agent replies across sessions
   * into a compact chronological digest without loading any raw frame blobs.
   */
  buildStartupDigest(options: StartupDigestOptions = {}): string {
    return this.buildStartupDigestLines(options)
      .map((line) => line.text)
      .join("\n");
  }

  buildStartupDigestLines(
    options: StartupDigestOptions = {},
  ): TimelineDigestLine[] {
    this.#assertOpen();
    const maxTurns = Math.max(
      1,
      Math.floor(options.maxTurns ?? DEFAULT_STARTUP_DIGEST_MAX_TURNS),
    );
    const maxChars = Math.max(
      0,
      Math.floor(options.maxChars ?? DEFAULT_STARTUP_DIGEST_MAX_CHARS),
    );
    if (maxChars === 0) {
      return [];
    }

    const scanLimit = Math.max(maxTurns * 8, 64);
    const rows = this.#sql
      .prepare(
        `SELECT id, session_id, aad_nonce, timestamp_ms, kind, frame_seq, payload_sealed, blob_bytes, redacted
         FROM entries
         WHERE timestamp_ms > ? AND kind IN ('user_input', 'assistant_reply', 'arbiter_decision')
         ORDER BY timestamp_ms DESC, id DESC
         LIMIT ?`,
      )
      .all(this.#cutoff(), scanLimit) as unknown as RawEntryRow[];

    const selectedLines: TimelineDigestLine[] = [];
    let currentLen = 0;
    for (const row of rows) {
      if (selectedLines.length >= maxTurns) {
        break;
      }
      const payload = this.#decryptEntryPayload(row);
      const tsIso = new Date(row.timestamp_ms).toISOString();
      let line: string;

      if (payload.kind === "user_input") {
        const text = payload.text.trim();
        if (payload.partial || text.length === 0) {
          continue;
        }
        line = `[${tsIso}] USER (${payload.source}): ${text}`;
      } else if (payload.kind === "assistant_reply") {
        const text = payload.text.trim();
        if (text.length === 0) {
          continue;
        }
        line = `[${tsIso}] ASSISTANT: ${text}`;
      } else if (payload.kind === "arbiter_decision") {
        const summary = payload.summary.trim();
        if (summary.length === 0) {
          continue;
        }
        line = `[${tsIso}] REPLY (${payload.verdict}): ${summary}`;
      } else {
        continue;
      }
      if (selectedLines.length === 0)
        line = truncateWithEllipsis(line, maxChars);
      currentLen += line.length + (selectedLines.length > 0 ? 1 : 0);
      if (currentLen > maxChars) break;
      selectedLines.push({
        text: line,
        expiresAt: this.expiresAt(row.timestamp_ms),
      });
    }
    return selectedLines.reverse();
  }

  recallWindow(options: RecallWindowOptions = {}): RecallWindowResult {
    this.#assertOpen();
    const storageNow = this.#now();
    const cutoff = this.#cutoff(storageNow);
    const referenceNowMs = options.nowMs ?? storageNow;
    const maxImages = Math.min(
      HARD_CAP_RECALL_IMAGES,
      Math.max(0, Math.floor(options.maxImages ?? DEFAULT_RECALL_MAX_IMAGES)),
    );

    const whereClauses: string[] = ["timestamp_ms > ?"];
    const bindings: SQLInputValue[] = [cutoff];
    const rangeParts: string[] = [];

    let explicitStartTs: number | undefined;
    let explicitEndTs: number | undefined;

    if (
      typeof options.lastSeconds === "number" &&
      Number.isFinite(options.lastSeconds) &&
      options.lastSeconds > 0
    ) {
      const endInput = options.untilMs ?? options.end;
      explicitEndTs =
        endInput !== undefined
          ? parseTimeBound(endInput, "end", referenceNowMs)
          : referenceNowMs;
      explicitStartTs = explicitEndTs - Math.round(options.lastSeconds * 1000);
      whereClauses.push("timestamp_ms >= ? AND timestamp_ms <= ?");
      bindings.push(explicitStartTs, explicitEndTs);
      rangeParts.push(`last ${options.lastSeconds}s`);
    } else {
      const startInput = options.sinceMs ?? options.start;
      const endInput = options.untilMs ?? options.end;
      if (startInput !== undefined) {
        explicitStartTs = parseTimeBound(startInput, "start", referenceNowMs);
      }
      if (endInput !== undefined) {
        explicitEndTs = parseTimeBound(endInput, "end", referenceNowMs);
      }
      if (
        explicitStartTs !== undefined &&
        explicitEndTs !== undefined &&
        typeof startInput === "string" &&
        typeof endInput === "string" &&
        /^\d{1,2}:\d{2}/.test(startInput.trim()) &&
        /^\d{1,2}:\d{2}/.test(endInput.trim()) &&
        explicitStartTs > explicitEndTs
      ) {
        const startDate = new Date(explicitStartTs);
        explicitStartTs = new Date(
          startDate.getFullYear(),
          startDate.getMonth(),
          startDate.getDate() - 1,
          startDate.getHours(),
          startDate.getMinutes(),
          startDate.getSeconds(),
          startDate.getMilliseconds(),
        ).getTime();
      }
      if (explicitStartTs !== undefined) {
        whereClauses.push("timestamp_ms >= ?");
        bindings.push(explicitStartTs);
      }
      if (explicitEndTs !== undefined) {
        whereClauses.push("timestamp_ms <= ?");
        bindings.push(explicitEndTs);
      }
      if (explicitStartTs !== undefined || explicitEndTs !== undefined) {
        const sDesc =
          explicitStartTs !== undefined
            ? new Date(explicitStartTs).toISOString()
            : "*";
        const eDesc =
          explicitEndTs !== undefined
            ? new Date(explicitEndTs).toISOString()
            : "*";
        rangeParts.push(`time [${sDesc} .. ${eDesc}]`);
      }
    }

    if (options.entryRange) {
      const lo = Math.min(options.entryRange[0], options.entryRange[1]);
      const hi = Math.max(options.entryRange[0], options.entryRange[1]);
      whereClauses.push("id >= ? AND id <= ?");
      bindings.push(lo, hi);
      rangeParts.push(`entries #${lo}..#${hi}`);
    }

    if (options.seqRange) {
      const lo = Math.min(options.seqRange[0], options.seqRange[1]);
      const hi = Math.max(options.seqRange[0], options.seqRange[1]);
      whereClauses.push(
        "frame_seq IS NOT NULL AND frame_seq >= ? AND frame_seq <= ?",
      );
      bindings.push(lo, hi);
      rangeParts.push(`seq #${lo}..#${hi}`);
    }

    const whereSql = `WHERE ${whereClauses.join(" AND ")}`;
    const hasExplicitIdWindow =
      options.entryRange !== undefined || options.seqRange !== undefined;
    const scanLimit = Math.max(
      1,
      Math.floor(
        options.scanLimit ??
          (hasExplicitIdWindow
            ? Math.max(2048, DEFAULT_RECALL_SCAN_LIMIT)
            : DEFAULT_RECALL_SCAN_LIMIT),
      ),
    );
    const newestFirstRows = this.#sql
      .prepare(
        `SELECT id, session_id, aad_nonce, timestamp_ms, kind, frame_seq, payload_sealed, blob_bytes, redacted
         FROM entries
         ${whereSql}
         ORDER BY timestamp_ms DESC, id DESC
         LIMIT ?`,
      )
      .all(...bindings, scanLimit) as unknown as RawEntryRow[];
    const candidateRows = [...newestFirstRows].reverse();

    let matchedRows: DecryptedRow[];
    const trimmedKeyword = options.keyword?.trim() ?? "";

    if (trimmedKeyword.length > 0) {
      rangeParts.push(`keyword "${trimmedKeyword}"`);
      const tokens = trimmedKeyword
        .toLowerCase()
        .split(/\s+/)
        .filter((token) => token.length > 0);

      const decryptedPayloads = new Array<TimelineEntryPayload | undefined>(
        candidateRows.length,
      );
      const getPayloadAt = (idx: number): TimelineEntryPayload => {
        const cached = decryptedPayloads[idx];
        if (cached !== undefined) return cached;
        const p = this.#decryptEntryPayload(candidateRows[idx]!);
        decryptedPayloads[idx] = p;
        return p;
      };

      const scanMatchingIndices = (
        includeFrames: boolean,
        matchAllTokens: boolean,
      ): number[] => {
        const hits: number[] = [];
        for (let i = 0; i < candidateRows.length; i += 1) {
          const row = candidateRows[i]!;
          if (!includeFrames && row.kind === "frame") continue;
          if (includeFrames && row.kind !== "frame") continue;
          const text = extractSearchableText(getPayloadAt(i));
          const ok = matchAllTokens
            ? tokens.every((token) => text.includes(token))
            : tokens.some((token) => text.includes(token));
          if (ok) hits.push(i);
        }
        return hits;
      };

      // Phase 1: Match lightweight non-frame text entries first (skips decrypting hundreds of frame rows!).
      let directHitIndices = scanMatchingIndices(false, true);
      if (directHitIndices.length === 0) {
        // Fallback: check frame labels if no text entry matched (e.g. searching by label/seq).
        directHitIndices = scanMatchingIndices(true, true);
      }
      if (directHitIndices.length === 0 && tokens.length > 1) {
        directHitIndices = [
          ...scanMatchingIndices(false, false),
          ...scanMatchingIndices(true, false),
        ].sort((a, b) => a - b);
      }

      const selectedIndices = new Set<number>(directHitIndices);
      const NEIGHBOR_STEP_WINDOW = 5;
      const NEIGHBOR_TIME_WINDOW_MS = 60_000;

      for (const hitIdx of directHitIndices) {
        const hitRow = candidateRows[hitIdx];
        if (!hitRow) {
          continue;
        }
        const hitTs = hitRow.timestamp_ms;

        // Nearest preceding screenshot within the window (checked via unencrypted `row.kind` & `row.timestamp_ms`!)
        for (
          let back = hitIdx - 1;
          back >= Math.max(0, hitIdx - NEIGHBOR_STEP_WINDOW);
          back--
        ) {
          const prevRow = candidateRows[back];
          if (!prevRow) {
            break;
          }
          if (hitTs - prevRow.timestamp_ms > NEIGHBOR_TIME_WINDOW_MS) {
            break;
          }
          if (prevRow.kind === "frame") {
            selectedIndices.add(back);
            break;
          }
        }

        // Nearest following screenshot within the window
        for (
          let fwd = hitIdx + 1;
          fwd <=
          Math.min(candidateRows.length - 1, hitIdx + NEIGHBOR_STEP_WINDOW);
          fwd++
        ) {
          const nextRow = candidateRows[fwd];
          if (!nextRow) {
            break;
          }
          if (nextRow.timestamp_ms - hitTs > NEIGHBOR_TIME_WINDOW_MS) {
            break;
          }
          if (nextRow.kind === "frame") {
            selectedIndices.add(fwd);
            break;
          }
        }
      }

      const orderedIndices = [...selectedIndices].sort((a, b) => a - b);
      matchedRows = orderedIndices.map((idx) => {
        const row = candidateRows[idx]!;
        const payload = getPayloadAt(idx);
        return {
          row,
          payload,
          entry: this.#toRecalledEntry(row, payload),
        };
      });
    } else {
      matchedRows = candidateRows.map((row) => {
        const payload = this.#decryptEntryPayload(row);
        return {
          row,
          payload,
          entry: this.#toRecalledEntry(row, payload),
        };
      });
    }

    const totalMatchedEntries = matchedRows.length;

    const frameRowsWithBlob = matchedRows.filter(
      (item) =>
        item.row.kind === "frame" &&
        item.row.redacted === 0 &&
        item.row.blob_bytes > 0 &&
        item.payload.kind === "frame",
    );
    const totalMatchedFrames = frameRowsWithBlob.length;

    const sampledFrameRows = evenlySampleItems(frameRowsWithBlob, maxImages);
    const frames: RecalledFrame[] = [];
    const blobStmt = this.#sql.prepare(
      "SELECT sealed FROM frame_blobs WHERE entry_id = ? AND timestamp_ms > ?",
    );

    for (const item of sampledFrameRows) {
      if (item.payload.kind !== "frame") {
        continue;
      }
      const blobRow = blobStmt.get(item.row.id, cutoff);
      if (!blobRow || !(blobRow.sealed instanceof Uint8Array)) {
        continue;
      }
      const bytes = this.#openBytes(
        `blob:${item.row.aad_nonce}`,
        blobRow.sealed,
      );
      frames.push({
        entryId: item.row.id,
        seq: item.payload.seq,
        timestampMs: item.row.timestamp_ms,
        label: item.payload.label,
        width: item.payload.width,
        height: item.payload.height,
        mimeType: item.payload.mimeType,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      });
    }

    const cappedRows =
      options.maxEntries !== undefined &&
      options.maxEntries > 0 &&
      matchedRows.length > options.maxEntries
        ? matchedRows.slice(matchedRows.length - Math.floor(options.maxEntries))
        : matchedRows;
    const entries: RecalledEntry[] = cappedRows.map((item) => item.entry);

    const firstMatchedTs = matchedRows[0]?.row.timestamp_ms;
    const lastMatchedTs = matchedRows[matchedRows.length - 1]?.row.timestamp_ms;
    const startTs = explicitStartTs ?? firstMatchedTs ?? referenceNowMs;
    const endTs = explicitEndTs ?? lastMatchedTs ?? referenceNowMs;
    const rangeDesc =
      rangeParts.length > 0 ? rangeParts.join(", ") : "all timeline entries";

    return {
      startTs,
      endTs,
      rangeDesc,
      totalMatchedEntries,
      totalMatchedFrames,
      entries,
      frames,
      ...(firstMatchedTs !== undefined
        ? { expiresAt: this.expiresAt(firstMatchedTs) }
        : {}),
      formatText(maxChars = 4000): string {
        const header = `Timeline recall (${rangeDesc}): ${totalMatchedEntries} entries, ${totalMatchedFrames} frames (${frames.length} sampled)`;
        const lines = [
          header,
          ...entries.map((entry) => {
            const iso = new Date(entry.timestampMs).toISOString();
            return `#${entry.id} [${iso}] ${entry.kind}: ${entry.summary}`;
          }),
        ];
        const full = lines.join("\n");
        return truncateWithEllipsis(full, maxChars);
      },
    };
  }

  getStats(): TimelineVaultStats {
    this.#assertOpen();
    const cutoff = this.#cutoff();
    const entryRow = this.#sql
      .prepare("SELECT COUNT(*) AS count FROM entries WHERE timestamp_ms > ?")
      .get(cutoff);
    const blobRow = this.#sql
      .prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(byte_count), 0) AS total_bytes FROM frame_blobs WHERE timestamp_ms > ?",
      )
      .get(cutoff);
    return {
      entryCount: Number(entryRow?.count ?? 0),
      blobCount: Number(blobRow?.count ?? 0),
      totalBlobBytes: Number(blobRow?.total_bytes ?? 0),
    };
  }

  /** Rebuild the live index from all retained turns unless explicitly limited. */
  getTimelineHydrationBounds(maxTurns?: number): TimelineHydrationBounds {
    this.#assertOpen();
    const cutoff = this.#cutoff();
    const boundsRow = this.#sql
      .prepare(
        "SELECT MIN(timestamp_ms) AS min_ts, MAX(timestamp_ms) AS max_ts, MIN(id) AS min_id, COALESCE(MAX(id), 0) AS max_id FROM entries WHERE timestamp_ms > ?",
      )
      .get(cutoff) as
      | {
          readonly min_ts?: number | null;
          readonly max_ts?: number | null;
          readonly min_id?: number | null;
          readonly max_id?: number | null;
        }
      | undefined;
    const maxEntryId = Number(boundsRow?.max_id ?? 0);
    if (
      !boundsRow ||
      boundsRow.min_ts === null ||
      boundsRow.min_ts === undefined ||
      maxEntryId <= 0
    ) {
      return {
        maxEntryId: 0,
        userInputCount: 0,
        turnSpans: [],
      };
    }

    // The partial flag lives inside the encrypted payload, including on legacy databases.
    const inputs = this.#sql
      .prepare(
        `SELECT id, session_id, aad_nonce, timestamp_ms, kind, frame_seq, payload_sealed, blob_bytes, redacted
         FROM entries WHERE timestamp_ms > ? AND kind = 'user_input'`,
      )
      .iterate(cutoff) as unknown as Iterable<RawEntryRow>;
    let userInputCount = 0;
    for (const row of inputs) {
      const input = this.#decryptEntryPayload(row);
      if (input.kind === "user_input" && !input.partial) userInputCount++;
    }

    const boundaryRows = this.#sql
      .prepare(
        `SELECT id FROM entries
         WHERE timestamp_ms > ? AND kind IN ('user_input', 'arbiter_decision')
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(
        cutoff,
        maxTurns === undefined ? -1 : Math.max(1, Math.floor(maxTurns)),
      ) as unknown as Array<{
      readonly id: number;
    }>;
    const boundaryIds = boundaryRows.map((r) => Number(r.id)).reverse();
    const turnSpans: Array<{ startEntryId: number; endEntryId: number }> = [];
    if (boundaryIds.length === 0) {
      turnSpans.push({
        startEntryId: Number(boundsRow.min_id),
        endEntryId: maxEntryId,
      });
    } else {
      for (let i = 0; i < boundaryIds.length; i += 1) {
        const startId = boundaryIds[i]!;
        const nextStart = boundaryIds[i + 1];
        const endId =
          nextStart !== undefined
            ? Math.max(startId, nextStart - 1)
            : Math.max(startId, maxEntryId);
        turnSpans.push({ startEntryId: startId, endEntryId: endId });
      }
    }

    return {
      firstTs: Number(boundsRow.min_ts),
      lastTs: Number(boundsRow.max_ts ?? boundsRow.min_ts),
      maxEntryId,
      userInputCount,
      turnSpans,
    };
  }

  clearAll(): void {
    this.#assertOpen();
    this.#insertsSincePrune = 0;
    this.#payloadCache.clear();
    this.#oldestCachedTs = Infinity;
    this.#inTransaction(() => {
      this.#sql.exec("DELETE FROM frame_blobs; DELETE FROM entries;");
    });
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    clearTimeout(this.#pruneTimer);
    this.#payloadCache.clear();
    try {
      if (this.path !== ":memory:") {
        try {
          this.#sql.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {
          // Best-effort checkpoint on close.
        }
      }
      this.#sql.close();
    } finally {
      this.#key.fill(0);
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("EPISODIC_TIMELINE_VAULT_CLOSED");
    }
  }

  normalizeTimestamp(timestampMs?: number): number {
    if (timestampMs !== undefined && Number.isFinite(timestampMs)) {
      return Math.trunc(timestampMs);
    }
    return this.#now();
  }

  #insertEntry(
    kind: TimelineEntryKind,
    timestampMs: number,
    frameSeq: number | null,
    payload: TimelineEntryPayload,
    blobBytes: number,
    redacted: boolean,
  ): number {
    const aadNonce = randomUUID();
    const sealedPayload = this.#sealJson(`entry:${aadNonce}:${kind}`, payload);
    const id = this.#inTransaction(() => {
      const res = this.#sql
        .prepare(
          `INSERT INTO entries(session_id, aad_nonce, timestamp_ms, kind, frame_seq, payload_sealed, blob_bytes, redacted)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.sessionId,
          aadNonce,
          timestampMs,
          kind,
          frameSeq,
          sealedPayload,
          blobBytes,
          redacted ? 1 : 0,
        );
      return Number(res.lastInsertRowid);
    });
    this.#rememberCachedPayload(id, timestampMs, payload);
    this.#maybeAutoPrune();
    return id;
  }

  expiresAt(timestampMs: number): number {
    return timestampMs + this.#retentionMs;
  }

  #cutoff(now = this.#now()): number {
    const cutoff = now - this.#retentionMs;
    if (this.#oldestCachedTs <= cutoff) {
      this.#payloadCache.clear();
      this.#oldestCachedTs = Infinity;
    }
    return cutoff;
  }

  #maybeAutoPrune(): void {
    this.#insertsSincePrune += 1;
    if (this.#insertsSincePrune >= AUTO_PRUNE_INSERT_INTERVAL) {
      this.#autoPrune();
    } else if (!this.#pruneTimer) {
      this.#schedulePrune(IDLE_PRUNE_INTERVAL_MS);
    }
  }

  #schedulePrune(delayMs: number): void {
    clearTimeout(this.#pruneTimer);
    this.#pruneTimer = setTimeout(() => this.#autoPrune(), delayMs);
    this.#pruneTimer.unref?.();
  }

  #autoPrune(): void {
    if (this.#closed) return;
    this.#insertsSincePrune = 0;
    let delay = IDLE_PRUNE_INTERVAL_MS;
    try {
      const cutoff = this.#cutoff();
      if (
        !this.#sql
          .prepare("SELECT 1 FROM entries WHERE timestamp_ms <= ? LIMIT 1")
          .get(cutoff)
      )
        return;
      // A competing writer must not stall the live loop for the normal busy timeout.
      this.#sql.exec("PRAGMA busy_timeout=0");
      try {
        const deleted = this.#sql
          .prepare(
            `DELETE FROM entries WHERE id IN (
            SELECT id FROM entries WHERE timestamp_ms <= ? ORDER BY timestamp_ms, id LIMIT ?
          )`,
          )
          .run(cutoff, PRUNE_BATCH_SIZE);
        if (Number(deleted.changes) === PRUNE_BATCH_SIZE) delay = 1;
      } finally {
        this.#sql.exec("PRAGMA busy_timeout=3000");
      }
    } catch {
      // Cleanup is best effort. Every read independently enforces the cutoff.
    } finally {
      this.#schedulePrune(delay);
    }
  }

  #rememberCachedPayload(
    id: number,
    timestampMs: number,
    payload: TimelineEntryPayload,
  ): void {
    if (this.#payloadCache.size >= 2048) {
      const oldest = this.#payloadCache.keys().next().value;
      if (oldest !== undefined) {
        this.#payloadCache.delete(oldest);
      }
    }
    this.#payloadCache.set(id, payload);
    this.#oldestCachedTs = Math.min(this.#oldestCachedTs, timestampMs);
  }

  #enforceBlobCapInTransaction(): {
    evictedBlobsCount: number;
    evictedBlobBytes: number;
    remainingBlobBytes: number;
  } {
    const sumRow = this.#sql
      .prepare(
        "SELECT COALESCE(SUM(byte_count), 0) AS total_bytes FROM frame_blobs",
      )
      .get();
    let totalBytes = Number(sumRow?.total_bytes ?? 0);
    let evictedBlobsCount = 0;
    let evictedBlobBytes = 0;

    if (totalBytes <= this.#maxTotalBlobBytes) {
      return {
        evictedBlobsCount,
        evictedBlobBytes,
        remainingBlobBytes: totalBytes,
      };
    }

    const oldestRows = this.#sql
      .prepare(
        "SELECT entry_id, byte_count FROM frame_blobs ORDER BY timestamp_ms ASC, entry_id ASC",
      )
      .all() as unknown as Array<{
      readonly entry_id: number;
      readonly byte_count: number;
    }>;

    const deleteBlob = this.#sql.prepare(
      "DELETE FROM frame_blobs WHERE entry_id = ?",
    );
    const clearEntryBytes = this.#sql.prepare(
      "UPDATE entries SET blob_bytes = 0 WHERE id = ?",
    );

    for (const blob of oldestRows) {
      if (totalBytes <= this.#maxTotalBlobBytes) {
        break;
      }
      deleteBlob.run(blob.entry_id);
      clearEntryBytes.run(blob.entry_id);
      totalBytes -= blob.byte_count;
      evictedBlobsCount += 1;
      evictedBlobBytes += blob.byte_count;
    }

    return {
      evictedBlobsCount,
      evictedBlobBytes,
      remainingBlobBytes: Math.max(0, totalBytes),
    };
  }

  #inTransaction<T>(fn: () => T): T {
    this.#sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#sql.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#sql.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction was already closed.
      }
      throw error;
    }
  }

  #sealJson(aad: string, value: unknown): Buffer {
    return this.#sealBytes(aad, Buffer.from(JSON.stringify(value), "utf8"));
  }

  #sealBytes(aad: string, bytes: Uint8Array): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const encrypted = cipher.update(bytes);
    const final = cipher.final();
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, encrypted, final, authTag]);
  }

  #openJson<T>(aad: string, sealed: unknown): T {
    return JSON.parse(this.#openBytes(aad, sealed).toString("utf8")) as T;
  }

  #openBytes(aad: string, sealed: unknown): Buffer {
    if (
      !(sealed instanceof Uint8Array) ||
      sealed.byteLength < GCM_OVERHEAD_BYTES
    ) {
      throw new Error("INVALID_TIMELINE_RECORD");
    }
    const iv = sealed.subarray(0, 12);
    const authTag = sealed.subarray(sealed.byteLength - 16);
    const ciphertext = sealed.subarray(12, sealed.byteLength - 16);
    const decipher = createDecipheriv("aes-256-gcm", this.#key, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  #decryptEntryPayload(row: RawEntryRow): TimelineEntryPayload {
    const cached = this.#payloadCache.get(row.id);
    if (cached !== undefined) {
      return cached;
    }
    const decrypted = this.#openJson<TimelineEntryPayload>(
      `entry:${row.aad_nonce}:${row.kind}`,
      row.payload_sealed,
    );
    this.#rememberCachedPayload(row.id, row.timestamp_ms, decrypted);
    return decrypted;
  }

  #toRecalledEntry(
    row: RawEntryRow,
    payload: TimelineEntryPayload,
  ): RecalledEntry {
    return {
      id: row.id,
      sessionId: row.session_id,
      timestampMs: row.timestamp_ms,
      kind: row.kind,
      summary: formatEntrySummary(payload),
      ...(row.frame_seq !== null ? { seq: row.frame_seq } : {}),
      ...(row.kind === "frame"
        ? { redacted: row.redacted === 1, byteCount: row.blob_bytes }
        : {}),
      details: payload,
    };
  }
}
