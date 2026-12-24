import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { SkydiveHostProvisionPayload } from "@open-skydive/core";

export type StandaloneSourceMode = "linger-home" | "standalone";
export type StandaloneVoiceBackend =
  | "local-live"
  | "xai-live"
  | "gpt-live"
  | "gemini-live"
  | "off";

export interface StandaloneConfig {
  readonly sourceMode: StandaloneSourceMode;
  readonly lingerHomeDir: string;
  readonly vision: {
    readonly provider: "openai-compatible" | "anthropic";
    readonly baseUrl: string;
    readonly model: string;
    readonly apiKey: string;
  };
  readonly voice: {
    readonly backend: StandaloneVoiceBackend;
    readonly xaiApiKey: string;
    readonly xaiVoice: string;
    readonly openaiApiKey: string;
    readonly openaiModel: string;
    readonly openaiVoice: string;
    readonly geminiApiKey: string;
    readonly geminiModel: string;
    readonly geminiVoice: string;
  };
  readonly preferences: {
    readonly mode: "drive" | "guide" | "dry-run";
    readonly launcherShortcut: string;
  };
}

export function defaultStandaloneRoot(): string {
  return path.join(os.homedir(), ".open-skydive");
}

export function defaultStandaloneConfigPath(
  root = defaultStandaloneRoot(),
): string {
  return path.join(root, "config.json");
}

export function createDefaultStandaloneConfig(
  overrides: Partial<StandaloneConfig> = {},
): StandaloneConfig {
  return {
    sourceMode: overrides.sourceMode ?? "standalone",
    lingerHomeDir:
      overrides.lingerHomeDir ??
      process.env.SIMPLEXAI_HOME?.trim() ??
      path.join(os.homedir(), ".simplexai"),
    vision: {
      provider: overrides.vision?.provider ?? "openai-compatible",
      baseUrl: overrides.vision?.baseUrl ?? "",
      model: overrides.vision?.model ?? "",
      apiKey: overrides.vision?.apiKey ?? "",
    },
    voice: {
      backend: overrides.voice?.backend ?? "local-live",
      xaiApiKey: overrides.voice?.xaiApiKey ?? "",
      xaiVoice: overrides.voice?.xaiVoice ?? "Ara",
      openaiApiKey: overrides.voice?.openaiApiKey ?? "",
      openaiModel: overrides.voice?.openaiModel ?? "gpt-realtime",
      openaiVoice: overrides.voice?.openaiVoice ?? "alloy",
      geminiApiKey: overrides.voice?.geminiApiKey ?? "",
      geminiModel:
        overrides.voice?.geminiModel ??
        "gemini-2.5-flash-native-audio-preview-09-2025",
      geminiVoice: overrides.voice?.geminiVoice ?? "Puck",
    },
    preferences: {
      mode: overrides.preferences?.mode ?? "drive",
      launcherShortcut:
        overrides.preferences?.launcherShortcut ??
        (process.platform === "darwin"
          ? "Command+Shift+Space"
          : "Ctrl+Shift+Space"),
    },
  };
}

export function loadStandaloneConfig(
  configPath = defaultStandaloneConfigPath(),
): StandaloneConfig {
  const defaults = createDefaultStandaloneConfig();
  if (!existsSync(configPath)) return defaults;
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<StandaloneConfig>;
    return createDefaultStandaloneConfig({
      sourceMode:
        raw.sourceMode === "linger-home" || raw.sourceMode === "standalone"
          ? raw.sourceMode
          : defaults.sourceMode,
      lingerHomeDir:
        typeof raw.lingerHomeDir === "string" && raw.lingerHomeDir.trim()
          ? raw.lingerHomeDir.trim()
          : defaults.lingerHomeDir,
      vision: { ...defaults.vision, ...(raw.vision ?? {}) },
      voice: { ...defaults.voice, ...(raw.voice ?? {}) },
      preferences: { ...defaults.preferences, ...(raw.preferences ?? {}) },
    });
  } catch {
    return defaults;
  }
}

