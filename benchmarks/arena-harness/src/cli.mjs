#!/usr/bin/env node
/**
 * Clean-room Black-Box Interactive Arena Benchmark Harness CLI.
 *
 * Usage:
 *   node benchmarks/arena-harness/src/cli.mjs \
 *     --mode verify|run|live-eval|desktop-app \
 *     --arena-root <path> \
 *     --lang zh|en \
 *     --profile mic-parity|sys-audio \
 *     --seed live-01 \
 *     --runs 3 \
 *     --out <report.json>
 */

import { parseAx } from "../../shared/chromium-ax.mjs";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

// Allow Node's native TypeScript loader to resolve NodeNext `.js` relative
// specifiers inside `benchmarks/arena-harness/src/` to their sibling `.ts` files.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      if (parentDir === SRC_DIR) {
        const tsCandidate = path.resolve(
          parentDir,
          specifier.slice(0, -3) + ".ts",
        );
        if (existsSync(tsCandidate)) {
          return {
            url: pathToFileURL(tsCandidate).href,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  ARENA_TASK_CATALOG,
  DEFAULT_RUNS_PER_TASK,
  OFFICIAL_ARENA_SEED,
  isArenaLocale,
  isArenaRunProfile,
} = await import("./catalog.ts");

const { isExternalNetworkUrl, runArenaEvaluation, verifyArenaAssetsOffline } =
  await import("./runner.ts");

const {
  DEFAULT_BYOK_CONFIG_PATH,
  DEFAULT_LADDER_LIVE_EVAL_MAX_STEPS,
  DEFAULT_LADDER_LIVE_EVAL_TASK_TIMEOUT_MS,
  DEFAULT_LIVE_EVAL_ARENA_MODE,
  DEFAULT_LIVE_EVAL_AUDIO_MODE,
  DEFAULT_LIVE_EVAL_MAX_STEPS,
  DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS,
  DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS,
  createPlaywrightLiveEvalBrowser,
  resolveSystemChromiumExecutable,
  resolveVlmEndpointConfig,
  runArenaLiveEval,
} = await import("./live-eval.ts");

const {
  DEFAULT_LINGER_MAC_LOG_DIR,
  createPlaywrightDesktopAppBrowser,
  runArenaDesktopAppEval,
} = await import("./desktop-app.ts");

function printHelp() {
  const lines = [
    "Interactive Arena Black-Box Benchmark Harness",
    "",
    "Usage:",
    "  node benchmarks/arena-harness/src/cli.mjs [options]",
    "",
    "Options:",
    "  --mode <verify|run|live-eval|desktop-app> Execution mode (default: verify)",
    "  --arena-root <path>            Read-only external Arena directory or index.html (or ARENA_ROOT env)",
    "  --lang, --locale <zh|en>       Benchmark UI locale (default: zh)",
    "  --profile <mic-parity|sys-audio> Audio capture profile (default: mic-parity)",
    `  --seed <seed>                  Deterministic arena seed (default: ${OFFICIAL_ARENA_SEED})`,
    `  --runs <count>                 Repeated trials per task for --mode run (default: ${DEFAULT_RUNS_PER_TASK})`,
    "  --tasks <A1,B1,...>            Comma-separated task codes or IDs (default: all 13 tasks)",
    "  --model <modelId>              Model identifier (overrides BYOK model_id in live-eval)",
    "  --byok-config <path>           BYOK v2 credentials JSON for --mode live-eval",
    "  --base-url <url>               OpenAI-compatible VLM base URL for --mode live-eval",
    "  --api-key <key>                VLM API key for --mode live-eval (never logged)",
    `  --audio-mode <acoustic-live|manifest-oracle> Audio perception pipeline in live-eval (default: ${DEFAULT_LIVE_EVAL_AUDIO_MODE})`,
    `  --arena-mode <ladder|single>   Arena level progression mode in live-eval (default: ${DEFAULT_LIVE_EVAL_ARENA_MODE}; ladder defaults to ${DEFAULT_LADDER_LIVE_EVAL_MAX_STEPS} steps / ${DEFAULT_LADDER_LIVE_EVAL_TASK_TIMEOUT_MS}ms unless overridden)`,
    "  --stt-base-url <url>           Optional OpenAI-compatible STT base URL for --audio-mode acoustic-live (auto-starts local SenseVoice if omitted)",
    "  --stt-model <modelId>          Optional STT model identifier for --stt-base-url",
    "  --stt-api-key <key>            Optional STT API key for --stt-base-url (never logged)",
    `  --max-steps <count>            Max VLM action steps per task in live-eval (single default: ${DEFAULT_LIVE_EVAL_MAX_STEPS}, ladder default: ${DEFAULT_LADDER_LIVE_EVAL_MAX_STEPS})`,
    `  --step-timeout-ms <ms>         Per-step VLM timeout in live-eval (default: ${DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS})`,
    `  --task-timeout-ms <ms>         Per-task timeout in live-eval / desktop-app (single default: ${DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS}, ladder default: ${DEFAULT_LADDER_LIVE_EVAL_TASK_TIMEOUT_MS})`,
    `  --linger-log-dir <dir>         Linger desktop log directory for --mode desktop-app (default: ${DEFAULT_LINGER_MAC_LOG_DIR})`,
    "  --capsule-shortcut <option+space|cmd+shift+space> Skydive capsule hotkey for --mode desktop-app (default: option+space)",
    "  --hardware <label>             Hardware descriptor for scorecard metadata",
    "  --agent-cmd <command>          Black-box agent command for --mode run (reads task JSON on stdin)",
    "  --out, --out-json <report.json> Write JSON output report to path (must be outside --arena-root)",
    "  --out-md <report.md>           Write Markdown summary table to path (must be outside --arena-root)",
    "  --headless                     Force headless Chromium launch",
    "  --headed                       Force headed Chromium window",
    "  --ax <on|off>                  Chromium AX in live-eval (default: on)",
    "  --trace                        Save per-task diagnostics (live-eval with JSON output)",
    "  -h, --help                     Show this help message",
    "",
    `Catalog: ${ARENA_TASK_CATALOG.length} tasks (${ARENA_TASK_CATALOG.map((t) => t.code).join(", ")})`,
  ];
  process.stdout.write(lines.join("\n") + "\n");
}

function parseArgs(argv, env) {
  const options = {
    mode: "verify",
    arenaRoot: env.ARENA_ROOT ?? "",
    lang: "zh",
    profile: "mic-parity",
    seed: OFFICIAL_ARENA_SEED,
    runs: DEFAULT_RUNS_PER_TASK,
    tasks: undefined,
    model: env.SKYDIVE_MODEL ?? "unspecified",
    modelExplicit: Boolean(env.SKYDIVE_MODEL),
    byokConfig: env.SKYDIVE_BYOK_CONFIG ?? "",
    baseUrl: env.SKYDIVE_BASE_URL ?? "",
    apiKey: "",
    audioMode: env.SKYDIVE_AUDIO_MODE ?? DEFAULT_LIVE_EVAL_AUDIO_MODE,
    arenaMode: env.SKYDIVE_ARENA_MODE ?? DEFAULT_LIVE_EVAL_ARENA_MODE,
    sttBaseUrl: env.SKYDIVE_STT_BASE_URL ?? "",
    sttModel: env.SKYDIVE_STT_MODEL ?? "",
    sttApiKey: env.SKYDIVE_STT_API_KEY ?? "",
    maxSteps: DEFAULT_LIVE_EVAL_MAX_STEPS,
    maxStepsExplicit: false,
    stepTimeoutMs: DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS,
    taskTimeoutMs: DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS,
    taskTimeoutMsExplicit: false,
    lingerLogDir: env.LINGER_LOG_DIR ?? DEFAULT_LINGER_MAC_LOG_DIR,
    capsuleShortcut: "option+space",
    hardware: `${os.platform()}-${os.arch()} (${os.cpus().length} cores)`,
    agentCmd: env.ARENA_AGENT_CMD ?? "",
    out: "",
    outJson: "",
    outMd: "",
    headless: undefined,
    ax: "on",
    trace: false,
    help: false,
  };

  const requireValue = (flag, index) => {
    const val = argv[index + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for flag ${flag}`);
    }
    return val;
  };

  const parsePositiveInt = (flag, raw) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(
        `Invalid ${flag} value "${raw}": expected positive integer.`,
      );
    }
    return parsed;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--ax":
        options.ax = parseAx(requireValue(arg, i));
        i += 1;
        break;
      case "--trace":
        options.trace = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--mode":
        options.mode = requireValue(arg, i);
        i += 1;
        break;
      case "--arena-root":
        options.arenaRoot = requireValue(arg, i);
        i += 1;
        break;
      case "--lang":
      case "--locale":
        options.lang = requireValue(arg, i);
        i += 1;
        break;
      case "--profile":
        options.profile = requireValue(arg, i);
        i += 1;
        break;
      case "--seed":
        options.seed = requireValue(arg, i);
        i += 1;
        break;
      case "--runs":
        options.runs = parsePositiveInt(arg, requireValue(arg, i));
        i += 1;
        break;
      case "--tasks": {
        const raw = requireValue(arg, i);
        options.tasks = raw
          .split(",")
          .map((token) => token.trim())
          .filter(Boolean);
        i += 1;
        break;
      }
      case "--model":
        options.model = requireValue(arg, i);
        options.modelExplicit = true;
        i += 1;
        break;
      case "--byok-config":
        options.byokConfig = requireValue(arg, i);
        i += 1;
        break;
      case "--base-url":
        options.baseUrl = requireValue(arg, i);
        i += 1;
        break;
      case "--api-key":
        options.apiKey = requireValue(arg, i);
        i += 1;
        break;
      case "--audio-mode": {
        const modeVal = requireValue(arg, i).trim().toLowerCase();
        if (modeVal !== "acoustic-live" && modeVal !== "manifest-oracle") {
          throw new Error(
            `Invalid --audio-mode "${modeVal}". Expected "acoustic-live" or "manifest-oracle".`,
          );
        }
        options.audioMode = modeVal;
        i += 1;
        break;
      }
      case "--arena-mode": {
        const arenaModeVal = requireValue(arg, i).trim().toLowerCase();
        if (arenaModeVal !== "ladder" && arenaModeVal !== "single") {
          throw new Error(
            `Invalid --arena-mode "${arenaModeVal}". Expected "ladder" or "single".`,
          );
        }
        options.arenaMode = arenaModeVal;
        i += 1;
        break;
      }
      case "--stt-base-url":
        options.sttBaseUrl = requireValue(arg, i);
        i += 1;
        break;
      case "--stt-model":
        options.sttModel = requireValue(arg, i);
        i += 1;
        break;
      case "--stt-api-key":
        options.sttApiKey = requireValue(arg, i);
        i += 1;
        break;
      case "--max-steps":
        options.maxSteps = parsePositiveInt(arg, requireValue(arg, i));
        options.maxStepsExplicit = true;
        i += 1;
        break;
      case "--step-timeout-ms":
        options.stepTimeoutMs = parsePositiveInt(arg, requireValue(arg, i));
        i += 1;
        break;
      case "--task-timeout-ms":
        options.taskTimeoutMs = parsePositiveInt(arg, requireValue(arg, i));
        options.taskTimeoutMsExplicit = true;
        i += 1;
        break;
      case "--linger-log-dir":
        options.lingerLogDir = requireValue(arg, i);
        i += 1;
        break;
      case "--capsule-shortcut": {
        const shortcut = requireValue(arg, i).trim().toLowerCase();
        if (shortcut !== "option+space" && shortcut !== "cmd+shift+space") {
          throw new Error(
            `Invalid --capsule-shortcut "${shortcut}". Expected "option+space" or "cmd+shift+space".`,
          );
        }
        options.capsuleShortcut = shortcut;
        i += 1;
        break;
      }
      case "--hardware":
        options.hardware = requireValue(arg, i);
        i += 1;
        break;
      case "--agent-cmd":
        options.agentCmd = requireValue(arg, i);
        i += 1;
        break;
      case "--out":
        options.out = requireValue(arg, i);
        i += 1;
        break;
      case "--out-json":
        options.outJson = requireValue(arg, i);
        i += 1;
        break;
      case "--out-md":
        options.outMd = requireValue(arg, i);
        i += 1;
        break;
      case "--headless":
        options.headless = true;
        break;
      case "--headed":
        options.headless = false;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (
    options.mode !== "verify" &&
    options.mode !== "run" &&
    options.mode !== "live-eval" &&
    options.mode !== "desktop-app"
  ) {
    throw new Error(
      `Invalid --mode "${options.mode}". Expected "verify", "run", "live-eval", or "desktop-app".`,
    );
  }
  if (!isArenaLocale(options.lang)) {
    throw new Error(`Invalid --lang "${options.lang}". Expected "zh" or "en".`);
  }
  if (!isArenaRunProfile(options.profile)) {
    throw new Error(
      `Invalid --profile "${options.profile}". Expected "mic-parity" or "sys-audio".`,
    );
  }
  if (options.headless === undefined) {
    options.headless =
      options.mode === "verify" || options.mode === "live-eval";
  }
  if (
    options.mode === "live-eval" &&
    options.arenaMode === "ladder" &&
    !options.maxStepsExplicit
  ) {
    options.maxSteps = DEFAULT_LADDER_LIVE_EVAL_MAX_STEPS;
  }
  if (
    options.mode === "live-eval" &&
    options.arenaMode === "ladder" &&
    !options.taskTimeoutMsExplicit
  ) {
    options.taskTimeoutMs = DEFAULT_LADDER_LIVE_EVAL_TASK_TIMEOUT_MS;
  }

  return options;
}

function resolveArenaPaths(arenaRootInput) {
  if (!arenaRootInput || !arenaRootInput.trim()) {
    throw new Error(
      "Missing external arena directory. Pass --arena-root <path> or set ARENA_ROOT.",
    );
  }
  const resolved = path.resolve(arenaRootInput);
  if (!existsSync(resolved)) {
    throw new Error(`Arena path does not exist: ${resolved}`);
  }
  const stat = statSync(resolved);
  if (stat.isFile()) {
    return {
      arenaDir: path.dirname(resolved),
      indexHtmlPath: resolved,
    };
  }
  const indexHtmlPath = path.join(resolved, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(
      `Arena directory "${resolved}" does not contain index.html.`,
    );
  }
  return {
    arenaDir: resolved,
    indexHtmlPath,
  };
}

function assertOutsideArenaRoot(outputPath, arenaDir) {
  if (!outputPath) {
    return;
  }
  const resolvedOut = path.resolve(outputPath);
  const resolvedArena = path.resolve(arenaDir);
  const relative = path.relative(resolvedArena, resolvedOut);
  if (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  ) {
    throw new Error(
      `Refusing to write output "${resolvedOut}" inside read-only arenaRoot "${resolvedArena}".`,
    );
  }
}

function readArenaCommitSha(arenaDir) {
  try {
    return execFileSync(
      "git",
      ["-C", arenaDir, "rev-parse", "--short", "HEAD"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
  } catch {
    return "unknown";
  }
}

async function loadOptionalPlaywright() {
  const customPath = process.env.PLAYWRIGHT_MODULE_PATH?.trim();
  const candidates = customPath
    ? [pathToFileURL(path.resolve(customPath)).href, "playwright"]
    : ["playwright"];
  let lastErr;
  for (const specifier of candidates) {
    try {
      const mod = await import(specifier);
      return mod.default ?? mod;
    } catch (err) {
      lastErr = err;
    }
  }
  const code =
    lastErr && typeof lastErr === "object" && "code" in lastErr
      ? String(lastErr.code)
      : "";
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
    process.stderr.write(
      [
        "Playwright is not installed in this repository (optional runtime dependency).",
        "Install Playwright in a separate scratch environment or set PLAYWRIGHT_MODULE_PATH:",
        "  npm install --no-save playwright && npx playwright install chromium",
        "",
      ].join("\n"),
    );
    process.exit(2);
  }
  throw lastErr;
}

async function createPlaywrightDriver(playwright, headless) {
  const existingChrome = resolveSystemChromiumExecutable(process.env);
  const launchOpts = {
    headless,
    args: [
      "--enable-unsafe-swiftshader",
      "--autoplay-policy=no-user-gesture-required",
    ],
    ...(existingChrome ? { executablePath: existingChrome } : {}),
  };
  const browser = await playwright.chromium.launch(launchOpts);
  const context = await browser.newContext({
    offline: true,
    viewport: { width: 1366, height: 768 },
  });
  const page = await context.newPage();

  let requests = [];
  let websockets = [];
  let requestFailures = [];
  let pageErrors = [];

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = req.url();
    if (isExternalNetworkUrl(url)) {
      requests.push({
        url,
        method: req.method(),
        resourceType: req.resourceType(),
        kind: "request",
      });
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });

  page.on("request", (req) => {
    requests.push({
      url: req.url(),
      method: req.method(),
      resourceType: req.resourceType(),
      kind: "request",
    });
  });

  page.on("websocket", (ws) => {
    websockets.push(ws.url());
  });

  page.on("requestfailed", (req) => {
    const errorText = req.failure()?.errorText ?? "failed";
    if (errorText === "net::ERR_ABORTED" && req.url().startsWith("file://")) {
      return;
    }
    requestFailures.push({
      url: req.url(),
      errorText,
    });
  });

  page.on("pageerror", (error) => {
    pageErrors.push({
      message: error.message,
      stack: error.stack,
    });
  });

  const resolveLocator = async (selector) => {
    const topLoc = page.locator(selector).first();
    if ((await topLoc.count()) > 0 && (await topLoc.isVisible())) {
      return topLoc;
    }
    const cupFrame = page.locator("#cupGame");
    if ((await cupFrame.count()) > 0 && (await cupFrame.isVisible())) {
      const inner = page.frameLocator("#cupGame").locator(selector).first();
      if ((await inner.count()) > 0) {
        return inner;
      }
    }
    return topLoc;
  };

  return {
    async goto(url) {
      await page.goto(url, { waitUntil: "load" });
    },
    async setViewportSize() {
      await page.setViewportSize({ width: 1366, height: 768 });
    },
    async isVisible(selector) {
      const loc = await resolveLocator(selector);
      try {
        if (await loc.isVisible()) return true;
        if (selector === "#agentGuide") {
          await loc.waitFor({ state: "visible", timeout: 2500 });
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },
    async click(selector) {
      const loc = await resolveLocator(selector);
      await loc.click();
      await page.waitForTimeout(80);
    },
    async fill(selector, value) {
      const loc = await resolveLocator(selector);
      await loc.fill(value);
    },
    async selectOption(selector, value) {
      const loc = await resolveLocator(selector);
      await loc.selectOption(value);
    },
    async textContent(selector) {
      const loc = await resolveLocator(selector);
      try {
        if ((await loc.count()) === 0) return null;
        return await loc.textContent({ timeout: 1500 });
      } catch {
        return null;
      }
    },
    async inputValue(selector) {
      const loc = await resolveLocator(selector);
      return loc.inputValue({ timeout: 1500 });
    },
    async count(selector) {
      return page.locator(selector).count();
    },
    async getViewportMetrics() {
      return page.evaluate(() => {
        const stage = globalThis.document.querySelector("#stage");
        if (stage && stage.scrollWidth > 0 && stage.scrollHeight > 0) {
          return {
            viewportWidth: globalThis.innerWidth,
            viewportHeight: globalThis.innerHeight,
            scrollWidth: stage.scrollWidth,
            scrollHeight: stage.scrollHeight,
          };
        }
        return {
          viewportWidth: globalThis.innerWidth,
          viewportHeight: globalThis.innerHeight,
          scrollWidth: Math.min(
            globalThis.document.documentElement.scrollWidth,
            1010,
          ),
          scrollHeight: Math.min(
            globalThis.document.documentElement.scrollHeight,
            570,
          ),
        };
      });
    },
    async captureFrame() {
      return page.screenshot({ type: "png" });
    },
    async getDiagnostics() {
      return {
        requests: [...requests],
        websockets: [...websockets],
        requestFailures: [...requestFailures],
        pageErrors: [...pageErrors],
      };
    },
    async resetDiagnostics() {
      requests = [];
      websockets = [];
      requestFailures = [];
      pageErrors = [];
    },
    async close() {
      await context.close();
      await browser.close();
    },
  };
}

function createSubprocessAgentSession(commandLine) {
  return {
    runTask(input) {
      return new Promise((resolve, reject) => {
        const child = spawn(commandLine, {
          shell: true,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...process.env,
            ARENA_TASK_CODE: input.task.code,
            ARENA_TASK_ID: input.task.id,
            ARENA_PROFILE: input.profile,
            ARENA_LOCALE: input.locale,
            ARENA_SEED: input.seed,
            ARENA_TRIAL_INDEX: String(input.trialIndex),
          },
        });

        let stdout = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString();
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code !== 0) {
            resolve({
              status: "error",
              error: `Black-box agent command exited with status ${String(code)}`,
            });
            return;
          }
          const trimmed = stdout.trim();
          if (trimmed.startsWith("{")) {
            try {
              const parsed = JSON.parse(trimmed);
              resolve(parsed);
              return;
            } catch {
              // Fall through to completed status.
            }
          }
          resolve({ status: "completed" });
        });

        child.stdin.end(
          JSON.stringify({
            task: input.task,
            trialIndex: input.trialIndex,
            totalTrials: input.totalTrials,
            prompt: input.prompt,
            locale: input.locale,
            seed: input.seed,
            profile: input.profile,
            viewport: input.viewport,
          }),
        );
      });
    },
  };
}

function writeOutputFile(filePath, content) {
  const resolved = path.resolve(filePath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, content, "utf8");
}

async function main() {
  const options = parseArgs(process.argv.slice(2), process.env);
  if (options.help) {
    printHelp();
    return;
  }

  const { arenaDir, indexHtmlPath } = resolveArenaPaths(options.arenaRoot);
  const jsonOutputPath = options.outJson || options.out;
  if (options.trace && (options.mode !== "live-eval" || !jsonOutputPath))
    throw new Error("--trace requires --mode live-eval and --out-json");
  assertOutsideArenaRoot(jsonOutputPath, arenaDir);
  assertOutsideArenaRoot(options.outMd, arenaDir);

  if (options.mode === "desktop-app") {
    const playwright = await loadOptionalPlaywright();
    const browserFactory = await createPlaywrightDesktopAppBrowser(playwright);

    const report = await runArenaDesktopAppEval({
      arenaRoot: arenaDir,
      browserFactory,
      taskCodes: options.tasks,
      lang: options.lang,
      seed: options.seed,
      modelLabel: options.modelExplicit
        ? options.model
        : "/Applications/Linger.app (live)",
      taskTimeoutMs: options.taskTimeoutMs,
      lingerLogDir: options.lingerLogDir,
      capsuleShortcut: options.capsuleShortcut,
      onTaskStart(task, logPath) {
        process.stderr.write(
          `[desktop-app] starting ${task.code} (${task.id}) [dim=${task.dimension}]${logPath ? ` tailing=${logPath}` : " (no Linger log found yet)"}...\n`,
        );
      },
      onTaskComplete(res) {
        const snap = res.runtimeSnapshot;
        const snapNote = snap
          ? ` profile=${snap.activeProviderProfile} dualTurns=${snap.dualGearTurns} slow=${snap.slowGearCalls} frames=${snap.framesIngested}`
          : "";
        process.stderr.write(
          `[desktop-app] finished ${res.taskId}: passed=${String(res.passed)} score=${String(res.score ?? "-")} steps=${res.stepsTaken} duration=${Math.round(res.durationMs)}ms${snapNote}${res.error ? ` error=${res.error}` : ""}\n`,
        );
      },
    });

    if (jsonOutputPath) {
      writeOutputFile(jsonOutputPath, JSON.stringify(report, null, 2) + "\n");
    }
    if (options.outMd) {
      writeOutputFile(options.outMd, report.markdown);
    }

    process.stdout.write(report.markdown + "\n");
    process.exitCode = report.offlineViolations.length === 0 ? 0 : 1;
    return;
  }

  if (options.mode === "live-eval") {
    const inferredByokPath =
      !options.byokConfig &&
      !options.baseUrl &&
      !process.env.OPENAI_BASE_URL &&
      existsSync(DEFAULT_BYOK_CONFIG_PATH)
        ? DEFAULT_BYOK_CONFIG_PATH
        : options.byokConfig;

    const vlm = resolveVlmEndpointConfig({
      byokConfigPath: inferredByokPath || undefined,
      baseUrl: options.baseUrl || undefined,
      model: options.modelExplicit ? options.model : undefined,
      apiKey: options.apiKey || undefined,
      env: process.env,
    });

    const playwright = await loadOptionalPlaywright();
    const browserFactory = await createPlaywrightLiveEvalBrowser(playwright, {
      headless: options.headless,
      audioMode: options.audioMode,
    });

    const report = await runArenaLiveEval({
      ax: options.ax,
      ...(options.trace ? { traceReportPath: jsonOutputPath } : {}),
      arenaRoot: arenaDir,
      vlm,
      browserFactory,
      taskCodes: options.tasks,
      lang: options.lang,
      seed: options.seed,
      audioMode: options.audioMode,
      arenaMode: options.arenaMode,
      ...(options.sttBaseUrl ? { sttBaseUrl: options.sttBaseUrl } : {}),
      ...(options.sttModel ? { sttModel: options.sttModel } : {}),
      ...(options.sttApiKey ? { sttApiKey: options.sttApiKey } : {}),
      maxSteps: options.maxSteps,
      stepTimeoutMs: options.stepTimeoutMs,
      taskTimeoutMs: options.taskTimeoutMs,
      onTaskStart(task) {
        process.stderr.write(
          `[live-eval] starting ${task.code} (${task.id}) [dim=${task.dimension}, mode=${options.arenaMode}, audio=${options.audioMode}]...\n`,
        );
      },
      onTaskComplete(res) {
        const snap = res.runtimeSnapshot;
        const snapNote = snap
          ? ` profile=${snap.activeProviderProfile} slow=${snap.slowGearCalls} frames=${snap.framesIngested}`
          : "";
        process.stderr.write(
          `[live-eval] finished ${res.taskId}: passed=${String(res.passed)} score=${String(res.score ?? "-")} steps=${res.stepsTaken} actions=${res.actionsExecuted} dedup=${res.dedupedFrames} duration=${Math.round(res.durationMs)}ms${snapNote}${res.error ? ` error=${res.error}` : ""}\n`,
        );
      },
    });

    if (jsonOutputPath) {
      writeOutputFile(jsonOutputPath, JSON.stringify(report, null, 2) + "\n");
    }
    if (options.outMd) {
      writeOutputFile(options.outMd, report.markdown);
    }

    process.stdout.write(report.markdown + "\n");
    process.exitCode = report.offlineViolations.length === 0 ? 0 : 1;
    return;
  }

  if (options.mode === "run" && !options.agentCmd.trim()) {
    throw new Error(
      "Mode `run` requires --agent-cmd <command> (or ARENA_AGENT_CMD env var) to execute a black-box OS-level agent session.",
    );
  }

  const playwright = await loadOptionalPlaywright();
  const driver = await createPlaywrightDriver(playwright, options.headless);

  try {
    if (options.mode === "verify") {
      const result = await verifyArenaAssetsOffline(driver, indexHtmlPath, {
        seed: options.seed,
        locale: options.lang,
      });
      if (jsonOutputPath) {
        writeOutputFile(jsonOutputPath, JSON.stringify(result, null, 2) + "\n");
      }
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      process.exitCode = result.ok ? 0 : 1;
      return;
    }

    const arenaCommitSha = readArenaCommitSha(arenaDir);
    const agent = createSubprocessAgentSession(options.agentCmd);
    const report = await runArenaEvaluation({
      driver,
      agent,
      indexHtmlPath,
      profile: options.profile,
      locale: options.lang,
      seed: options.seed,
      runsPerTask: options.runs,
      taskCodes: options.tasks,
      arenaCommitSha,
      modelId: options.model,
      hardware: options.hardware,
      enforceOffline: true,
    });

    if (jsonOutputPath) {
      writeOutputFile(jsonOutputPath, JSON.stringify(report, null, 2) + "\n");
    }
    if (options.outMd) {
      writeOutputFile(options.outMd, report.markdown);
    }

    process.stdout.write(report.markdown + "\n");
    process.exitCode = report.offlineViolations.length === 0 ? 0 : 1;
  } finally {
    await driver.close();
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`arena-harness error: ${message}\n`);
  process.exitCode = 1;
});
