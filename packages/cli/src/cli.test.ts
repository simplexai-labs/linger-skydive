import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { main } from "./cli.js";
import { LiveSkydiveHost } from "@linger-skydive/core";
import {
  defaultStorageDirectory,
  parseServeOptions,
  runDemo,
  runDoctor,
  serveSettings,
  serveStorage,
  reviewPending,
} from "./commands.js";

describe("@linger-skydive/cli", () => {
  it("runs runDemo end-to-end against LiveSkydiveHost over UDS", async () => {
    const report = await runDemo();
    expect(report.ok).toBe(true);
    expect(report.checks.every((c) => c.ok)).toBe(true);
  });

  it("parses serve options from argv and env cleanly", () => {
    const opts = parseServeOptions(
      ["--provider", "openai", "--model", "gpt-4.1", "--mode", "guide"],
      { OPENAI_API_KEY: "sk-test" },
    );
    expect(opts.provider).toBe("openai");
    expect(opts.model).toBe("gpt-4.1");
    expect(opts.mode).toBe("guide");
    expect(opts.apiKey).toBe("sk-test");
  });

  it("runs doctor and help cleanly", async () => {
    const doctor = runDoctor({});
    expect(doctor.ok).toBe(true);
    expect(await main(["--help"], {})).toBe(0);
  });

  it("only launches a companion from an explicit bundle path", async () => {
    expect(parseServeOptions([], {}).launchApp).toBeUndefined();
    expect(
      parseServeOptions(["--launch", "/tmp/My App/LingerSkydiveOverlay.app"], {})
        .launchApp,
    ).toBe("/tmp/My App/LingerSkydiveOverlay.app");
    expect(() => parseServeOptions(["--launch", "--vision"], {})).toThrow(
      ".app",
    );
    await expect(
      main(["serve", "--launch", "/missing-skydive-root/test.app"], {}),
    ).rejects.toThrow("Missing macOS companion executable");
  });
});

describe("serve account storage", () => {
  it("keeps default profiles under the current user's application data", () => {
    expect(defaultStorageDirectory({}, "darwin", "/user")).toBe(
      "/user/Library/Application Support/LingerSkydive/skydive-account",
    );
    expect(
      defaultStorageDirectory({ APPDATA: "D:\\Data" }, "win32", "C:\\home"),
    ).toBe("D:\\Data\\LingerSkydive\\skydive-account");
    expect(
      defaultStorageDirectory({ XDG_DATA_HOME: "relative" }, "linux", "/user"),
    ).toBe("/user/.local/share/LingerSkydive/skydive-account");
    expect(
      defaultStorageDirectory({ XDG_DATA_HOME: "/data" }, "linux", "/user"),
    ).toBe("/data/LingerSkydive/skydive-account");
  });

  it.skipIf(process.platform === "win32")(
    "refuses shared or linked storage without changing it",
    () => {
      const root = mkdtempSync(join(tmpdir(), "skydive-cli-permissions-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const profile = mkdtempSync(join(root, "profile-"));
      const link = join(root, "link");
      symlinkSync(profile, link);
      expect(() => serveStorage({ SKYDIVE_STORAGE_PATH: link + "/" })).toThrow(
        "Unsafe",
      );
      chmodSync(profile, 0o755);
      expect(() => serveStorage({ SKYDIVE_STORAGE_PATH: profile })).toThrow(
        "Unsafe",
      );
      expect(lstatSync(profile).mode & 0o777).toBe(0o755);
      expect(readdirSync(profile)).toEqual([]);
    },
  );

  it("restores the default account and isolates explicit and memory-only profiles", async () => {
    const home = mkdtempSync(join(tmpdir(), "skydive-cli-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const open = (env: NodeJS.ProcessEnv = {}) =>
      new LiveSkydiveHost(serveStorage(env, home));
    for (const override of ["", ":memory:"]) {
      const engine = open({ SKYDIVE_STORAGE_PATH: override });
      try {
        expect(engine.memory!.path).toBe(":memory:");
        const turn = engine.memory!.beginTurn("temporary");
        engine.memory!.endTurn(turn, "completed");
      } finally {
        await engine.stop();
      }
    }
    expect(readdirSync(home)).toEqual([]);
    const first = open();
    try {
      if (process.platform !== "win32") {
        expect(lstatSync(dirname(first.memory!.path)).mode & 0o777).toBe(0o700);
        expect(lstatSync(first.memory!.path).mode & 0o777).toBe(0o600);
      }
      const turn = first.memory!.beginTurn("restore me");
      first.memory!.beforeDispatch("receipt-a", "click");
      first.memory!.endTurn(turn, "incomplete");
    } finally {
      await first.stop();
    }
    const external = join(home, "explicit");
    const isolated = open({ SKYDIVE_STORAGE_PATH: external });
    try {
      expect(isolated.memory!.path).toBe(join(external, "skydive.sqlite3"));
      expect(isolated.history()).toEqual([]);
      expect(isolated.memory!.pendingActions()).toEqual([]);
    } finally {
      await isolated.stop();
    }
    const restored = open();
    try {
      expect(restored.history()).toMatchObject([{ userText: "restore me" }]);
      expect(restored.memory!.pendingActions()).toHaveLength(1);
    } finally {
      await restored.stop();
    }
  });
});

it("does not override stored settings with unselected CLI flags", () => {
  const env = {};
  const settings = (args: string[]) =>
    serveSettings(args, env, parseServeOptions(args, env)).settings;
  expect(settings([])).toEqual({});
  expect(settings(["--launcher-shortcut", "Control+Option+Space"])).toEqual({
    launcherShortcut: "Control+Option+Space",
  });
  expect(() => settings(["--launcher-shortcut", "--vision"])).toThrow(
    "requires a key combination",
  );
  expect(settings(["--mode", "guide"])).toEqual({ mode: "guide" });
  expect(settings(["--provider", "fake"])).toEqual({
    provider: "fake",
    baseUrl: "",
    modelName: "fake-v1",
    supportsVision: true,
  });
});

it("leaves unverified receipts untouched and refuses to resolve during a live turn", async () => {
  const engine = new LiveSkydiveHost({ dbPath: ":memory:" });
  try {
    const memory = engine.memory!;
    const turn = memory.beginTurn("Test click");
    memory.beforeDispatch("test", "click");
    await expect(reviewPending(engine, async () => "no")).rejects.toThrow(
      "TASK_RUNNING",
    );
    memory.endTurn(turn, "stopped");
    await reviewPending(engine, async () => "skip");
    expect(memory.pendingActions()).toHaveLength(1);
    await reviewPending(engine, async () => "yes");
    expect(memory.hasPendingActions()).toBe(false);
  } finally {
    await engine.stop();
  }
});
