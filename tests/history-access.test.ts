import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  HISTORY_RETENTION_MS,
  SessionMemory,
} from "../packages/core/src/storage/session-memory.js";
import { runMemoryCommand } from "../packages/core/src/storage/commands.js";

const created = Date.UTC(2026, 0, 1);
const expiry = created + HISTORY_RETENTION_MS;
const day29 = expiry - 24 * 60 * 60 * 1000;

function fixture(persistent = false) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(created);
  const storagePath = persistent
    ? mkdtempSync(join(tmpdir(), "skydive-history-access-"))
    : undefined;
  const open = () => new SessionMemory({ storagePath });
  let store = open();
  onTestFinished(() => {
    clock.mockRestore();
    store.close();
    if (storagePath) rmSync(storagePath, { recursive: true, force: true });
  });
  return {
    store,
    at: (time: number) => clock.mockReturnValue(time),
    reopen() {
      store.close();
      store = open();
      return store;
    },
  };
}

describe("task access and automatic history retention", () => {
  it("restores 100 deduplicated typed prompts without extending retention or including voice", () => {
    const { store, at, reopen } = fixture(true);
    for (let i = 0; i <= 100; i++) {
      const turn = store.beginTurn("question-" + i, undefined, true);
      store.noteReply("never recall this reply");
      store.endTurn(turn, "completed");
    }
    const duplicate = store.beginTurn("question-100", undefined, true);
    store.endTurn(duplicate, "completed");
    store.recordConversation("spoken request", "voice reply");
    at(day29);
    const restored = reopen();
    expect(restored.launcherHistory()).toEqual(
      Array.from({ length: 100 }, (_, i) => "question-" + (i + 1)),
    );
    at(expiry);
    expect(restored.launcherHistory()).toEqual([]);
  });

  it("clears recalled editor entries while keeping the current draft outside storage", () => {
    const { store } = fixture();
    for (const text of ["short", "A".repeat(90_000), "last"]) {
      const turn = store.beginTurn(text, undefined, true);
      store.endTurn(turn, "completed");
    }
    expect(store.launcherHistory()).toEqual(["short", "last"]);
    store.clearHistory();
    expect(store.launcherHistory()).toEqual([]);
  });
  it("persists explicit task, note and media visits separately from task order and media age", () => {
    const { store, at, reopen } = fixture(true);
    for (const name of [
      "page",
      "task",
      "turns",
      "read",
      "get",
      "media",
      "chunks",
      "unvisited",
    ])
      store.recordConversation(name, "done");
    store.files.write("task/4/notes.md", "read me");
    store.files.write("task/5/notes.md", "get me");
    const image = store.addAttachment(6, "image/jpeg", Buffer.from("sample"));
    const audio = store.addAttachment(7, "audio/wav", Buffer.from("sound"));
    at(day29);
    expect(store.historyPage({ taskId: 1 }).items).toHaveLength(1);
    expect(store.getTask(2).title).toBe("task");
    expect(store.history(1, 3)[0]?.userText).toBe("turns");
    expect(store.files.read("task/4/notes.md")).toBe("read me");
    expect(store.files.get("task/5/notes.md")?.text).toBe("get me");
    expect(store.readAttachment(image.id)).toEqual(Buffer.from("sample"));
    expect(
      Buffer.concat([...store.attachmentChunks(audio.id, 2)]).toString(),
    ).toBe("sound");
    expect(store.listTasks().map((t) => t.id)).toEqual([
      8, 7, 6, 5, 4, 3, 2, 1,
    ]);
    at(expiry);
    const restored = reopen();
    const tasks = restored.listTasks();
    expect(tasks.map((task) => task.id)).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(
      tasks.every((t) => t.lastAccessed === day29 && t.changed === created),
    ).toBe(true);
    expect(restored.history().every((turn) => !turn.attachments.length)).toBe(
      true,
    );
    expect(restored.readAttachment(image.id)).toBeUndefined();
    at(day29 + HISTORY_RETENTION_MS - 1);
    expect(restored.listTasks()).toHaveLength(7);
    at(day29 + HISTORY_RETENTION_MS);
    expect(restored.listTasks()).toEqual([]);
  });

  it("does not renew tasks on automatic reads, model tools, general listings or failed reads", () => {
    const { store, at } = fixture();
    store.recordConversation("old task", "answer");
    store.files.write("task/1/notes.md", "first line");
    at(day29);
    const current = store.beginTurn("current");
    expect(store.bootstrap().tasks).toHaveLength(2);
    expect(store.context(1)).toContain("first line");
    expect(store.historyPage().items).toHaveLength(2);
    expect(store.history()).toHaveLength(2);
    expect(store.files.list("task/1")).toHaveLength(1);
    expect(store.files.search("task/1", "first")).toHaveLength(1);
    expect(runMemoryCommand(store, "task", ["get", 1])).toContain("old task");
    expect(runMemoryCommand(store, "task", ["history", 1])).toContain("answer");
    expect(
      runMemoryCommand(store, "files", ["read", "task/1/notes.md"]),
    ).toContain("first line");
    expect(() => store.files.read("task/1/notes.md", { offset: -1 })).toThrow(
      "INVALID_RANGE",
    );
    expect(store.files.get("task/1/missing")).toBeUndefined();
    expect(() => store.historyPage({ taskId: 1, limit: 0 })).toThrow(
      "INVALID_HISTORY_LIMIT",
    );
    store.renameTask(1, "automatic change");
    store.files.append("task/1/notes.md", "second line");
    at(expiry);
    expect(store.listTasks().map((t) => t.id)).toEqual([current.taskId]);
    expect(store.files.get("task/1/notes.md")).toBeUndefined();
  });

  it("expires before listing, even one millisecond after a menu was built", () => {
    const { store, at } = fixture();
    store.recordConversation("old", "done");
    store.recordConversation("stale menu", "done");
    const empty = store.requestTask("still queued");
    at(expiry - 1);
    const stale = store.listTasks({ state: "done" })[0]!;
    expect(stale.title).toBe("stale menu");
    at(expiry);
    expect(store.listTasks()).toEqual([empty]);
    expect(store.historyPage({ taskId: stale.id })).toMatchObject({
      unavailable: true,
      items: [],
    });
    expect(() => store.activateTask(stale.id)).toThrow("TASK_NOT_FOUND");
    expect(store.historyPage({ taskId: empty.id }).unavailable).toBeUndefined();
    expect(store.listTasks().map((t) => t.id)).toEqual([empty.id]);
  });

  it("never resurrects an expired item when an open menu is clicked without rebuilding", () => {
    const { store, at } = fixture();
    store.recordConversation("old", "done");
    store.files.write("task/1/note", "expired");
    const item = store.listTasks()[0]!;
    at(expiry);
    expect(store.historyPage({ taskId: item.id }).unavailable).toBe(true);
    expect(store.files.get("task/1/note")).toBeUndefined();
    expect(store.listTasks()).toEqual([]);
  });

  it("keeps expiry committed if continuing an old task fails", () => {
    const { store, at } = fixture();
    store.recordConversation("old", "done");
    const item = store.listTasks()[0]!;
    at(expiry);
    expect(() => store.beginTurn("continue", item.id)).toThrow(
      "TASK_NOT_FOUND",
    );
    expect(store.listTasks()).toEqual([]);
    expect(store.historyPage({ taskId: item.id }).unavailable).toBe(true);
  });

  it("retains transitive references but scanning a note does not count as opening it", () => {
    const { store, at } = fixture();
    store.recordConversation("referenced", "done");
    store.recordConversation("child", "done");
    store.recordConversation("unrelated", "done");
    store.files.write("root/memory.md", "task/1/notes.md");
    store.files.write("task/1/notes.md", "task/2/notes.md");
    store.files.write("task/2/notes.md", "task/1/notes.md");
    at(expiry);
    expect(store.listTasks().map((t) => t.id)).toEqual([2, 1]);
    store.files.write("root/memory.md", "unlinked");
    expect(store.pruneExpiredHistory()).toBe(2);
    expect(store.listTasks()).toEqual([]);
  });

  it("does not let a recent visit defeat manual cleanup or erase paused work", () => {
    const { store, at } = fixture();
    store.recordConversation("done", "answer");
    const paused = store.beginTurn("paused");
    store.endTurn(paused, "paused_by_user");
    at(day29);
    store.historyPage({ taskId: 1 });
    store.historyPage({ taskId: paused.taskId });
    store.clearHistory();
    expect(store.history().map((turn) => turn.userText)).toEqual(["paused"]);
    expect(store.listTasks()).toHaveLength(2);
    store.clearMemory();
    expect(store.listTasks()).toMatchObject([
      { id: paused.taskId, stopReason: "paused" },
    ]);
    at(expiry);
    expect(store.listTasks()).toHaveLength(1);
    at(day29 + HISTORY_RETENTION_MS);
    expect(store.listTasks()).toEqual([]);
  });
});
