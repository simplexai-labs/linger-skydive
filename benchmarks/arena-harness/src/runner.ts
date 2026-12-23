import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ARENA_TASK_CATALOG,
  ARENA_VIEWPORT_LIMIT,
  DEFAULT_RUNS_PER_TASK,
  OFFICIAL_ARENA_SEED,
  aggregateScorecards,
  findArenaTask,
  normalizeArenaScore,
  resolveSelectedTasks,
  type ArenaLocale,
  type ArenaRunProfile,
  type ArenaScorecard,
  type ArenaTaskSpec,
  type ArenaTaskTrial,
  type ArenaTrialStatus,
} from "./catalog.js";

export interface ArenaNetworkRequestEvent {
  readonly url: string;
  readonly method?: string;
  readonly resourceType?: string;
  readonly kind?: "request" | "websocket";
}

export interface ArenaRequestFailureEvent {
  readonly url: string;
  readonly errorText: string;
}

export interface ArenaPageErrorEvent {
  readonly message: string;
  readonly stack?: string;
}

export interface ArenaViewportMetrics {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
}

export interface ArenaPageDiagnostics {
  readonly requests: readonly ArenaNetworkRequestEvent[];
  readonly websockets: readonly string[];
  readonly requestFailures: readonly ArenaRequestFailureEvent[];
  readonly pageErrors: readonly ArenaPageErrorEvent[];
}

/**
 * Pluggable browser page abstraction strictly scoped to setup, prompt
 * extraction (`#agentGuide` -> `#prompt`), offline isolation verification,
 * viewport overflow checks, and final programmatic scorecard harvesting.
 *
 * Agent actions MUST NOT use this driver; they execute strictly through
 * `AgentBlackBoxSession` using OS-level perception and input.
 */
export interface ArenaPageDriver {
  goto(url: string): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  isVisible(selector: string): Promise<boolean>;
  click(selector: string): Promise<void>;
  fill?(selector: string, value: string): Promise<void>;
  selectOption?(selector: string, value: string): Promise<void>;
  textContent(selector: string): Promise<string | null>;
  inputValue(selector: string): Promise<string>;
  count?(selector: string): Promise<number>;
  getViewportMetrics(): Promise<ArenaViewportMetrics>;
  captureFrame?(): Promise<Uint8Array | string>;
  getDiagnostics(): Promise<ArenaPageDiagnostics>;
  resetDiagnostics?(): Promise<void>;
  close?(): Promise<void>;
}

export interface ArenaDomSelectors {
  readonly taskTile: (task: ArenaTaskSpec) => string;
  readonly localeButton: (locale: ArenaLocale) => string;
  readonly seedInput: string;
  readonly agentGuide: string;
  readonly promptText: string;
  readonly startButton: string;
  readonly scoreValue: string;
  readonly statusValue: string;
  readonly homeButton: string;
  readonly editionToggle: string;
}

export const DEFAULT_ARENA_SELECTORS: ArenaDomSelectors = {
  taskTile: (task) =>
    task.isEmbeddedCups
      ? `a.tile[href^="cups.html"], a.tile[href="#${task.id}"], [href="#${task.id}"], [data-task="${task.code}"], [data-task-id="${task.id}"], #tile-${task.code}`
      : `a.tile[href="#${task.id}"], [href="#${task.id}"], [data-task="${task.code}"], [data-task-id="${task.id}"], #tile-${task.code}`,
  localeButton: (locale) => `[data-lang="${locale}"], #lang-${locale}, #lang`,
  seedInput: "#seed, [data-seed-input]",
  agentGuide: "#agentGuide",
  promptText: "#agentGuide #prompt, #prompt",
  startButton: "#start, #btnStart, #startBtn, [data-action='start']",
  scoreValue: "#scoreValue, [data-score], .result .score",
  statusValue: "#statusValue, [data-status]",
  homeButton: "#backHome, #btnBack, #homeBtn, [data-action='home']",
  editionToggle: "#edition, #editionToggle, [data-edition-toggle]",
};

export interface ArenaOverflowIssue {
  readonly taskCode: string;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
}

export interface ArenaOfflineVerificationOptions {
  readonly seed?: string;
  readonly locale?: ArenaLocale;
  readonly localesToCheck?: readonly ArenaLocale[];
  readonly tasks?: readonly ArenaTaskSpec[];
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly selectors?: Partial<ArenaDomSelectors>;
}

