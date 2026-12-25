import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import {
  type HostToCompanionMessage,
  type SettingsResponseData,
  type SkydiveSettingsSection,
  LiveSkydiveHost,
  SkydiveControlClient,
  isWindowsNamedPipePath,
  startSettingsSocket,
} from "../packages/core/src/index.js";

function control(
  sections: readonly SkydiveSettingsSection[] | undefined,
  id: string,
) {
  return sections
    ?.flatMap((section) => section.controls)
    .find((item) => item.id === id);
}

it("uses native stop and status behavior even when a saved profile advertises other settings", async () => {
  const engine = new LiveSkydiveHost({
    settings: { stopShortcut: "Alt+Q", showInputStatusHUD: false },
  });
  try {
    expect(engine.getSettingsState()).toMatchObject({
      stopShortcut: "Command+Shift+Period",
      showInputStatusHUD: true,
    });
    const sections = engine.getSettings();
    expect(control(sections, "stopShortcut")).toMatchObject({
      enabled: false,
      value: "Command+Shift+Period",
      hint: expect.stringContaining("Esc twice"),
    });
    expect(control(sections, "showInputStatusHUD")).toMatchObject({
      kind: "info",
      enabled: false,
      value: "Automatic",
    });
    expect(engine.updateSetting("showInputStatusHUD", "false").ok).toBe(false);
    expect(engine.updateSetting("stopShortcut", "Alt+Q").ok).toBe(false);
  } finally {
    await engine.stop("shutdown");
  }
});

it("returns an isolated diagnostic to the control request without saving it or running live commands", async () => {
  const engine = new LiveSkydiveHost({
    settings: { mode: "drive", provider: "fake", sendSystemAudio: true },
  });
  const client = new SkydiveControlClient({
    socketPath: await engine.start(),
    authToken: engine.authToken,
    capabilities: ["settings"],
  });
  const replies = new Map<string, SettingsResponseData>();
  const effects: string[] = [];
  const updated = vi.fn();
  engine.on("settingsUpdated", updated);
  const check = vi.spyOn(engine, "runDryRunCheck");
  client.on("message", (message: HostToCompanionMessage) => {
    if (message.type === "settings.response")
      replies.set(message.data.request_id, message.data);
    if (message.type === "computer.commands" || message.type === "say")
      effects.push(message.type);
  });
  async function set(request_id: string, id: string, value: string) {
    client.sendJson("settings.set", { request_id, id, value });
    await vi.waitFor(() => expect(replies.has(request_id)).toBe(true));
    return replies.get(request_id)!;
  }
  try {
    await client.connect(true);
    expect(engine.getSettingsState().sendSystemAudio).toBe(true);
    const audioOff = await set("audio-off", "sendSystemAudio", "false");
    expect(audioOff.error).toBeUndefined();
    expect(audioOff.send_system_audio).toBe(false);
    expect(engine.getSettingsState().sendSystemAudio).toBe(false);
    expect(control(audioOff.sections, "sendSystemAudio")).toMatchObject({
      enabled: true,
      value: "false",
      hint: expect.stringContaining("excludes Skydive playback"),
    });
    const audioOn = await set("audio-on", "sendSystemAudio", "true");
    expect(audioOn.error).toBeUndefined();
    expect(audioOn.send_system_audio).toBe(true);
    expect(engine.getSettingsState().sendSystemAudio).toBe(true);
    expect(control(audioOn.sections, "sendSystemAudio")).toMatchObject({
      enabled: true,
      value: "true",
    });
    updated.mockClear();
    expect(check).not.toHaveBeenCalled();
    const state = engine.getSettingsState();
    const result = await set("check", "runDryRunCheck", "ready");
    expect(result.error).toBeUndefined();
    expect(control(result.sections, "runDryRunCheck")?.value).toBe("passed");
    expect(engine.getSettingsState()).toBe(state);
    expect(updated).not.toHaveBeenCalled();
    expect(effects).toEqual([]);
    const normal = await set("normal", "compositeVideoCursor", "false");
    expect(control(normal.sections, "runDryRunCheck")?.value).toBe("ready");
    expect(updated).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    check.mockRejectedValueOnce(new Error("internal failure"));
    expect((await set("error", "runDryRunCheck", "ready")).error).toBe(
      "Dry-run check failed.",
    );
  } finally {
    await client.close();
    await engine.stop("shutdown");
  }
});

