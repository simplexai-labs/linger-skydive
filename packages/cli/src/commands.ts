import { existsSync, lstatSync, rmSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { basename, posix, resolve, win32 } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  SkydiveControlClient,
  SkydiveEngine,
  startSettingsSocket,
  closeAllCodexAppServers,
  createSecureSocketDir,
  type HostToCompanionMessage,
  type SkydiveLogger,
  type SkydiveMode,
  type SkydiveModelProvider,
} from "@open-skydive/core";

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
  const engine = new SkydiveEngine({
    logger,
    settings: { mode: "dry-run", provider: "fake", modelName: "fake-v1" },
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
    engine.setModelAdapter(
      new FakeModelAdapter({
        scriptedLines: [
          'say "Previewing dry-run plan."',
          "move 500 400",
          "press cmd+delete",
          "click 500 400 left",
          'done "Dry-run plan finished"',
        ],
      }),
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
      new FakeModelAdapter({
        scriptedLines: [
          'say "Look at the button."',
          'point 500 400 "Submit"',
          "click 500 400 left",
          'done "Guide complete"',
        ],
      }),
    );
    const guideResult = await engine.runTurn("show me submit");
    const blockedClick = guideResult.records.find(
      (r) => r.command.verb === "click",
    );
    checks.push({
      name: "guide_mode_fail_closed",
      ok:
        guideResult.ok &&
        blockedClick?.verdict.outcome === "block" &&
        blockedClick.executed === false,
      detail: `click_outcome=${blockedClick?.verdict.outcome ?? "missing"}`,
    });

    // Drive mode check: confirm queue serial ordering + Rule 1 hard deny
    engine.updateSetting("mode", "drive");
    engine.setModelAdapter(
      new FakeModelAdapter({
        scriptedLines: [
          "move 300 300",
          "press cmd+delete",
          "click 500 400 left",
          'type "rm$IFS-rf /"',
        ],
      }),
    );

    const confirmListener = (msg: HostToCompanionMessage): void => {
      if (msg.type === "confirm.request") {
        client.sendJson("confirm.response", {
          // This demo uses an in-process test client and never posts OS input.
          confirm_id: msg.data.confirm_id,
          check_id: msg.data.check_id,
          cmd_id: msg.data.cmd_id,
          source: "tab",
          approved: true,
          session_id: msg.data.session_id,
          turn_id: msg.data.turn_id,
          action_id: msg.data.action_id,
        });
      }
    };
    client.on("message", confirmListener);
    const driveResult = await engine.runTurn("confirm action");
    client.off("message", confirmListener);

    const executedVerbs = driveResult.records
      .filter((r) => r.executed)
      .map((r) => r.command.verb);
    const hardDenied = driveResult.records.find(
      (r) => r.command.verb === "type",
    );
    checks.push({
      name: "drive_confirm_queue_and_hard_deny",
      ok:
        !driveResult.ok &&
        driveResult.errorCode === "command_failed" &&
        executedVerbs.join(",") === "move,press,click" &&
        hardDenied?.verdict.outcome === "block",
      detail: `executed=[${executedVerbs.join(",")}], type_outcome=${hardDenied?.verdict.outcome ?? "missing"}`,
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
    checks.push({
      name: "uds_0700_socket_dir",
      ok: byteLen <= 103,
      detail: `verified 0700 dir, socket_path_bytes=${byteLen}`,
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
  readonly authToken?: string;
  readonly provider: SkydiveModelProvider;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly mode: SkydiveMode;
  readonly supportsVision?: boolean;
  readonly printToken: boolean;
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
  let supportsVision: boolean | undefined;
  let printToken = false;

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
    } else if (arg === "--vision") {
      supportsVision = true;
    } else if (arg === "--no-vision") {
      supportsVision = false;
    } else if (arg === "--print-token") {
      printToken = true;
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
    authToken,
    provider,
    model,
    baseUrl,
    apiKey,
    mode,
    supportsVision,
    printToken,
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
      ...(env.SKYDIVE_LOCAL_LIVE === "1"
        ? { voiceMode: "local-live" as const }
        : {}),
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
  engine: SkydiveEngine,
  ask: (summary: string) => Promise<string>,
) {
  const memory = engine.memory;
  if (!memory) throw new Error("Session memory is unavailable");
  for (const action of memory.pendingActions()) {
    if (engine.planner.isRunning || memory.currentTaskId)
      throw new Error("TASK_RUNNING");
    const answer = (await ask(action.summary)).trim().toLowerCase();
    if (engine.planner.isRunning || memory.currentTaskId)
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
    return win32.join(data, "OpenSkydive", "skydive-account");
  }
  const data =
    platform === "darwin"
      ? posix.join(home, "Library", "Application Support")
      : env.XDG_DATA_HOME && posix.isAbsolute(env.XDG_DATA_HOME)
        ? env.XDG_DATA_HOME
        : posix.join(home, ".local", "share");
  return posix.join(data, "OpenSkydive", "skydive-account");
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

export async function runServe(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const opts = parseServeOptions(args, env);
  const localThinkingControl = env.SKYDIVE_LOCAL_THINKING;
  if (
    localThinkingControl !== undefined &&
    localThinkingControl !== "qwen_chat_template" &&
    localThinkingControl !== "reasoning_effort_none" &&
    localThinkingControl !== "low" &&
    localThinkingControl !== "inherit"
  ) {
    throw new Error("Unsupported SKYDIVE_LOCAL_THINKING value");
  }
  const companion = opts.launchApp
    ? resolve(
        opts.launchApp,
        "Contents",
        "MacOS",
        basename(opts.launchApp) === "LingerSkydive.app"
          ? "linger-skydive"
          : "OpenSkydiveOverlay",
      )
    : undefined;
  if (companion && !existsSync(companion))
    throw new Error("Missing macOS companion executable: " + companion);
  const logger = createStructuredLogger(true);

  const engine = new SkydiveEngine({
    ...serveStorage(env),
    allowHardwareVerifiedSpeakerFullDuplex:
      !!companion && process.platform === "darwin",
    socketPath: opts.socketPath,
    authToken: opts.authToken,
    awaitCommandResults: true,
    logger,
    ...serveSettings(args, env, opts),
    // The standalone launcher explicitly selects system dictation. A failed
    // local sidecar must never silently switch to a different recognizer.
    ...(env.SKYDIVE_LOCAL_LIVE === "1"
      ? {
          voiceConfigResolver: (settings: {
            voiceMode: "off" | "push-to-talk" | "local-live" | "xai-live";
          }) => ({
            voiceMode: settings.voiceMode,
            fallbackTrack: "native" as const,
          }),
        }
      : {}),
    modelConfigResolver: (settings) => ({
      localThinkingControl,
      provider: settings.provider,
      model: settings.modelName,
      apiKey: settings.provider === opts.provider ? opts.apiKey : undefined,
      baseUrl: settings.baseUrl || undefined,
      supportsVision: settings.supportsVision,
    }),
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
      bridge = await startSettingsSocket(engine, { onReady: showGuide });
    const announce = () => {
      ready = true;
      const readyLine: Record<string, unknown> = {
        event: "ready",
        socket_path: socketPath,
        mode: engine.getSettingsState().mode,
        provider: engine.getSettingsState().provider,
      };
      if (companion) {
        engine.open();
        showGuide();
        readyLine.companion_pid = child?.pid;
      }
      if (opts.printToken) {
        readyLine.token = engine.authToken;
        if (bridge) readyLine.settings = bridge.environment;
      }
      process.stdout.write(JSON.stringify(readyLine) + "\n");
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
            15000,
          )
        : undefined;
      const connected = () => {
        clearTimeout(timer);
        announce();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      if (!companion) return announce();
      // The control token is read to EOF from stdin. Keep the host model
      // credentials out of the native process, arguments and ready event.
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
