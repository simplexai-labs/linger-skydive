/**
 * Real Desktop-App Arena Runner (`--mode desktop-app`) for Unlocked macOS.
 *
 * Positions a headed Chromium Arena window on the Mac desktop, submits each
 * Arena task prompt directly into the live running `/Applications/Linger.app`
 * Skydive capsule (`Option+Space` -> clipboard paste -> `Return`), and tails
 * `~/Library/Application Support/Linger/logs/desktop-*.log` from EOF for
 * `skydive.live.task_finished` / `skydive.turn_finished` while polling Arena
 * completion signals.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FullDuplexRuntimeSnapshot } from "../../../packages/core/dist/index.js";
import {
  ARENA_DIMENSIONS,
  ARENA_DIMENSION_ORDER,
  OFFICIAL_ARENA_SEED,
  resolveSelectedTasks,
  type ArenaLocale,
  type ArenaTaskSpec,
} from "./catalog.js";
import {
  DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS,
  LIVE_EVAL_VIEWPORT,
  buildArenaTaskUrl,
  createPlaywrightLiveEvalBrowser,
  expandHomePath,
  formatLiveEvalReportMarkdown,
  startArenaStaticServer,
  type ArenaPageContext,
  type LiveEvalBrowserFactory,
  type LiveEvalDimensionSummary,
  type LiveEvalReport,
  type LiveEvalSummary,
  type LiveEvalTaskResult,
  type PlaywrightLike,
} from "./live-eval.js";

export const DEFAULT_LINGER_MAC_LOG_DIR = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Linger",
  "logs",
);

export const DEFAULT_DESKTOP_APP_WINDOW_POSITION = Object.freeze({
  x: 60,
  y: 60,
});

export const DEFAULT_DESKTOP_APP_WINDOW_SIZE = Object.freeze({
  width: 1280,
  height: 880,
});

export interface ParsedLingerLiveTaskLog {
  readonly event: "skydive.live.task_finished" | "skydive.turn_finished";
  readonly taskId?: string;
  readonly status?: string;
  readonly ok?: boolean;
  readonly steps?: number;
  readonly firstActionMs?: number;
  readonly ttftMs?: number;
  readonly totalMs?: number;
  readonly cacheHitRatio?: number;
  readonly reason?: string;
  readonly snapshot?: FullDuplexRuntimeSnapshot;
}

export interface LingerLogTailReadResult {
  readonly nextOffset: number;
  readonly matchedEvents: readonly ParsedLingerLiveTaskLog[];
}

export interface DesktopCapsuleSubmissionOptions {
  readonly shortcut?: "option+space" | "cmd+shift+space";
  readonly focusSettleMs?: number;
  readonly pasteSettleMs?: number;
}

export interface DesktopAppEvalOptions {
  readonly arenaRoot: string;
  readonly browserFactory: LiveEvalBrowserFactory;
  readonly taskCodes?: readonly string[];
  readonly lang?: ArenaLocale;
  readonly seed?: string;
  readonly modelLabel?: string;
  readonly taskTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly lingerLogDir?: string;
  readonly capsuleShortcut?: "option+space" | "cmd+shift+space";
  readonly submitPrompt?: (prompt: string) => Promise<void>;
  readonly cancelActiveTurn?: () => Promise<void>;
  readonly now?: () => number;
  readonly onTaskStart?: (task: ArenaTaskSpec, logPath: string | null) => void;
  readonly onTaskComplete?: (result: LiveEvalTaskResult) => void;
}

export interface DesktopAppEvalReport extends Omit<LiveEvalReport, "mode"> {
  readonly mode: "desktop-app";
  readonly lingerLogPath: string | null;
}

/**
 * Locates the most recently modified `desktop*.log` (or `*.log`) inside
 * `~/Library/Application Support/Linger/logs` (with `~/.linger/logs` fallback).
 */
