import type { SessionMemory } from "./session-memory.js";
import type { FileEdit } from "./virtual-files.js";

function number(
  text: string | undefined,
  fallback?: number,
): number | undefined {
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)))
    throw new Error("INVALID_NUMBER");
  return Number(text);
}

function run(
  memory: SessionMemory,
  verb: "task" | "files",
  args: readonly (string | number)[],
): unknown {
  const [action, path, text, limit, chars] = args.map(String);
  const current = memory.currentTaskId;
  if (!current) throw new Error("NO_ACTIVE_TASK");
  const ref = (raw?: string) => {
    if (!raw || raw === "current") return current;
    if (raw.startsWith("@")) return memory.resolveAlias(number(raw.slice(1))!);
    return number(raw)!;
  };
  if (verb === "task") {
    switch (action) {
      case "list":
        return memory.listTasks({ limit: 20 });
      case "request":
        return memory.requestTask(path ?? "", number(text));
      case "title":
        return memory.renameTask(ref(path), text ?? "");
      case "queue":
        return memory.queueTask(ref(path));
      case "stop":
        return memory.stopTask(
          ref(path),
          text === "success" ? "success" : "paused",
        );
      case "finish":
        return memory.stopTask(ref(path), "success");
      case "dismiss":
        return memory.dismissTask(ref(path));
      case "activate":
        return memory.activateTask(ref(path), "background");
      case "get":
        return memory.getTask(ref(path), "background");
      case "history":
        return memory.historyPage({
          source: "background",
          limit: Math.min(number(text, 6)!, 24),
          taskId: path === "all" ? undefined : ref(path),
          before: number(limit),
        });
    }
    throw new Error("UNKNOWN_TASK_COMMAND");
  }
  const files = memory.files;
  if (!path) throw new Error("MISSING_PATH");
  const resolve = (raw: string): string => {
    if (typeof raw !== "string") throw new Error("INVALID_VIRTUAL_PATH");
    return raw.replace(/^current(?=\/|$)/, "task/" + current);
  };
  const target = resolve(path);
  switch (action) {
    case "list":
      return files.list(target, text === "recursive");
    case "read":
      return files.read(target, {
        offset: number(text),
        limit: number(limit),
        source: "background",
      });
    case "write":
    case "append": {
      if (text === undefined) throw new Error("MISSING_TEXT");
      const file = files[action](target, text);
      return { path: file.path, revision: file.revision };
    }
    case "search":
      return files.search(target, text ?? "", {
        limit: number(limit),
        characters: number(chars),
      });
    case "patch": {
      const edits: FileEdit[] = JSON.parse(path);
      if (!Array.isArray(edits)) throw new Error("INVALID_PATCH");
      files.patch(
        edits.map((edit) => {
          const path = resolve(edit.path);
          if (edit.op === "update" && edit.moveTo !== undefined)
            return { ...edit, path, moveTo: resolve(edit.moveTo) };
          return { ...edit, path };
        }),
      );
      return "applied";
    }
  }
  throw new Error("UNKNOWN_FILE_COMMAND");
}

/** Execute only in the isolated account store, never in a native shell or filesystem. */
export function runMemoryCommand(
  memory: SessionMemory,
  verb: "task" | "files",
  args: readonly (string | number)[],
): string {
  const text = JSON.stringify(run(memory, verb, args));
  return text.length <= 6000
    ? text
    : text.slice(0, 6000) + " [truncated; use a narrower query]";
}