it("answers settings socket actions by sequence without leaking pending results to the next peer", async () => {
  const engine = new LiveSkydiveHost({ settings: { provider: "fake" } });
  const channel = await startSettingsSocket(engine);
  const { SKYDIVE_SETTINGS_SOCKET: path, SKYDIVE_SETTINGS_TOKEN: key } =
    channel.environment;
  async function connect() {
    const peer = createConnection(path);
    const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
    const read = async () =>
      JSON.parse((await lines.next()).value as string) as {
        sequence: number;
        sections: readonly SkydiveSettingsSection[];
      };
    peer.write(key + "\n");
    expect(await read()).toMatchObject({ refresh: true });
    return { peer, read };
  }
  const check = vi.spyOn(engine, "runDryRunCheck");
  try {
    const { peer, read } = await connect();
    peer.write('{"sequence":31,"id":"runDryRunCheck","value":"ready"}\n');
    const result = await read();
    expect(result).toMatchObject({ sequence: 31, ok: true });
    expect(control(result.sections, "runDryRunCheck")?.value).toBe("passed");
    check.mockResolvedValueOnce({
      ok: false,
      commands: [],
      error: "simulated_failure",
    });
    peer.write('{"sequence":32,"id":"runDryRunCheck","value":"ready"}\n');
    const failure = await read();
    expect(failure).toMatchObject({
      sequence: 32,
      ok: false,
      error: "simulated_failure",
    });
    expect(control(failure.sections, "runDryRunCheck")?.value).toBe("failed");

    let finish!: () => void;
    check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, commands: [] });
        }),
    );
    peer.write(
      '{"sequence":33,"id":"runDryRunCheck","value":"ready"}\n{"sequence":34,"refresh":true}\n',
    );
    expect(await read()).toMatchObject({ sequence: 34 });
    const next = await connect();
    finish();
    next.peer.write('{"sequence":35,"refresh":true}\n');
    expect(await next.read()).toMatchObject({ sequence: 35 });
    expect(check).toHaveBeenCalledTimes(3);
  } finally {
    await channel.close();
    await engine.stop("shutdown");
  }
});

it("serves standalone settings for the original click and defers to a desktop host", async () => {
  const engine = new LiveSkydiveHost();
  const client = new SkydiveControlClient({
    socketPath: await engine.start(),
    authToken: engine.authToken,
    capabilities: ["settings"],
  });
  const replies: string[] = [];
  client.on("message", (message: HostToCompanionMessage) => {
    if (message.type === "settings.response" && message.data.sections?.length)
      replies.push(message.data.request_id);
  });
  try {
    await client.connect(true);
    client.sendJson("ui.action", { action: "open_settings" }, "cli");
    await vi.waitFor(() => expect(replies).toContain("cli"));
    const hosted = vi.fn();
    engine.on("uiAction", hosted);
    client.sendJson("ui.action", { action: "open_settings" }, "host");
    client.sendJson("settings.set", {
      request_id: "apply",
      id: "compositeVideoCursor",
      value: "false",
    });
    await vi.waitFor(() => expect(replies).toContain("apply"));
    expect(replies).not.toContain("host");
    expect(hosted).toHaveBeenCalledWith({ action: "open_settings" });
    expect(engine.getSettingsState().compositeVideoCursor).toBe(false);
  } finally {
    await client.close();
    await engine.stop("shutdown");
  }
});