export function findLatestLingerDesktopLog(
  preferredLogDir?: string,
): string | null {
  const candidates = [
    preferredLogDir ? path.resolve(expandHomePath(preferredLogDir)) : null,
    DEFAULT_LINGER_MAC_LOG_DIR,
    path.join(os.homedir(), ".linger", "logs"),
  ].filter((d): d is string => Boolean(d));

  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const logFiles = entries
      .filter((name) => /^desktop.*\.log$/i.test(name) || /\.log$/i.test(name))
      .map((name) => {
        const fullPath = path.join(dir, name);
        try {
          const st = statSync(fullPath);
          return st.isFile()
            ? {
                fullPath,
                isDesktopPrefix: /^desktop/i.test(name),
                mtimeMs: st.mtimeMs,
              }
            : null;
        } catch {
          return null;
        }
      })
      .filter(
        (
          item,
        ): item is {
          fullPath: string;
          isDesktopPrefix: boolean;
          mtimeMs: number;
        } => item !== null,
      )
      .sort((a, b) => {
        if (a.isDesktopPrefix !== b.isDesktopPrefix) {
          return a.isDesktopPrefix ? -1 : 1;
        }
        return b.mtimeMs - a.mtimeMs;
      });

    if (logFiles[0]) {
      return logFiles[0].fullPath;
    }
  }
  return null;
}

function extractBalancedJsonObjectsFromLine(line: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          out.push(line.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asRuntimeSnapshot(
  value: unknown,
): FullDuplexRuntimeSnapshot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.dualGearTurns === "number" &&
    typeof rec.framesIngested === "number" &&
    typeof rec.activeProviderProfile === "string"
  ) {
    return value as FullDuplexRuntimeSnapshot;
  }
  return undefined;
}

/**
 * Parses a single Linger desktop log line (either NDJSON or text-prefixed JSON)
 * for `skydive.live.task_finished` or `skydive.turn_finished`.
 */
export function parseDesktopLogLineForLiveTask(
  rawLine: string,
): ParsedLingerLiveTaskLog | null {
  const line = rawLine.trim();
  if (!line) return null;
  const hasLiveTaskEvent = line.includes("skydive.live.task_finished");
  const hasTurnEvent = line.includes("skydive.turn_finished");
  if (!hasLiveTaskEvent && !hasTurnEvent) {
    return null;
  }

  const eventName: "skydive.live.task_finished" | "skydive.turn_finished" =
    hasLiveTaskEvent ? "skydive.live.task_finished" : "skydive.turn_finished";

  const candidates = extractBalancedJsonObjectsFromLine(line);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const jsonCandidate = candidates[i];
    if (!jsonCandidate) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonCandidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    const root = parsed as Record<string, unknown>;
    const nestedFields =
      root.fields &&
      typeof root.fields === "object" &&
      !Array.isArray(root.fields)
        ? (root.fields as Record<string, unknown>)
        : root.data &&
            typeof root.data === "object" &&
            !Array.isArray(root.data)
          ? (root.data as Record<string, unknown>)
          : undefined;
    const payload = nestedFields ?? root;

    const snapshot =
      asRuntimeSnapshot(payload.snapshot) ??
      asRuntimeSnapshot(payload.full_duplex) ??
      asRuntimeSnapshot(root.snapshot) ??
      asRuntimeSnapshot(root.full_duplex);

    const steps =
      asFiniteNumber(payload.steps) ?? asFiniteNumber(payload.turns);
    const firstActionMs =
      asFiniteNumber(payload.firstActionMs) ??
      asFiniteNumber(payload.first_action_ms);
    const ttftMs =
      asFiniteNumber(payload.ttftMs) ??
      asFiniteNumber(payload.first_delta_ms) ??
      snapshot?.lastTtftMs;
    const totalMs =
      asFiniteNumber(payload.totalMs) ?? asFiniteNumber(payload.total_ms);
    const cacheHitRatio =
      asFiniteNumber(payload.cacheHitRatio) ??
      asFiniteNumber(payload.cache_hit_ratio) ??
      snapshot?.cacheHitRatio;

    return {
      event: eventName,
      ...(typeof payload.taskId === "string" ? { taskId: payload.taskId } : {}),
      ...(typeof payload.status === "string" ? { status: payload.status } : {}),
      ...(typeof payload.ok === "boolean" ? { ok: payload.ok } : {}),
      ...(steps !== undefined ? { steps } : {}),
      ...(firstActionMs !== undefined ? { firstActionMs } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(totalMs !== undefined ? { totalMs } : {}),
      ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
      ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
      ...(snapshot ? { snapshot } : {}),
    };
  }

  return { event: eventName };
}

