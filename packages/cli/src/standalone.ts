import { createScreenTextLookup } from "./screen-text.js";
import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
} from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  LiveSkydiveHost,
  StdioCompanionTransport,
  buildProvisionModelConfig,
  buildProvisionVoiceConfig,
  closeAllCodexAppServers,
  createSafeBashRunner,
  startHostIpcServer,
  startSettingsSocket,
  type SkydiveHostProvisionPayload,
  type SkydiveHostProvisionSpeech,
  type SkydiveLogger,
} from "@linger-skydive/core";
import {
  buildProvisionFromLingerHome,
  defaultLingerHomeDir,
  discoverLingerHomeInventory,
  wakeLingerSpeechSidecar,
  type LingerHomeInventory,
} from "./linger-home.js";
import {
  bindStdioCompanionLifecycle,
  openLauncherUi,
} from "./companion-launcher.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(HERE, "../../..");

export function resolveStandaloneVoiceScript(): string {
  const candidates = [
    path.join(BUNDLE_ROOT, "scripts", "standalone-voice.py"),
    path.join(REPO_ROOT, "scripts", "standalone-voice.py"),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[1]!;
}

export function resolveStandalonePythonBin(
  lingerHomeDir = defaultLingerHomeDir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const toolsPyRoot = path.join(lingerHomeDir, "tools", "python");
  if (existsSync(toolsPyRoot)) {
    try {
      const dirs = readdirSync(toolsPyRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) =>
          b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }),
        );
      for (const name of dirs) {
        const candidates =
          platform === "win32"
            ? [path.join(toolsPyRoot, name, "python", "python.exe")]
            : [
                path.join(toolsPyRoot, name, "python", "bin", "python3.12"),
                path.join(toolsPyRoot, name, "python", "bin", "python3"),
              ];
        const found = candidates.find((p) => existsSync(p));
        if (found) return found;
      }
    } catch {
      // ignore and fall back to system python
    }
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      const pyRoot = path.join(localAppData, "Programs", "Python");
      if (existsSync(pyRoot)) {
        try {
          const versions = readdirSync(pyRoot, { withFileTypes: true })
            .filter((e) => e.isDirectory() && /^Python3\d+$/i.test(e.name))
            .map((e) => e.name)
            .sort((a, b) =>
              b.localeCompare(a, undefined, {
                numeric: true,
                sensitivity: "base",
              }),
            );
          for (const ver of versions) {
            const candidate = path.join(pyRoot, ver, "python.exe");
            if (existsSync(candidate)) return candidate;
          }
        } catch {
          // ignore
        }
      }
    }
    const systemRoot = env.SystemRoot?.trim() || "C:\\Windows";
    const pyLauncher = path.join(systemRoot, "py.exe");
    if (existsSync(pyLauncher)) return pyLauncher;
    return "python.exe";
  }
  return "python3";
}

export type StandaloneSourceMode = "linger-home" | "standalone";
export type StandaloneVoiceBackend =
  | "local-live"
  | "xai-live"
  | "gpt-live"
  | "gemini-live"
  | "off";

export interface StandaloneConfig {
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
    readonly opensWithVoice?: boolean;
    readonly proactiveWatch?: boolean;
    readonly spokenReplies?: boolean;
  };
}

export interface StandaloneVoiceStatus {
  readonly ready: boolean;
  readonly venvReady: boolean;
  readonly modelReady: boolean;
  readonly venvPython: string;
  readonly modelDir: string;
}

export function defaultStandaloneRoot(): string {
  return path.join(os.homedir(), ".linger-skydive");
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
    lingerHomeDir: overrides.lingerHomeDir ?? defaultLingerHomeDir(),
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
      opensWithVoice: overrides.preferences?.opensWithVoice ?? true,
      proactiveWatch: overrides.preferences?.proactiveWatch ?? true,
      spokenReplies: overrides.preferences?.spokenReplies ?? false,
    },
  };
}

