import { execFileSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

export interface AccountStorageOptions {
  /** Per-account, persistent application data directory. Never the socket directory. */
  readonly storagePath?: string;
  /** Full database filename. Takes precedence over storagePath. */
  readonly dbPath?: string;
  /** Optional session identifier for session-scoped WAL partitioning. */
  readonly sessionId?: string;
  /** Enable concurrent multi-session WAL writes (default `true` unless `singleWriter: true`). */
  readonly multiSession?: boolean;
  /** Enforce legacy single-writer PID lock (`ACCOUNT_WRITER_BUSY`) when `true`. */
  readonly singleWriter?: boolean;
  /** SQLite `busy_timeout` in milliseconds (default `10_000`). */
  readonly busyTimeoutMs?: number;
}

// Local v4 store. Do not open the official app's database. All free-form text
// and user payloads are sealed, including notes, replies and typed requests.
const SCHEMA = `
CREATE TABLE state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
  writer_epoch TEXT NOT NULL, next_task_id INTEGER NOT NULL, key_check BLOB NOT NULL
);
CREATE TABLE history_session (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT, writer_pid INTEGER, writer_process TEXT
);
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY CHECK(id>0), record BLOB NOT NULL, wire_bytes INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','queued','done')), changed INTEGER NOT NULL
);
CREATE INDEX task_wire_sizes ON tasks(wire_bytes);
CREATE INDEX task_list ON tasks(state, changed DESC, id DESC);
CREATE TABLE context_windows (
  cursor INTEGER PRIMARY KEY, run_id TEXT NOT NULL, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  recorded_at INTEGER NOT NULL, outcome TEXT NOT NULL
);
CREATE INDEX task_windows ON context_windows(task_id, cursor DESC);
CREATE TABLE history_entries (
  cursor INTEGER PRIMARY KEY, window_id INTEGER NOT NULL REFERENCES context_windows(cursor) ON DELETE CASCADE,
  role TEXT NOT NULL, text BLOB NOT NULL, recorded_at INTEGER NOT NULL,
  reply_cursor INTEGER REFERENCES history_entries(cursor) ON DELETE CASCADE
);
CREATE INDEX history_order ON history_entries(window_id, cursor);
CREATE TABLE pending (
  sequence INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, payload BLOB NOT NULL,
  window_id INTEGER NOT NULL REFERENCES context_windows(cursor) ON DELETE CASCADE
);
CREATE INDEX pending_windows ON pending(window_id);
CREATE TABLE files (
  id TEXT PRIMARY KEY, owner_task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1), ciphertext BLOB NOT NULL,
  wire_bytes INTEGER NOT NULL, touched INTEGER NOT NULL
);
CREATE INDEX file_wire_sizes ON files(wire_bytes);
CREATE INDEX note_files_metadata ON files(owner_task_id,id);
CREATE VIEW note_files AS SELECT owner_task_id AS task_id,id AS path,ciphertext AS contents,touched FROM files;
CREATE TABLE settings_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL);
PRAGMA application_id=1397441604;
PRAGMA user_version=4;`;

export const ATTACHMENT_BYTES = 8 * 1024 * 1024;

// Windows own their optional media. Deleting history cascades to its bytes.
// The authenticated ciphertext includes the nonce and tag (12 + 16 bytes).
const HISTORY = `
CREATE INDEX IF NOT EXISTS history_expiry ON context_windows(recorded_at);
CREATE TABLE IF NOT EXISTS launcher_history (
  entry_id INTEGER PRIMARY KEY REFERENCES history_entries(cursor) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS history_blobs (
  id TEXT PRIMARY KEY, window_id INTEGER NOT NULL REFERENCES context_windows(cursor) ON DELETE CASCADE,
  media_type TEXT NOT NULL CHECK(media_type IN ('image/jpeg', 'audio/wav')),
  byte_count INTEGER NOT NULL CHECK(byte_count BETWEEN 1 AND ${ATTACHMENT_BYTES}),
  sealed BLOB NOT NULL CHECK(length(sealed) = byte_count + 28)
);
CREATE INDEX IF NOT EXISTS history_media ON history_blobs(window_id);`;

const MULTI_SESSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_writers (
  writer_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  writer_epoch TEXT NOT NULL,
  writer_pid INTEGER,
  writer_process TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_writers_by_session ON session_writers(session_id);
CREATE TABLE IF NOT EXISTS session_kv (
  session_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, key)
);`;

const BUSY_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const activeInProcessWriters = new Map<string, Set<string>>();

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(BUSY_SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback spin if Atomics.wait is disallowed on a platform/thread.
    }
  }
}

function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  const errcode = (error as { readonly errcode?: unknown }).errcode;
  const msg = error.message;
  return (
    code === "SQLITE_BUSY" ||
    errcode === 5 ||
    /SQLITE_BUSY|database is locked|database table is locked/i.test(msg)
  );
}

function sanitizeSessionFileStem(sessionId: string): string {
  const trimmed = sessionId.trim();
  const safe = trimmed.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64);
  const digest = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  return safe && safe === trimmed && safe !== "." && safe !== ".."
    ? safe
    : `${safe || "session"}-${digest}`;
}

function privateFile(file: string) {
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
  )
    throw new Error("UNSAFE_ACCOUNT_FILE");
  return stat;
}

function prepareFiles(file: string): Buffer {
  if (file === ":memory:") return randomBytes(32);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const keyPath = file + ".key";
  if (!existsSync(file)) {
    try {
      closeSync(openSync(file, "ax", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const database = privateFile(file);
  if (!existsSync(keyPath)) {
    if (database.size !== 0) throw new Error("MISSING_ACCOUNT_KEY");
    try {
      writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  for (let i = 0; i < 20; i += 1) {
    const keyStat = privateFile(keyPath);
    if (keyStat.size === 32) break;
    if (keyStat.size !== 0) throw new Error("INVALID_ACCOUNT_KEY");
    sleepSyncMs(2);
  }
  if (privateFile(keyPath).size !== 32) throw new Error("INVALID_ACCOUNT_KEY");
  const key = readFileSync(keyPath);
  if (key.length !== 32) throw new Error("INVALID_ACCOUNT_KEY");
  return key;
}

// A PID can be reused after a crash. Ask only for the start time, never
// the command line. If it is unavailable, keep a live PID's claim intact.
function processStart(pid: number): string | null {
  if (process.platform === "win32") return null;
  try {
    const started = execFileSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "lstart="],
      {
        env: { LC_ALL: "C", TZ: "UTC" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 500,
      },
    ).trim();
    return started ? "ps:lstart:" + started : null;
  } catch {
    return null;
  }
}
let currentProcessStart: string | null | undefined;

function anotherWriterIsLive(pid: unknown, started: unknown): boolean {
  // A replacement in this process still fences out the earlier instance
  // with writer_epoch. A clean close clears writer_pid.
  if (pid === null || pid === process.pid) return false;
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    pid > 0x7fffffff
  )
    throw new Error("INVALID_ACCOUNT_WRITER");
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
  if (typeof started !== "string" || !started.startsWith("ps:lstart:"))
    return true;
  const actual = processStart(pid);
  return !actual || actual === started;
}

export class AccountDatabase {
  readonly path: string;
  readonly sessionId: string;
  readonly multiSession: boolean;
  readonly journalMode: string;
  readonly sql: DatabaseSync;
  readonly runId = randomUUID();
  readonly previousRunInterrupted: boolean;
  readonly #key: Buffer;
  readonly #epoch = randomUUID();
  readonly #busyTimeoutMs: number;
  readonly #readers = new Set<StatementSync>();
  #writing = false;
  /** One gate for SessionMemory and its VirtualFiles, including direct callers. */
  writesSuspended = false;
  #closed = false;

  constructor(options: AccountStorageOptions = {}) {
    this.sessionId = options.sessionId?.trim() || this.runId;
    this.multiSession =
      options.singleWriter === true ? false : (options.multiSession ?? true);
    this.#busyTimeoutMs = Math.max(
      100,
      Math.min(60_000, Math.floor(options.busyTimeoutMs ?? 10_000)),
    );

    if (options.dbPath) {
      this.path = options.dbPath;
    } else if (options.storagePath && options.storagePath !== ":memory:") {
      this.path = options.sessionId?.trim()
        ? path.join(
            options.storagePath,
            "sessions",
            `${sanitizeSessionFileStem(options.sessionId.trim())}.sqlite3`,
          )
        : path.join(options.storagePath, "skydive.sqlite3");
    } else {
      this.path = ":memory:";
    }
    if (!this.path) throw new Error("MISSING_DATABASE_PATH");
    // Lazy loading keeps usage without storage compatible with older Node hosts.
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) throw new Error("SQLite storage needs Node >= 22.13");
    this.#key = prepareFiles(this.path);
    this.sql = new sqlite.DatabaseSync(this.path);
    try {
      this.#runWithBusyRetry(() => {
        this.sql.exec(
          `PRAGMA busy_timeout=${String(this.#busyTimeoutMs)}; PRAGMA foreign_keys=ON;`,
        );
        if (this.path !== ":memory:") {
          this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
        }
      });
      const modeRow = this.sql.prepare("PRAGMA journal_mode").get() as
        | { readonly journal_mode?: unknown }
        | undefined;
      this.journalMode =
        typeof modeRow?.journal_mode === "string"
          ? modeRow.journal_mode.toLowerCase()
          : "memory";

      let interrupted = false;
      this.#runWithBusyRetry(() => {
        this.sql.exec("BEGIN IMMEDIATE");
        try {
          const version = this.sql
            .prepare("PRAGMA user_version")
            .get()?.user_version;
          if (version === 0) {
            if (
              this.sql.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() ||
              this.sql.prepare("PRAGMA application_id").get()?.application_id !==
                0
            )
              throw new Error("UNSUPPORTED_ACCOUNT_DATABASE");
            this.sql.exec(SCHEMA);
            this.sql
              .prepare("INSERT INTO state VALUES(1,0,?,1,?)")
              .run(this.#epoch, this.seal("key", "account-v4"));
            this.sql.exec("INSERT INTO history_session(singleton) VALUES(1)");
          } else {
            if (
              version !== 4 ||
              this.sql.prepare("PRAGMA application_id").get()?.application_id !==
                1397441604
            )
              throw new Error("UNSUPPORTED_ACCOUNT_DATABASE");
            const check = this.sql.prepare("SELECT key_check FROM state").get();
            if (this.open<string>("key", check?.key_check) !== "account-v4")
              throw new Error("INVALID_ACCOUNT_KEY");
          }
          // Check and claim in the same BEGIN IMMEDIATE transaction, before
          // recovery can classify another process's active work as interrupted.
          const owner = this.sql
            .prepare("SELECT * FROM history_session WHERE singleton=1")
            .get();
          if (!owner) throw new Error("INVALID_ACCOUNT_WRITER");
          const otherPidLive = anotherWriterIsLive(
            owner.writer_pid,
            owner.writer_process,
          );
          if (!this.multiSession && otherPidLive)
            throw new Error(
              "ACCOUNT_WRITER_BUSY: Close the other Skydive session and try again.",
            );
          if (!("writer_process" in owner))
            this.sql.exec(
              "ALTER TABLE history_session ADD COLUMN writer_process TEXT",
            );
          if (this.path !== ":memory:" && currentProcessStart === undefined)
            currentProcessStart = processStart(process.pid);
          if (version !== 0 && !this.multiSession)
            this.sql
              .prepare("UPDATE state SET writer_epoch=? WHERE singleton=1")
              .run(this.#epoch);
          this.sql.exec(HISTORY);
          this.sql.exec(MULTI_SESSION_SCHEMA);

          const inProcessOwners =
            this.path !== ":memory:"
              ? activeInProcessWriters.get(this.path)
              : undefined;
          const sameProcessLive =
            typeof owner.id === "string" &&
            owner.writer_pid === process.pid &&
            Boolean(inProcessOwners?.has(owner.id));
          interrupted =
            owner.writer_pid != null && !otherPidLive && !sameProcessLive;

          if (!this.multiSession || owner.writer_pid == null || interrupted) {
            this.sql
              .prepare(
                "UPDATE history_session SET id=?,writer_pid=?,writer_process=? WHERE singleton=1",
              )
              .run(this.runId, process.pid, currentProcessStart ?? null);
          }

          if (this.multiSession) {
            // Prune stale dead-PID rows left behind by crashed processes before registering this writer.
            const staleWriterIds: string[] = [];
            for (const row of this.sql
              .prepare("SELECT writer_id, writer_pid, writer_process FROM session_writers")
              .all()) {
              const wid = String(row.writer_id);
              const wpid = row.writer_pid;
              const wproc = row.writer_process;
              const sameProcAlive =
                wpid === process.pid && Boolean(inProcessOwners?.has(wid));
              if (!sameProcAlive && !anotherWriterIsLive(wpid, wproc)) {
                staleWriterIds.push(wid);
              }
            }
            for (const wid of staleWriterIds) {
              this.sql
                .prepare("DELETE FROM session_writers WHERE writer_id=?")
                .run(wid);
            }
            this.sql
              .prepare(
                `INSERT OR REPLACE INTO session_writers(writer_id,session_id,writer_epoch,writer_pid,writer_process,revision,updated_at)
                 VALUES(?,?,?,?,?,0,?)`,
              )
              .run(
                this.runId,
                this.sessionId,
                this.#epoch,
                process.pid,
                currentProcessStart ?? null,
                Date.now(),
              );
          }
          this.sql.exec("COMMIT");
        } catch (innerErr) {
          try {
            this.sql.exec("ROLLBACK");
          } catch {
            // Ignore rollback error if transaction wasn't open.
          }
          throw innerErr;
        }
      });

      this.previousRunInterrupted = interrupted;
      if (this.path !== ":memory:") {
        let set = activeInProcessWriters.get(this.path);
        if (!set) {
          set = new Set();
          activeInProcessWriters.set(this.path, set);
        }
        set.add(this.runId);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #runWithBusyRetry<T>(fn: () => T): T {
    const deadline = Date.now() + this.#busyTimeoutMs;
    let attempt = 0;
    while (true) {
      try {
        return fn();
      } catch (error) {
        if (!isSqliteBusyError(error) || Date.now() >= deadline) {
          throw error;
        }
        attempt += 1;
        const backoff = Math.min(25, 1 + attempt * 2);
        sleepSyncMs(backoff);
      }
    }
  }

  // Node 22.13 can finalize a temporary StatementSync during iteration.
  // Keep it alive until the caller finishes or breaks out of the scan.
  *rows(query: string, ...bindings: SQLInputValue[]) {
    const statement = this.sql.prepare(query);
    this.#readers.add(statement);
    try {
      yield* statement.iterate(...bindings);
    } finally {
      this.#readers.delete(statement);
    }
  }

  seal(label: string, value: unknown): Buffer {
    return this.sealBytes(label, Buffer.from(JSON.stringify(value)));
  }

  sealBytes(label: string, bytes: Uint8Array): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(label));
    const data = cipher.update(bytes);
    return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]);
  }

  open<T>(label: string, sealed: unknown): T {
    return JSON.parse(this.openBytes(label, sealed).toString("utf8")) as T;
  }

  openBytes(label: string, sealed: unknown): Buffer {
    if (!(sealed instanceof Uint8Array) || sealed.length < 28)
      throw new Error("INVALID_ACCOUNT_RECORD");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.#key,
      sealed.subarray(0, 12),
    );
    cipher.setAAD(Buffer.from(label));
    cipher.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([
      cipher.update(sealed.subarray(12, -16)),
      cipher.final(),
    ]);
  }

  write<T>(fn: () => T): T {
    if (this.writesSuspended) throw new Error("MEMORY_PRIVACY_HOLD");
    if (this.#writing) return fn();
    this.#runWithBusyRetry(() => {
      this.sql.exec("BEGIN IMMEDIATE");
    });
    this.#writing = true;
    try {
      if (this.multiSession) {
        const claim = this.sql
          .prepare(
            "UPDATE session_writers SET revision=revision+1, updated_at=? WHERE writer_id=? AND writer_epoch=?",
          )
          .run(Date.now(), this.runId, this.#epoch);
        if (claim.changes !== 1) throw new Error("WRITER_EPOCH_STALE");
        this.sql
          .prepare("UPDATE state SET revision=revision+1 WHERE singleton=1")
          .run();
      } else {
        const claim = this.sql
          .prepare("UPDATE state SET revision=revision+1 WHERE writer_epoch=?")
          .run(this.#epoch);
        if (claim.changes !== 1) throw new Error("WRITER_EPOCH_STALE");
      }
      const result = fn();
      this.#runWithBusyRetry(() => {
        this.sql.exec("COMMIT");
      });
      return result;
    } catch (error) {
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already unwound.
      }
      throw error;
    } finally {
      this.#writing = false;
    }
  }

  readSetting<T>(key: string): T | undefined {
    const row = this.sql
      .prepare("SELECT value FROM settings_kv WHERE key=?")
      .get(key);
    return row ? this.open<T>("setting:" + key, row.value) : undefined;
  }

  saveSetting(key: string, value: unknown): void {
    this.write(() => {
      this.sql
        .prepare("INSERT OR REPLACE INTO settings_kv VALUES(?,?)")
        .run(key, this.seal("setting:" + key, value));
    });
  }

  readSessionSetting<T>(
    key: string,
    sessionId = this.sessionId,
  ): T | undefined {
    const row = this.sql
      .prepare("SELECT value FROM session_kv WHERE session_id=? AND key=?")
      .get(sessionId, key);
    return row
      ? this.open<T>(`session:${sessionId}:setting:${key}`, row.value)
      : undefined;
  }

  saveSessionSetting(
    key: string,
    value: unknown,
    sessionId = this.sessionId,
  ): void {
    this.write(() => {
      this.sql
        .prepare(
          "INSERT OR REPLACE INTO session_kv(session_id,key,value,updated_at) VALUES(?,?,?,?)",
        )
        .run(
          sessionId,
          key,
          this.seal(`session:${sessionId}:setting:${key}`, value),
          Date.now(),
        );
    });
  }

  listActiveWriters(): ReadonlyArray<{
    readonly writerId: string;
    readonly sessionId: string;
    readonly pid: number | null;
    readonly revision: number;
    readonly updatedAt: number;
  }> {
    const inProcessOwners =
      this.path !== ":memory:"
        ? activeInProcessWriters.get(this.path)
        : undefined;
    const out: Array<{
      readonly writerId: string;
      readonly sessionId: string;
      readonly pid: number | null;
      readonly revision: number;
      readonly updatedAt: number;
    }> = [];
    for (const row of this.rows(
      "SELECT writer_id, session_id, writer_pid, writer_process, revision, updated_at FROM session_writers ORDER BY updated_at DESC",
    )) {
      const wid = String(row.writer_id);
      const wpid = typeof row.writer_pid === "number" ? row.writer_pid : null;
      const isSelfOrInProc =
        wid === this.runId ||
        (wpid === process.pid && Boolean(inProcessOwners?.has(wid)));
      if (!isSelfOrInProc && !anotherWriterIsLive(row.writer_pid, row.writer_process)) {
        continue;
      }
      out.push({
        writerId: wid,
        sessionId: String(row.session_id),
        pid: wpid,
        revision: Number(row.revision ?? 0),
        updatedAt: Number(row.updated_at ?? 0),
      });
    }
    return out;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.path !== ":memory:") {
      const set = activeInProcessWriters.get(this.path);
      if (set) {
        set.delete(this.runId);
        if (set.size === 0) activeInProcessWriters.delete(this.path);
      }
    }
    try {
      // A stale owner must never clear the replacement writer's recovery marker.
      if (this.previousRunInterrupted !== undefined) {
        this.#runWithBusyRetry(() => {
          this.sql
            .prepare(
              "UPDATE history_session SET writer_pid=NULL,writer_process=NULL WHERE id=?",
            )
            .run(this.runId);
          if (this.multiSession) {
            this.sql
              .prepare("DELETE FROM session_writers WHERE writer_id=?")
              .run(this.runId);
          }
        });
      }
    } catch {
      // Best-effort cleanup on close.
    } finally {
      this.sql.close();
      this.#key.fill(0);
    }
  }
}