/**
 * Reads newly appended complete lines from `logPath` starting at `fromOffset`
 * without re-reading earlier bytes; leaves any trailing partial line for the
 * next poll.
 */
export function readLingerLogTailForLiveTask(
  logPath: string,
  fromOffset: number,
): LingerLogTailReadResult {
  if (!existsSync(logPath)) {
    return { nextOffset: fromOffset, matchedEvents: [] };
  }
  const st = statSync(logPath);
  const start = st.size < fromOffset ? 0 : fromOffset;
  const unreadBytes = st.size - start;
  if (unreadBytes <= 0) {
    return { nextOffset: start, matchedEvents: [] };
  }

  const chunkLen = Math.min(unreadBytes, 2 * 1024 * 1024);
  const buf = Buffer.allocUnsafe(chunkLen);
  const fd = openSync(logPath, "r");
  let bytesRead: number;
  try {
    bytesRead = readSync(fd, buf, 0, chunkLen, start);
  } finally {
    closeSync(fd);
  }
  if (bytesRead <= 0) {
    return { nextOffset: start, matchedEvents: [] };
  }

  const slice = buf.subarray(0, bytesRead);
  const lastNewlineIdx = slice.lastIndexOf(0x0a);
  if (lastNewlineIdx === -1) {
    return { nextOffset: start, matchedEvents: [] };
  }

  const completeSlice = slice.subarray(0, lastNewlineIdx + 1);
  const text = completeSlice.toString("utf8");
  const matchedEvents: ParsedLingerLiveTaskLog[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseDesktopLogLineForLiveTask(line);
    if (parsed) {
      matchedEvents.push(parsed);
    }
  }

  return {
    nextOffset: start + lastNewlineIdx + 1,
    matchedEvents,
  };
}

export function buildDesktopAppTaskPrompt(params: {
  readonly task: ArenaTaskSpec;
  readonly lang: ArenaLocale;
  readonly seed: string;
  readonly pageContext: ArenaPageContext;
}): string {
  const goal =
    params.pageContext.promptText ||
    params.pageContext.title ||
    `${params.task.code} (${params.task.id})`;
  return [
    `[Arena ${params.task.code} / ${params.task.id}] Complete the interactive benchmark stage open in the visible Chromium window.`,
    `Task instruction: ${goal}`,
    "If a Start / Begin / 开始 button is visible in the stage, click it first, perform the required interactions directly inside the Arena stage, and stop immediately once PASS / FAIL or the final score banner appears.",
  ].join(" ");
}

/**
 * Opens `/Applications/Linger.app`'s Skydive capsule via `Option+Space`
 * (or `Cmd+Shift+Space`), pastes `prompt` via the macOS clipboard (`pbcopy`,
 * preserving previous clipboard contents), and presses `Return`.
 */