export function saveStandaloneConfig(
  config: StandaloneConfig,
  configPath = defaultStandaloneConfigPath(),
): void {
  mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    chmodSync(configPath, 0o600);
  }
}

export function redactStandaloneConfig(config: StandaloneConfig) {
  return {
    sourceMode: config.sourceMode,
    lingerHomeDir: config.lingerHomeDir,
    vision: {
      provider: config.vision.provider,
      baseUrl: config.vision.baseUrl,
      model: config.vision.model,
      hasApiKey: Boolean(config.vision.apiKey),
    },
    voice: {
      backend: config.voice.backend,
      hasXaiApiKey: Boolean(config.voice.xaiApiKey),
      xaiVoice: config.voice.xaiVoice,
      hasOpenaiApiKey: Boolean(config.voice.openaiApiKey),
      openaiModel: config.voice.openaiModel,
      openaiVoice: config.voice.openaiVoice,
      hasGeminiApiKey: Boolean(config.voice.geminiApiKey),
      geminiModel: config.voice.geminiModel,
      geminiVoice: config.voice.geminiVoice,
    },
    preferences: config.preferences,
  };
}

export interface StandaloneSettingsUiController {
  getState: () => Promise<{
    readonly config: ReturnType<typeof redactStandaloneConfig>;
    readonly runtime: Record<string, unknown>;
    readonly localVoice: Record<string, unknown>;
    readonly lingerSummary?: Record<string, unknown>;
  }>;
  updateConfig: (patch: Record<string, unknown>) => Promise<{
    readonly ok: boolean;
    readonly provision?: SkydiveHostProvisionPayload;
    readonly error?: string;
  }>;
  triggerSetupVoice: () => Promise<{ readonly ok: boolean; readonly detail: string }>;
  triggerWakeLingerSpeech: () => Promise<{ readonly ok: boolean; readonly detail: string }>;
  openLauncher: () => void;
  stopSession: () => void;
}

