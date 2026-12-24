import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LiveSkydiveHost,
  applyHostProvisionPayload,
  buildHostIpcStatusSnapshot,
  buildProvisionModelConfig,
  buildProvisionVoiceConfig,
  closeAllCodexAppServers,
  startHostIpcServer,
  startSettingsSocket,
  type SkydiveHostProvisionPayload,
  type SkydiveHostProvisionSpeech,
  type SkydiveLogger,
} from "@open-skydive/core";
import {
  buildProvisionFromLingerHome,
  defaultLingerHomeDir,
  discoverLingerHomeInventory,
  wakeLingerSpeechSidecar,
} from "./linger-home.js";
import {
  defaultStandaloneConfigPath,
  defaultStandaloneRoot,
  loadStandaloneConfig,
  redactStandaloneConfig,
  saveStandaloneConfig,
  startStandaloneSettingsUi,
  type StandaloneConfig,
} from "./standalone-ui.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const STANDALONE_VOICE_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "standalone-voice.py",
);

export interface StandaloneVoiceStatus {
  readonly ready: boolean;
  readonly venvReady: boolean;
  readonly modelReady: boolean;
  readonly venvPython: string;
  readonly modelDir: string;
}

export function queryStandaloneVoiceStatus(
  root = defaultStandaloneRoot(),
): Promise<StandaloneVoiceStatus> {
  if (!existsSync(STANDALONE_VOICE_SCRIPT)) {
    return Promise.resolve({
      ready: false,
      venvReady: false,
      modelReady: false,
      venvPython: "",
      modelDir: path.join(root, "models", "sensevoice"),
    });
  }
  return new Promise((resolve) => {
    execFile(
      "python3",
      [STANDALONE_VOICE_SCRIPT, "--root", root, "--status"],
      { timeout: 10_000 },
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
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  if (!existsSync(STANDALONE_VOICE_SCRIPT)) {
    return Promise.resolve({
      ok: false,
      detail: `Missing script: ${STANDALONE_VOICE_SCRIPT}`,
    });
  }
  return new Promise((resolve) => {
    const child = spawn(
      "python3",
      [STANDALONE_VOICE_SCRIPT, "--root", root, "--setup"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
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
    child.once("error", (e) =>
      resolve({ ok: false, detail: e.message }),
    );
    child.once("exit", (code) => {
      if (code === 0) {
        resolve({
          ok: true,
          detail: `SenseVoice & Silero VAD installed under ${root}`,
        });
      } else {
        resolve({
          ok: false,
          detail: (err || out || `exit code ${String(code)}`).trim().slice(-400),
        });
      }
    });
  });
}

interface ManagedLocalAsr {
  readonly baseUrl: string;
  readonly model: string;
  readonly stop: () => void;
}

async function startManagedStandaloneAsr(
  root: string,
  status: StandaloneVoiceStatus,
): Promise<ManagedLocalAsr | undefined> {
  if (!status.ready || !existsSync(status.venvPython)) return undefined;
  const child = spawn(
    status.venvPython,
    [STANDALONE_VOICE_SCRIPT, "--root", root, "--serve", "--port", "0"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return await new Promise<ManagedLocalAsr | undefined>((resolve) => {
    let buf = "";
    let settled = false;
    const done = (val: ManagedLocalAsr | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      done(undefined);
    }, 20_000);
    child.once("error", () => done(undefined));
    child.once("exit", () => done(undefined));
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (const line of buf.split("\n")) {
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
    });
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
  readonly config: StandaloneConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly storageDir: string;
  readonly managedAsr?: ManagedLocalAsr;
}): SkydiveHostProvisionPayload {
  const { config, env, storageDir, managedAsr } = options;
  const realtime = buildRealtimeFromConfig(config, env);
  const speechEnabled = config.voice.backend !== "off";

  if (config.sourceMode === "linger-home") {
    const inventory = discoverLingerHomeInventory(config.lingerHomeDir);
    return buildProvisionFromLingerHome({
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
  }

  const visionApiKey =
    config.vision.apiKey ||
    (config.vision.provider === "anthropic"
      ? env.ANTHROPIC_API_KEY?.trim()
      : env.OPENAI_API_KEY?.trim()) ||
    "";

  return {
    schemaVersion: 1,
    storageDir,
    ...(config.vision.baseUrl && config.vision.model
      ? {
          visionModel: {
            source: "byok",
            provider: config.vision.provider,
            baseUrl: config.vision.baseUrl,
            model: config.vision.model,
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
      "OpenSkydiveOverlay.app",
    ),
    "/Applications/Linger.app/Contents/Resources/skydive/native/LingerSkydive.app",
  ];
  return candidates.find((p) => existsSync(p));
}

function openUrlInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args =
    process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // Ignore if headless.
  }
}

export async function runStandalone(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const root = defaultStandaloneRoot();
  const configPath = defaultStandaloneConfigPath(root);
  let config = loadStandaloneConfig(configPath);

  let uiPort = 18790;
  let openBrowserOnStart = true;
  let launchApp: string | undefined;
  let noCompanion = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const next = args[i + 1];
    if (arg === "--from-linger-home") {
      const homeArg =
        next && !next.startsWith("--") ? next : defaultLingerHomeDir();
      if (next && !next.startsWith("--")) i += 1;
      config = { ...config, sourceMode: "linger-home", lingerHomeDir: homeArg };
    } else if (arg === "--standalone") {
      config = { ...config, sourceMode: "standalone" };
    } else if (arg === "--voice-mode" && next) {
      if (
        next === "local-live" ||
        next === "xai-live" ||
        next === "gpt-live" ||
        next === "gemini-live" ||
        next === "off"
      ) {
        config = {
          ...config,
          voice: { ...config.voice, backend: next },
        };
      } else {
        throw new Error(`Unsupported --voice-mode: ${next}`);
      }
      i += 1;
    } else if (arg === "--mode" && next) {
      if (next === "drive" || next === "guide" || next === "dry-run") {
        config = {
          ...config,
          preferences: { ...config.preferences, mode: next },
        };
      }
      i += 1;
    } else if (arg === "--ui-port" && next) {
      uiPort = Number(next) || 18790;
      i += 1;
    } else if (arg === "--no-open-ui") {
      openBrowserOnStart = false;
    } else if (arg === "--launch" && next) {
      launchApp = next;
      i += 1;
    } else if (arg === "--no-companion") {
      noCompanion = true;
    }
  }

  saveStandaloneConfig(config, configPath);

  // Mode 1: auto-wake Linger's installed SenseVoice sidecar if stopped.
  if (
    config.sourceMode === "linger-home" &&
    config.voice.backend === "local-live"
  ) {
    const wake = await wakeLingerSpeechSidecar(config.lingerHomeDir);
    process.stderr.write(
      `[standalone] Linger SenseVoice: ${wake.detail}\n`,
    );
  }

  // Mode 2: start managed standalone SenseVoice server if installed.
  let managedAsr: ManagedLocalAsr | undefined;
  const ensureManagedAsr = async () => {
    if (
      config.sourceMode !== "standalone" ||
      config.voice.backend !== "local-live"
    ) {
      return;
    }
    if (managedAsr) return;
    const st = await queryStandaloneVoiceStatus(root);
    if (st.ready) {
      managedAsr = await startManagedStandaloneAsr(root, st);
      if (managedAsr) {
        process.stderr.write(
          `[standalone] Local SenseVoice ASR ready at ${managedAsr.baseUrl}\n`,
        );
      }
    }
  };
  await ensureManagedAsr();

  const storageDir = path.join(root, "storage");
  mkdirSync(storageDir, { recursive: true, mode: 0o700 });

  let provision = buildStandaloneProvision({
    config,
    env,
    storageDir,
    managedAsr,
  });

  const logger: SkydiveLogger = {
    info: (event, fields) =>
      process.stderr.write(
        `${JSON.stringify({ ts: new Date().toISOString(), level: "info", event, ...(fields ?? {}) })}\n`,
      ),
    warn: (event, fields) =>
      process.stderr.write(
        `${JSON.stringify({ ts: new Date().toISOString(), level: "warn", event, ...(fields ?? {}) })}\n`,
      ),
    error: (event, fields) =>
      process.stderr.write(
        `${JSON.stringify({ ts: new Date().toISOString(), level: "error", event, ...(fields ?? {}) })}\n`,
      ),
  };

  const resolvedApp = noCompanion
    ? undefined
    : launchApp ?? autoDiscoverMacCompanionApp();
  const companion = resolvedApp
    ? path.resolve(
        resolvedApp,
        "Contents",
        "MacOS",
        path.basename(resolvedApp) === "LingerSkydive.app"
          ? "linger-skydive"
          : "OpenSkydiveOverlay",
      )
    : undefined;

  const engine = new LiveSkydiveHost({
    storagePath: storageDir,
    allowHardwareVerifiedSpeakerFullDuplex:
      !!companion && process.platform === "darwin",
    idleCaptureHibernateMs: 0,
    logger,
    settingsDefaults: {
      mode: provision.preferences.mode,
      launcherShortcut: provision.preferences.launcherShortcut,
      provider: provision.visionModel?.provider ?? "openai-compatible",
      modelName: provision.visionModel?.model ?? "unconfigured",
      baseUrl: provision.visionModel?.baseUrl ?? "",
      supportsVision: true,
    },
    settings: {
      mode: provision.preferences.mode,
      launcherShortcut: provision.preferences.launcherShortcut,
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

  let uiUrl = "";
  let bridge: Awaited<ReturnType<typeof startSettingsSocket>> | undefined;
  let hostIpc: Awaited<ReturnType<typeof startHostIpcServer>> | undefined;
  let uiServer:
    | Awaited<ReturnType<typeof startStandaloneSettingsUi>>
    | undefined;
  let child: ChildProcess | undefined;

  const applyLatestConfig = async () => {
    await ensureManagedAsr();
    provision = buildStandaloneProvision({
      config,
      env,
      storageDir,
      managedAsr,
    });
    await applyHostProvisionPayload(engine, provision);
  };

  try {
    const socketPath = await engine.start();
    bridge = await startSettingsSocket(engine, {
      openSettings: () => {
        if (uiUrl) openUrlInBrowser(uiUrl);
      },
    });
    hostIpc = await startHostIpcServer(engine, {
      initialProvision: provision,
      onProvisionUpdated: (next) => {
        provision = next;
      },
      onOpenLauncher: () => {
        bridge?.open();
      },
    });

    uiServer = await startStandaloneSettingsUi(
      {
        getState: async () => {
          const localVoice = await queryStandaloneVoiceStatus(root);
          const lingerInv =
            config.sourceMode === "linger-home"
              ? discoverLingerHomeInventory(config.lingerHomeDir)
              : undefined;
          return {
            config: redactStandaloneConfig(config),
            runtime: {
              ...buildHostIpcStatusSnapshot(engine, provision),
              voiceBackend: config.voice.backend,
              voiceActiveTrack: engine.getActiveVoiceTrack(),
              companionApp: resolvedApp ?? null,
              settingsUrl: uiUrl,
            },
            localVoice: { ...localVoice, running: Boolean(managedAsr) },
            ...(lingerInv
              ? {
                  lingerSummary: {
                    homeDir: lingerInv.homeDir,
                    byokModel: lingerInv.byok?.model ?? null,
                    byokBaseUrl: lingerInv.byok?.baseUrl ?? null,
                    localVisionModel: lingerInv.localVision?.model ?? null,
                    senseVoiceRunning: Boolean(lingerInv.stt),
                    senseVoiceUrl: lingerInv.stt?.baseUrl ?? null,
                    speechInstalled: lingerInv.speechInstalled,
                    ttsRunning: Boolean(lingerInv.tts),
                    sileroVadReady: Boolean(lingerInv.sileroVadPath),
                  },
                }
              : {}),
          };
        },
        updateConfig: async (patch) => {
          const pVision = (patch.vision ?? {}) as Partial<
            StandaloneConfig["vision"]
          >;
          const pVoice = (patch.voice ?? {}) as Partial<
            StandaloneConfig["voice"]
          >;
          const pPrefs = (patch.preferences ?? {}) as Partial<
            StandaloneConfig["preferences"]
          >;
          config = {
            sourceMode:
              patch.sourceMode === "linger-home" ||
              patch.sourceMode === "standalone"
                ? patch.sourceMode
                : config.sourceMode,
            lingerHomeDir:
              typeof patch.lingerHomeDir === "string" &&
              patch.lingerHomeDir.trim()
                ? patch.lingerHomeDir.trim()
                : config.lingerHomeDir,
            vision: {
              provider:
                pVision.provider === "anthropic" ||
                pVision.provider === "openai-compatible"
                  ? pVision.provider
                  : config.vision.provider,
              baseUrl:
                typeof pVision.baseUrl === "string"
                  ? pVision.baseUrl
                  : config.vision.baseUrl,
              model:
                typeof pVision.model === "string"
                  ? pVision.model
                  : config.vision.model,
              apiKey:
                typeof pVision.apiKey === "string" && pVision.apiKey.trim()
                  ? pVision.apiKey.trim()
                  : config.vision.apiKey,
            },
            voice: {
              backend:
                pVoice.backend === "local-live" ||
                pVoice.backend === "xai-live" ||
                pVoice.backend === "gpt-live" ||
                pVoice.backend === "gemini-live" ||
                pVoice.backend === "off"
                  ? pVoice.backend
                  : config.voice.backend,
              xaiApiKey:
                typeof pVoice.xaiApiKey === "string" && pVoice.xaiApiKey.trim()
                  ? pVoice.xaiApiKey.trim()
                  : config.voice.xaiApiKey,
              xaiVoice:
                typeof pVoice.xaiVoice === "string" && pVoice.xaiVoice.trim()
                  ? pVoice.xaiVoice.trim()
                  : config.voice.xaiVoice,
              openaiApiKey:
                typeof pVoice.openaiApiKey === "string" &&
                pVoice.openaiApiKey.trim()
                  ? pVoice.openaiApiKey.trim()
                  : config.voice.openaiApiKey,
              openaiModel:
                typeof pVoice.openaiModel === "string" &&
                pVoice.openaiModel.trim()
                  ? pVoice.openaiModel.trim()
                  : config.voice.openaiModel,
              openaiVoice:
                typeof pVoice.openaiVoice === "string" &&
                pVoice.openaiVoice.trim()
                  ? pVoice.openaiVoice.trim()
                  : config.voice.openaiVoice,
              geminiApiKey:
                typeof pVoice.geminiApiKey === "string" &&
                pVoice.geminiApiKey.trim()
                  ? pVoice.geminiApiKey.trim()
                  : config.voice.geminiApiKey,
              geminiModel:
                typeof pVoice.geminiModel === "string" &&
                pVoice.geminiModel.trim()
                  ? pVoice.geminiModel.trim()
                  : config.voice.geminiModel,
              geminiVoice:
                typeof pVoice.geminiVoice === "string" &&
                pVoice.geminiVoice.trim()
                  ? pVoice.geminiVoice.trim()
                  : config.voice.geminiVoice,
            },
            preferences: {
              mode:
                pPrefs.mode === "drive" ||
                pPrefs.mode === "guide" ||
                pPrefs.mode === "dry-run"
                  ? pPrefs.mode
                  : config.preferences.mode,
              launcherShortcut:
                typeof pPrefs.launcherShortcut === "string" &&
                pPrefs.launcherShortcut.trim()
                  ? pPrefs.launcherShortcut.trim()
                  : config.preferences.launcherShortcut,
            },
          };
          saveStandaloneConfig(config, configPath);
          await applyLatestConfig();
          return { ok: true, provision };
        },
        triggerSetupVoice: async () => {
          const res = await runSetupStandaloneVoice(root);
          if (res.ok) await applyLatestConfig();
          return res;
        },
        triggerWakeLingerSpeech: async () => {
          const res = await wakeLingerSpeechSidecar(config.lingerHomeDir);
          await applyLatestConfig();
          return { ok: res.woke, detail: res.detail };
        },
        openLauncher: () => {
          engine.open(undefined, true);
          bridge?.open();
        },
        stopSession: () => {
          engine.stopSession("user_stop");
        },
      },
      { port: uiPort },
    );
    uiUrl = uiServer.url;

    const announce = () => {
      if (companion) {
        engine.open();
      }
      process.stdout.write(
        `${JSON.stringify({
          event: "ready",
          mode: config.sourceMode,
          settings_url: uiUrl,
          vision_model: provision.visionModel?.model ?? null,
          voice_backend: config.voice.backend,
          speech_ready: Boolean(
            provision.speech.enabled &&
              (provision.speech.stt || provision.speech.realtime),
          ),
          companion_app: resolvedApp ?? null,
          companion_pid: child?.pid ?? null,
          host_ipc_socket: hostIpc?.socketPath,
        })}\n`,
      );
      if (openBrowserOnStart) openUrlInBrowser(uiUrl);
    };

    await new Promise<void>((done, fail) => {
      const stop = (error?: Error) => {
        clearTimeout(timer);
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        engine.off("companionAuthenticated", connected);
        if (error) fail(error);
        else done();
      };
      const shutdown = () => stop();
      const timer = companion
        ? setTimeout(
            () => stop(new Error("macOS companion did not connect")),
            15_000,
          )
        : undefined;
      const connected = () => {
        clearTimeout(timer);
        announce();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      if (!companion) {
        announce();
        return;
      }
      child = spawn(companion, [], {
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
    await uiServer?.close().catch(() => undefined);
    await hostIpc?.close().catch(() => undefined);
    await bridge?.close().catch(() => undefined);
    await engine.stop("shutdown").catch(() => undefined);
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    closeAllCodexAppServers();
  }
}