export async function submitPromptToLingerCapsule(
  prompt: string,
  options: DesktopCapsuleSubmissionOptions = {},
): Promise<void> {
  if (process.platform !== "darwin") {
    throw new Error(
      "submitPromptToLingerCapsule is only supported on macOS (/Applications/Linger.app).",
    );
  }

  const shortcut = options.shortcut ?? "option+space";
  const focusDelaySec = ((options.focusSettleMs ?? 380) / 1000).toFixed(2);
  const pasteDelaySec = ((options.pasteSettleMs ?? 140) / 1000).toFixed(2);

  let previousClipboard: string | null = null;
  try {
    previousClipboard = execFileSync("pbpaste", [], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    previousClipboard = null;
  }

  const copyRes = spawnSync("pbcopy", [], {
    input: prompt,
    encoding: "utf8",
  });
  if (copyRes.status !== 0) {
    throw new Error(
      "Failed to copy Arena prompt to macOS clipboard via pbcopy.",
    );
  }

  const triggerLine =
    shortcut === "cmd+shift+space"
      ? "key code 49 using {command down, shift down}"
      : "key code 49 using {option down}";

  const appleScript = [
    'tell application "System Events"',
    `  ${triggerLine}`,
    `  delay ${focusDelaySec}`,
    '  keystroke "a" using {command down}',
    "  delay 0.05",
    '  keystroke "v" using {command down}',
    `  delay ${pasteDelaySec}`,
    "  key code 36",
    "end tell",
  ].join("\n");

  try {
    execFileSync("osascript", ["-e", appleScript], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    if (previousClipboard !== null) {
      setTimeout(() => {
        spawnSync("pbcopy", [], {
          input: previousClipboard,
          encoding: "utf8",
        });
      }, 250).unref?.();
    }
  }
}

export async function sendEscapeToLingerCapsule(): Promise<void> {
  if (process.platform !== "darwin") return;
  try {
    execFileSync(
      "osascript",
      ["-e", 'tell application "System Events" to key code 53'],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  } catch {
    // Best-effort Escape cancel.
  }
}

export async function createPlaywrightDesktopAppBrowser(
  playwright: PlaywrightLike,
  options: {
    readonly windowPosition?: { readonly x: number; readonly y: number };
    readonly windowSize?: { readonly width: number; readonly height: number };
  } = {},
): Promise<LiveEvalBrowserFactory> {
  return createPlaywrightLiveEvalBrowser(playwright, {
    headless: false,
    windowPosition:
      options.windowPosition ?? DEFAULT_DESKTOP_APP_WINDOW_POSITION,
    windowSize: options.windowSize ?? DEFAULT_DESKTOP_APP_WINDOW_SIZE,
  });
}

function computeAvg(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export async function runArenaDesktopAppEval(
  options: DesktopAppEvalOptions,
): Promise<DesktopAppEvalReport> {
  const lang: ArenaLocale = options.lang ?? "zh";
  const seed = options.seed ?? OFFICIAL_ARENA_SEED;
  const taskTimeoutMs =
    options.taskTimeoutMs ?? DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 250);
  const now = options.now ?? (() => Date.now());
  const submitPrompt =
    options.submitPrompt ??
    ((prompt: string) =>
      submitPromptToLingerCapsule(prompt, {
        shortcut: options.capsuleShortcut ?? "option+space",
      }));
  const cancelActiveTurn =
    options.cancelActiveTurn ?? (() => sendEscapeToLingerCapsule());

  const tasks = resolveSelectedTasks(options.taskCodes);
  const resolvedRoot = path.resolve(options.arenaRoot);
  const arenaRootDir = statSync(resolvedRoot).isFile()
    ? path.dirname(resolvedRoot)
    : resolvedRoot;

  const staticServer = await startArenaStaticServer(arenaRootDir);
  const taskResults: LiveEvalTaskResult[] = [];
  const allOfflineViolations: string[] = [];
  let activeLogPath = findLatestLingerDesktopLog(options.lingerLogDir);

  try {
    for (const task of tasks) {
      const refreshedLog = findLatestLingerDesktopLog(options.lingerLogDir);
      if (refreshedLog) {
        activeLogPath = refreshedLog;
      }
      options.onTaskStart?.(task, activeLogPath);

      const taskStartMs = now();
      const deadlineMs = taskStartMs + taskTimeoutMs;
      let passed: boolean | "unknown" = "unknown";
      let score: number | null = null;
      let arenaStatusText = "";
      let pageTextExcerpt = "";
      let title = `${task.code} (${task.id})`;
      let stepsTaken = 0;
      let actionsExecuted = 0;
      let firstActionMs: number | null = null;
      let errorMsg: string | null = null;
      let runtimeSnapshot: FullDuplexRuntimeSnapshot | undefined;
      let pageViolations: readonly string[] = [];

      const page = await options.browserFactory.createPage(
        staticServer.baseUrl,
      );

      try {
        await page.setViewportSize({
          width: LIVE_EVAL_VIEWPORT.width,
          height: LIVE_EVAL_VIEWPORT.height,
        });

        const taskUrl = buildArenaTaskUrl(
          staticServer.baseUrl,
          arenaRootDir,
          task,
          lang,
          seed,
        );
        await page.goto(taskUrl);
        await page.enterTaskStageIfLobby(task, lang, seed);

        const guidePrompt = await page.dismissAgentGuide();
        let pageContext = await page.extractPageContext();
        if (pageContext.title) {
          title = pageContext.title;
        }
        if (guidePrompt && !pageContext.promptText) {
          pageContext = { ...pageContext, promptText: guidePrompt };
        }

        let logOffset =
          activeLogPath && existsSync(activeLogPath)
            ? statSync(activeLogPath).size
            : 0;
        let latestTaskLog: ParsedLingerLiveTaskLog | undefined;

        const drainLogEvents = (): void => {
          if (!activeLogPath) return;
          const res = readLingerLogTailForLiveTask(activeLogPath, logOffset);
          logOffset = res.nextOffset;
          for (const evt of res.matchedEvents) {
            latestTaskLog = evt;
            if (evt.snapshot) {
              runtimeSnapshot = evt.snapshot;
            }
            if (evt.steps !== undefined) {
              stepsTaken = Math.max(stepsTaken, evt.steps);
            }
            if (evt.firstActionMs !== undefined && firstActionMs === null) {
              firstActionMs = evt.firstActionMs;
            }
          }
        };

        const prompt = buildDesktopAppTaskPrompt({
          task,
          lang,
          seed,
          pageContext,
        });
        await submitPrompt(prompt);

        let timedOut = false;
        while (true) {
          await page.waitForTimeout(pollIntervalMs);
          drainLogEvents();

          const completion = await page.inspectCompletion();
          pageTextExcerpt = completion.pageTextExcerpt;
          if (completion.statusText) {
            arenaStatusText = completion.statusText;
          }
          if (completion.score !== null) {
            score = completion.score;
          }

          if (completion.finished) {
            passed = completion.passed;
            if (!latestTaskLog) {
              // Give Linger up to 800 ms to self-complete and flush its log;
              // if still acting, send Escape so the next task starts idle.
              await page.waitForTimeout(400);
              drainLogEvents();
              if (!latestTaskLog) {
                await cancelActiveTurn();
                await page.waitForTimeout(400);
                drainLogEvents();
              }
            }
            break;
          }

          if (latestTaskLog) {
            // Skydive finished its live task — settle briefly and re-check DOM.
            await page.waitForTimeout(350);
            drainLogEvents();
            const finalCheck = await page.inspectCompletion();
            pageTextExcerpt = finalCheck.pageTextExcerpt || pageTextExcerpt;
            if (finalCheck.statusText) {
              arenaStatusText = finalCheck.statusText;
            }
            if (finalCheck.score !== null) {
              score = finalCheck.score;
            }
            if (finalCheck.finished) {
              passed = finalCheck.passed;
            } else if (
              latestTaskLog.status === "failed" ||
              latestTaskLog.ok === false
            ) {
              errorMsg =
                latestTaskLog.reason ?? "Linger live task reported failure";
            }
            break;
          }

          if (now() >= deadlineMs) {
            timedOut = true;
            errorMsg = `Desktop-app task timeout after ${taskTimeoutMs}ms`;
            await cancelActiveTurn();
            await page.waitForTimeout(350);
            drainLogEvents();
            break;
          }
        }

        if (stepsTaken === 0 && runtimeSnapshot) {
          stepsTaken = runtimeSnapshot.dualGearTurns;
        }
        actionsExecuted = stepsTaken;
        if (timedOut && passed !== "unknown") {
          errorMsg = null;
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      } finally {
        pageViolations = page
          .getExternalNetworkViolations()
          .map((v) => `[${task.code}] ${v}`);
        for (const v of pageViolations) {
          allOfflineViolations.push(v);
        }
        await page.close();
      }

      const durationMs = Math.max(0, now() - taskStartMs);
      const taskResult: LiveEvalTaskResult = {
        taskId: task.code,
        taskSlug: task.id,
        dimension: task.dimension,
        title,
        passed,
        score,
        arenaStatusText,
        stepsTaken,
        actionsExecuted,
        dedupedFrames: 0,
        parseErrors: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        durationMs,
        firstActionMs,
        error: errorMsg,
        pageTextExcerpt,
        offlineViolations: pageViolations,
        ...(runtimeSnapshot ? { runtimeSnapshot } : {}),
      };

      taskResults.push(taskResult);
      options.onTaskComplete?.(taskResult);
    }
  } finally {
    await staticServer.close();
    if (options.browserFactory.close) {
      await options.browserFactory.close();
    }
  }

  const dimensions: LiveEvalDimensionSummary[] = ARENA_DIMENSION_ORDER.map(
    (dim) => {
      const meta = ARENA_DIMENSIONS[dim];
      const dimTasks = taskResults.filter((t) => t.dimension === dim);
      const passedTasks = dimTasks.filter((t) => t.passed === true).length;
      const failedTasks = dimTasks.filter((t) => t.passed === false).length;
      const unknownTasks = dimTasks.filter(
        (t) => t.passed === "unknown",
      ).length;
      return {
        dimension: dim,
        labelEn: meta.labelEn,
        labelZh: meta.labelZh,
        totalTasks: dimTasks.length,
        passedTasks,
        failedTasks,
        unknownTasks,
        passRate: dimTasks.length > 0 ? passedTasks / dimTasks.length : 0,
        avgScore:
          dimTasks.length > 0
            ? dimTasks.reduce((acc, t) => acc + (t.score ?? 0), 0) /
              dimTasks.length
            : 0,
        scoredTasks: dimTasks.filter(
          (t) => typeof t.score === "number" && Number.isFinite(t.score),
        ).length,
        avgSteps: computeAvg(dimTasks.map((t) => t.stepsTaken)),
        avgDurationMs: computeAvg(dimTasks.map((t) => t.durationMs)),
        totalTokens: 0,
      };
    },
  );

  const passedTasks = taskResults.filter((t) => t.passed === true).length;
  const failedTasks = taskResults.filter((t) => t.passed === false).length;
  const unknownTasks = taskResults.filter((t) => t.passed === "unknown").length;
  const scoredTasks = taskResults.filter(
    (t) => typeof t.score === "number" && Number.isFinite(t.score),
  ).length;
  const avgScore =
    taskResults.length > 0
      ? taskResults.reduce((acc, t) => acc + (t.score ?? 0), 0) /
        taskResults.length
      : 0;
  // Note: `FullDuplexRuntimeSnapshot` counters inside `/Applications/Linger.app`
  // are cumulative across the desktop process lifetime, so take the latest
  // snapshot's provider profile / cache hit ratio and delta or max safely.
  const snapshots = taskResults
    .map((t) => t.runtimeSnapshot)
    .filter((s): s is FullDuplexRuntimeSnapshot => s !== undefined);
  const lastSnap = snapshots[snapshots.length - 1];
  const ttftSamples = snapshots
    .map((s) => s.lastTtftMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));

  const summary: LiveEvalSummary = {
    totalTasks: taskResults.length,
    passedTasks,
    failedTasks,
    unknownTasks,
    passRate: taskResults.length > 0 ? passedTasks / taskResults.length : 0,
    avgScore,
    scoredTasks,
    avgSteps: computeAvg(taskResults.map((t) => t.stepsTaken)),
    avgDurationMs: computeAvg(taskResults.map((t) => t.durationMs)),
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalCachedTokens: 0,
    totalTokens: 0,
    totalDedupedFrames: 0,
    totalParseErrors: 0,
    totalDualGearTurns: lastSnap?.dualGearTurns ?? 0,
    totalSlowGearCalls: lastSnap?.slowGearCalls ?? 0,
    totalFramesIngested: lastSnap?.framesIngested ?? 0,
    totalMotionSamplesRecorded: lastSnap?.motionSamplesRecorded ?? 0,
    avgCacheHitRatio: lastSnap?.cacheHitRatio ?? 0,
    avgTtftMs: ttftSamples.length > 0 ? computeAvg(ttftSamples) : null,
    ...(lastSnap?.activeProviderProfile
      ? { activeProviderProfile: lastSnap.activeProviderProfile }
      : {}),
    model: options.modelLabel ?? "/Applications/Linger.app (live)",
    lang,
    seed,
    generatedAt: new Date(now()).toISOString(),
  };

  const markdown = formatLiveEvalReportMarkdown({
    schemaVersion: "1.0.0",
    mode: "live-eval",
    summary,
    dimensions,
    tasks: taskResults,
    offlineViolations: allOfflineViolations,
  });

  return {
    schemaVersion: "1.0.0",
    mode: "desktop-app",
    lingerLogPath: activeLogPath,
    summary,
    dimensions,
    tasks: taskResults,
    offlineViolations: allOfflineViolations,
    markdown,
  };
}
