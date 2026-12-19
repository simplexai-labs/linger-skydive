import type { AccountDatabase } from "./account-database.js";

export interface NoteFile {
  readonly path: string;
  readonly revision: number;
  readonly text: string;
}
export interface PatchChunk {
  readonly anchor?: string;
  /** Unified diff lines prefixed with a space, + or -. */
  readonly lines: readonly string[];
  readonly endOfFile?: boolean;
}
export type FileEdit =
  | { readonly op: "add"; readonly path: string; readonly text: string }
  | { readonly op: "delete"; readonly path: string }
  | {
      readonly op: "update";
      readonly path: string;
      readonly moveTo?: string;
      readonly chunks: readonly PatchChunk[];
    };

function validate(path: string, directory = false): number | null {
  if (typeof path !== "string" || path.length > 512 || /[\p{Cc}\\]/u.test(path))
    throw new Error("INVALID_VIRTUAL_PATH");
  const parts = path.split("/");
  const scope = parts.shift();
  const task = scope === "task" ? Number(parts.shift()) : null;
  if (
    (scope !== "root" && scope !== "task") ||
    (task !== null &&
      (!Number.isSafeInteger(task) ||
        task < 1 ||
        !path.startsWith("task/" + task + (parts.length ? "/" : "")))) ||
    (!directory && !parts.length) ||
    parts.some((p) => !p || p === "." || p === "..")
  )
    throw new Error("INVALID_VIRTUAL_PATH");
  return task;
}

function natural(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("INVALID_RANGE");
  return n;
}

function applyChunks(source: string, chunks: readonly PatchChunk[]): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source ? source.split(/\r?\n/) : [];
  const newline = lines.at(-1) === "";
  if (newline) lines.pop();
  let cursor = 0;
  for (const chunk of chunks) {
    if (
      !Array.isArray(chunk.lines) ||
      !chunk.lines.length ||
      chunk.lines.some(
        (line) =>
          typeof line !== "string" ||
          !/^[-+ ]/.test(line) ||
          /[\r\n]/.test(line),
      )
    )
      throw new Error("INVALID_PATCH");
    if (chunk.anchor !== undefined) {
      const from = lines.indexOf(chunk.anchor, cursor);
      if (from < 0) throw new Error("PATCH_ANCHOR_MISSING");
      cursor = from + 1;
    }
    const before = chunk.lines
      .filter((l) => !l.startsWith("+"))
      .map((l) => l.slice(1));
    const after = chunk.lines
      .filter((l) => !l.startsWith("-"))
      .map((l) => l.slice(1));
    let at = -1;
    for (let i = cursor; i <= lines.length - before.length; i++) {
      if (chunk.endOfFile && i + before.length !== lines.length) continue;
      if (before.every((value, j) => lines[i + j] === value)) {
        at = i;
        break;
      }
    }
    if (at < 0) throw new Error("PATCH_CONTEXT_MISMATCH");
    lines.splice(at, before.length, ...after);
    cursor = at + after.length;
  }
  return lines.join(eol) + (newline && lines.length ? eol : "");
}

