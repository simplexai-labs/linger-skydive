import { describe, expect, it } from "vitest";
import { main } from "./cli.js";
import { SkydiveEngine } from "@open-skydive/core";
import {
  parseServeOptions,
  runDoctor,
  serveSettings,
  reviewPending,
} from "./commands.js";

describe("@open-skydive/cli", () => {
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
      parseServeOptions(["--launch", "/tmp/My App/OpenSkydiveOverlay.app"], {})
        .launchApp,
    ).toBe("/tmp/My App/OpenSkydiveOverlay.app");
    expect(() => parseServeOptions(["--launch", "--vision"], {})).toThrow(
      ".app",
    );
    await expect(
      main(["serve", "--launch", "/missing-skydive-root/test.app"], {}),
    ).rejects.toThrow("Missing macOS companion executable");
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
  const engine = new SkydiveEngine({ dbPath: ":memory:" });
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
