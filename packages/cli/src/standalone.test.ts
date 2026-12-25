import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProvisionVoiceConfig } from "@linger-skydive/core";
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
    expect(inv.stt?.baseUrl).toBe("http://127.0.0.1:18101/v1");
    expect(inv.stt?.apiKey).toBe("speech-local-key");
    expect(inv.speechInstalled).toBe(true);

    const payload = buildProvisionFromLingerHome({
      inventory: inv,
      storageDir: path.join(home, "skydive"),
    });
    expect(payload.preferences.idleCaptureHibernateMs).toBe(0);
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

    const xaiPayload = buildStandaloneProvision({
      sourceMode: "standalone",
      config: loaded,
      env: {},
      storageDir: path.join(dir, "storage"),
    });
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
    expect(autoDiscoverWinCompanionExe({}, "darwin", [fakeHelper])).toBeUndefined();
    expect(
      autoDiscoverWinCompanionExe({ SKYDIVE_WIN_HELPER: fakeHelper }, "win32"),
    ).toBe(fakeHelper);
    expect(autoDiscoverWinCompanionExe({}, "win32", [fakeHelper])).toBe(
      fakeHelper,
    );

    const pyDir = path.join(dir, "tools", "python", "3.12", "python");
    mkdirSync(pyDir, { recursive: true });
    const winPy = path.join(pyDir, "python.exe");
    writeFileSync(winPy, "MZ", "utf8");
    expect(resolveStandalonePythonBin(dir, "win32")).toBe(winPy);
    expect(
      resolveStandalonePythonBin(makeTempDir("skydive-nopy-"), "win32"),
    ).toBe("python");
  });
});
