import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const APP_NOTES_MAX_APPS = 10;
export const APP_NOTES_MAX_LINES_PER_APP = 5;
export const APP_NOTES_MAX_CHARS_PER_LINE = 200;

const NOTE_INJECTION_RE =
  /`{3,}|~{3,}|<\|[^|<>]*\|>|<\/?\s*(?:system|user|assistant|developer|instructions?|tool)\b[^>]*>|\[\/?INST\]|<<\s*\/?\s*SYS\s*>>|^[#>\s]+|[-=_*]{3,}/gi;

/**
 * Normalizes a note line to plain single-line text, stripping prompt-injection
 * delimiters, chat-template tags, code fences, and control characters.
 */
export function plainNote(raw: string): string {
  let out = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const cleaned = out
      .replace(NOTE_INJECTION_RE, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned === out) break;
    out = cleaned;
  }
  return out.slice(0, APP_NOTES_MAX_CHARS_PER_LINE).trim();
}

export function normalizeAppKey(appName: string): string {
  const cleaned = plainNote(appName).toLowerCase();
  if (cleaned.endsWith(".app") && cleaned.length > 4) {
    return cleaned.slice(0, -4).trim();
  }
  return cleaned;
}

export interface AppNotesEntry {
  readonly displayName: string;
  readonly notes: readonly string[];
}

export interface AppNotesStoreOptions {
  readonly filePath?: string;
  readonly readEntries?: () => readonly AppNotesEntry[];
  readonly saveEntries?: (entries: readonly AppNotesEntry[]) => void;
}

export class AppNotesStore {
  readonly #filePath?: string;
  readonly #saveEntries?: AppNotesStoreOptions["saveEntries"];
  readonly #entries = new Map<
    string,
    { displayName: string; notes: string[] }
  >();

  constructor(options: AppNotesStoreOptions = {}) {
    this.#filePath = options.filePath;
    for (const entry of options.readEntries?.() ?? []) {
      for (const note of entry.notes) this.addNote(entry.displayName, note);
    }
    this.#saveEntries = options.saveEntries;
    if (this.#filePath) {
      this.#loadFromDisk();
    }
  }

  addNote(appName: string, note: string): boolean {
    const key = normalizeAppKey(appName);
    const clean = plainNote(note);
    if (!key || !clean) return false;

    const existing = this.#entries.get(key);
    if (existing) {
      if (!existing.notes.includes(clean)) {
        existing.notes.push(clean);
        if (existing.notes.length > APP_NOTES_MAX_LINES_PER_APP) {
          existing.notes.shift();
        }
      }
      // Refresh LRU insertion order.
      this.#entries.delete(key);
      this.#entries.set(key, existing);
    } else {
      if (this.#entries.size >= APP_NOTES_MAX_APPS) {
        const oldestKey = this.#entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.#entries.delete(oldestKey);
        }
      }
      this.#entries.set(key, {
        displayName: plainNote(appName) || key,
        notes: [clean],
      });
    }

    this.#persistToDisk();
    return true;
  }

  getNotesForApp(appName: string | undefined): readonly string[] {
    if (!appName) return [];
    const key = normalizeAppKey(appName);
    if (!key) return [];
    return [...(this.#entries.get(key)?.notes ?? [])];
  }

  clearAll(): void {
    this.#entries.clear();
    this.#persistToDisk();
  }

  clearApp(appName: string): void {
    const key = normalizeAppKey(appName);
    if (key && this.#entries.delete(key)) {
      this.#persistToDisk();
    }
  }

  listAll(): readonly AppNotesEntry[] {
    return [...this.#entries.values()].map((entry) => ({
      displayName: entry.displayName,
      notes: [...entry.notes],
    }));
  }

  #loadFromDisk(): void {
    if (!this.#filePath) return;
    try {
      const raw = readFileSync(this.#filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return;
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const obj = v as Record<string, unknown>;
        const displayName =
          typeof obj.displayName === "string" ? plainNote(obj.displayName) : k;
        const notesArr = Array.isArray(obj.notes) ? obj.notes : [];
        const cleanNotes: string[] = [];
        for (const item of notesArr) {
          if (typeof item === "string") {
            const c = plainNote(item);
            if (
              c.length > 0 &&
              cleanNotes.length < APP_NOTES_MAX_LINES_PER_APP
            ) {
              cleanNotes.push(c);
            }
          }
        }
        const normKey = normalizeAppKey(k);
        if (
          normKey &&
          cleanNotes.length > 0 &&
          this.#entries.size < APP_NOTES_MAX_APPS
        ) {
          this.#entries.set(normKey, {
            displayName: displayName || normKey,
            notes: cleanNotes,
          });
        }
      }
    } catch {
      // Missing or malformed file starts clean.
    }
  }

  #persistToDisk(): void {
    this.#saveEntries?.(this.listAll());
    if (!this.#filePath) return;
    try {
      const dir = path.dirname(this.#filePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const payload: Record<string, { displayName: string; notes: string[] }> =
        {};
      for (const [k, v] of this.#entries.entries()) {
        payload[k] = v;
      }
      const tmpPath = `${this.#filePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.#filePath);
    } catch {
      // Best-effort persistence.
    }
  }
}