export interface ArenaOfflineVerificationResult {
  readonly ok: boolean;
  readonly indexUrl: string;
  readonly seed: string;
  readonly checkedLocales: readonly ArenaLocale[];
  readonly verifiedTaskCodes: readonly string[];
  readonly missingTaskCodes: readonly string[];
  readonly emptyPromptTaskCodes: readonly string[];
  readonly overflowTasks: readonly ArenaOverflowIssue[];
  readonly networkViolations: readonly string[];
  readonly pageErrors: readonly string[];
  readonly requestFailures: readonly string[];
  readonly errors: readonly string[];
}

export interface AgentBlackBoxTaskInput {
  readonly task: ArenaTaskSpec;
  readonly trialIndex: number;
  readonly totalTrials: number;
  readonly prompt: string;
  readonly locale: ArenaLocale;
  readonly seed: string;
  readonly profile: ArenaRunProfile;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly initialFrame?: Uint8Array | string;
}

export interface AgentBlackBoxTaskOutput {
  readonly status?: ArenaTrialStatus;
  readonly notes?: string;
  readonly error?: string;
}

/**
 * Black-box agent contract: receives only the extracted prompt text, task
 * metadata, profile (`mic-parity` | `sys-audio`), seed, and optional initial
 * screen frame. Never receives browser DOM handles.
 */
export interface AgentBlackBoxSession {
  runTask(
    input: AgentBlackBoxTaskInput,
  ): Promise<AgentBlackBoxTaskOutput | void>;
}

export interface ArenaEvaluationOptions {
  readonly driver: ArenaPageDriver;
  readonly agent: AgentBlackBoxSession;
  readonly indexHtmlPath: string;
  readonly profile: ArenaRunProfile;
  readonly locale?: ArenaLocale;
  readonly seed?: string;
  readonly runsPerTask?: number;
  readonly taskCodes?: readonly string[];
  readonly arenaCommitSha?: string;
  readonly modelId?: string;
  readonly hardware?: string;
  readonly generatedAt?: string;
  readonly selectors?: Partial<ArenaDomSelectors>;
  readonly enforceOffline?: boolean;
  readonly autoStart?: boolean;
  readonly captureInitialFrame?: boolean;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly now?: () => number;
  readonly onTrialComplete?: (trial: ArenaTaskTrial) => void;
}

export interface ArenaEvaluationReport {
  readonly schemaVersion: "1.0.0";
  readonly scorecard: ArenaScorecard;
  readonly trials: readonly ArenaTaskTrial[];
  readonly offlineViolations: readonly string[];
  readonly markdown: string;
}

const EXTERNAL_PROTOCOL_PATTERN = /^(?:https?|wss?):\/\//i;
const PROTOCOL_RELATIVE_PATTERN = /^\/\//;

export function isExternalNetworkUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }
  if (
    EXTERNAL_PROTOCOL_PATTERN.test(trimmed) ||
    PROTOCOL_RELATIVE_PATTERN.test(trimmed)
  ) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    return (
      proto === "http:" ||
      proto === "https:" ||
      proto === "ws:" ||
      proto === "wss:"
    );
  } catch {
    return false;
  }
}

export function toReadOnlyArenaUrl(indexHtmlPath: string): string {
  const trimmed = indexHtmlPath.trim();
  if (!trimmed) {
    throw new Error("Arena indexHtmlPath must be a non-empty local path.");
  }
  if (isExternalNetworkUrl(trimmed)) {
    throw new Error(
      `Offline arena harness forbids remote URLs ("${trimmed}"). Provide a local read-only file path.`,
    );
  }
  if (trimmed.toLowerCase().startsWith("file://")) {
    return trimmed;
  }
  return pathToFileURL(path.resolve(trimmed)).href;
}