const SETTINGS_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Skydive Standalone Settings</title>
<style>
  :root { color-scheme: light dark; --bg: #0f1115; --card: #171a21; --border: #282d38; --fg: #eceff4; --muted: #9aa4b2; --accent: #4f8cff; --ok: #2ecc71; --warn: #f59e0b; }
  @media (prefers-color-scheme: light) {
    :root { --bg: #f6f7f9; --card: #ffffff; --border: #e2e6ee; --fg: #181c24; --muted: #647084; --accent: #2563eb; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); padding: 28px 16px; }
  .wrap { max-width: 720px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  h1 { margin: 0; font-size: 20px; font-weight: 600; display: flex; align-items: center; justify-content: space-between; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
  .card h2 { margin: 0; font-size: 14px; font-weight: 600; }
  .desc { margin: 0; font-size: 12px; color: var(--muted); }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  label { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--muted); }
  input, select { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: var(--fg); font-size: 13px; }
  .btns { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button { padding: 7px 13px; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: var(--fg); cursor: pointer; font-size: 12px; font-weight: 500; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: 0.5; cursor: default; }
  .pill { font-size: 11px; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
  .pill.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, transparent); }
  .pill.warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, transparent); }
  .status { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); white-space: pre-wrap; color: var(--muted); }
  .hidden { display: none; }
</style>
</head>
<body>
<div class="wrap">
  <h1>
    <span>Skydive Standalone Settings</span>
    <span class="btns">
      <button id="btnLaunch" class="primary">Launch Overlay</button>
      <button id="btnStop">Stop Task</button>
    </span>
  </h1>

  <div class="card">
    <h2>1. 模型与语音来源模式</h2>
    <p class="desc">方式 1 自动复用本机 Linger 已配好的 BYOK/本地模型和 SenseVoice 语音；方式 2 完全脱离 Linger，使用独立 BYOK + 一键下载本地语音或云端 Realtime Key。</p>
    <div class="row">
      <label>模式
        <select id="sourceMode">
          <option value="linger-home">方式 1: From Linger Home (~/.simplexai)</option>
          <option value="standalone">方式 2: Standalone BYOK + 独立语音</option>
        </select>
      </label>
      <label>Linger Home 路径
        <input id="lingerHomeDir" placeholder="~/.simplexai" />
      </label>
    </div>
    <div id="lingerBox" class="status"></div>
    <div class="btns" id="lingerActions">
      <button id="btnWakeSpeech">唤醒 Linger SenseVoice</button>
    </div>
  </div>

  <div class="card" id="byokCard">
    <h2>2. BYOK 视觉推理模型（OpenAI 兼容 / Anthropic）</h2>
    <div id="activeVisionBanner" class="pill ok hidden"></div>
    <p class="desc" id="byokDesc">方式 2 下必填；方式 1 下留空则自动复用 Linger BYOK/Qwen4，填写则临时覆盖。</p>
    <div class="row">
      <label>Provider
        <select id="visionProvider">
          <option value="openai-compatible">openai-compatible (vLLM / OpenAI / Qwen)</option>
          <option value="anthropic">anthropic</option>
        </select>
      </label>
      <label>Model ID
        <input id="visionModel" placeholder="gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl" />
      </label>
    </div>
    <div class="row">
      <label>Base URL
        <input id="visionBaseUrl" placeholder="http://127.0.0.1:8000/v1" />
      </label>
      <label>API Key <span id="visionKeyHint"></span>
        <input id="visionApiKey" type="password" placeholder="留空保持已保存 Key" />
      </label>
    </div>
  </div>

  <div class="card">
    <h2>3. 语音通道（本地 SenseVoice / 云端 xAI / GPT-Live / Gemini-Live）</h2>
    <div class="row">
      <label>语音后端
        <select id="voiceBackend">
          <option value="local-live">本地 SenseVoice + Silero VAD</option>
          <option value="xai-live">云端 xAI Grok Live (Realtime)</option>
          <option value="gpt-live">云端 OpenAI GPT-Live (Realtime)</option>
          <option value="gemini-live">云端 Gemini Live (Realtime)</option>
          <option value="off">关闭语音（仅文字/快捷键）</option>
        </select>
      </label>
      <label>执行模式 / 快捷键
        <div class="row">
          <select id="controlMode">
            <option value="drive">Drive（执行操作）</option>
            <option value="guide">Guide（仅画笔引导）</option>
            <option value="dry-run">Dry-run</option>
          </select>
          <input id="launcherShortcut" placeholder="Command+Shift+Space" />
        </div>
      </label>
    </div>

    <div id="localVoiceBox" class="btns">
      <span id="localVoiceBadge" class="pill">Checking...</span>
      <button id="btnSetupVoice">一键下载独立 SenseVoice 模型 (~230MB)</button>
    </div>

    <div id="xaiBox" class="row hidden">
      <label>xAI API Key <span id="xaiKeyHint"></span>
        <input id="xaiApiKey" type="password" placeholder="xai-..." />
      </label>
      <label>Voice
        <input id="xaiVoice" placeholder="Ara / Carina / Rex" />
      </label>
    </div>

    <div id="openaiBox" class="row hidden">
      <label>OpenAI API Key <span id="openaiKeyHint"></span>
        <input id="openaiApiKey" type="password" placeholder="sk-..." />
      </label>
      <label>Model / Voice
        <div class="row">
          <input id="openaiModel" placeholder="gpt-realtime" />
          <input id="openaiVoice" placeholder="alloy" />
        </div>
      </label>
    </div>

    <div id="geminiBox" class="row hidden">
      <label>Gemini API Key <span id="geminiKeyHint"></span>
        <input id="geminiApiKey" type="password" placeholder="AIza..." />
      </label>
      <label>Model / Voice
        <div class="row">
          <input id="geminiModel" placeholder="gemini-2.5-flash-native-audio-preview-09-2025" />
          <input id="geminiVoice" placeholder="Puck" />
        </div>
      </label>
    </div>

    <div class="btns">
      <button id="btnSave" class="primary">保存并热生效（无需重启）</button>
      <span id="saveMsg" class="desc"></span>
    </div>
  </div>

  <div class="card">
    <h2>实时运行状态</h2>
    <div id="runtimeStatus" class="status">Loading...</div>
  </div>
</div>

<script>
const $ = (id) => document.getElementById(id);

function syncVisibility() {
  const mode = $("sourceMode").value;
  const vb = $("voiceBackend").value;
  $("lingerBox").classList.toggle("hidden", mode !== "linger-home");
  $("lingerActions").classList.toggle("hidden", mode !== "linger-home");
  $("localVoiceBox").classList.toggle("hidden", vb !== "local-live" || mode === "linger-home");
  $("xaiBox").classList.toggle("hidden", vb !== "xai-live");
  $("openaiBox").classList.toggle("hidden", vb !== "gpt-live");
  $("geminiBox").classList.toggle("hidden", vb !== "gemini-live");
}

async function refresh(syncForm = true) {
  const res = await fetch("/api/state");
  const data = await res.json();
  const c = data.config;
  if (syncForm) {
    $("sourceMode").value = c.sourceMode;
    $("lingerHomeDir").value = c.lingerHomeDir;
    $("visionProvider").value = c.vision.provider;
    $("visionModel").value = c.vision.model;
    $("visionBaseUrl").value = c.vision.baseUrl;
    $("voiceBackend").value = c.voice.backend;
    $("xaiVoice").value = c.voice.xaiVoice;
    $("openaiModel").value = c.voice.openaiModel;
    $("openaiVoice").value = c.voice.openaiVoice;
    $("geminiModel").value = c.voice.geminiModel;
    $("geminiVoice").value = c.voice.geminiVoice;
    $("controlMode").value = c.preferences.mode;
    $("launcherShortcut").value = c.preferences.launcherShortcut;
  }
  $("visionKeyHint").textContent = c.vision.hasApiKey ? "(已保存)" : (c.sourceMode === "linger-home" && data.runtime?.activeModel ? "(已自动复用 Linger Key)" : "");
  $("xaiKeyHint").textContent = c.voice.hasXaiApiKey ? "(已保存)" : "";
  $("openaiKeyHint").textContent = c.voice.hasOpenaiApiKey ? "(已保存)" : "";
  $("geminiKeyHint").textContent = c.voice.hasGeminiApiKey ? "(已保存)" : "";

  const activeModel = data.runtime?.activeModel;
  const banner = $("activeVisionBanner");
  if (activeModel) {
    const srcLabel = activeModel.source === "byok" && c.sourceMode === "linger-home" && !c.vision.baseUrl
      ? "已自动复用 Linger BYOK（无需填写）"
      : activeModel.source === "local-downloaded"
        ? "已自动复用 Linger 本地模型"
        : "当前生效 BYOK";
    banner.textContent = srcLabel + "：" + activeModel.model + " · " + activeModel.baseUrl;
    banner.classList.remove("hidden");
    $("visionModel").placeholder = activeModel.model + "（留空沿用当前）";
    $("visionBaseUrl").placeholder = activeModel.baseUrl + "（留空沿用当前）";
  } else {
    banner.classList.add("hidden");
  }

  const lv = data.localVoice || {};
  $("localVoiceBadge").textContent = lv.ready ? "独立 SenseVoice 已就绪" : "尚未下载独立 SenseVoice";
  $("localVoiceBadge").className = "pill " + (lv.ready ? "ok" : "warn");
  $("lingerBox").textContent = data.lingerSummary ? JSON.stringify(data.lingerSummary, null, 2) : "未检测到 ~/.simplexai";
  $("runtimeStatus").textContent = JSON.stringify(data.runtime, null, 2);
  syncVisibility();
}

$("sourceMode").addEventListener("change", syncVisibility);
$("voiceBackend").addEventListener("change", syncVisibility);

$("btnSave").addEventListener("click", async () => {
  $("saveMsg").textContent = "保存并热更新中...";
  const body = {
    sourceMode: $("sourceMode").value,
    lingerHomeDir: $("lingerHomeDir").value.trim(),
    vision: {
      provider: $("visionProvider").value,
      baseUrl: $("visionBaseUrl").value.trim(),
      model: $("visionModel").value.trim(),
      ...($("visionApiKey").value.trim() ? { apiKey: $("visionApiKey").value.trim() } : {}),
    },
    voice: {
      backend: $("voiceBackend").value,
      xaiVoice: $("xaiVoice").value.trim(),
      openaiModel: $("openaiModel").value.trim(),
      openaiVoice: $("openaiVoice").value.trim(),
      geminiModel: $("geminiModel").value.trim(),
      geminiVoice: $("geminiVoice").value.trim(),
      ...($("xaiApiKey").value.trim() ? { xaiApiKey: $("xaiApiKey").value.trim() } : {}),
      ...($("openaiApiKey").value.trim() ? { openaiApiKey: $("openaiApiKey").value.trim() } : {}),
      ...($("geminiApiKey").value.trim() ? { geminiApiKey: $("geminiApiKey").value.trim() } : {}),
    },
    preferences: {
      mode: $("controlMode").value,
      launcherShortcut: $("launcherShortcut").value.trim(),
    },
  };
  const res = await fetch("/api/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json();
  $("saveMsg").textContent = json.ok ? "已热更新生效!" : ("失败: " + (json.error || "unknown"));
  $("visionApiKey").value = "";
  $("xaiApiKey").value = "";
  $("openaiApiKey").value = "";
  $("geminiApiKey").value = "";
  await refresh();
});

$("btnSetupVoice").addEventListener("click", async () => {
  $("btnSetupVoice").disabled = true;
  $("saveMsg").textContent = "正在下载 SenseVoice + Silero VAD (~230MB)...";
  try {
    const res = await fetch("/api/setup-voice", { method: "POST" });
    const json = await res.json();
    $("saveMsg").textContent = json.ok ? ("下载完成: " + json.detail) : ("下载失败: " + json.detail);
  } finally {
    $("btnSetupVoice").disabled = false;
    await refresh();
  }
});

$("btnWakeSpeech").addEventListener("click", async () => {
  $("btnWakeSpeech").disabled = true;
  $("saveMsg").textContent = "正在唤醒 Linger SenseVoice...";
  try {
    const res = await fetch("/api/wake-linger-speech", { method: "POST" });
    const json = await res.json();
    $("saveMsg").textContent = json.detail || (json.ok ? "已唤醒" : "唤醒失败");
  } finally {
    $("btnWakeSpeech").disabled = false;
    await refresh();
  }
});

$("btnLaunch").addEventListener("click", () => fetch("/api/action/open", { method: "POST" }));
$("btnStop").addEventListener("click", () => fetch("/api/action/stop", { method: "POST" }));

refresh(true);
setInterval(() => refresh(false), 4000);
</script>
</body>
</html>`;

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > 256 * 1024) throw new Error("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const raw = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(raw);
}

export async function startStandaloneSettingsUi(
  controller: StandaloneSettingsUiController,
  options: { readonly host?: string; readonly port?: number } = {},
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 18790;

  const server = createServer((req, res) => {
    void (async () => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method === "GET" && (urlPath === "/" || urlPath === "/settings")) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(SETTINGS_HTML);
        return;
      }
      if (req.method === "GET" && urlPath === "/api/state") {
        sendJson(res, 200, await controller.getState());
        return;
      }
      if (req.method === "POST" && urlPath === "/api/config") {
        const body = JSON.parse(await readRequestBody(req)) as Record<
          string,
          unknown
        >;
        sendJson(res, 200, await controller.updateConfig(body));
        return;
      }
      if (req.method === "POST" && urlPath === "/api/setup-voice") {
        sendJson(res, 200, await controller.triggerSetupVoice());
        return;
      }
      if (req.method === "POST" && urlPath === "/api/wake-linger-speech") {
        sendJson(res, 200, await controller.triggerWakeLingerSpeech());
        return;
      }
      if (req.method === "POST" && urlPath === "/api/action/open") {
        controller.openLauncher();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && urlPath === "/api/action/stop") {
        controller.stopSession();
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    })().catch((error: unknown) => {
      sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort =
    addr && typeof addr === "object" ? addr.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
