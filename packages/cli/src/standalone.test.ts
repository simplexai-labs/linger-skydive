import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildProvisionVoiceConfig } from "@linger-skydive/core";
import {
  bindStdioCompanionLifecycle,
  openLauncherUi,
} from "./companion-launcher.js";
import {
  buildProvisionFromLingerHome,
  discoverLingerHomeInventory,
} from "./linger-home.js";
import {
  autoDiscoverWinCompanionExe,
  buildStandaloneProvision,
  createDefaultStandaloneConfig,
  formatStartupSummary,
  loadStandaloneConfig,
  resolveStandalonePythonBin,
  resolveStandaloneSourceMode,
  saveStandaloneConfig,
} from "./standalone.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("standalone CLI auto-detection (.simplexai vs standalone local voice)", () => {
  it("auto-detects .simplexai BYOK, SenseVoice, and Silero VAD and formats startup summary", () => {
    const home = makeTempDir("skydive-linger-home-");
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    mkdirSync(path.join(stateDir, "speech", "models"), { recursive: true });
    mkdirSync(path.join(stateDir, "tts"), { recursive: true });

    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        protocol: "openai-chat",
        base_url: "http://192.168.10.118:3425",
        path: "/v1",
        api_key: "linger-byok-key",
        model_id: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        coordinate_space: "norm1000",
      }),
      "utf8",
    );
    writeFileSync(
      path.join(stateDir, "speech", "api-key"),
      "speech-local-key\n",
      "utf8",
    );
    writeFileSync(
      path.join(stateDir, "speech", "models", "sensevoice-small.json"),
      JSON.stringify({ id: "sensevoice-small" }),
      "utf8",
    );
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        models: [],
        sidecars: {
          speech: {
            base_url: "http://127.0.0.1:18101",
            model_id: "sensevoice-small",
            state: "running",
          },
        },
      }),
      "utf8",
    );

    const inv = discoverLingerHomeInventory(home);
    expect(resolveStandaloneSourceMode({ inventory: inv })).toBe("linger-home");
    expect(
      resolveStandaloneSourceMode({
        explicitMode: "standalone",
        inventory: inv,
      }),
    ).toBe("standalone");
    expect(inv.byok?.model).toBe("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl");
    expect(inv.byok?.baseUrl).toBe("http://192.168.10.118:3425/v1");
    expect(inv.byok?.coordinateSpace).toBe("norm1000");
    expect(inv.stt?.baseUrl).toBe("http://127.0.0.1:18101/v1");
    expect(inv.stt?.apiKey).toBe("speech-local-key");
    expect(inv.speechInstalled).toBe(true);

    const payload = buildProvisionFromLingerHome({
      inventory: inv,
      storageDir: path.join(home, "skydive"),
    });
    expect(payload.preferences.idleCaptureHibernateMs).toBe(15_000);
    expect(payload.preferences.proactiveWatch).toBe(false);
    const voiceCfg = buildProvisionVoiceConfig(payload);
    expect(voiceCfg.voiceMode).toBe("local-live");
    expect(voiceCfg.sttAdapter?.isLocalOnly).toBe(true);

    const summary = formatStartupSummary({
      sourceMode: "linger-home",
      inventory: inv,
      provision: payload,
      voiceBackend: "local-live",
    });
    expect(summary).toContain("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl");
    expect(summary).toContain("http://127.0.0.1:18101/v1");
    expect(summary).not.toContain("linger-byok-key");
  });

  it("falls back to standalone mode when .simplexai has no models, and supports optional cloud voice", () => {
    const emptyHome = makeTempDir("skydive-empty-home-");
    const emptyInv = discoverLingerHomeInventory(emptyHome);
    expect(resolveStandaloneSourceMode({ inventory: emptyInv })).toBe(
      "standalone",
    );

    const dir = makeTempDir("skydive-standalone-cfg-");
    const cfgPath = path.join(dir, "config.json");
    const cfg = createDefaultStandaloneConfig({
      vision: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen4-vision",
        apiKey: "my-byok-secret",
        coordinateSpace: "pixels",
      },
      voice: {
        backend: "xai-live",
        xaiApiKey: "xai-secret-key",
        xaiVoice: "Ara",
        openaiApiKey: "sk-gpt-live",
        openaiModel: "gpt-realtime",
        openaiVoice: "alloy",
        geminiApiKey: "AIza-gemini",
        geminiModel: "gemini-2.5-flash-native-audio-preview-09-2025",
        geminiVoice: "Puck",
      },
    });
    saveStandaloneConfig(cfg, cfgPath);
    const loaded = loadStandaloneConfig(cfgPath);
    expect(loaded.vision.apiKey).toBe("my-byok-secret");
    expect(loaded.vision.coordinateSpace).toBe("pixels");

    const xaiPayload = buildStandaloneProvision({
      sourceMode: "standalone",
      config: loaded,
      env: {},
      storageDir: path.join(dir, "storage"),
    });
    expect(xaiPayload.visionModel?.coordinateSpace).toBe("pixels");
    const xaiVoice = buildProvisionVoiceConfig(xaiPayload);
    expect(xaiVoice.voiceMode).toBe("xai-live");
    expect(xaiVoice.xaiConfig?.apiKey).toBe("xai-secret-key");
    expect(xaiVoice.realtimeConfig?.provider).toBe("xai");

    const gptPayload = buildStandaloneProvision({
      sourceMode: "standalone",
      config: { ...loaded, voice: { ...loaded.voice, backend: "gpt-live" } },
      env: {},
      storageDir: path.join(dir, "storage"),
    });
    const gptVoice = buildProvisionVoiceConfig(gptPayload);
    expect(gptVoice.voiceMode).toBe("xai-live");
    expect(gptVoice.realtimeConfig?.provider).toBe("openai");
    expect(gptVoice.realtimeConfig?.apiKey).toBe("sk-gpt-live");
  });

  it("discovers Windows skydive-helper.exe and Windows embedded python.exe cleanly", () => {
    const dir = makeTempDir("skydive-win-standalone-");
    const fakeHelper = path.join(dir, "skydive-helper.exe");
    writeFileSync(fakeHelper, "MZ", "utf8");
    expect(
      autoDiscoverWinCompanionExe({}, "darwin", [fakeHelper]),
    ).toBeUndefined();
    expect(
      autoDiscoverWinCompanionExe({ SKYDIVE_WIN_HELPER: fakeHelper }, "win32"),
    ).toBe(fakeHelper);
    expect(autoDiscoverWinCompanionExe({}, "win32", [fakeHelper])).toBe(
      fakeHelper,
    );

    const pyDir10 = path.join(dir, "tools", "python", "3.10", "python");
    const pyDir12 = path.join(dir, "tools", "python", "3.12", "python");
    mkdirSync(pyDir10, { recursive: true });
    mkdirSync(pyDir12, { recursive: true });
    const winPy10 = path.join(pyDir10, "python.exe");
    const winPy12 = path.join(pyDir12, "python.exe");
    writeFileSync(winPy10, "MZ", "utf8");
    writeFileSync(winPy12, "MZ", "utf8");
    // Picks newest Python version deterministically
    expect(resolveStandalonePythonBin(dir, "win32", {})).toBe(winPy12);
    expect(
      resolveStandalonePythonBin(makeTempDir("skydive-nopy-"), "win32", {}),
    ).toBe("python.exe");
  });

  it("handles real StdioCompanionTransport disconnected, error, and clientRejected events cleanly", () => {
    const transport = Object.assign(new EventEmitter(), {
      isClientConnected: false,
      pid: 1234,
    });
    const engine = new EventEmitter();
    let connectedCount = 0;
    let disconnectedCount = 0;
    const errors: string[] = [];

    const detach = bindStdioCompanionLifecycle({
      transport,
      engine,
      onConnected: () => {
        connectedCount += 1;
      },
      onDisconnect: () => {
        disconnectedCount += 1;
      },
      onError: (err) => {
        errors.push(err.message);
      },
    });

    engine.emit("companionAuthenticated");
    expect(connectedCount).toBe(1);

    // Must subscribe to real "disconnected" (not nonexistent "clientDisconnected")
    transport.emit("disconnected");
    expect(disconnectedCount).toBe(1);
    detach();

    // Verify error and clientRejected propagate instead of throwing ERR_UNHANDLED_ERROR
    const transport2 = Object.assign(new EventEmitter(), {
      isClientConnected: true,
      pid: 5678,
    });
    const errors2: string[] = [];
    const detach2 = bindStdioCompanionLifecycle({
      transport: transport2,
      engine: new EventEmitter(),
      onConnected: () => {
        connectedCount += 1;
      },
      onDisconnect: () => {
        disconnectedCount += 1;
      },
      onError: (err) => {
        errors2.push(err.message);
      },
    });
    expect(connectedCount).toBe(2);
    transport2.emit("error", new Error("ENOENT spawn"));
    transport2.emit("clientRejected", { reason: "bad_token" });
    expect(errors2).toEqual([
      "ENOENT spawn",
      "Windows companion rejected: bad_token",
    ]);
    detach2();
    expect(transport2.listenerCount("disconnected")).toBe(0);
    expect(transport2.listenerCount("error")).toBe(0);
    expect(transport2.listenerCount("clientRejected")).toBe(0);

    // Verify openLauncherUi falls back to engine.open() when bridge is undefined (Windows)
    let engineOpened = 0;
    let bridgeOpened = 0;
    openLauncherUi(undefined, {
      open: () => {
        engineOpened += 1;
      },
    });
    openLauncherUi(
      {
        open: () => {
          bridgeOpened += 1;
        },
      },
      {
        open: () => {
          engineOpened += 1;
        },
      },
    );
    expect(engineOpened).toBe(1);
    expect(bridgeOpened).toBe(1);
  });

  it("emits complete untruncated JSON on piped stdout for CLI doctor without forced exit truncation", () => {
    const cliBin = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../bin/linger-skydive.mjs",
    );
    const out = execFileSync(process.execPath, [cliBin, "doctor"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(out) as { ok?: boolean; checks?: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
  });
});