it("authenticates settings peers, refreshes controls and accepts a new peer after disconnect", async () => {
  const engine = new LiveSkydiveHost({ settings: { provider: "fake" } });
  const ready = vi.fn(),
    openSettings = vi.fn(),
    state = vi.fn();
  const channel = await startSettingsSocket(engine, {
    onReady: ready,
    openSettings,
    onState: state,
    measureLauncher: () => ({ x: 7, y: 12, diameter: 28 }),
  });
  const { SKYDIVE_SETTINGS_SOCKET: path, SKYDIVE_SETTINGS_TOKEN: key } =
    channel.environment;
  try {
    if (process.platform === "win32") {
      expect(isWindowsNamedPipePath(path)).toBe(true);
    } else {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    const bad = createConnection(path);
    bad.on("error", () => {});
    bad.write("invalid\nopen-settings\n");
    await once(bad, "close");
    expect(openSettings).not.toHaveBeenCalled();
    for (let i = 1; i <= 2; i++) {
      const peer = createConnection(path);
      const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
      const read = async () =>
        JSON.parse((await lines.next()).value as string) as Record<
          string,
          unknown
        >;
      peer.write(key.slice(0, 15));
      peer.write(key.slice(15) + "\nagent-ready dev\nopen-settings\n");
      expect(await read()).toMatchObject({
        sections: expect.any(Array),
        hasSettingsWindow: true,
        standaloneSettings: false,
        hostUI: i === 2,
      });
      expect(channel.open()).toBe(false);
      peer.write(
        '{"sequence":-1,"visible":false,"returning":true,"canReopen":true,"settingsReady":true}\n{"sequence":-3,"measureLauncher":true}\n',
      );
      expect(await read()).toEqual({
        sequence: -3,
        anchor: { x: 7, y: 12, diameter: 28 },
      });
      expect(state).toHaveBeenCalledTimes(i);
      expect(ready).toHaveBeenCalledWith("dev");
      expect(openSettings).toHaveBeenCalledTimes(i);
      expect(channel.connected).toBe(true);
      expect(channel.open()).toBe(true);
      expect(await read()).toEqual({
        sequence: 0,
        open: true,
        sidebar: false,
        anchor: { x: 7, y: 12, diameter: 28 },
      });
      peer.write('{"sequence":42,"id":"mode","value":"guide"}\n');
      let message = await read();
      if (message.sequence !== 42) message = await read();
      expect(message).toMatchObject({ sequence: 42, ok: true });
      expect(engine.getSettingsState().mode).toBe("guide");
      expect(channel.stop()).toBe(true);
      expect(await read()).toEqual({ sequence: 0, stop: true });
      const hold = channel.setHostUI(true);
      const pause = await read();
      expect(pause.hostUI).toBe(true);
      const checkMenu = async (open: boolean, after: unknown) => {
        peer.write('{"sequence":1,"refresh":true,"hostUIOnly":true}\n');
        const snapshot = await read();
        expect(snapshot).toMatchObject({
          refresh: true,
          hostUI: open,
          hasSettingsWindow: true,
          standaloneSettings: false,
        });
        expect(snapshot.sequence).toBeGreaterThan(Number(after));
        expect(snapshot).not.toHaveProperty("sections");
      };
      await checkMenu(true, pause.sequence);
      peer.write(JSON.stringify(pause) + "\n");
      expect(await hold).toBe(true);
      const resume = channel.setHostUI(false);
      const later = await read();
      await checkMenu(false, later.sequence);
      peer.write(JSON.stringify(pause) + "\n");
      const superseded = channel.setHostUI(true);
      expect(await resume).toBe(false);
      expect(later.hostUI).toBe(false);
      await read();
      peer.destroy();
      expect(await superseded).toBe(false);
      await vi.waitFor(() => expect(channel.connected).toBe(false));
    }
  } finally {
    await channel.close();
    await engine.stop("shutdown");
  }
  expect(existsSync(path)).toBe(false);
});

it("runs diagnostics without releasing or replacing the in-flight visual model", async () => {
  const release = vi.fn();
  let allow!: () => void;
  const gate = new Promise<void>((resolve) => {
    allow = resolve;
  });
  const engine = new LiveSkydiveHost({
    settings: { provider: "codex-cli" },
    modelAdapter: {
      provider: "codex-cli",
      id: "diagnostic",
      model: "diagnostic",
      supportsVision: true,
      release,
      async *planStream() {
        await gate;
        yield 'done "original response"\n';
      },
    },
  });
  try {
    const turn = engine.runTurn("Please finish the request", {
      requiresVision: false,
      maxTurns: 1,
    });
    await vi.waitFor(() => expect(engine.isRunning).toBe(true));
    const diagnostic = await engine.runDryRunCheck();
    expect(diagnostic.ok).toBe(true);
    expect(release).not.toHaveBeenCalled();
    allow();
    expect((await turn).doneSummary).toBe("original response");
  } finally {
    allow();
    await engine.stop("shutdown");
  }
});

it("advertises standaloneSettings only when explicitly enabled on settings socket", async () => {
  const engine = new LiveSkydiveHost();
  const channel = await startSettingsSocket(engine, {
    standaloneSettings: true,
    reloadStandaloneConfig: vi.fn(),
  });
  try {
    const peer = createConnection(channel.environment.SKYDIVE_SETTINGS_SOCKET);
    const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
    peer.write(`${channel.environment.SKYDIVE_SETTINGS_TOKEN}\n`);
    const snapshot = JSON.parse((await lines.next()).value as string) as Record<
      string,
      unknown
    >;
    expect(snapshot).toMatchObject({
      refresh: true,
      hasSettingsWindow: false,
      standaloneSettings: true,
    });
    peer.destroy();
  } finally {
    await channel.close();
    await engine.stop("shutdown");
  }
});
