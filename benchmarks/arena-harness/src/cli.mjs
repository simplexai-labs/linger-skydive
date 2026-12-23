#!/usr/bin/env node
/**
 * Clean-room Black-Box Interactive Arena Benchmark Harness CLI.
 *
 * Usage:
 *   node benchmarks/arena-harness/src/cli.mjs \
 *     --mode verify|run \
 *     --arena-root <path> \
 *     --lang zh|en \
 *     --profile mic-parity|sys-audio \
 *     --seed live-01 \
 *     --runs 3 \
 *     --out <report.json>
 */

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

function printHelp() {
  const lines = [
    "Interactive Arena Black-Box Benchmark Harness",
    "",
    "Usage:",
    "  node benchmarks/arena-harness/src/cli.mjs [options]",
    "",
    "Options:",
    "  --mode <verify|run>            Execution mode (default: verify)",
    "  --arena-root <path>            Read-only external Arena directory or index.html (or ARENA_ROOT env)",
    "  --lang, --locale <zh|en>       Benchmark UI locale (default: zh)",
    "  --profile <mic-parity|sys-audio> Audio capture profile (default: mic-parity)",
    `  --seed <seed>                  Deterministic arena seed (default: ${OFFICIAL_ARENA_SEED})`,
    `  --runs <count>                 Repeated trials per task (default: ${DEFAULT_RUNS_PER_TASK})`,
    "  --tasks <A1,B1,...>            Comma-separated task codes or IDs (default: all 13 tasks)",
    "  --model <modelId>              Model identifier for scorecard metadata",
    "  --hardware <label>             Hardware descriptor for scorecard metadata",
    "  --agent-cmd <command>          Black-box agent command for --mode run (reads task JSON on stdin)",
    "  --out <report.json>            Write JSON output report to path (must be outside --arena-root)",
    "  --out-md <report.md>           Write Markdown summary table to path (must be outside --arena-root)",
    "  --headless                     Force headless Chromium launch",
    "  --headed                       Force headed Chromium window",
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
    hardware: `${os.platform()}-${os.arch()} (${os.cpus().length} cores)`,
    agentCmd: env.ARENA_AGENT_CMD ?? "",
    out: "",
    outMd: "",
    headless: undefined,
    help: false,
  };

  const requireValue = (flag, index) => {
    const val = argv[index + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for flag ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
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
      case "--runs": {
        const raw = requireValue(arg, i);
        const parsed = Number.parseInt(raw, 10);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(
            `Invalid --runs value "${raw}": expected positive integer.`,
          );
        }
        options.runs = parsed;
        i += 1;
        break;
      }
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
        i += 1;
        break;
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

  if (options.mode !== "verify" && options.mode !== "run") {
    throw new Error(
      `Invalid --mode "${options.mode}". Expected "verify" or "run".`,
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
    options.headless = options.mode === "verify";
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
  const chromeCandidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  const existingChrome = chromeCandidates.find((p) => existsSync(p));
  const launchOpts = {
    headless,
    args: ["--enable-unsafe-swiftshader"],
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
  assertOutsideArenaRoot(options.out, arenaDir);
  assertOutsideArenaRoot(options.outMd, arenaDir);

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
      if (options.out) {
        writeOutputFile(options.out, JSON.stringify(result, null, 2) + "\n");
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

    if (options.out) {
      writeOutputFile(options.out, JSON.stringify(report, null, 2) + "\n");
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