export function loadStandaloneConfig(
  configPath = defaultStandaloneConfigPath(),
): StandaloneConfig {
  const defaults = createDefaultStandaloneConfig();
  if (!existsSync(configPath)) return defaults;
  try {
    const raw = JSON.parse(
      readFileSync(configPath, "utf8"),
    ) as Partial<StandaloneConfig>;
    return createDefaultStandaloneConfig({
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
  } else {
    // Tighten NTFS ACL on Windows so stored API keys are readable only by the current user.
    const user = process.env.USERNAME?.trim();
    if (user && /^[a-zA-Z0-9._-]+$/.test(user)) {
      try {
        execFileSync(
          path.join(
            process.env.SystemRoot || "C:\\Windows",
            "System32",
            "icacls.exe",
          ),
          [configPath, "/inheritance:r", "/grant:r", `${user}:F`],
          { stdio: "ignore", windowsHide: true, timeout: 3000 },
        );
      } catch {
        // Best-effort hardening on restricted environments.
      }
    }
  }
}

export function hasLingerHomeModels(inventory: LingerHomeInventory): boolean {
  return Boolean(
    inventory.byok ||
    inventory.localVision ||
    inventory.stt ||
    inventory.speechInstalled,
  );
}

export function resolveStandaloneSourceMode(options: {
  readonly explicitMode?: StandaloneSourceMode;
  readonly inventory: LingerHomeInventory;
}): StandaloneSourceMode {
  if (options.explicitMode) return options.explicitMode;
  return hasLingerHomeModels(options.inventory) ? "linger-home" : "standalone";
}

export function formatStartupSummary(options: {
  readonly sourceMode: StandaloneSourceMode;
  readonly inventory?: LingerHomeInventory;
  readonly provision: SkydiveHostProvisionPayload;
  readonly voiceBackend: StandaloneVoiceBackend;
  readonly managedAsrUrl?: string;
}): string {
  const lines: string[] = [];
  const { sourceMode, inventory, provision, voiceBackend, managedAsrUrl } =
    options;

  if (sourceMode === "linger-home" && inventory) {
    lines.push(`[skydive] 已自动识别 Linger 环境 (${inventory.homeDir})`);
    if (inventory.byok) {
      lines.push(
        `  BYOK 视觉模型:   ${inventory.byok.model} (${inventory.byok.baseUrl})`,
      );
    }
    if (inventory.localVision) {
      lines.push(
        `  本地视觉模型:    ${inventory.localVision.model} (${inventory.localVision.baseUrl})`,
      );
    }
    if (
      provision.visionModel &&
      provision.visionModel.model !== inventory.byok?.model &&
      provision.visionModel.model !== inventory.localVision?.model
    ) {
      lines.push(
        `  覆盖视觉模型:    ${provision.visionModel.model} (${provision.visionModel.baseUrl})`,
      );
    }
    if (!provision.visionModel) {
      lines.push(
        "  视觉模型:        未检测到（可传 --base-url --model --api-key 或运行 --configure）",
      );
    }
    if (voiceBackend === "local-live") {
      lines.push(
        provision.speech.stt
          ? `  本地语音 (STT):  SenseVoice (${provision.speech.stt.baseUrl})`
          : "  本地语音 (STT):  未就绪（可运行 linger-skydive setup-voice 下载独立语音模型）",
      );
      if (provision.speech.tts) {
        lines.push(`  本地合成 (TTS):  ${provision.speech.tts.baseUrl}`);
      }
      lines.push(
        `  本地 VAD:        ${inventory.sileroVadPath ? "Silero VAD (已就绪)" : "内置能量 VAD"}`,
      );
    }
  } else {
    lines.push(
      "[skydive] 独立本地模式 (未检测到 ~/.simplexai 或已指定 --no-linger)",
    );
    lines.push(
      provision.visionModel
        ? `  BYOK 视觉模型:   ${provision.visionModel.model} (${provision.visionModel.baseUrl})`
        : "  BYOK 视觉模型:   未配置（可运行 pnpm standalone:configure 填写）",
    );
    if (voiceBackend === "local-live") {
      lines.push(
        managedAsrUrl
          ? `  本地语音 (STT):  SenseVoice (${managedAsrUrl})`
          : "  本地语音 (STT):  未就绪",
      );
    }
  }

  if (voiceBackend === "off") {
    lines.push("  语音通道:        已关闭 (--voice-mode off)");
  } else if (voiceBackend !== "local-live") {
    lines.push(
      provision.speech.realtime
        ? `  云端实时语音:    ${voiceBackend} (${provision.speech.realtime.provider}, 已配置 Key)`
        : `  云端实时语音:    ${voiceBackend} (缺少 API Key，请运行 --configure 或设置环境变量)`,
    );
  } else {
    lines.push(
      "  云端语音(选填):  未启用（默认优先本地；需要时可传 --voice-mode xai-live|gpt-live|gemini-live）",
    );
  }

  return lines.join("\n");
}

export function queryStandaloneVoiceStatus(
  root = defaultStandaloneRoot(),
  lingerHomeDir = defaultLingerHomeDir(),
): Promise<StandaloneVoiceStatus> {
  const scriptPath = resolveStandaloneVoiceScript();
  if (!existsSync(scriptPath)) {
    return Promise.resolve({
      ready: false,
      venvReady: false,
      modelReady: false,
      venvPython: "",
      modelDir: path.join(root, "models", "sensevoice"),
    });
  }
  const pyBin = resolveStandalonePythonBin(lingerHomeDir);
  return new Promise((resolve) => {
    execFile(
      pyBin,
      [scriptPath, "--root", root, "--status"],
      { timeout: 10_000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve({
            ready: false,
            venvReady: false,
            modelReady: false,
            venvPython: "",
            modelDir: path.join(root, "models", "sensevoice"),
          });
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()) as StandaloneVoiceStatus);
        } catch {
          resolve({
            ready: false,
            venvReady: false,
            modelReady: false,
            venvPython: "",
            modelDir: path.join(root, "models", "sensevoice"),
          });
        }
      },
    );
  });
}

