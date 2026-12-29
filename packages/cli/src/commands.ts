import { existsSync, lstatSync, rmSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { basename, posix, resolve, win32 } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  BINARY_KIND_JPEG,
  DEFAULT_IDLE_CAPTURE_HIBERNATE_MS,
  FakeModelAdapter,
  LiveSkydiveHost,
  hostVoiceIntentFromEnv,
  SkydiveControlClient,
  StdioCompanionTransport,
  buildProvisionModelConfig,
  buildProvisionVoiceConfig,
  parseHostProvisionPayload,
  startHostIpcServer,
  startSettingsSocket,
  closeAllCodexAppServers,
  createSecureSocketDir,
  isWindowsNamedPipePath,
  type HostToCompanionMessage,
  type SkydiveHostProvisionPayload,
  type SkydiveLogger,
  type SkydiveMode,
  type SkydiveModelProvider,
} from "@linger-skydive/core";
import {
  bindStdioCompanionLifecycle,
  openLauncherUi,
} from "./companion-launcher.js";

export interface DemoCheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DemoReport {
  readonly ok: boolean;
  readonly checks: readonly DemoCheckResult[];
}

function createStructuredLogger(verbose: boolean): SkydiveLogger {
  const write =
    (level: string) =>
    (event: string, fields?: Record<string, unknown>): void => {
      if (!verbose && level === "info") return;
      process.stderr.write(
        `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...(fields ?? {}) })}\n`,
      );
    };
  return {
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  };
}