/** An isolated virtual namespace. Paths never reach the OS filesystem. */
export class VirtualFiles {
  constructor(
    private readonly db: AccountDatabase,
    private readonly onTaskRead?: (id: number) => boolean,
  ) {}
  /** Follow the local task/<id>/... namespace. Sealed note text stays out of SQL indexes. */
  retainReferencedTasks(candidates: Set<number>): void {
    if (!candidates.size) return;
    const files = this.db.sql
      .prepare("SELECT id,owner_task_id FROM files")
      .all();
    const byOwner = new Map<number, string[]>();
    const pending: string[] = [];
    for (const row of files) {
      const owner = Number(row.owner_task_id);
      if (!candidates.has(owner)) pending.push(String(row.id));
      else {
        if (!byOwner.has(owner)) byOwner.set(owner, []);
        byOwner.get(owner)!.push(String(row.id));
      }
    }
    // Start from retained tasks and shared files. Remove from candidates before
    // traversing outgoing references so a dependency cycle never loops.
    while (pending.length && candidates.size) {
      const text = this.get(pending.pop()!, "background")?.text ?? "";
      for (const match of text.matchAll(/\btask\/([1-9]\d{0,15})(?=\/|\b)/g)) {
        const id = Number(match[1]);
        if (!candidates.delete(id)) continue;
        for (const file of byOwner.get(id) ?? []) pending.push(file);
      }
    }
  }
  list(dir = "root", recursive = false): string[] {
    validate(dir, true);
    const prefix = dir + "/";
    return this.db.sql
      .prepare(
        "SELECT id FROM files WHERE substr(id,1,length(?))=? ORDER BY id",
      )
      .all(prefix, prefix)
      .map((row) => String(row.id))
      .filter((id) => recursive || !id.slice(prefix.length).includes("/"));
  }
  get(
    path: string,
    source: "user" | "background" = "user",
  ): NoteFile | undefined {
    const owner = validate(path);
    const row = this.db.sql
      .prepare("SELECT ciphertext,revision FROM files WHERE id=?")
      .get(path);
    if (!row) return;
    const text = this.db.open<string>("file:" + path, row.ciphertext);
    if (
      owner !== null &&
      source === "user" &&
      this.onTaskRead?.(owner) === false
    )
      return;
    return { path, revision: Number(row.revision), text };
  }
  read(
    path: string,
    lines: {
      offset?: number;
      limit?: number;
      source?: "user" | "background";
    } = {},
  ): string {
    const start = natural(lines.offset ?? 0);
    const end =
      lines.limit === undefined ? undefined : start + natural(lines.limit);
    const file = this.get(path, lines.source);
    if (!file) throw new Error("VIRTUAL_FILE_NOT_FOUND");
    if (lines.offset === undefined && lines.limit === undefined)
      return file.text;
    return file.text.split(/\r?\n/).slice(start, end).join("\n");
  }
  write(path: string, text: string): NoteFile {
    const owner = validate(path);
    if (typeof text !== "string" || Buffer.byteLength(text) > 8 * 1024 * 1024)
      throw new Error("INVALID_FILE_CONTENT");
    return this.db.write(() => {
      const previous = this.db.sql
        .prepare("SELECT revision FROM files WHERE id=?")
        .get(path);
      const file = {
        path,
        revision: Number(previous?.revision ?? 0) + 1,
        text,
      };
      this.db.sql
        .prepare("INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)")
        .run(
          path,
          owner,
          file.revision,
          this.db.seal("file:" + path, text),
          Buffer.byteLength(JSON.stringify(file)),
          Date.now(),
        );
      return file;
    });
  }
  append(path: string, text: string): NoteFile {
    if (typeof text !== "string") throw new Error("INVALID_FILE_CONTENT");
    return this.db.write(() =>
      this.write(path, (this.get(path, "background")?.text ?? "") + text),
    );
  }
  search(
    dir: string,
    text: string,
    options: { limit?: number; characters?: number } = {},
  ) {
    const limit = natural(options.limit ?? 20);
    const chars = natural(options.characters ?? 240);
    if (!text || typeof text !== "string") throw new Error("EMPTY_QUERY");
    const matches: { path: string; line: number; text: string }[] = [];
    for (const path of this.list(dir, true)) {
      let line = 0;
      for (const content of this.read(path, { source: "background" }).split(
        /\r?\n/,
      )) {
        line++;
        if (matches.length === limit) return matches;
        const index = content.indexOf(text);
        if (index === -1) continue;
        const start = Math.max(
          0,
          index - Math.floor(Math.max(0, chars - text.length) / 2),
        );
        matches.push({ path, line, text: content.slice(start, start + chars) });
      }
    }
    return matches;
  }
  patch(edits: readonly FileEdit[]): void {
    if (!Array.isArray(edits) || !edits.length)
      throw new Error("INVALID_PATCH");
    this.db.write(() => {
      for (const edit of edits) {
        const old = this.get(edit.path, "background");
        if (edit.op === "add") {
          if (old) throw new Error("VIRTUAL_FILE_EXISTS");
          this.write(edit.path, edit.text);
          continue;
        }
        if (!old) throw new Error("VIRTUAL_FILE_NOT_FOUND");
        if (edit.op === "update") {
          const dest = edit.moveTo ?? edit.path;
          if (dest !== edit.path && this.get(dest, "background"))
            throw new Error("VIRTUAL_FILE_EXISTS");
          this.write(dest, applyChunks(old.text, edit.chunks));
          if (dest === edit.path) continue;
        } else if (edit.op !== "delete") throw new Error("INVALID_PATCH");
        this.db.sql.prepare("DELETE FROM files WHERE id=?").run(edit.path);
      }
    });
  }
}