export function runSetupStandaloneVoice(
  root = defaultStandaloneRoot(),
  lingerHomeDir = defaultLingerHomeDir(),
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const scriptPath = resolveStandaloneVoiceScript();
  if (!existsSync(scriptPath)) {
    return Promise.resolve({
      ok: false,
      detail: `Missing script: ${scriptPath}`,
    });
  }
  const pyBin = resolveStandalonePythonBin(lingerHomeDir);
  return new Promise((resolve) => {
    const child = spawn(pyBin, [scriptPath, "--root", root, "--setup"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      out += text;
      process.stderr.write(text);
    });
    child.stderr?.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      err += text;
      process.stderr.write(text);
    });
    child.once("error", (e) => resolve({ ok: false, detail: e.message }));
    child.once("exit", (code) => {
      if (code === 0) {
        resolve({
          ok: true,
          detail: `SenseVoice & Silero VAD installed under ${root}`,
        });
      } else {
        resolve({
          ok: false,
          detail: (err || out || `exit code ${String(code)}`)
            .trim()
            .slice(-400),
        });
      }
    });
  });
}

export interface ManagedLocalAsr {
  readonly baseUrl: string;
  readonly model: string;
  readonly stop: () => void;
}

export async function startManagedStandaloneAsr(
  root: string,
  status: StandaloneVoiceStatus,
): Promise<ManagedLocalAsr | undefined> {
  const scriptPath = resolveStandaloneVoiceScript();
  if (
    !status.ready ||
    !existsSync(status.venvPython) ||
    !existsSync(scriptPath)
  ) {
    return undefined;
  }
  const child = spawn(
    status.venvPython,
    [scriptPath, "--root", root, "--serve", "--port", "0"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  // Always drain stderr so onnxruntime/Python warnings can never fill Windows' 4 KB pipe buffer and deadlock the ASR sidecar.
  child.stderr?.resume();
  return await new Promise<ManagedLocalAsr | undefined>((resolve) => {
    let buf = "";
    let settled = false;
    const onStdoutData = (d: Buffer): void => {
      buf += d.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(t) as {
            event?: string;
            baseUrl?: string;
            model?: string;
          };
          if (parsed.event === "ready" && parsed.baseUrl) {
            done({
              baseUrl: parsed.baseUrl,
              model: parsed.model ?? "sensevoice-small-int8",
              stop: () => {
                if (child.exitCode === null) child.kill("SIGTERM");
              },
            });
            return;
          }
        } catch {
          // ignore
        }
      }
      if (buf.length > 64 * 1024) {
        buf = buf.slice(-4096);
      }
    };
    const done = (val: ManagedLocalAsr | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onStdoutData);
      buf = "";
      child.stdout?.resume();
      resolve(val);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      done(undefined);
    }, 20_000);
    child.once("error", () => done(undefined));
    child.once("exit", () => done(undefined));
    child.stdout?.on("data", onStdoutData);
  });
}

function buildRealtimeFromConfig(
  cfg: StandaloneConfig,
  env: NodeJS.ProcessEnv,
): SkydiveHostProvisionSpeech["realtime"] {
  if (cfg.voice.backend === "xai-live") {
    const apiKey = cfg.voice.xaiApiKey || env.XAI_API_KEY?.trim() || "";
    return apiKey
      ? { provider: "xai", apiKey, voice: cfg.voice.xaiVoice || "Ara" }
      : undefined;
  }
  if (cfg.voice.backend === "gpt-live") {
    const apiKey = cfg.voice.openaiApiKey || env.OPENAI_API_KEY?.trim() || "";
    return apiKey
      ? {
          provider: "openai",
          apiKey,
          model: cfg.voice.openaiModel || "gpt-realtime",
          voice: cfg.voice.openaiVoice || "alloy",
        }
      : undefined;
  }
  if (cfg.voice.backend === "gemini-live") {
    const apiKey = cfg.voice.geminiApiKey || env.GEMINI_API_KEY?.trim() || "";
    return apiKey
      ? {
          provider: "gemini",
          apiKey,
          model:
            cfg.voice.geminiModel ||
            "gemini-2.5-flash-native-audio-preview-09-2025",
          voice: cfg.voice.geminiVoice || "Puck",
        }
      : undefined;
  }
  return undefined;
}

