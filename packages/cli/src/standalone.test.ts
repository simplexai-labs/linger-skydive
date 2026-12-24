import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProvisionVoiceConfig } from "@open-skydive/core";
import {
  buildProvisionFromLingerHome,
  discoverLingerHomeInventory,
} from "./linger-home.js";
import { buildStandaloneProvision } from "./standalone.js";
import {
  createDefaultStandaloneConfig,
  loadStandaloneConfig,
  redactStandaloneConfig,
  saveStandaloneConfig,
  startStandaloneSettingsUi,
} from "./standalone-ui.js";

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

describe("standalone Mode 1 (--from-linger-home) and Mode 2 (BYOK + local/cloud voice)", () => {
  it("Mode 1 discovers BYOK, SenseVoice, Kokoro TTS, and infra/node-deps Silero VAD from Linger home", () => {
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
  });

  it("Mode 2 builds standalone BYOK + cloud Realtime (xAI / GPT-Live / Gemini-Live) voice configs", () => {
    const dir = makeTempDir("skydive-standalone-cfg-");
    const cfgPath = path.join(dir, "config.json");
    const cfg = createDefaultStandaloneConfig({
      sourceMode: "standalone",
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
    const redacted = redactStandaloneConfig(loaded);
    expect(redacted.vision.hasApiKey).toBe(true);
    expect(JSON.stringify(redacted)).not.toContain("my-byok-secret");
    expect(JSON.stringify(redacted)).not.toContain("xai-secret-key");

    const xaiPayload = buildStandaloneProvision({
      config: loaded,
      env: {},
      storageDir: path.join(dir, "storage"),
    });
    const xaiVoice = buildProvisionVoiceConfig(xaiPayload);
    expect(xaiVoice.voiceMode).toBe("xai-live");
    expect(xaiVoice.xaiConfig?.apiKey).toBe("xai-secret-key");
    expect(xaiVoice.realtimeConfig?.provider).toBe("xai");

    const gptPayload = buildStandaloneProvision({
      config: { ...loaded, voice: { ...loaded.voice, backend: "gpt-live" } },
      env: {},
      storageDir: path.join(dir, "storage"),
    });
    const gptVoice = buildProvisionVoiceConfig(gptPayload);
    expect(gptVoice.voiceMode).toBe("xai-live");
    expect(gptVoice.realtimeConfig?.provider).toBe("openai");
    expect(gptVoice.realtimeConfig?.apiKey).toBe("sk-gpt-live");
  });

  it("serves the loopback standalone Settings UI and accepts hot config updates", async () => {
    let savedPatch: Record<string, unknown> | undefined;
    const cfg = createDefaultStandaloneConfig();
    const ui = await startStandaloneSettingsUi(
      {
        getState: async () => ({
          config: redactStandaloneConfig(cfg),
          runtime: { mode: "drive" },
          localVoice: { ready: false },
        }),
        updateConfig: async (patch) => {
          savedPatch = patch;
          return { ok: true };
        },
        triggerSetupVoice: async () => ({ ok: true, detail: "done" }),
        triggerWakeLingerSpeech: async () => ({ ok: true, detail: "woke" }),
        openLauncher: () => {},
        stopSession: () => {},
      },
      { port: 0 },
    );
    try {
      const htmlRes = await fetch(ui.url);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("Skydive Standalone Settings");

      const postRes = await fetch(`${ui.url}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceMode: "linger-home" }),
      });
      expect(postRes.status).toBe(200);
      expect(savedPatch?.sourceMode).toBe("linger-home");
    } finally {
      await ui.close();
    }
  });
});
