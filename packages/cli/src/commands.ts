import { existsSync, rmSync } from "node:fs";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  SkydiveControlClient,
  SkydiveEngine,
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
  });

  const received: HostToCompanionMessage[] = [];
  client.on("message", (msg: HostToCompanionMessage) => {
    received.push(msg);
  });

  try {
    await client.connect(true);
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
          confirm_id: msg.data.confirm_id,
          approved: true,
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
    ok: major >= 22,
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
  const logger = createStructuredLogger(true);

  const engine = new SkydiveEngine({
    socketPath: opts.socketPath,
    authToken: opts.authToken,
    awaitCommandResults: true,
    logger,
    settings: {
      mode: opts.mode,
      ...(env.SKYDIVE_LOCAL_LIVE === "1"
        ? { voiceMode: "local-live" as const }
        : {}),
      provider: opts.provider,
      modelName:
        opts.model ?? (opts.provider === "fake" ? "fake-v1" : "gpt-4.1"),
      baseUrl: opts.baseUrl ?? "",
      supportsVision:
        opts.supportsVision ??
        (opts.provider === "fake" ||
          opts.provider === "openai" ||
          opts.provider === "anthropic" ||
          opts.provider === "gemini" ||
          opts.provider === "codex-cli"),
    },
    modelConfigResolver: (settings) => ({
      provider: settings.provider,
      model: settings.modelName,
      apiKey: opts.apiKey,
      localThinkingControl,
      baseUrl: settings.baseUrl || undefined,
      supportsVision: settings.supportsVision,
    }),
  });

  const socketPath = await engine.start();
  const readyLine: Record<string, unknown> = {
    event: "ready",
    socket_path: socketPath,
    mode: opts.mode,
    provider: opts.provider,
  };
  if (opts.printToken) {
    readyLine.token = engine.authToken;
  }
  process.stdout.write(`${JSON.stringify(readyLine)}\n`);

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      resolve();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
  try {
    await engine.stop("shutdown");
  } finally {
    // The CLI owns the process. An individual engine can share its model server.
    closeAllCodexAppServers();
  }
}