export function buildStandaloneProvision(options: {
  readonly sourceMode: StandaloneSourceMode;
  readonly config: StandaloneConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly storageDir: string;
  readonly inventory?: LingerHomeInventory;
  readonly managedAsr?: ManagedLocalAsr;
}): SkydiveHostProvisionPayload {
  const { sourceMode, config, env, storageDir, managedAsr } = options;
  const realtime = buildRealtimeFromConfig(config, env);
  const speechEnabled = config.voice.backend !== "off";

  if (sourceMode === "linger-home") {
    const inventory =
      options.inventory ?? discoverLingerHomeInventory(config.lingerHomeDir);
    const payload = buildProvisionFromLingerHome({
      inventory,
      storageDir,
      mode: config.preferences.mode,
      launcherShortcut: config.preferences.launcherShortcut,
      speechEnabled,
      ...(realtime ? { realtime } : {}),
      ...(config.vision.baseUrl && config.vision.model
        ? {
            visionOverride: {
              source: "byok",
              provider: config.vision.provider,
              baseUrl: config.vision.baseUrl,
              model: config.vision.model,
              ...(config.vision.apiKey ? { apiKey: config.vision.apiKey } : {}),
            },
          }
        : {}),
    });
    if (
      speechEnabled &&
      config.voice.backend === "local-live" &&
      (!payload.speech.stt || !payload.speech.tts) &&
      managedAsr
    ) {
      return {
        ...payload,
        speech: {
          ...payload.speech,
          stt: payload.speech.stt ?? {
            baseUrl: managedAsr.baseUrl,
            model: managedAsr.model,
          },
          tts: payload.speech.tts ?? {
            baseUrl: managedAsr.baseUrl,
            model: "local-tts",
          },
        },
      };
    }
    return payload;
  }

  const baseUrl =
    config.vision.baseUrl ||
    env.SKYDIVE_BASE_URL?.trim() ||
    env.OPENAI_BASE_URL?.trim() ||
    "";
  const model = config.vision.model || env.SKYDIVE_MODEL?.trim() || "";
  const visionApiKey =
    config.vision.apiKey ||
    (config.vision.provider === "anthropic"
      ? env.ANTHROPIC_API_KEY?.trim()
      : env.OPENAI_API_KEY?.trim()) ||
    "";

  return {
    schemaVersion: 1,
    storageDir,
    ...(baseUrl && model
      ? {
          visionModel: {
            source: "byok",
            provider: config.vision.provider,
            baseUrl,
            model,
            ...(visionApiKey ? { apiKey: visionApiKey } : {}),
            supportsVision: true,
          },
        }
      : {}),
    speech: {
      enabled: speechEnabled,
      ...(speechEnabled && config.voice.backend === "local-live" && managedAsr
        ? {
            stt: {
              baseUrl: managedAsr.baseUrl,
              model: managedAsr.model,
            },
            tts: {
              baseUrl: managedAsr.baseUrl,
              model: "local-tts",
            },
          }
        : {}),
      ...(speechEnabled && realtime ? { realtime } : {}),
    },
    preferences: {
      mode: config.preferences.mode,
      launcherShortcut: config.preferences.launcherShortcut,
      idleCaptureHibernateMs: 0,
    },
  };
}

function autoDiscoverMacCompanionApp(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const candidates = [
    path.join(BUNDLE_ROOT, "native", "LingerSkydive.app"),
    path.join(
      REPO_ROOT,
      "native",
      "macos",
      ".build",
      `staged-darwin-${process.arch}`,
      "LingerSkydive.app",
    ),
    path.join(
      REPO_ROOT,
      "native",
      "macos",
      ".build",
      "staged",
      "LingerSkydiveOverlay.app",
    ),
    "/Applications/Linger.app/Contents/Resources/skydive/native/LingerSkydive.app",
  ];
  return candidates.find((p) => existsSync(p));
}

export function autoDiscoverWinCompanionExe(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  extraCandidates: readonly string[] = [],
): string | undefined {
  if (platform !== "win32") return undefined;
  const fromEnv = env.SKYDIVE_WIN_HELPER?.trim();
  const localAppData = env.LOCALAPPDATA?.trim();
  const candidates = [
    ...(fromEnv ? [path.resolve(fromEnv)] : []),
    ...extraCandidates,
    path.join(BUNDLE_ROOT, "native", "skydive-helper.exe"),
    path.join(
      REPO_ROOT,
      "native",
      "windows",
      "target",
      "x86_64-pc-windows-msvc",
      "release",
      "skydive-helper.exe",
    ),
    path.join(
      REPO_ROOT,
      "native",
      "windows",
      "target",
      "release",
      "skydive-helper.exe",
    ),
    ...(localAppData
      ? [
          path.join(
            localAppData,
            "Programs",
            "Linger",
            "resources",
            "skydive",
            "native",
            "skydive-helper.exe",
          ),
        ]
      : []),
  ];
  return candidates.find((p) => existsSync(p));
}

async function promptInteractiveConfig(
  current: StandaloneConfig,
  detectedByok?: { baseUrl: string; model: string },
): Promise<StandaloneConfig> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  const ask = async (label: string, fallback: string): Promise<string> => {
    const suffix = fallback ? ` [${fallback}]` : "";
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer || fallback;
  };
  try {
    process.stderr.write(
      "\n[skydive] 配置独立测试参数（直接回车保留括号内默认值）\n",
    );
    if (detectedByok) {
      process.stderr.write(
        `  当前已从 ~/.simplexai 识别到 BYOK: ${detectedByok.model} (${detectedByok.baseUrl})\n  留空则继续复用 Linger BYOK。\n`,
      );
    }
    const providerRaw = await ask(
      "  1) 视觉模型协议 (openai-compatible / anthropic)",
      current.vision.provider,
    );
    const provider: "openai-compatible" | "anthropic" =
      providerRaw === "anthropic" ? "anthropic" : "openai-compatible";
    const baseUrl = await ask(
      "  2) BYOK Base URL (如 http://127.0.0.1:8000/v1)",
      current.vision.baseUrl,
    );
    const model = await ask("  3) BYOK Model ID", current.vision.model);
    const keyHint = current.vision.apiKey ? "已保存，回车保持" : "可留空";
    const apiKeyInput = (
      await rl.question(`  4) BYOK API Key (${keyHint}): `)
    ).trim();
    const apiKey = apiKeyInput || current.vision.apiKey;

    const voiceRaw = await ask(
      "  5) 语音通道 [选填云端: local-live / xai-live / gpt-live / gemini-live / off]",
      current.voice.backend,
    );
    const backend: StandaloneVoiceBackend =
      voiceRaw === "xai-live" ||
      voiceRaw === "gpt-live" ||
      voiceRaw === "gemini-live" ||
      voiceRaw === "off"
        ? voiceRaw
        : "local-live";

    let xaiApiKey = current.voice.xaiApiKey;
    let openaiApiKey = current.voice.openaiApiKey;
    let geminiApiKey = current.voice.geminiApiKey;

    if (backend === "xai-live") {
      const k = (
        await rl.question(
          `  6) xAI API Key (${xaiApiKey ? "已保存，回车保持" : "必填"}): `,
        )
      ).trim();
      if (k) xaiApiKey = k;
    } else if (backend === "gpt-live") {
      const k = (
        await rl.question(
          `  6) OpenAI GPT-Live API Key (${openaiApiKey ? "已保存，回车保持" : "必填"}): `,
        )
      ).trim();
      if (k) openaiApiKey = k;
    } else if (backend === "gemini-live") {
      const k = (
        await rl.question(
          `  6) Gemini Live API Key (${geminiApiKey ? "已保存，回车保持" : "必填"}): `,
        )
      ).trim();
      if (k) geminiApiKey = k;
    }

    return {
      ...current,
      vision: { provider, baseUrl, model, apiKey },
      voice: {
        ...current.voice,
        backend,
        xaiApiKey,
        openaiApiKey,
        geminiApiKey,
      },
    };
  } finally {
    rl.close();
  }
}