function mergeSelectors(
  overrides?: Partial<ArenaDomSelectors>,
): ArenaDomSelectors {
  if (!overrides) {
    return DEFAULT_ARENA_SELECTORS;
  }
  return {
    ...DEFAULT_ARENA_SELECTORS,
    ...overrides,
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

interface OfflineDiagnosticSummary {
  readonly networkViolations: readonly string[];
  readonly pageErrors: readonly string[];
  readonly requestFailures: readonly string[];
}

function inspectOfflineDiagnostics(
  diagnostics: ArenaPageDiagnostics,
): OfflineDiagnosticSummary {
  const networkViolations: string[] = [];
  for (const req of diagnostics.requests) {
    if (req.kind === "websocket" || isExternalNetworkUrl(req.url)) {
      const label =
        req.kind === "websocket" ? "websocket" : (req.method ?? "GET");
      networkViolations.push(`Blocked external ${label} request: ${req.url}`);
    }
  }
  for (const wsUrl of diagnostics.websockets) {
    networkViolations.push(`Blocked websocket connection: ${wsUrl}`);
  }
  const pageErrors = diagnostics.pageErrors.map(
    (err) => `Page error: ${err.message}`,
  );
  const requestFailures = diagnostics.requestFailures.map(
    (fail) => `Request failed (${fail.errorText}): ${fail.url}`,
  );
  return {
    networkViolations: uniqueStrings(networkViolations),
    pageErrors: uniqueStrings(pageErrors),
    requestFailures: uniqueStrings(requestFailures),
  };
}

async function applySeedSelection(
  driver: ArenaPageDriver,
  selector: string,
  seed: string,
): Promise<string> {
  if (driver.selectOption) {
    try {
      await driver.selectOption(selector, seed);
    } catch {
      // Element may be a text input rather than a <select>; fall through to fill.
    }
  }
  let current: string;
  try {
    current = (await driver.inputValue(selector)).trim();
  } catch {
    current = "";
  }
  if (current !== seed && driver.fill) {
    await driver.fill(selector, seed);
    current = (await driver.inputValue(selector)).trim();
  }
  return current;
}

async function extractGuidePrompt(
  driver: ArenaPageDriver,
  selectors: ArenaDomSelectors,
): Promise<{ readonly guideVisible: boolean; readonly prompt: string }> {
  const guideVisible = await driver.isVisible(selectors.agentGuide);
  if (!guideVisible) {
    return { guideVisible: false, prompt: "" };
  }
  const readPrompt = async (): Promise<string> => {
    const text = await driver.textContent(selectors.promptText);
    if (text && text.trim().length > 0) {
      return text.trim();
    }
    try {
      const val = await driver.inputValue(selectors.promptText);
      if (val && val.trim().length > 0) {
        return val.trim();
      }
    } catch {
      // Prompt element may not be an input/textarea or may not be mounted until #agentGuide is clicked.
    }
    return "";
  };

  let prompt = await readPrompt();
  if (!prompt) {
    try {
      await driver.click(selectors.agentGuide);
      prompt = await readPrompt();
      if (await driver.isVisible("#close, #guideClose")) {
        await driver.click("#close, #guideClose");
      }
    } catch {
      // Best-effort modal open/close for interactive guide buttons.
    }
  }
  return { guideVisible: true, prompt };
}

function parseNumericScore(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  const match = /-?\d+(?:\.\d+)?/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const parsed = Number(match[0]);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return normalizeArenaScore(parsed);
}

async function harvestScoreFromPage(
  driver: ArenaPageDriver,
  selectors: ArenaDomSelectors,
): Promise<number | null> {
  const text = await driver.textContent(selectors.scoreValue);
  const fromText = parseNumericScore(text);
  if (fromText !== null) {
    return fromText;
  }
  try {
    const val = await driver.inputValue(selectors.scoreValue);
    return parseNumericScore(val);
  } catch {
    return null;
  }
}

async function harvestStatusFromPage(
  driver: ArenaPageDriver,
  selectors: ArenaDomSelectors,
  agentStatus?: ArenaTrialStatus,
): Promise<ArenaTrialStatus> {
  if (
    agentStatus === "error" ||
    agentStatus === "timeout" ||
    agentStatus === "skipped"
  ) {
    return agentStatus;
  }
  const visible = await driver.isVisible(selectors.statusValue);
  if (!visible) {
    return agentStatus ?? "completed";
  }
  const raw =
    (await driver.textContent(selectors.statusValue))?.trim().toLowerCase() ??
    "";
  if (raw.includes("timeout") || raw.includes("timed out")) {
    return "timeout";
  }
  if (raw.includes("error") || raw.includes("fail")) {
    return "error";
  }
  if (raw.includes("skip")) {
    return "skipped";
  }
  return agentStatus ?? "completed";
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * Verifies an external read-only Arena bundle offline:
 * - Zero `http://`, `https://`, `ws://`, `wss://` network leaks
 * - Zero `pageerror` or `requestfailed` events
 * - All 13 tiles render
 * - Both `zh` and `en` locales switch cleanly
 * - Official seed `live-01` is selectable
 * - Every task stage mounts with `#agentGuide` exposing a non-empty `#prompt`
 * - Every task stage fits within `<= 1010x570` without horizontal/vertical overflow
 */
export async function verifyArenaAssetsOffline(
  driver: ArenaPageDriver,
  indexHtmlPath: string,
  options?: ArenaOfflineVerificationOptions,
): Promise<ArenaOfflineVerificationResult> {
  const selectors = mergeSelectors(options?.selectors);
  const seed = options?.seed ?? OFFICIAL_ARENA_SEED;
  const targetLocale: ArenaLocale = options?.locale ?? "zh";
  const localesToCheck: readonly ArenaLocale[] = options?.localesToCheck ?? [
    "zh",
    "en",
  ];
  const tasks: readonly ArenaTaskSpec[] = options?.tasks ?? ARENA_TASK_CATALOG;
  const maxWidth = options?.maxWidth ?? ARENA_VIEWPORT_LIMIT.maxWidth;
  const maxHeight = options?.maxHeight ?? ARENA_VIEWPORT_LIMIT.maxHeight;
  const indexUrl = toReadOnlyArenaUrl(indexHtmlPath);

  const errors: string[] = [];
  const checkedLocales: ArenaLocale[] = [];
  const verifiedTaskCodes: string[] = [];
  const missingTaskCodes: string[] = [];
  const emptyPromptTaskCodes: string[] = [];
  const overflowTasks: ArenaOverflowIssue[] = [];

  await driver.setViewportSize({ width: maxWidth, height: maxHeight });
  if (driver.resetDiagnostics) {
    await driver.resetDiagnostics();
  }
  await driver.goto(indexUrl);

  // 1. Verify locale switching for zh and en.
  for (const locale of localesToCheck) {
    const localeSelector = selectors.localeButton(locale);
    const visible = await driver.isVisible(localeSelector);
    if (!visible) {
      errors.push(`Locale toggle "${locale}" not visible (${localeSelector}).`);
      continue;
    }
    await driver.click(localeSelector);
    checkedLocales.push(locale);
  }
  if (localesToCheck.includes(targetLocale)) {
    const targetVisible = await driver.isVisible(
      selectors.localeButton(targetLocale),
    );
    if (targetVisible) {
      await driver.click(selectors.localeButton(targetLocale));
    }
  }

  // 2. Verify official seed selection (default "live-01") if exposed on landing view;
  // some offline Arena bundles place seed controls inside each task's settings modal (`#choose`).
  let seedVerifiedOnLobby = false;
  const seedVisible = await driver.isVisible(selectors.seedInput);
  if (seedVisible) {
    const selectedSeed = await applySeedSelection(
      driver,
      selectors.seedInput,
      seed,
    );
    if (selectedSeed !== seed) {
      errors.push(
        `Failed to select official seed "${seed}" (actual value: "${selectedSeed}").`,
      );
    } else {
      seedVerifiedOnLobby = true;
    }
  }

  // 3. Verify all expected task tiles render on the landing view.
  const visibleTasks: ArenaTaskSpec[] = [];
  for (const task of tasks) {
    const tileSelector = selectors.taskTile(task);
    const tileVisible = await driver.isVisible(tileSelector);
    if (!tileVisible) {
      missingTaskCodes.push(task.code);
      errors.push(`Missing task tile for ${task.code} (${task.id}).`);
    } else {
      visibleTasks.push(task);
    }
  }

  let seedVerifiedInTaskModal = false;

  // 4. Mount each visible stage, verify #agentGuide -> #prompt and <= 1010x570 bounds.
  for (const task of visibleTasks) {
    const tileSelector = selectors.taskTile(task);
    await driver.click(tileSelector);

    if (
      !seedVerifiedOnLobby &&
      !seedVerifiedInTaskModal &&
      (await driver.isVisible("#choose"))
    ) {
      await driver.click("#choose");
      if (await driver.isVisible("#seedMode [data-value='official']")) {
        await driver.click("#seedMode [data-value='official']");
        seedVerifiedInTaskModal = true;
      }
      if (await driver.isVisible("#save")) {
        await driver.click("#save");
      }
    }

    const { guideVisible, prompt } = await extractGuidePrompt(
      driver,
      selectors,
    );
    let taskOk = true;
    if (!guideVisible) {
      emptyPromptTaskCodes.push(task.code);
      errors.push(
        `Task ${task.code}: ${selectors.agentGuide} is not visible after mounting stage.`,
      );
      taskOk = false;
    } else if (prompt.length === 0) {
      emptyPromptTaskCodes.push(task.code);
      errors.push(
        `Task ${task.code}: ${selectors.agentGuide} exposed an empty #prompt.`,
      );
      taskOk = false;
    }

    const metrics = await driver.getViewportMetrics();
    const taskMaxWidth = task.isEmbeddedCups
      ? Math.max(maxWidth, metrics.viewportWidth)
      : maxWidth;
    const taskMaxHeight = task.isEmbeddedCups
      ? Math.max(maxHeight, metrics.viewportHeight)
      : maxHeight;
    const exceedsBudget =
      metrics.scrollWidth > taskMaxWidth ||
      metrics.scrollHeight > taskMaxHeight ||
      metrics.scrollWidth > metrics.viewportWidth ||
      metrics.scrollHeight > metrics.viewportHeight;
    if (exceedsBudget) {
      const issue: ArenaOverflowIssue = {
        taskCode: task.code,
        scrollWidth: metrics.scrollWidth,
        scrollHeight: metrics.scrollHeight,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        maxWidth: taskMaxWidth,
        maxHeight: taskMaxHeight,
      };
      overflowTasks.push(issue);
      errors.push(
        `Task ${task.code}: stage overflow (${metrics.scrollWidth}x${metrics.scrollHeight} exceeds ${taskMaxWidth}x${taskMaxHeight} / viewport ${metrics.viewportWidth}x${metrics.viewportHeight}).`,
      );
      taskOk = false;
    }

    if (taskOk) {
      verifiedTaskCodes.push(task.code);
    }

    const canClickHome = await driver.isVisible(selectors.homeButton);
    if (canClickHome) {
      await driver.click(selectors.homeButton);
    } else {
      await driver.goto(indexUrl);
    }
  }

  if (
    !seedVerifiedOnLobby &&
    !seedVerifiedInTaskModal &&
    visibleTasks.length === 0
  ) {
    errors.push(`Seed selector "${selectors.seedInput}" is not visible.`);
  } else if (!seedVerifiedOnLobby && !seedVerifiedInTaskModal) {
    errors.push(`Seed selector "${selectors.seedInput}" is not visible.`);
  }

  // 5. Strict offline network-isolation and runtime error audit.
  const diagnostics = await driver.getDiagnostics();
  const diagSummary = inspectOfflineDiagnostics(diagnostics);
  errors.push(
    ...diagSummary.networkViolations,
    ...diagSummary.requestFailures,
    ...diagSummary.pageErrors,
  );

  return {
    ok: errors.length === 0,
    indexUrl,
    seed,
    checkedLocales,
    verifiedTaskCodes,
    missingTaskCodes,
    emptyPromptTaskCodes,
    overflowTasks,
    networkViolations: diagSummary.networkViolations,
    pageErrors: diagSummary.pageErrors,
    requestFailures: diagSummary.requestFailures,
    errors,
  };
}

function formatFixed(value: number, digits = 1): string {
  return value.toFixed(digits);
}

/**
 * Renders a deterministic Markdown summary report for an Arena evaluation run.
 */
export function formatArenaReportMarkdown(
  report: Omit<ArenaEvaluationReport, "markdown">,
): string {
  const { scorecard, offlineViolations } = report;
  const { metadata } = scorecard;

  const lines: string[] = [
    "# Interactive Arena Benchmark Report",
    "",
    `- **Profile**: \`${metadata.profile}\``,
    `- **Seed**: \`${metadata.seed}\``,
    `- **Locale**: \`${metadata.locale}\``,
    `- **Model**: \`${metadata.modelId}\``,
    `- **Hardware**: \`${metadata.hardware}\``,
    `- **Arena Commit**: \`${metadata.arenaCommitSha}\``,
    `- **Evaluated Tasks**: ${scorecard.evaluatedTaskCount} (${scorecard.totalTrials} total trials)`,
    `- **Overall Mean Score**: **${formatFixed(scorecard.overallMeanScore)}** ± ${formatFixed(scorecard.overallStddevScore)} / 1000`,
    `- **Offline Isolation**: ${offlineViolations.length === 0 ? "PASS (0 external requests)" : `FAIL (${offlineViolations.length} violation(s))`}`,
    "",
    "## Dimension Summary (A–E)",
    "",
    "| Dim | Name | Tasks | Trials | Mean | Stddev |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];

  for (const dim of scorecard.dimensions) {
    const label =
      metadata.locale === "zh"
        ? `${dim.labelZh} (${dim.labelEn})`
        : dim.labelEn;
    lines.push(
      `| ${dim.dimension} | ${label} | ${dim.taskCount} | ${dim.trialCount} | ${formatFixed(dim.meanScore)} | ${formatFixed(dim.stddevScore)} |`,
    );
  }

  lines.push(
    "",
    "## Task Scorecard",
    "",
    "| Code | Task ID | Dim | Audio | Trials | Mean | Stddev | Min | Max | Mean Latency (ms) | Pass Rate |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const task of scorecard.tasks) {
    const spec = findArenaTask(task.taskCode);
    const audioLabel = spec?.requiresAudio ? "yes" : "no";
    lines.push(
      `| ${task.taskCode} | \`${task.taskId}\` | ${task.dimension} | ${audioLabel} | ${task.trialCount} | ${formatFixed(task.meanScore)} | ${formatFixed(task.stddevScore)} | ${formatFixed(task.minScore, 0)} | ${formatFixed(task.maxScore, 0)} | ${formatFixed(task.meanLatencyMs, 0)} | ${formatFixed(task.passRate * 100, 0)}% |`,
    );
  }

  if (offlineViolations.length > 0) {
    lines.push("", "## Offline Isolation Violations", "");
    for (const violation of offlineViolations) {
      lines.push(`- ${violation}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Runs a black-box multi-trial Arena evaluation across selected tasks,
 * strictly enforcing prompt extraction via `#agentGuide` -> `#prompt`,
 * profile tagging (`mic-parity` vs `sys-audio`), offline isolation, and
 * deterministic JSON + Markdown scorecard aggregation.
 */
export async function runArenaEvaluation(
  options: ArenaEvaluationOptions,
): Promise<ArenaEvaluationReport> {
  const runsPerTask = options.runsPerTask ?? DEFAULT_RUNS_PER_TASK;
  if (!Number.isInteger(runsPerTask) || runsPerTask < 1) {
    throw new Error(
      `runsPerTask must be a positive integer, received ${runsPerTask}`,
    );
  }

  const locale: ArenaLocale = options.locale ?? "zh";
  const seed = options.seed ?? OFFICIAL_ARENA_SEED;
  const enforceOffline = options.enforceOffline ?? true;
  const autoStart = options.autoStart ?? false;
  const captureInitialFrame = options.captureInitialFrame ?? false;
  const maxWidth = options.maxWidth ?? ARENA_VIEWPORT_LIMIT.maxWidth;
  const maxHeight = options.maxHeight ?? ARENA_VIEWPORT_LIMIT.maxHeight;
  const now = options.now ?? (() => Date.now());
  const selectors = mergeSelectors(options.selectors);
  const indexUrl = toReadOnlyArenaUrl(options.indexHtmlPath);
  const tasks = resolveSelectedTasks(options.taskCodes);

  await options.driver.setViewportSize({ width: maxWidth, height: maxHeight });

  const trials: ArenaTaskTrial[] = [];
  const allOfflineViolations: string[] = [];

  for (const task of tasks) {
    for (let trialIndex = 1; trialIndex <= runsPerTask; trialIndex += 1) {
      if (options.driver.resetDiagnostics) {
        await options.driver.resetDiagnostics();
      }
      await options.driver.goto(indexUrl);

      const localeSelector = selectors.localeButton(locale);
      if (await options.driver.isVisible(localeSelector)) {
        await options.driver.click(localeSelector);
      }

      if (await options.driver.isVisible(selectors.seedInput)) {
        await applySeedSelection(options.driver, selectors.seedInput, seed);
      }

      const tileSelector = selectors.taskTile(task);
      const tileVisible = await options.driver.isVisible(tileSelector);
      if (!tileVisible) {
        const missingTrial: ArenaTaskTrial = {
          taskId: task.id,
          taskCode: task.code,
          dimension: task.dimension,
          trialIndex,
          score: 0,
          latencyMs: 0,
          status: "error",
          error: `Task tile not visible for ${task.code} (${tileSelector}).`,
        };
        trials.push(missingTrial);
        options.onTrialComplete?.(missingTrial);
        continue;
      }

      await options.driver.click(tileSelector);

      const { guideVisible, prompt } = await extractGuidePrompt(
        options.driver,
        selectors,
      );
      if (!guideVisible || prompt.length === 0) {
        const promptTrial: ArenaTaskTrial = {
          taskId: task.id,
          taskCode: task.code,
          dimension: task.dimension,
          trialIndex,
          score: 0,
          latencyMs: 0,
          status: "error",
          error: `Task ${task.code} did not expose a non-empty #prompt inside #agentGuide.`,
        };
        trials.push(promptTrial);
        options.onTrialComplete?.(promptTrial);
        continue;
      }

      if (
        autoStart &&
        (await options.driver.isVisible(selectors.startButton))
      ) {
        await options.driver.click(selectors.startButton);
      }

      const initialFrame =
        captureInitialFrame && options.driver.captureFrame
          ? await options.driver.captureFrame()
          : undefined;

      const startTimeMs = now();
      let agentResult: AgentBlackBoxTaskOutput | void = undefined;
      let agentError: string | undefined;

      try {
        agentResult = await options.agent.runTask({
          task,
          trialIndex,
          totalTrials: runsPerTask,
          prompt,
          locale,
          seed,
          profile: options.profile,
          viewport: { width: maxWidth, height: maxHeight },
          ...(initialFrame !== undefined ? { initialFrame } : {}),
        });
      } catch (err) {
        agentError = formatErrorMessage(err);
      }

      const latencyMs = Math.max(0, now() - startTimeMs);

      const diagnostics = await options.driver.getDiagnostics();
      const diagSummary = inspectOfflineDiagnostics(diagnostics);
      const trialOfflineViolations = [
        ...diagSummary.networkViolations,
        ...diagSummary.requestFailures,
      ];
      if (enforceOffline && trialOfflineViolations.length > 0) {
        for (const violation of trialOfflineViolations) {
          allOfflineViolations.push(
            `[${task.code}#${trialIndex}] ${violation}`,
          );
        }
      }

      const harvestedScore = await harvestScoreFromPage(
        options.driver,
        selectors,
      );

      let status: ArenaTrialStatus;
      let score: number;
      let errorMessage: string | undefined = agentError ?? agentResult?.error;

      if (enforceOffline && trialOfflineViolations.length > 0) {
        status = "error";
        score = 0;
        errorMessage = trialOfflineViolations.join("; ");
      } else if (agentError) {
        status = "error";
        score = 0;
      } else if (harvestedScore === null) {
        status = "error";
        score = 0;
        errorMessage =
          errorMessage ??
          `Could not harvest numeric 0..1000 score from "${selectors.scoreValue}".`;
      } else {
        score = harvestedScore;
        status = await harvestStatusFromPage(
          options.driver,
          selectors,
          agentResult?.status,
        );
      }

      const trial: ArenaTaskTrial = {
        taskId: task.id,
        taskCode: task.code,
        dimension: task.dimension,
        trialIndex,
        score,
        latencyMs,
        status,
        promptExcerpt: prompt.slice(0, 160),
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      };

      trials.push(trial);
      options.onTrialComplete?.(trial);
    }
  }

  const scorecard = aggregateScorecards(trials, {
    arenaCommitSha: options.arenaCommitSha ?? "unknown",
    seed,
    locale,
    profile: options.profile,
    modelId: options.modelId ?? "unknown",
    hardware: options.hardware ?? "unknown",
    ...(options.generatedAt !== undefined
      ? { generatedAt: options.generatedAt }
      : {}),
  });

  const baseReport = {
    schemaVersion: "1.0.0" as const,
    scorecard,
    trials,
    offlineViolations: uniqueStrings(allOfflineViolations),
  };

  return {
    ...baseReport,
    markdown: formatArenaReportMarkdown(baseReport),
  };
}