export async function runDemo(
  options: { readonly verbose?: boolean } = {},
): Promise<DemoReport> {
  const checks: DemoCheckResult[] = [];
  const logger = createStructuredLogger(Boolean(options.verbose));
  const engine = new LiveSkydiveHost({
    logger,
    settings: { mode: "dry-run", provider: "fake", modelName: "fake-v1" },
    params: { fastTurnMaxActions: 8 },
  });

  const socketPath = await engine.start();
  const client = new SkydiveControlClient({
    socketPath,
    authToken: engine.authToken,
    appVersion: "0.1.0-demo",
    capabilities: ["safety_guardian_v1"],
  });

  const received: HostToCompanionMessage[] = [];
  client.on("message", (msg: HostToCompanionMessage) => {
    received.push(msg);
    if (msg.type === "computer.commands") {
      client.sendJson("computer.command.results", {
        cmd_id: msg.data.cmd_id,
        ok: true,
        status: "succeeded",
        code: "ok",
      });
    }
  });

  try {
    await client.connect(true);
    // The scripted companion represents an authorized desktop.
    client.sendJson("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "denied",
      relaunch_required: false,
    });
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error("Timed out waiting for session.created"));
      }, 2_000);
      const checkInterval = setInterval(() => {
        if (received.some((m) => m.type === "session.created")) {
          clearTimeout(deadline);
          clearInterval(checkInterval);
          resolve();
        }
      }, 10);
    });

    checks.push({
      name: "uds_auth_and_session",
      ok: true,
      detail: `Authenticated over ${socketPath}`,
    });

    client.sendJson("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1440,
      height: 900,
      scale: 2,
      active_display_rect: [0, 0, 1440, 900],
      displays: [
        { display_id: 1, rect: [0, 0, 1440, 900], scale: 2, is_active: true },
      ],
      frontmost_bundle_id: "com.example.demo",
      frontmost_app: "DemoApp",
      cursor: { x: 100, y: 100 },
    });
    client.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    client.sendJson("ax.elements", {
      table_id: "tbl-1",
      frame_seq: 1,
      target_bundle_id: "com.example.demo",
      target_pid: 4242,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXButton",
          name: "Submit",
          bounds: [200, 200, 120, 40],
          actions: ["AXPress"],
        },
        {
          n: 2,
          role: "AXSecureTextField",
          name: "Password",
          value: "secret",
          bounds: [200, 260, 200, 32],
          actions: [],
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));

    const axCount = engine.frameRing.latestAx?.elements.length ?? 0;
    checks.push({
      name: "media_and_ax_sanitization",
      ok: engine.frameRing.size === 1 && axCount === 1,
      detail: `frames=${engine.frameRing.size}, sanitized_ax=${axCount}`,
    });

    // Dry-run check with confirm-triggering line ("would_confirm" without blocking)
    const fastOrSlow = (lines: readonly string[]) =>
      new FakeModelAdapter({
        scriptedLines(input) {
          return input.purpose === "slow_json"
            ? [
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              ]
            : lines;
        },
      });

    engine.setModelAdapter(
      fastOrSlow([
        'say "Previewing dry-run plan."',
        "move 500 400",
        "press cmd+delete",
        "click 500 400 left",
        'done "Dry-run plan finished"',
      ]),
    );
    const dryRunResult = await engine.runTurn("preview delete");
    const dryRunWouldConfirm = dryRunResult.records.some(
      (r) =>
        r.command.verb === "press" &&
        r.verdict.outcome === "would_confirm" &&
        r.executed,
    );
    checks.push({
      name: "dry_run_would_confirm",
      ok: dryRunResult.ok && dryRunWouldConfirm,
      detail: `records=${dryRunResult.records.length}, would_confirm=${String(dryRunWouldConfirm)}`,
    });

    // Guide mode check: acting verb refused fail-closed
    engine.updateSetting("mode", "guide");
    engine.setModelAdapter(
      fastOrSlow([
        'say "Look at the button."',
        'label 500 400 "Submit"',
        "click 500 400 left",
        'done "Guide complete"',
      ]),
    );
    const guideResult = await engine.runTurn("show me submit");
    const blockedClick = guideResult.records.find(
      (r) => r.command.verb === "click",
    );
    checks.push({
      name: "guide_mode_fail_closed",
      ok:
        blockedClick?.verdict.outcome === "block" &&
        blockedClick.executed === false,
      detail: `click_outcome=${blockedClick?.verdict.outcome ?? "missing"}`,
    });

    // Drive mode check: serial GUI execution with receipt ack
    engine.updateSetting("mode", "drive");
    engine.setModelAdapter(
      fastOrSlow([
        "move 300 300",
        "click 500 400 left",
        'done "Drive complete"',
      ]),
    );

    const driveResult = await engine.runTurn("execute drive actions");

    const executedVerbs = driveResult.records
      .filter((r) => r.executed && r.command.category === "acting")
      .map((r) => r.command.verb);
    checks.push({
      name: "drive_mode_receipt_execution",
      ok: driveResult.ok && executedVerbs.join(",") === "move,click",
      detail: `executed=[${executedVerbs.join(",")}]`,
    });

    // Settings round-trip check
    client.sendJson("settings.get", { request_id: "demo-req-1" });
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error("Timed out waiting for settings.response"));
      }, 2_000);
      const timer = setInterval(() => {
        if (
          received.some(
            (m) =>
              m.type === "settings.response" &&
              m.data.request_id === "demo-req-1" &&
              (m.data.sections?.length ?? 0) > 0,
          )
        ) {
          clearTimeout(deadline);
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    checks.push({
      name: "settings_roundtrip",
      ok: true,
      detail: `sections=${engine.getSettings().length}`,
    });
  } finally {
    await client.close();
    await engine.stop("shutdown");
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

export interface DoctorCheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checks: readonly DoctorCheckResult[];
}

export function runDoctor(env: NodeJS.ProcessEnv): DoctorReport {
  const checks: DoctorCheckResult[] = [];

  const major = Number(process.versions.node.split(".")[0] ?? 0);
  checks.push({
    name: "node_runtime",
    ok: major >= 22 && !!process.getBuiltinModule?.("node:sqlite"),
    detail: `node=${process.versions.node}`,
  });

  try {
    const loc = createSecureSocketDir();
    const byteLen = Buffer.byteLength(loc.socketPath, "utf8");
    rmSync(loc.dirPath, { recursive: true, force: true });
    const isWinPipe = isWindowsNamedPipePath(loc.socketPath);
    checks.push({
      name: "uds_0700_socket_dir",
      ok: isWinPipe ? byteLen <= 256 : byteLen <= 103,
      detail: isWinPipe
        ? `verified windows named pipe, pipe_path_bytes=${byteLen}`
        : `verified 0700 dir, socket_path_bytes=${byteLen}`,
    });
  } catch (error) {
    checks.push({
      name: "uds_0700_socket_dir",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const companionBin = env.SKYDIVE_COMPANION_BIN;
  if (companionBin) {
    checks.push({
      name: "companion_binary",
      ok: existsSync(companionBin),
      detail: companionBin,
    });
  } else {
    checks.push({
      name: "companion_binary",
      ok: true,
      detail:
        "not configured (set SKYDIVE_COMPANION_BIN to check native bundle)",
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

export interface ServeCliOptions {
  readonly socketPath?: string;
  readonly launcherShortcut?: string;
  readonly launchApp?: string;
  readonly launchWinHelper?: string;
  readonly authToken?: string;
  readonly provider: SkydiveModelProvider;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly mode: SkydiveMode;
  readonly supportsVision?: boolean;
  readonly printToken: boolean;
  readonly provisionStdin: boolean;
  readonly hostIpc: boolean;
  readonly proactiveWatch: boolean;
}

const VALID_PROVIDERS = new Set<SkydiveModelProvider>([
  "fake",
  "openai",
  "anthropic",
  "gemini",
  "openai-compatible",
  "codex-cli",
]);

const VALID_MODES = new Set<SkydiveMode>([
  "dry-run",
  "background",
  "drive",
  "guide",
]);

export function parseServeOptions(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ServeCliOptions {
  let socketPath = env.SKYDIVE_SOCKET;
  let authToken = env.SKYDIVE_TOKEN;
  let rawProvider = env.SKYDIVE_PROVIDER ?? "fake";
  let model = env.SKYDIVE_MODEL;
  let baseUrl = env.SKYDIVE_BASE_URL;
  let rawMode = env.SKYDIVE_MODE ?? "dry-run";
  let launcherShortcut = env.SKYDIVE_LAUNCHER_SHORTCUT;
  let launchApp: string | undefined;
  let launchWinHelper: string | undefined;
  let supportsVision: boolean | undefined;
  let printToken = false;
  let provisionStdin = false;
  let hostIpc = false;
  let proactiveWatch = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const next = args[i + 1];
    if (arg === "--socket" && next) {
      socketPath = next;
      i += 1;
    } else if (arg === "--token" && next) {
      authToken = next;
      i += 1;
    } else if (arg === "--provider" && next) {
      rawProvider = next;
      i += 1;
    } else if (arg === "--model" && next) {
      model = next;
      i += 1;
    } else if (arg === "--base-url" && next) {
      baseUrl = next;
      i += 1;
    } else if (arg === "--mode" && next) {
      rawMode = next;
      i += 1;
    } else if (arg === "--launcher-shortcut") {
      if (!next?.trim() || next.startsWith("--"))
        throw new Error("--launcher-shortcut requires a key combination");
      launcherShortcut = next.trim();
      i += 1;
    } else if (arg === "--launch") {
      if (!next || next.startsWith("--") || !next.endsWith(".app"))
        throw new Error("--launch requires a macOS companion .app path");
      launchApp = next;
      i += 1;
    } else if (arg === "--launch-win") {
      if (!next || next.startsWith("--"))
        throw new Error(
          "--launch-win requires a Windows helper executable path",
        );
      launchWinHelper = next;
      i += 1;
    } else if (arg === "--vision") {
      supportsVision = true;
    } else if (arg === "--no-vision") {
      supportsVision = false;
    } else if (arg === "--print-token") {
      printToken = true;
    } else if (arg === "--provision-stdin") {
      provisionStdin = true;
    } else if (arg === "--host-ipc") {
      hostIpc = true;
    } else if (arg === "--proactive-watch") {
      proactiveWatch = true;
    } else if (arg === "--no-proactive-watch") {
      proactiveWatch = false;
    }
  }

  if (!VALID_PROVIDERS.has(rawProvider as SkydiveModelProvider)) {
    throw new Error(`Unsupported provider: ${rawProvider}`);
  }
  if (!VALID_MODES.has(rawMode as SkydiveMode)) {
    throw new Error(`Unsupported mode: ${rawMode}`);
  }
  const provider = rawProvider as SkydiveModelProvider;
  const mode = rawMode as SkydiveMode;

  const apiKey =
    provider === "openai"
      ? env.OPENAI_API_KEY
      : provider === "anthropic"
        ? env.ANTHROPIC_API_KEY
        : provider === "gemini"
          ? env.GEMINI_API_KEY
          : provider === "openai-compatible"
            ? env.OPENAI_API_KEY
            : undefined;

  return {
    socketPath,
    launcherShortcut,
    launchApp,
    launchWinHelper,
    authToken,
    provider,
    model,
    baseUrl,
    apiKey,
    mode,
    supportsVision,
    printToken,
    provisionStdin,
    hostIpc,
    proactiveWatch,
  };
}

export function serveSettings(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  opts: ServeCliOptions,
) {
  const explicitProvider =
    args.includes("--provider") || !!env.SKYDIVE_PROVIDER;
  const defaults = {
    mode: opts.mode,
    provider: opts.provider,
    modelName: opts.model ?? (opts.provider === "fake" ? "fake-v1" : "gpt-4.1"),
    baseUrl: opts.baseUrl ?? "",
    supportsVision:
      opts.supportsVision ?? opts.provider !== "openai-compatible",
  };
  return {
    settingsDefaults: defaults,
    settings: {
      ...(explicitProvider ? { provider: defaults.provider } : {}),
      ...(opts.launcherShortcut
        ? { launcherShortcut: opts.launcherShortcut }
        : {}),
      ...(args.includes("--mode") || env.SKYDIVE_MODE
        ? { mode: defaults.mode }
        : {}),
      ...(opts.model !== undefined || explicitProvider
        ? { modelName: defaults.modelName }
        : {}),
      ...(opts.baseUrl !== undefined || explicitProvider
        ? { baseUrl: defaults.baseUrl }
        : {}),
      ...(opts.supportsVision !== undefined || explicitProvider
        ? { supportsVision: defaults.supportsVision }
        : {}),
    },
  };
}

export async function reviewPending(
  engine: LiveSkydiveHost,
  ask: (summary: string) => Promise<string>,
) {
  const memory = engine.memory;
  if (!memory) throw new Error("Session memory is unavailable");
  for (const action of memory.pendingActions()) {
    if (engine.isRunning || memory.currentTaskId)
      throw new Error("TASK_RUNNING");
    const answer = (await ask(action.summary)).trim().toLowerCase();
    if (engine.isRunning || memory.currentTaskId)
      throw new Error("TASK_RUNNING");
    if (answer === "yes") memory.resolveAction(action.id, "executed");
    else if (answer === "no") memory.resolveAction(action.id, "not_executed");
  }
}

export function defaultStorageDirectory(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): string {
  if (platform === "win32") {
    const data =
      env.APPDATA && win32.isAbsolute(env.APPDATA)
        ? env.APPDATA
        : win32.join(home, "AppData", "Roaming");
    return win32.join(data, "LingerSkydive", "skydive-account");
  }
  const data =
    platform === "darwin"
      ? posix.join(home, "Library", "Application Support")
      : env.XDG_DATA_HOME && posix.isAbsolute(env.XDG_DATA_HOME)
        ? env.XDG_DATA_HOME
        : posix.join(home, ".local", "share");
  return posix.join(data, "LingerSkydive", "skydive-account");
}

export function serveStorage(
  env: NodeJS.ProcessEnv,
  home = homedir(),
): { storagePath: string } | { dbPath: ":memory:" } {
  const path =
    env.SKYDIVE_STORAGE_PATH ??
    defaultStorageDirectory(env, process.platform, home);
  if (!path || path === ":memory:") return { dbPath: ":memory:" };
  const storagePath = resolve(path);
  // AccountDatabase creates absent directories with mode 0700. Never repair
  // or write through a pre-existing shared or redirected profile.
  const stat = lstatSync(storagePath, { throwIfNoEntry: false });
  if (
    stat &&
    (!stat.isDirectory() ||
      (process.platform !== "win32" &&
        (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)))
  )
    throw new Error("Unsafe Skydive storage directory");
  return { storagePath };
}

async function readProvisionFromStdin(): Promise<SkydiveHostProvisionPayload> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new Error("--provision-stdin expected a JSON payload on stdin");
  }
  return parseHostProvisionPayload(JSON.parse(raw));
}

export async function runServe(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const opts = parseServeOptions(args, env);
  let provision: SkydiveHostProvisionPayload | undefined;
  if (opts.provisionStdin) {
    provision = await readProvisionFromStdin();
  }

  const companion = opts.launchApp
    ? resolve(
        opts.launchApp,
        "Contents",
        "MacOS",
        basename(opts.launchApp) === "LingerSkydive.app"
          ? "linger-skydive"
          : "LingerSkydiveOverlay",
      )
    : undefined;
  if (companion && !existsSync(companion))
    throw new Error("Missing macOS companion executable: " + companion);
  const winHelper = opts.launchWinHelper
    ? resolve(opts.launchWinHelper)
    : undefined;
  if (winHelper && !existsSync(winHelper))
    throw new Error("Missing Windows helper executable: " + winHelper);
  if (companion && winHelper)
    throw new Error("Cannot pass both --launch and --launch-win");

  const logger = createStructuredLogger(true);

  const storageConfig = provision
    ? serveStorage({ ...env, SKYDIVE_STORAGE_PATH: provision.storageDir })
    : serveStorage(env);

  const stdioTransport = winHelper
    ? new StdioCompanionTransport({
        executablePath: winHelper,
        args: ["--stdio"],
        authToken: opts.authToken,
        logger,
      })
    : undefined;

  let hostIpcHandle: Awaited<ReturnType<typeof startHostIpcServer>> | undefined;
  let requestGracefulShutdown: (() => void) | undefined;

  const engine = new LiveSkydiveHost({
    voiceIntent: hostVoiceIntentFromEnv(env),
    allowPlaywrightPool: !opts.hostIpc,
    ...storageConfig,
    ...(stdioTransport ? { transport: stdioTransport } : {}),
    allowHardwareVerifiedSpeakerFullDuplex: Boolean(
      (companion && process.platform === "darwin") || stdioTransport,
    ),
    idleCaptureHibernateMs:
      provision?.preferences.idleCaptureHibernateMs ??
      DEFAULT_IDLE_CAPTURE_HIBERNATE_MS,
    proactiveWatchEnabled:
      provision?.preferences.proactiveWatch ?? opts.proactiveWatch,
    onPermissionBlocked: (info) => {
      hostIpcHandle?.pushEvent("event.permission_blocked", info);
    },
    socketPath: opts.socketPath,
    authToken: opts.authToken,
    logger,
    ...(provision
      ? {
          settingsDefaults: {
            mode: provision.preferences.mode,
            launcherShortcut: provision.preferences.launcherShortcut,
            ...(provision.preferences.pointerSpeedMode
              ? { pointerSpeedMode: provision.preferences.pointerSpeedMode }
              : {}),
            ...(provision.preferences.customInstructions !== undefined
              ? { systemPrompt: provision.preferences.customInstructions }
              : {}),
            ...(provision.preferences.spokenRepliesEnabled !== undefined
              ? {
                  spokenRepliesEnabled:
                    provision.preferences.spokenRepliesEnabled,
                }
              : {}),
            provider: provision.visionModel?.provider ?? "openai-compatible",
            modelName: provision.visionModel?.model ?? "unconfigured",
            baseUrl: provision.visionModel?.baseUrl ?? "",
            supportsVision: provision.visionModel?.supportsVision ?? true,
            ...(provision.visionModel?.coordinateSpace
              ? { coordinateSpace: provision.visionModel.coordinateSpace }
              : {}),
          },
          settings: {
            mode: provision.preferences.mode,
            launcherShortcut: provision.preferences.launcherShortcut,
            ...(provision.preferences.pointerSpeedMode
              ? { pointerSpeedMode: provision.preferences.pointerSpeedMode }
              : {}),
            ...(provision.preferences.customInstructions !== undefined
              ? { systemPrompt: provision.preferences.customInstructions }
              : {}),
            ...(provision.preferences.spokenRepliesEnabled !== undefined
              ? {
                  spokenRepliesEnabled:
                    provision.preferences.spokenRepliesEnabled,
                }
              : {}),
            ...(provision.visionModel
              ? {
                  provider: provision.visionModel.provider,
                  modelName: provision.visionModel.model,
                  baseUrl: provision.visionModel.baseUrl,
                  supportsVision: provision.visionModel.supportsVision,
                  ...(provision.visionModel.coordinateSpace
                    ? { coordinateSpace: provision.visionModel.coordinateSpace }
                    : {}),
                }
              : {}),
          },
        }
      : serveSettings(args, env, opts)),
    modelConfigResolver: (settings) => {
      if (provision) {
        return buildProvisionModelConfig(provision);
      }
      return {
        provider: settings.provider,
        model: settings.modelName,
        apiKey: settings.provider === opts.provider ? opts.apiKey : undefined,
        baseUrl: settings.baseUrl || undefined,
        supportsVision: settings.supportsVision,
      };
    },
    ...(provision
      ? {
          voiceConfigResolver: () => buildProvisionVoiceConfig(provision!),
        }
      : {}),
  });

  if (args.includes("--review-pending")) {
    const prompt = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      await reviewPending(engine, (summary) =>
        prompt.question(
          "Did this action complete? " +
            JSON.stringify(summary) +
            " [yes/no/skip] ",
        ),
      );
    } finally {
      prompt.close();
    }
  }
  if (engine.memory?.hasPendingActions())
    process.stderr.write(
      "Verify unresolved actions using serve --review-pending before continuing.\n",
    );
  let bridge: Awaited<ReturnType<typeof startSettingsSocket>> | undefined;
  let child: ChildProcess | undefined;
  let ready = false;
  let guideSent = false;
  function showGuide() {
    if (companion && ready && !guideSent && bridge?.connected)
      guideSent = bridge.showGuide(true);
  }
  try {
    const socketPath = await engine.start();
    if (
      env.SKYDIVE_SETTINGS_ENABLED === "1" ||
      (companion && env.SKYDIVE_SETTINGS_ENABLED !== "0")
    )
      bridge = await startSettingsSocket(engine, {
        onReady: opts.hostIpc ? undefined : showGuide,
        relaunchAfterPermissions: opts.hostIpc
          ? () => {
              hostIpcHandle?.pushEvent("event.relaunch_requested", {
                reason: "permissions",
              });
            }
          : undefined,
      });
    if (opts.hostIpc) {
      const initialProvision: SkydiveHostProvisionPayload =
        provision ??
        parseHostProvisionPayload({
          schemaVersion: 1,
          storageDir:
            "storagePath" in storageConfig
              ? storageConfig.storagePath
              : ":memory:",
          speech: { enabled: false },
          preferences: {
            mode: opts.mode === "background" ? "drive" : opts.mode,
            launcherShortcut:
              opts.launcherShortcut ?? "CommandOrControl+Shift+Space",
            proactiveWatch: opts.proactiveWatch,
            idleCaptureHibernateMs: DEFAULT_IDLE_CAPTURE_HIBERNATE_MS,
          },
        });
      hostIpcHandle = await startHostIpcServer(engine, {
        initialProvision,
        onProvisionUpdated: (next) => {
          provision = next;
        },
        onOpenLauncher: () => {
          openLauncherUi(bridge, engine);
        },
        onShutdownRequested: () => {
          requestGracefulShutdown?.();
        },
      });
    }
    const hasManagedCompanion = Boolean(companion || winHelper);
    const announce = () => {
      ready = true;
      const readyLine: Record<string, unknown> = {
        event: "ready",
        socket_path: socketPath,
        mode: engine.getSettingsState().mode,
        provider: engine.getSettingsState().provider,
      };
      if (companion) {
        if (!opts.hostIpc) {
          engine.open();
          showGuide();
        }
        readyLine.companion_pid = child?.pid;
      } else if (stdioTransport) {
        readyLine.companion_pid = stdioTransport.pid;
      }
      if (hostIpcHandle) {
        readyLine.host_ipc_socket = hostIpcHandle.socketPath;
        readyLine.host_ipc_token = hostIpcHandle.authToken;
      }
      if (opts.printToken) {
        readyLine.token = engine.authToken;
        if (bridge) readyLine.settings = bridge.environment;
      }
      process.stdout.write(JSON.stringify(readyLine) + "\n");
    };
    await new Promise<void>((done, fail) => {
      let shuttingDown = false;
      let detachStdio: (() => void) | undefined;
      const stop = (error?: Error) => {
        if (shuttingDown && !error) return;
        shuttingDown = true;
        clearTimeout(timer);
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        engine.off("companionAuthenticated", connected);
        detachStdio?.();
        if (error) fail(error);
        else done();
      };
      const shutdown = () => stop();
      requestGracefulShutdown = shutdown;
      const timer = hasManagedCompanion
        ? setTimeout(
            () => stop(new Error("Native companion did not connect")),
            15000,
          )
        : undefined;
      const connected = () => {
        clearTimeout(timer);
        announce();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      if (!hasManagedCompanion) return announce();
      if (stdioTransport) {
        detachStdio = bindStdioCompanionLifecycle({
          transport: stdioTransport,
          engine,
          onConnected: connected,
          onDisconnect: () =>
            stop(
              shuttingDown
                ? undefined
                : new Error("Windows companion exited unexpectedly"),
            ),
          onError: (err) => stop(err),
        });
        return;
      }
      // The control token is read to EOF from stdin. Keep the host model
      // credentials out of the native process, arguments and ready event.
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
          SKYDIVE_HOST_APP_PATH: env.SKYDIVE_HOST_APP_PATH,
          SKYDIVE_HIDE_FROM_SCREEN_SHARING:
            env.SKYDIVE_HIDE_FROM_SCREEN_SHARING,
          ...bridge?.environment,
        },
      });
      child.once("error", stop);
      child.once("exit", (code) =>
        stop(
          ready && code === 0
            ? undefined
            : new Error("macOS companion exited unexpectedly"),
        ),
      );
      child.stdin?.once("error", stop);
      engine.once("companionAuthenticated", connected);
      child.stdin?.end(engine.authToken);
    });
  } finally {
    try {
      await hostIpcHandle?.close();
      await bridge?.close();
      await engine.stop("shutdown");
    } finally {
      // A healthy companion exits on session.stop. Bound cleanup for a
      // child that failed before it could authenticate.
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const owned = child;
        const timer = setTimeout(() => owned.kill("SIGTERM"), 1000);
        timer.unref();
        owned.once("exit", () => clearTimeout(timer));
      }
      closeAllCodexAppServers();
    }
  }
}