export async function runStandalone(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const root = defaultStandaloneRoot();
  const configPath = defaultStandaloneConfigPath(root);
  let config = loadStandaloneConfig(configPath);

  let explicitMode: StandaloneSourceMode | undefined;
  let configure = false;
  let watchEnabled: boolean = config.preferences.proactiveWatch ?? true;
  let launchApp: string | undefined;
  let launchWinHelper: string | undefined;
  let logFilePath: string | undefined;
  let noCompanion = false;
  let jev = false;
  let startHidden = false;
  let playPid: number | undefined;
  let configMutated = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const next = args[i + 1];
    if (arg === "--linger-home" || arg === "--from-linger-home") {
      const homeArg =
        next && !next.startsWith("--") ? next : defaultLingerHomeDir();
      if (next && !next.startsWith("--")) i += 1;
      explicitMode = "linger-home";
      config = { ...config, lingerHomeDir: homeArg };
      configMutated = true;
    } else if (arg === "--no-linger" || arg === "--standalone") {
      explicitMode = "standalone";
    } else if (arg === "--configure" || arg === "--config") {
      configure = true;
    } else if (arg === "--watch") {
      watchEnabled = true;
    } else if (arg === "--no-watch") {
      watchEnabled = false;
    } else if (arg === "--provider" && next) {
      if (next === "anthropic" || next === "openai-compatible") {
        config = { ...config, vision: { ...config.vision, provider: next } };
        configMutated = true;
      }
      i += 1;
    } else if (arg === "--base-url" && next) {
      config = { ...config, vision: { ...config.vision, baseUrl: next } };
      configMutated = true;
      i += 1;
    } else if (arg === "--model" && next) {
      config = { ...config, vision: { ...config.vision, model: next } };
      configMutated = true;
      i += 1;
    } else if (arg === "--api-key" && next) {
      config = { ...config, vision: { ...config.vision, apiKey: next } };
      configMutated = true;
      i += 1;
    } else if (arg === "--voice-mode" && next) {
      if (
        next === "local-live" ||
        next === "xai-live" ||
        next === "gpt-live" ||
        next === "gemini-live" ||
        next === "off"
      ) {
        config = { ...config, voice: { ...config.voice, backend: next } };
        configMutated = true;
      } else {
        throw new Error(`Unsupported --voice-mode: ${next}`);
      }
      i += 1;
    } else if (arg === "--xai-api-key" && next) {
      config = { ...config, voice: { ...config.voice, xaiApiKey: next } };
      configMutated = true;
      i += 1;
    } else if (arg === "--openai-api-key" && next) {
      config = { ...config, voice: { ...config.voice, openaiApiKey: next } };
      configMutated = true;
      i += 1;
    } else if (arg === "--gemini-api-key" && next) {
      config = { ...config, voice: { ...config.voice, geminiApiKey: next } };
      configMutated = true;
      i += 1;
    } else if (arg === "--mode" && next) {
      if (next === "drive" || next === "guide" || next === "dry-run") {
        config = {
          ...config,
          preferences: { ...config.preferences, mode: next },
        };
        configMutated = true;
      }
      i += 1;
    } else if (arg === "--launch" && next) {
      launchApp = next;
      i += 1;
    } else if (arg === "--jev") {
      jev = true;
    } else if (arg === "--autoplay-pid") {
      if (!next || !/^[1-9][0-9]{0,8}$/u.test(next))
        throw new Error("Expected a foreground process ID");
      playPid = Number(next);
      i += 1;
    } else if (arg === "--start-hidden") {
      startHidden = true;
    } else if (arg === "--launch-win" && next) {
      launchWinHelper = next;
      i += 1;
    } else if (arg === "--log-file" && next) {
      logFilePath = path.resolve(next);
      i += 1;
    } else if (arg === "--no-companion") {
      noCompanion = true;
    }
  }

  if (
    playPid &&
    (!jev ||
      noCompanion ||
      process.platform !== "darwin" ||
      config.preferences.mode !== "drive")
  )
    throw new Error("Autoplay requires macOS, Drive and --jev");
  if (logFilePath) {
    try {
      mkdirSync(path.dirname(logFilePath), { recursive: true, mode: 0o700 });
      if (existsSync(logFilePath) && statSync(logFilePath).size > 10 * 1024 * 1024) {
        renameSync(logFilePath, `${logFilePath}.1`);
      }
    } catch {
      // ignore log dir/rotation errors
    }
  }
  const writeOut = (text: string, stream: "stdout" | "stderr"): void => {
    if (logFilePath) {
      try {
        appendFileSync(logFilePath, text, "utf8");
      } catch {
        // ignore log write errors
      }
    }
    if (stream === "stdout") {
      process.stdout.write(text);
    } else {
      process.stderr.write(text);
    }
  };

  const pidFilePath = path.join(root, "standalone.pid");
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(pidFilePath, `${process.pid}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // ignore pidfile errors
  }

  let inventory = discoverLingerHomeInventory(config.lingerHomeDir);
  const sourceMode = resolveStandaloneSourceMode({ explicitMode, inventory });

  // Interactive setup when explicitly requested or when standalone mode has no BYOK yet.
  const hasVision =
    sourceMode === "linger-home"
      ? Boolean(
          inventory.byok ||
          inventory.localVision ||
          (config.vision.baseUrl && config.vision.model),
        )
      : Boolean(
          (config.vision.baseUrl ||
            env.SKYDIVE_BASE_URL?.trim() ||
            env.OPENAI_BASE_URL?.trim()) &&
          (config.vision.model || env.SKYDIVE_MODEL?.trim()),
        );

  if ((configure || !hasVision) && process.stdin.isTTY) {
    config = await promptInteractiveConfig(
      config,
      sourceMode === "linger-home" && inventory.byok
        ? { baseUrl: inventory.byok.baseUrl, model: inventory.byok.model }
        : undefined,
    );
    configMutated = true;
  }

  if (configMutated) {
    saveStandaloneConfig(config, configPath);
  }

  // Local voice setup:
  // - In linger-home mode: auto-wake Linger's SenseVoice sidecar; fallback to standalone download if not installed.
  // - In standalone mode: auto-download standalone SenseVoice + Silero VAD if missing!
  let managedAsr: ManagedLocalAsr | undefined;
  if (config.voice.backend === "local-live") {
    if (sourceMode === "linger-home" && inventory.speechInstalled) {
      const wake = await wakeLingerSpeechSidecar(config.lingerHomeDir);
      process.stderr.write(`[skydive] Linger SenseVoice: ${wake.detail}\n`);
      inventory = discoverLingerHomeInventory(config.lingerHomeDir);
    }

    const needStandaloneAsr = sourceMode === "standalone" || !inventory.stt;
    if (needStandaloneAsr) {
      let voiceStatus = await queryStandaloneVoiceStatus(
        root,
        config.lingerHomeDir,
      );
      if (!voiceStatus.ready) {
        process.stderr.write(
          "[skydive] 未检测到本地语音模型，开始自动下载 SenseVoice + Silero VAD...\n",
        );
        const setup = await runSetupStandaloneVoice(root, config.lingerHomeDir);
        process.stderr.write(
          `[skydive] 语音模型下载${setup.ok ? "完成" : "失败"}: ${setup.detail}\n`,
        );
        if (setup.ok) {
          voiceStatus = await queryStandaloneVoiceStatus(
            root,
            config.lingerHomeDir,
          );
        }
      }
      if (voiceStatus.ready) {
        managedAsr = await startManagedStandaloneAsr(root, voiceStatus);
      }
    }
  }

  const storageDir = path.join(root, "storage");
  mkdirSync(storageDir, { recursive: true, mode: 0o700 });

  let provision = buildStandaloneProvision({
    sourceMode,
    config,
    env,
    storageDir,
    inventory,
    managedAsr,
  });

  writeOut(
    `${formatStartupSummary({
      sourceMode,
      inventory,
      provision,
      voiceBackend: config.voice.backend,
      managedAsrUrl: managedAsr?.baseUrl,
    })}\n`,
    "stderr",
  );

  const logger: SkydiveLogger = {
    info: (event, fields) =>
      writeOut(
        `${JSON.stringify({ ts: new Date().toISOString(), level: "info", event, ...(fields ?? {}) })}\n`,
        "stderr",
      ),
    warn: (event, fields) =>
      writeOut(
        `${JSON.stringify({ ts: new Date().toISOString(), level: "warn", event, ...(fields ?? {}) })}\n`,
        "stderr",
      ),
    error: (event, fields) =>
      writeOut(
        `${JSON.stringify({ ts: new Date().toISOString(), level: "error", event, ...(fields ?? {}) })}\n`,
        "stderr",
      ),
  };

  const resolvedApp = noCompanion
    ? undefined
    : (launchApp ?? autoDiscoverMacCompanionApp());
  const companion = resolvedApp
    ? path.resolve(
        resolvedApp,
        "Contents",
        "MacOS",
        path.basename(resolvedApp) === "LingerSkydive.app"
          ? "linger-skydive"
          : "LingerSkydiveOverlay",
      )
    : undefined;

  const navigation: { score?: import("@linger-skydive/core").JevScorer } = {};
  if (jev) {
    // A cold model start must never block the original voice / vision loop.
    logger.info("skydive.jev.starting");
    void import("./logits.js")
      .then(({ createJevScorer }) => createJevScorer())
      .then((score) => {
        navigation.score = score;
        logger.info("skydive.jev.ready");
      })
      .catch(() => logger.warn("skydive.jev.unavailable"));
  }
  const resolvedWinHelper = noCompanion
    ? undefined
    : launchWinHelper
      ? path.resolve(launchWinHelper)
      : autoDiscoverWinCompanionExe(env);
  if (resolvedWinHelper && !existsSync(resolvedWinHelper)) {
    throw new Error(
      `Missing Windows companion executable: ${resolvedWinHelper}`,
    );
  }
  const stdioTransport = resolvedWinHelper
    ? new StdioCompanionTransport({
        executablePath: resolvedWinHelper,
        args: ["--stdio"],
        logger,
      })
    : undefined;

  const engine = new LiveSkydiveHost({
    ...(jev
      ? {
          navigation: {
            ...(companion && process.platform === "darwin"
              ? { lookup: createScreenTextLookup(companion) }
              : {}),
            score: (task, signal) => {
              if (!navigation.score) throw new Error("Jev is not ready.");
              return navigation.score(task, signal);
            },
          },
        }
      : {}),
    storagePath: storageDir,
    ...(stdioTransport ? { transport: stdioTransport } : {}),
    allowHardwareVerifiedSpeakerFullDuplex: Boolean(
      (companion && process.platform === "darwin") || stdioTransport,
    ),
    idleCaptureHibernateMs: 0,
    params: {
      fastTurnMaxActions: 1,
      slowMaxTokens: 6144,
      contextWindowTokens: 131_072,
    },
    shellRunner: createSafeBashRunner({ defaultCwd: os.homedir() }),
    logger,
    settingsDefaults: {
      mode: provision.preferences.mode,
      launcherShortcut: provision.preferences.launcherShortcut,
      opensWithVoice:
        config.voice.backend !== "off" &&
        (config.preferences.opensWithVoice ?? true),
      spokenRepliesEnabled: config.preferences.spokenReplies ?? false,
      provider: provision.visionModel?.provider ?? "openai-compatible",
      modelName: provision.visionModel?.model ?? "unconfigured",
      baseUrl: provision.visionModel?.baseUrl ?? "",
      supportsVision: true,
    },
    settings: {
      mode: provision.preferences.mode,
      launcherShortcut: provision.preferences.launcherShortcut,
      opensWithVoice:
        config.voice.backend !== "off" &&
        (config.preferences.opensWithVoice ?? true),
      spokenRepliesEnabled: config.preferences.spokenReplies ?? false,
      ...(provision.visionModel
        ? {
            provider: provision.visionModel.provider,
            modelName: provision.visionModel.model,
            baseUrl: provision.visionModel.baseUrl,
            supportsVision: true,
          }
        : {}),
    },
    modelConfigResolver: () => buildProvisionModelConfig(provision),
    voiceConfigResolver: () => buildProvisionVoiceConfig(provision),
  });
  engine.setProactiveWatchEnabled(watchEnabled);

  let loggedFirstMicChunk = false;
  engine.on("permissions", (status: unknown) => {
    logger.info("skydive.standalone.permissions", { status });
  });
  engine.on("micState", (data: unknown) => {
    logger.info("skydive.standalone.mic_state", { data });
  });
  engine.on("micAudio", () => {
    if (!loggedFirstMicChunk) {
      loggedFirstMicChunk = true;
      logger.info("skydive.standalone.mic_audio_streaming", { active: true });
    }
  });
  engine.on("voiceTranscript", (text: unknown) => {
    logger.info("skydive.standalone.voice_transcript", { text });
  });

  let bridge: Awaited<ReturnType<typeof startSettingsSocket>> | undefined;
  let hostIpc: Awaited<ReturnType<typeof startHostIpcServer>> | undefined;
  let child: ChildProcess | undefined;

  try {
    const socketPath = await engine.start();
    if (
      env.SKYDIVE_SETTINGS_ENABLED === "1" ||
      (companion && env.SKYDIVE_SETTINGS_ENABLED !== "0")
    ) {
      bridge = await startSettingsSocket(engine, {
        standaloneSettings: true,
        reloadStandaloneConfig: async () => {
          const refreshedConfig = loadStandaloneConfig(configPath);
          config = refreshedConfig;
          const nextInv = discoverLingerHomeInventory(
            refreshedConfig.lingerHomeDir,
          );
          const nextSource = resolveStandaloneSourceMode({
            explicitMode,
            inventory: nextInv,
          });
          provision = buildStandaloneProvision({
            sourceMode: nextSource,
            config: refreshedConfig,
            env,
            storageDir,
            inventory: nextInv,
            managedAsr,
          });
          engine.updateSetting("mode", refreshedConfig.preferences.mode);
          engine.updateSetting(
            "launcherShortcut",
            refreshedConfig.preferences.launcherShortcut,
          );
          engine.updateSetting(
            "opensWithVoice",
            String(
              refreshedConfig.voice.backend !== "off" &&
                (refreshedConfig.preferences.opensWithVoice ?? true),
            ),
          );
          engine.updateSetting(
            "spokenRepliesEnabled",
            String(refreshedConfig.preferences.spokenReplies ?? false),
          );
          engine.setProactiveWatchEnabled(
            refreshedConfig.preferences.proactiveWatch ?? false,
          );
          if (provision.visionModel) {
            engine.updateSetting("provider", provision.visionModel.provider);
            engine.updateSetting("modelName", provision.visionModel.model);
            engine.updateSetting("baseUrl", provision.visionModel.baseUrl);
          }
          await engine.reconfigureModelAdapter();
          await engine.reconfigureVoice(buildProvisionVoiceConfig(provision));
          logger.info("skydive.standalone.config_reloaded", {
            visionModel: provision.visionModel?.model ?? null,
            visionBaseUrl: provision.visionModel?.baseUrl ?? null,
            voiceBackend: refreshedConfig.voice.backend,
            mode: refreshedConfig.preferences.mode,
          });
        },
      });
    }
    hostIpc = await startHostIpcServer(engine, {
      initialProvision: provision,
      onProvisionUpdated: (next) => {
        provision = next;
      },
      onOpenLauncher: () => {
        openLauncherUi(bridge, engine);
      },
    });

    const hasManagedCompanion = Boolean(companion || stdioTransport);
    const announce = () => {
      // A background restart must not reopen the mic after the user closed it.
      if (hasManagedCompanion && !startHidden) {
        engine.open();
      }
      writeOut(
        `${JSON.stringify({
          event: "ready",
          mode: sourceMode,
          vision_model: provision.visionModel?.model ?? null,
          vision_base_url: provision.visionModel?.baseUrl ?? null,
          voice_backend: config.voice.backend,
          speech_ready: Boolean(
            provision.speech.enabled &&
            (provision.speech.stt || provision.speech.realtime),
          ),
          companion_app: resolvedApp ?? resolvedWinHelper ?? null,
          companion_pid: child?.pid ?? stdioTransport?.pid ?? null,
          host_ipc_socket: hostIpc?.socketPath,
        })}\n`,
        "stdout",
      );
    };

    await new Promise<void>((done, fail) => {
      let detachStdio: (() => void) | undefined;
      let stopped = false;
      const stop = (error?: Error) => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        engine.off("companionAuthenticated", connected);
        detachStdio?.();
        if (error) fail(error);
        else done();
      };
      const shutdown = () => stop();
      const timer = hasManagedCompanion
        ? setTimeout(
            () => stop(new Error("Native companion did not connect")),
            15_000,
          )
        : undefined;
      const connected = () => {
        clearTimeout(timer);
        announce();
        if (playPid) {
          const expected = playPid;
          void (async () => {
            engine.wakeCapture("autonomous_request");
            const f = (await engine.frameStore.waitFresh(Date.now(), 2200))
              .frame;
            if (
              engine.isRunning ||
              !f ||
              f.secureInput ||
              f.capturePid !== expected ||
              Date.now() - f.ts > 650
            ) {
              logger.info("skydive.autoplay.unavailable", {
                frame: !!f,
                owner: f?.capturePid,
                display: f?.activeDisplayId,
              });
              return;
            }
            await engine.runTurn("自己玩", { expectedControlPid: expected });
          })().catch(() => logger.warn("skydive.autoplay.failed"));
        }
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      if (!hasManagedCompanion) {
        announce();
        return;
      }
      if (stdioTransport) {
        detachStdio = bindStdioCompanionLifecycle({
          transport: stdioTransport,
          engine,
          onConnected: connected,
          onDisconnect: () => stop(),
          onError: (err) => stop(err),
        });
        return;
      }
      child = spawn(companion!, [], {
        stdio: ["pipe", "ignore", "inherit"],
        env: {
          HOME: env.HOME,
          TMPDIR: env.TMPDIR,
          USER: env.USER,
          LANG: env.LANG,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          SKYDIVE_CONTROL_SOCKET: socketPath,
          SKYDIVE_CONTROL_TOKEN_FD: "0",
          SKYDIVE_PARENT_PID: String(process.pid),
          SKYDIVE_STANDALONE_SETTINGS: "1",
          ...(jev ? { SKYDIVE_AX_NAVIGATION: "1" } : {}),
          ...bridge?.environment,
        },
      });
      child.once("error", stop);
      child.once("exit", (code) =>
        stop(
          code === 0
            ? undefined
            : new Error("macOS companion exited unexpectedly"),
        ),
      );
      child.stdin?.once("error", stop);
      engine.once("companionAuthenticated", connected);
      child.stdin?.end(engine.authToken);
    });
  } finally {
    managedAsr?.stop();
    await hostIpc?.close().catch(() => undefined);
    await bridge?.close().catch(() => undefined);
    await engine.stop("shutdown").catch(() => undefined);
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    closeAllCodexAppServers();
    try {
      rmSync(pidFilePath, { force: true });
    } catch {
      // ignore
    }
  }
}
