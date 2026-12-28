/**
 * Slow gear verifier/planner, JSON decision parser, bounded read-only tool
 * loop, and proactive watch cleanup (spec §9.7, §10.1–§10.2).
 */
import os from "node:os";
import type { ResolvedCoordinateSpace } from "../display/composition.js";
import type {
  TokenBudgetGuard,
  TokenBudgetStatus,
} from "../models/provider-matrix.js";
import type { SkydiveMode, VisionShmDescriptor } from "../protocol/types.js";
import { SafetyGate } from "../safety/safety-gate.js";
import { ContextOverflowError } from "./model-client.js";
import {
  createPtcCodeRunner,
  DEFAULT_PTC_MAX_OUTPUT_BYTES,
  type PtcCodeRunner,
  type PtcExecutionResult,
} from "./ptc-runtime.js";
import { createSafeBashRunner } from "./safe-bash.js";
import {
  clampRoiRectToBounds,
  cropJpegRegion,
  type CroppedJpegRegionResult,
} from "./frames.js";
import { parseLiveLine } from "./grammar.js";
import {
  parseRecallDirective,
  type LiveHistory,
  type LiveRecallDirective,
} from "./history.js";
import {
  estimateLiveTextTokens,
  type LedgerImage,
  type LiveLedger,
} from "./ledger.js";
import { LIVE_PARAMS, type LiveParams } from "./params.js";
import {
  slowJsonRescueTurn,
  slowReflectTurn,
  slowToolResultTurn,
  watchCleanupTurn,
  type ExecutedLineInfo,
  type PointerFeedback,
  type FrameDims,
} from "./prompts.js";
import type {
  LiveClock,
  LiveFrame,
  LiveMetricsSink,
  LiveModel,
  LiveSlowCompletion,
  LiveSlowDecision,
} from "./types.js";

export interface LiveWatchCleanupResult {
  readonly resolvedItems: readonly string[];
  readonly remainingActiveWatches: readonly string[];
  readonly shouldKeepWatching: boolean;
}

export interface LiveShellExecutionResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly reason?: string;
}

export type LiveShellRunner = (
  command: string,
  options: {
    readonly cwd?: string;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  },
) => Promise<LiveShellExecutionResult>;

export interface LiveRoiZoomDirective {
  readonly raw: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LiveRoiZoomResult {
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly source: "companion_inspect" | "frame_crop";
  readonly clampedRect?: readonly [number, number, number, number];
}

export type LiveRoiInspector = (params: {
  readonly rect: readonly [number, number, number, number];
  readonly coordinateSpace: ResolvedCoordinateSpace;
  readonly frame?: LiveFrame;
  readonly signal: AbortSignal;
}) => Promise<LiveRoiZoomResult | undefined>;

export class TokenBudgetExceededError extends Error {
  readonly status: TokenBudgetStatus;

  constructor(status: TokenBudgetStatus) {
    super(
      status.reason === "daily_budget_exceeded"
        ? `budget_exceeded: daily token cap reached (${String(status.dailyTokensUsed)}/${String(status.dailyTokenBudget)})`
        : `budget_exceeded: task token cap reached (${String(status.taskTokensUsed)}/${String(status.taskTokenBudget)})`,
    );
    this.name = "TokenBudgetExceededError";
    this.status = status;
  }
}

export interface SlowGearOptions {
  readonly model: LiveModel;
  readonly ledger: LiveLedger;
  readonly history: LiveHistory;
  readonly params?: LiveParams;
  readonly sessionDir?: string;
  readonly shellRunner?: LiveShellRunner;
  readonly codeRunner?: PtcCodeRunner;
  readonly safetyGate?: SafetyGate;
  readonly allowedCodeReadRoot?: string;
  readonly inspectRoi?: LiveRoiInspector;
  readonly metrics?: LiveMetricsSink;
  readonly clock?: LiveClock;
  readonly getCoordinateSpace?: () => ResolvedCoordinateSpace;
  readonly getMode?: () => SkydiveMode;
  readonly tokenBudgetGuard?: TokenBudgetGuard;
}

export interface SlowGearReflectInput extends PointerFeedback {
  readonly goal: string;
  readonly step: number;
  readonly maxSteps: number;
  readonly executed: readonly ExecutedLineInfo[];
  readonly postFrame?: LiveFrame;
  readonly postFrameVisionShm?: VisionShmDescriptor;
  readonly attachPostFrame?: boolean;
  readonly warnings: readonly string[];
  readonly beforeCommit?: () => Promise<void>;
  readonly signal: AbortSignal;
}

export interface SlowGearReflectOutput {
  readonly decision: LiveSlowDecision;
  readonly elapsedMs: number;
  readonly toolRounds: number;
  readonly usedRoiZoom?: boolean;
  readonly recalledSummary?: string;
}

const THINK_BLOCK_RE =
  /<(?:think|thinking|reasoning)>[\s\S]*?<\/(?:think|thinking|reasoning)>/gi;
const CODE_FENCE_RE = /```(?:json|jsonc)?\s*([\s\S]*?)```/gi;
const SHELL_FENCE_UNWRAP_RE =
  /^```(?:bash|sh|zsh|shell|cmd|bat|powershell|ps1)?\s*\r?\n([\s\S]*?)\r?\n```$/;
const CODE_FENCE_UNWRAP_RE =
  /^```(?:js|javascript|ts|typescript)?\s*\r?\n([\s\S]*?)\r?\n```$/i;
const EXPLICIT_SHELL_DIRECTIVE_RE = /^run_(?:shell|bash)(?:\s+([\s\S]+))?$/i;
const EXPLICIT_CODE_DIRECTIVE_RE = /^run_code(?:\s+([\s\S]+))?$/i;
const BARE_BASH_DIRECTIVE_RE = /^bash(?:\s+([\s\S]+))$/i;
const ROI_ZOOM_DIRECTIVE_RE =
  /^roi_zoom\s+[([{\s]*([+-]?\d+(?:\.\d+)?)\s*[,;\s]+\s*([+-]?\d+(?:\.\d+)?)\s*[)\]}\s,]*[,;\s]*([+-]?\d+(?:\.\d+)?)\s*[,;\s]+\s*([+-]?\d+(?:\.\d+)?)\s*[)\]}\s]*$/i;
const PROSE_BASH_FOLLOWING_WORDS = new Set([
  "button",
  "tab",
  "window",
  "terminal",
  "icon",
  "menu",
  "prompt",
  "panel",
  "session",
  "app",
]);
const FALLBACK_SANITIZED_PLAN =
  "Inspect the visible screen directly and proceed with the next concrete GUI or reply action.";

const DECISION_KEYS = new Set([
  "goal_met",
  "goalMet",
  "keep_running",
  "keepRunning",
  "next_plan",
  "nextPlan",
  "user_reply",
  "userReply",
  "task_completed",
  "taskCompleted",
  "completed",
  "done",
  "should_continue",
  "shouldContinue",
  "need_continue",
  "needContinue",
  "continue",
  "next_action_plan",
  "nextActionPlan",
  "next_step",
  "nextStep",
  "plan",
]);

const WATCH_CLEANUP_KEYS = new Set([
  "cleared_items",
  "clearedItems",
  "active_watches",
  "activeWatches",
  "continue_watch",
  "continueWatch",
  "resolved_items",
  "resolvedItems",
  "resolved",
  "remaining_active_watches",
  "remainingActiveWatches",
  "active",
  "should_keep_watching",
  "shouldKeepWatching",
  "keepWatching",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coerceBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return undefined;
}

function coerceStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/**
 * Quote-aware balanced `{...}` object extractor. Handles braces inside JSON
 * string values and escaped quotes cleanly.
 */
function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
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
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return candidates;
}

function collectJsonRecords(raw: string): Record<string, unknown>[] {
  if (!raw || !raw.trim()) return [];
  const sources: string[] = [];

  const withoutThink = raw.replace(THINK_BLOCK_RE, "\n").trim();
  CODE_FENCE_RE.lastIndex = 0;
  let match = CODE_FENCE_RE.exec(withoutThink);
  while (match) {
    if (match[1]?.trim()) sources.push(match[1].trim());
    match = CODE_FENCE_RE.exec(withoutThink);
  }
  sources.push(withoutThink);
  if (withoutThink !== raw.trim()) {
    sources.push(raw.trim());
  }

  const records: Record<string, unknown>[] = [];
  for (const src of sources) {
    for (const candidate of extractBalancedJsonObjects(src)) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isPlainRecord(parsed)) records.push(parsed);
      } catch {
        // Keep scanning subsequent balanced candidates.
      }
    }
  }
  return records;
}

/**
 * Parses a Slow gear JSON decision from raw model text (spec §10.1).
 * Strips markdown fences and `<think>` blocks, extracts balanced `{...}`
 * blocks, and accepts snake_case / camelCase / legacy field aliases.
 */
export function parseSlowDecisionJson(
  raw: string | undefined,
): LiveSlowDecision | undefined {
  if (!raw) return undefined;
  for (const obj of collectJsonRecords(raw)) {
    const hasDecisionKey = Object.keys(obj).some((k) => DECISION_KEYS.has(k));
    if (!hasDecisionKey) continue;

    const rawCompleted =
      obj.goal_met ??
      obj.goalMet ??
      obj.task_completed ??
      obj.taskCompleted ??
      obj.completed ??
      obj.done;
    const rawContinue =
      obj.keep_running ??
      obj.keepRunning ??
      obj.should_continue ??
      obj.shouldContinue ??
      obj.need_continue ??
      obj.needContinue ??
      obj.continue;
    const rawPlan =
      obj.next_plan ??
      obj.nextPlan ??
      obj.next_action_plan ??
      obj.nextActionPlan ??
      obj.next_step ??
      obj.nextStep ??
      obj.plan;
    const rawReply = obj.user_reply ?? obj.userReply;

    const taskCompleted = coerceBoolean(rawCompleted) ?? false;
    const shouldContinue =
      coerceBoolean(rawContinue) ?? (taskCompleted ? false : Boolean(rawPlan));
    const nextActionPlan = typeof rawPlan === "string" ? rawPlan.trim() : "";
    const userReply =
      typeof rawReply === "string" && rawReply.trim().length > 0
        ? rawReply.trim()
        : undefined;

    return {
      taskCompleted,
      shouldContinue,
      nextActionPlan,
      ...(userReply !== undefined ? { userReply } : {}),
    };
  }
  return undefined;
}

/**
 * Parses the watch cleanup JSON object (spec §9.7):
 * `{"cleared_items": string[], "active_watches": string[], "continue_watch": bool}`
 * (with tolerant backward-compatible alias support).
 */
export function parseWatchCleanupJson(
  raw: string | undefined,
): LiveWatchCleanupResult | undefined {
  if (!raw) return undefined;
  for (const obj of collectJsonRecords(raw)) {
    const hasCleanupKey = Object.keys(obj).some((k) =>
      WATCH_CLEANUP_KEYS.has(k),
    );
    if (!hasCleanupKey) continue;

    const resolvedItems =
      coerceStringArray(
        obj.cleared_items ??
          obj.clearedItems ??
          obj.resolved_items ??
          obj.resolvedItems ??
          obj.resolved,
      ) ?? [];
    const remainingActiveWatches =
      coerceStringArray(
        obj.active_watches ??
          obj.activeWatches ??
          obj.remaining_active_watches ??
          obj.remainingActiveWatches ??
          obj.active,
      ) ?? [];
    const shouldKeepWatching =
      coerceBoolean(
        obj.continue_watch ??
          obj.continueWatch ??
          obj.should_keep_watching ??
          obj.shouldKeepWatching ??
          obj.keepWatching,
      ) ?? remainingActiveWatches.length > 0;

    return {
      resolvedItems,
      remainingActiveWatches,
      shouldKeepWatching,
    };
  }
  return undefined;
}

/**
 * Parses `run_shell <cmd>`, `run_bash <cmd>`, or `bash <cmd>` (including
 * multi-line scripts and Heredocs) when `nextActionPlan` is a shell tool directive.
 */
export function parseShellDirective(plan: string): string | undefined {
  let trimmed = plan.trim();
  const fenced = SHELL_FENCE_UNWRAP_RE.exec(trimmed);
  if (fenced?.[1] !== undefined) {
    trimmed = fenced[1].trim();
  } else if (
    !trimmed.includes("\n") &&
    ((trimmed.startsWith("`") && trimmed.endsWith("`")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return undefined;

  const explicit = EXPLICIT_SHELL_DIRECTIVE_RE.exec(trimmed);
  if (explicit) {
    return (explicit[1] ?? "").trim();
  }

  const bareBash = BARE_BASH_DIRECTIVE_RE.exec(trimmed);
  if (bareBash?.[1]) {
    const body = bareBash[1].trim();
    const firstWord = body.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
    if (firstWord && !PROSE_BASH_FOLLOWING_WORDS.has(firstWord)) {
      return body;
    }
  }
  return undefined;
}

/**
 * Parses Arbiter-exclusive `run_code <js>` (including multi-line or fenced JS
 * blocks) when `nextActionPlan` is a PTC `run_code` directive.
 */
export function parseCodeDirective(plan: string): string | undefined {
  let trimmed = plan.trim();
  const outerFence = CODE_FENCE_UNWRAP_RE.exec(trimmed);
  if (outerFence?.[1] !== undefined) {
    trimmed = outerFence[1].trim();
  } else if (
    !trimmed.includes("\n") &&
    ((trimmed.startsWith("`") && trimmed.endsWith("`")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return undefined;

  const match = EXPLICIT_CODE_DIRECTIVE_RE.exec(trimmed);
  if (!match) return undefined;
  let body = (match[1] ?? "").trim();
  const innerFence = CODE_FENCE_UNWRAP_RE.exec(body);
  if (innerFence?.[1] !== undefined) {
    body = innerFence[1].trim();
  } else if (
    !body.includes("\n") &&
    body.length >= 2 &&
    body.startsWith("`") &&
    body.endsWith("`")
  ) {
    body = body.slice(1, -1).trim();
  }
  return body;
}

/**
 * Parses `roi_zoom X Y W H` (supporting optional parentheses/commas or `0..1`
 * fractional coordinates scaled to `0..1000`).
 */
export function parseRoiZoomDirective(
  plan: string,
): LiveRoiZoomDirective | undefined {
  let trimmed = plan.trim();
  if (
    !trimmed.includes("\n") &&
    ((trimmed.startsWith("`") && trimmed.endsWith("`")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || trimmed.includes("\n")) return undefined;
  const match = ROI_ZOOM_DIRECTIVE_RE.exec(trimmed);
  if (!match) return undefined;
  const rawNums = [match[1]!, match[2]!, match[3]!, match[4]!];
  const parsed = rawNums.map((s) => Number(s));
  if (parsed.some((n) => !Number.isFinite(n))) return undefined;
  let [x, y, w, h] = parsed as [number, number, number, number];
  if (w <= 0 || h <= 0) return undefined;
  const allFractional =
    rawNums.every((s) => s.includes(".")) &&
    x >= 0 &&
    x <= 1 &&
    y >= 0 &&
    y <= 1 &&
    w > 0 &&
    w <= 1 &&
    h > 0 &&
    h <= 1;
  if (allFractional) {
    x *= 1000;
    y *= 1000;
    w *= 1000;
    h *= 1000;
  }
  return {
    raw: trimmed,
    x: Math.max(0, Math.round(x)),
    y: Math.max(0, Math.round(y)),
    width: Math.max(1, Math.round(w)),
    height: Math.max(1, Math.round(h)),
  };
}

const HEREDOC_START_RE = /<<-?\s*(?:(['"])([A-Za-z_]\w*)\1|([A-Za-z_]\w*))/;

/**
 * Strips any unexecuted Slow-gear tool directive (`recall_history`,
 * `run_shell`, `run_bash`, `bash`, or `run_code`, including multi-line scripts
 * and Heredocs) before handing `nextActionPlan` to Fast gear.
 */
export function sanitizeSlowPlanForFastGear(plan: string): string {
  const trimmed = plan.trim();
  if (!trimmed) return "";
  if (
    parseRecallDirective(trimmed) !== undefined ||
    parseRoiZoomDirective(trimmed) !== undefined
  ) {
    return FALLBACK_SANITIZED_PLAN;
  }
  if (
    (SHELL_FENCE_UNWRAP_RE.test(trimmed) &&
      parseShellDirective(trimmed) !== undefined) ||
    (CODE_FENCE_UNWRAP_RE.test(trimmed) &&
      parseCodeDirective(trimmed) !== undefined)
  ) {
    return FALLBACK_SANITIZED_PLAN;
  }

  const lines = trimmed.split(/\r?\n/);
  const keptLines: string[] = [];
  let inMultilineShell = false;
  let inMultilineCode = false;
  let inCodeFence = false;
  let heredocDelimiter: string | undefined;

  for (const line of lines) {
    const candidate = line.trim();
    if (heredocDelimiter !== undefined) {
      if (candidate === heredocDelimiter) {
        heredocDelimiter = undefined;
        inMultilineShell = false;
      }
      continue;
    }
    if (inMultilineCode) {
      if (candidate.startsWith("```")) {
        inCodeFence = !inCodeFence;
        if (!inCodeFence) {
          inMultilineCode = false;
        }
        continue;
      }
      if (inCodeFence) continue;
      if (!candidate) continue;
      if (parseLiveLine(candidate).type === "command") {
        inMultilineCode = false;
      } else {
        continue;
      }
    }
    if (inMultilineShell) {
      if (!candidate) continue;
      if (parseLiveLine(candidate).type === "command") {
        inMultilineShell = false;
      } else {
        continue;
      }
    }
    if (!candidate) {
      if (keptLines.length > 0) keptLines.push(line);
      continue;
    }
    if (
      parseRecallDirective(candidate) !== undefined ||
      parseRoiZoomDirective(candidate) !== undefined
    ) {
      continue;
    }
    if (parseCodeDirective(candidate) !== undefined) {
      inMultilineCode = true;
      if (candidate.includes("```")) {
        inCodeFence = true;
      }
      continue;
    }
    if (parseShellDirective(candidate) !== undefined) {
      const heredoc = HEREDOC_START_RE.exec(candidate);
      if (heredoc) {
        heredocDelimiter = heredoc[2] ?? heredoc[3];
      }
      inMultilineShell = true;
      continue;
    }
    keptLines.push(line);
  }

  const joined = keptLines.join("\n").trim();
  return joined.length > 0 ? joined : FALLBACK_SANITIZED_PLAN;
}

function frameToLedgerImage(
  frame: LiveFrame,
  visionShm?: VisionShmDescriptor,
): LedgerImage {
  const b64 = Buffer.from(
    frame.jpeg.buffer,
    frame.jpeg.byteOffset,
    frame.jpeg.byteLength,
  ).toString("base64");
  return {
    seq: frame.seq,
    ts: frame.ts,
    width: frame.width,
    height: frame.height,
    dataUrl: `data:image/jpeg;base64,${b64}`,
    ...(visionShm !== undefined ? { visionShm } : {}),
  };
}

function formatDecisionWireText(
  completion: LiveSlowCompletion,
  decision: LiveSlowDecision,
): string {
  const trimmed = completion.content.trim();
  if (trimmed.length > 0) return trimmed;
  return JSON.stringify({
    goal_met: decision.taskCompleted,
    keep_running: decision.shouldContinue,
    next_plan: decision.nextActionPlan,
    user_reply: decision.userReply ?? "",
  });
}

function formatShellOutputForPrompt(res: LiveShellExecutionResult): string {
  const lines: string[] = [
    `status: ${res.ok ? "ok" : `error (${res.reason ?? "failed"})`}`,
  ];
  if (res.exitCode !== undefined && res.exitCode !== null) {
    lines.push(`exit_code: ${String(res.exitCode)}`);
  }
  if (res.timedOut) {
    lines.push("timed_out: true");
  }
  const stdout = res.stdout?.trim();
  const stderr = res.stderr?.trim();
  if (stdout) {
    lines.push("stdout:", stdout);
  }
  if (stderr) {
    lines.push("stderr:", stderr);
  }
  if (!stdout && !stderr) {
    lines.push(`summary: ${res.summary}`);
  }
  return lines.join("\n");
}

function formatCodeOutputForPrompt(res: PtcExecutionResult): string {
  const payload = {
    ok: res.ok,
    data: res.data ?? null,
    error: res.error ?? null,
    ...(res.logs && res.logs.length > 0 ? { logs: res.logs } : {}),
    ...(res.timedOut ? { timedOut: true } : {}),
    durationMs: res.durationMs,
  };
  let text = JSON.stringify(payload, null, 2);
  if (text.length > DEFAULT_PTC_MAX_OUTPUT_BYTES) {
    text = JSON.stringify({
      ok: false,
      data: null,
      error: `output_too_large:${String(text.length)}>${String(DEFAULT_PTC_MAX_OUTPUT_BYTES)}`,
      durationMs: res.durationMs,
    });
  }
  return text;
}

export class SlowGear {
  #model: LiveModel;
  readonly #ledger: LiveLedger;
  readonly #history: LiveHistory;
  readonly #params: LiveParams;
  readonly #sessionDir: string | undefined;
  readonly #shellRunner: LiveShellRunner;
  readonly #codeRunner: PtcCodeRunner;
  readonly #safetyGate: SafetyGate;
  readonly #inspectRoi: LiveRoiInspector | undefined;
  readonly #metrics: LiveMetricsSink | undefined;
  readonly #clock: LiveClock;
  readonly #getCoordinateSpace: () => ResolvedCoordinateSpace;
  readonly #getMode: () => SkydiveMode;
  #tokenBudgetGuard: TokenBudgetGuard | undefined;

  constructor(options: SlowGearOptions) {
    this.#model = options.model;
    this.#ledger = options.ledger;
    this.#history = options.history;
    this.#params = options.params ?? LIVE_PARAMS;
    this.#sessionDir = options.sessionDir;
    this.#inspectRoi = options.inspectRoi;
    this.#metrics = options.metrics;
    this.#clock = options.clock ?? Date.now;
    this.#getCoordinateSpace = options.getCoordinateSpace ?? (() => "pixels");
    this.#getMode = options.getMode ?? (() => "drive");
    this.#tokenBudgetGuard = options.tokenBudgetGuard;
    this.#safetyGate = options.safetyGate ?? new SafetyGate();
    this.#shellRunner =
      options.shellRunner ??
      createSafeBashRunner({
        defaultCwd: this.#sessionDir ?? os.homedir(),
      });
    this.#codeRunner =
      options.codeRunner ??
      createPtcCodeRunner({
        safetyGate: this.#safetyGate,
        ...(options.allowedCodeReadRoot !== undefined
          ? { allowedReadRoot: options.allowedCodeReadRoot }
          : {}),
      });
  }

  setModel(model: LiveModel): void {
    this.#model = model;
  }

  setTokenBudgetGuard(guard: TokenBudgetGuard | undefined): void {
    this.#tokenBudgetGuard = guard;
  }

  /**
   * Runs the Slow gear reflection + bounded tool loop (up to
   * `params.slowMaxToolRounds`, default 12).
   */
  async reflect(input: SlowGearReflectInput): Promise<SlowGearReflectOutput> {
    const startedAt = this.#clock();
    const attachableFrame =
      input.postFrame && input.postFrame.secureInput !== true
        ? input.postFrame
        : undefined;
    const frameDims: FrameDims | undefined = attachableFrame
      ? {
          seq: attachableFrame.seq,
          width: attachableFrame.width,
          height: attachableFrame.height,
          ts: attachableFrame.ts,
          ...(attachableFrame.activeDisplayId !== undefined
            ? { activeDisplayId: attachableFrame.activeDisplayId }
            : {}),
          ...(attachableFrame.activeDisplayRect !== undefined
            ? { activeDisplayRect: attachableFrame.activeDisplayRect }
            : {}),
        }
      : undefined;
    const images: LedgerImage[] =
      attachableFrame && input.attachPostFrame !== false
        ? [frameToLedgerImage(attachableFrame, input.postFrameVisionShm)]
        : [];

    const reflectText = slowReflectTurn({
      ts: startedAt,
      goal: input.goal,
      step: input.step,
      maxSteps: input.maxSteps,
      executed: input.executed,
      postFrame: frameDims,
      ...(attachableFrame && input.landing
        ? { landing: input.landing, markerVisible: input.markerVisible }
        : {}),
      warnings: input.warnings,
      coordinateSpace: this.#getCoordinateSpace(),
      surfaceMode: this.#getMode(),
      ...(this.#history.timeBounds()
        ? { historyRange: this.#history.timeBounds() }
        : {}),
    });

    const preserveFromTurnIndex = this.#ledger.turns.length;
    this.#ledger.appendUser(reflectText, images, {
      ts: startedAt,
      tag: "arbiter_verdict",
    });

    let decision = await this.#completeAndCommitDecision(
      input,
      preserveFromTurnIndex,
    );
    let toolRounds = 0;
    let usedRoiZoom = false;
    const recalledSnippets: string[] = [];
    const maxRounds = Math.max(0, this.#params.slowMaxToolRounds);

    while (toolRounds < maxRounds && !input.signal.aborted) {
      const plan = decision.nextActionPlan.trim();
      if (!plan || decision.taskCompleted) break;

      const roiDirective = parseRoiZoomDirective(plan);
      if (roiDirective) {
        toolRounds += 1;
        usedRoiZoom = true;
        this.#metrics?.increment("toolRounds");
        await this.#executeRoiZoomTool(
          roiDirective,
          attachableFrame,
          toolRounds,
          maxRounds,
          input.signal,
        );
        decision = await this.#completeAndCommitDecision(
          input,
          preserveFromTurnIndex,
        );
        continue;
      }

      const recallDirective = parseRecallDirective(plan);
      if (recallDirective) {
        toolRounds += 1;
        this.#metrics?.increment("toolRounds");
        const recalled = this.#executeRecallTool(
          recallDirective,
          toolRounds,
          maxRounds,
        );
        recalledSnippets.push(recalled);
        decision = await this.#completeAndCommitDecision(
          input,
          preserveFromTurnIndex,
        );
        continue;
      }

      const shellCommand = parseShellDirective(plan);
      if (shellCommand !== undefined) {
        toolRounds += 1;
        this.#metrics?.increment("toolRounds");
        await this.#executeShellTool(
          plan,
          shellCommand,
          toolRounds,
          maxRounds,
          input.signal,
        );
        decision = await this.#completeAndCommitDecision(
          input,
          preserveFromTurnIndex,
        );
        continue;
      }

      const codeBody = parseCodeDirective(plan);
      if (codeBody !== undefined) {
        toolRounds += 1;
        this.#metrics?.increment("toolRounds");
        await this.#executeCodeTool(
          plan,
          codeBody,
          toolRounds,
          maxRounds,
          input.signal,
        );
        decision = await this.#completeAndCommitDecision(
          input,
          preserveFromTurnIndex,
        );
        continue;
      }

      break;
    }

    // Never leak a raw unexecuted tool directive to the Fast gear after hitting
    // the tool-round cap.
    if (!decision.taskCompleted) {
      const sanitized = sanitizeSlowPlanForFastGear(decision.nextActionPlan);
      if (sanitized !== decision.nextActionPlan.trim()) {
        decision = {
          ...decision,
          nextActionPlan: sanitized,
        };
      }
    }

    const elapsedMs = Math.max(0, this.#clock() - startedAt);
    return {
      decision,
      elapsedMs,
      toolRounds,
      ...(usedRoiZoom ? { usedRoiZoom: true } : {}),
      ...(recalledSnippets.length > 0
        ? { recalledSummary: recalledSnippets.join("\n---\n") }
        : {}),
    };
  }

  /**
   * Low-think watch cleanup call after a proactive `say`-only alert when the
   * session has prior user requests (spec §9.7).
   */
  async cleanupProactiveWatches(input: {
    readonly alert: string;
    readonly watches: readonly string[];
    readonly signal: AbortSignal;
  }): Promise<LiveWatchCleanupResult | undefined> {
    const ts = this.#clock();
    const prompt = watchCleanupTurn({
      ts,
      alert: input.alert,
      watches: input.watches,
    });
    const extraTokens = estimateLiveTextTokens(prompt);
    if (this.#ledger.evictIfNeeded(extraTokens)) {
      this.#metrics?.increment("evictions");
    }
    const preserveFromTurnIndex = this.#ledger.turns.length;
    this.#ledger.appendUser(prompt, [], { ts, tag: "watch_cleanup" });

    const completion = await this.#callSlowModel(
      input.signal,
      preserveFromTurnIndex,
    );
    const parsed =
      parseWatchCleanupJson(completion.content) ??
      parseWatchCleanupJson(completion.reasoning);

    const commitText =
      completion.content.trim() ||
      (parsed
        ? JSON.stringify({
            cleared_items: parsed.resolvedItems,
            active_watches: parsed.remainingActiveWatches,
            continue_watch: parsed.shouldKeepWatching,
          })
        : '{"cleared_items":[],"active_watches":[],"continue_watch":false}');
    this.#ledger.appendAssistant(commitText, {
      ts: this.#clock(),
      tag: "watch_cleanup",
    });

    if (parsed || input.signal.aborted) {
      return parsed;
    }

    // One JSON rescue attempt if neither content nor reasoning carried JSON.
    const rescueTs = this.#clock();
    this.#ledger.appendUser(slowJsonRescueTurn(rescueTs), [], {
      ts: rescueTs,
      tag: "watch_cleanup_rescue",
    });
    const rescue = await this.#callSlowModel(
      input.signal,
      preserveFromTurnIndex,
    );
    const rescued =
      parseWatchCleanupJson(rescue.content) ??
      parseWatchCleanupJson(rescue.reasoning);
    this.#ledger.appendAssistant(
      rescue.content.trim() ||
        '{"cleared_items":[],"active_watches":[],"continue_watch":false}',
      { ts: this.#clock(), tag: "watch_cleanup_rescue" },
    );
    return rescued;
  }

  // -------------------------------------------------------------------------

  async #callSlowModel(
    signal: AbortSignal,
    preserveFromTurnIndex?: number,
  ): Promise<LiveSlowCompletion> {
    if (this.#tokenBudgetGuard) {
      const preCheck = this.#tokenBudgetGuard.checkBudget();
      if (!preCheck.allowed) {
        throw new TokenBudgetExceededError(preCheck);
      }
    }
    let effectivePreserveFrom = preserveFromTurnIndex;
    if (this.#ledger.evictIfNeeded()) {
      this.#metrics?.increment("evictions");
      effectivePreserveFrom = undefined;
    }
    const buildSlowPayload = () =>
      this.#params.slowMaxRecentImages > 0
        ? this.#ledger.messagesForSlowView({
            maxRecentImages: this.#params.slowMaxRecentImages,
            ...(effectivePreserveFrom !== undefined
              ? { preserveFromTurnIndex: effectivePreserveFrom }
              : {}),
          })
        : {
            messages: this.#ledger.messages(),
            omittedImages: 0,
            compactedTextTurns: 0,
            estimatedTokens: this.#ledger.estimateTokens(),
          };
    let slowPayload = buildSlowPayload();
    let messages = slowPayload.messages;
    let sentLedgerEstimate = slowPayload.estimatedTokens;
    let sentLedgerEpoch = this.#ledger.prefixEpoch;
    let usedCompactSlowView =
      slowPayload.omittedImages > 0 || slowPayload.compactedTextTurns > 0;
    this.#metrics?.increment("slowGearCalls");
    let completion: LiveSlowCompletion;
    try {
      completion = await this.#model.completeSlow(messages, signal);
    } catch (err) {
      if (
        err instanceof ContextOverflowError &&
        !signal.aborted &&
        this.#ledger.compactForContextOverflow()
      ) {
        this.#metrics?.increment("evictions");
        effectivePreserveFrom = undefined;
        slowPayload = buildSlowPayload();
        messages = slowPayload.messages;
        sentLedgerEstimate = slowPayload.estimatedTokens;
        sentLedgerEpoch = this.#ledger.prefixEpoch;
        usedCompactSlowView =
          slowPayload.omittedImages > 0 || slowPayload.compactedTextTurns > 0;
        completion = await this.#model.completeSlow(messages, signal);
      } else {
        throw err;
      }
    }
    this.#ledger.recordUsage(completion.usage);
    if (completion.usage) {
      if (!usedCompactSlowView) {
        this.#ledger.recordPromptCalibration(
          sentLedgerEstimate,
          sentLedgerEpoch,
          completion.usage.promptTokens,
        );
      }
      this.#metrics?.recordUsage?.(completion.usage);
      if (this.#tokenBudgetGuard) {
        const uncached =
          Math.max(
            0,
            Math.floor(completion.usage.promptTokens || 0) -
              Math.floor(completion.usage.cachedTokens ?? 0),
          ) + Math.max(0, Math.floor(completion.usage.completionTokens || 0));
        const postStatus = this.#tokenBudgetGuard.recordTokens(uncached);
        if (!postStatus.allowed) {
          throw new TokenBudgetExceededError(postStatus);
        }
      }
    }
    return completion;
  }

  async #completeAndCommitDecision(
    { step, signal, beforeCommit }: SlowGearReflectInput,
    preserveFromTurnIndex?: number,
  ): Promise<LiveSlowDecision> {
    signal.throwIfAborted();
    const completion = await this.#callSlowModel(signal, preserveFromTurnIndex);
    await beforeCommit?.();
    // A backend may finish after the user superseded this request. Keep its
    // accounting, but don't commit its reply, launch tools, or run JSON rescue.
    signal.throwIfAborted();
    let decision =
      parseSlowDecisionJson(completion.content) ??
      parseSlowDecisionJson(completion.reasoning);

    if (decision) {
      this.#ledger.appendAssistant(
        formatDecisionWireText(completion, decision),
        { ts: this.#clock(), tag: "slow_decision" },
      );
      this.#history.recordSlowDecision(step, decision, this.#clock());
      return decision;
    }

    // Commit the non-JSON reply so prefix alternation stays intact, then issue
    // ONE rescue call asking for JSON only (spec §7 / §10.1).
    this.#ledger.appendAssistant(
      completion.content.trim() || "# (missing JSON decision)",
      { ts: this.#clock(), tag: "slow_non_json" },
    );

    if (signal.aborted) {
      return {
        taskCompleted: false,
        shouldContinue: false,
        nextActionPlan: "",
      };
    }

    const rescueTs = this.#clock();
    this.#ledger.appendUser(slowJsonRescueTurn(rescueTs), [], {
      ts: rescueTs,
      tag: "slow_json_rescue",
    });
    const rescue = await this.#callSlowModel(signal, preserveFromTurnIndex);
    await beforeCommit?.();
    signal.throwIfAborted();
    decision = parseSlowDecisionJson(rescue.content) ??
      parseSlowDecisionJson(rescue.reasoning) ?? {
        taskCompleted: false,
        shouldContinue: false,
        nextActionPlan: "",
      };

    this.#ledger.appendAssistant(formatDecisionWireText(rescue, decision), {
      ts: this.#clock(),
      tag: "slow_decision",
    });
    this.#history.recordSlowDecision(step, decision, this.#clock());
    return decision;
  }

  #executeRecallTool(
    directive: LiveRecallDirective,
    round: number,
    maxRounds: number,
  ): string {
    const ts = this.#clock();
    const recalled = this.#history.recall(directive);
    this.#history.recordProbe(
      "timeline",
      `${directive.raw} -> ${String(recalled.totalMatchedEntries)} entries, ${String(recalled.frames.length)} frames`,
      ts,
    );
    const images = recalled.frames
      .filter((f) => f.secureInput !== true)
      .map((f) => frameToLedgerImage(f));
    const turnText = slowToolResultTurn({
      ts,
      directive: directive.raw,
      result: recalled.text,
      round,
      maxRounds,
    });
    this.#ledger.appendUser(turnText, images, {
      ts,
      tag: "slow_tool_recall",
    });
    return recalled.text;
  }

  async #executeShellTool(
    directiveRaw: string,
    command: string,
    round: number,
    maxRounds: number,
    signal: AbortSignal,
  ): Promise<void> {
    let shellRes: LiveShellExecutionResult;
    if (command.length === 0) {
      shellRes = {
        ok: false,
        summary: "Shell command must not be empty.",
        reason: "empty_shell_command",
      };
    } else {
      const gateVerdict = await this.#safetyGate.assess(
        {
          line: directiveRaw,
          verb: "open",
          category: "acting",
          args: [command],
          text: command,
        },
        {
          mode: this.#getMode(),
          provenance: "model_turn",
          userRequest: command,
        },
        signal,
      );
      if (
        gateVerdict.outcome === "block" ||
        gateVerdict.outcome === "confirm"
      ) {
        shellRes = {
          ok: false,
          reason: `safety_blocked:${gateVerdict.reason}`,
          summary: `Blocked shell command by SafetyGate (${gateVerdict.reason})`,
        };
      } else {
        shellRes = await this.#shellRunner(command, {
          ...(this.#sessionDir ? { cwd: this.#sessionDir } : {}),
          timeoutMs: this.#params.slowShellTimeoutMs,
          signal,
        });
      }
    }
    const ts = this.#clock();
    this.#history.recordShellProbe(command, shellRes.summary, shellRes.ok, ts);
    const turnText = slowToolResultTurn({
      ts,
      directive: directiveRaw,
      result: formatShellOutputForPrompt(shellRes),
      round,
      maxRounds,
    });
    this.#ledger.appendUser(turnText, [], {
      ts,
      tag: "slow_tool_shell",
    });
  }

  async #executeCodeTool(
    directiveRaw: string,
    code: string,
    round: number,
    maxRounds: number,
    signal: AbortSignal,
  ): Promise<void> {
    const mode = this.#getMode();
    let codeRes: PtcExecutionResult;
    if (code.length === 0) {
      codeRes = {
        ok: false,
        data: null,
        error: "empty_code",
        durationMs: 0,
      };
    } else {
      try {
        codeRes = await this.#codeRunner(code, {
          safetyGate: this.#safetyGate,
          mode,
          signal,
        });
      } catch (err) {
        codeRes = {
          ok: false,
          data: null,
          error: err instanceof Error ? err.message : String(err),
          durationMs: 0,
        };
      }
    }
    const ts = this.#clock();
    const summaryStatus = codeRes.ok
      ? "ok"
      : `error(${codeRes.error ?? "failed"})`;
    this.#history.recordProbe(
      "code",
      `run_code (${String(code.length)} chars) -> ${summaryStatus}`,
      ts,
    );
    const turnText = slowToolResultTurn({
      ts,
      directive: directiveRaw,
      result: formatCodeOutputForPrompt(codeRes),
      round,
      maxRounds,
    });
    this.#ledger.appendUser(turnText, [], {
      ts,
      tag: "slow_tool_code",
    });
  }

  async #executeRoiZoomTool(
    directive: LiveRoiZoomDirective,
    frame: LiveFrame | undefined,
    round: number,
    maxRounds: number,
    signal: AbortSignal,
  ): Promise<void> {
    const ts = this.#clock();
    const coordSpace = this.#getCoordinateSpace();
    const rect = [
      directive.x,
      directive.y,
      directive.width,
      directive.height,
    ] as const;

    let roiRes: LiveRoiZoomResult | undefined;
    let croppedResult: CroppedJpegRegionResult | undefined;
    if (this.#inspectRoi) {
      try {
        roiRes = await this.#inspectRoi({
          rect,
          coordinateSpace: coordSpace,
          ...(frame ? { frame } : {}),
          signal,
        });
      } catch {
        roiRes = undefined;
      }
    }
    if (!roiRes && frame && frame.secureInput !== true) {
      const cropped = cropJpegRegion(frame.jpeg, rect, coordSpace, {
        quality: 90,
        maxEdge: 2048,
        ...(frame.width > 0 && frame.height > 0
          ? {
              referenceDimensions: {
                width: frame.width,
                height: frame.height,
              },
            }
          : {}),
      });
      if (cropped) {
        croppedResult = cropped;
        roiRes = {
          jpeg: cropped.jpeg,
          width: cropped.width,
          height: cropped.height,
          source: "frame_crop",
          clampedRect: clampRoiRectToBounds({
            rect,
            coordinateSpace: coordSpace,
            cropped,
            ...(frame.width > 0 && frame.height > 0
              ? {
                  referenceDimensions: {
                    width: frame.width,
                    height: frame.height,
                  },
                }
              : {}),
          }),
        };
      }
    }

    if (!roiRes) {
      this.#history.recordProbe(
        "roi_zoom",
        `${directive.raw} -> unavailable`,
        ts,
      );
      const turnText = slowToolResultTurn({
        ts,
        directive: directive.raw,
        result:
          "ROI crop unavailable (no unredacted screenshot available). Proceed from the latest full-screen frame.",
        round,
        maxRounds,
      });
      this.#ledger.appendUser(turnText, [], {
        ts,
        tag: "slow_tool_roi",
      });
      return;
    }

    const [cx, cy, cw, ch] =
      roiRes.clampedRect ??
      clampRoiRectToBounds({
        rect,
        coordinateSpace: coordSpace,
        ...(croppedResult ? { cropped: croppedResult } : {}),
        ...(frame && frame.width > 0 && frame.height > 0
          ? {
              referenceDimensions: {
                width: frame.width,
                height: frame.height,
              },
            }
          : {}),
      });

    this.#history.recordProbe(
      "roi_zoom",
      `${directive.raw} -> ${String(roiRes.width)}x${String(roiRes.height)} (${roiRes.source}) clamped=[${String(cx)},${String(cy)},${String(cw)},${String(ch)}]`,
      ts,
    );
    const b64 = Buffer.from(
      roiRes.jpeg.buffer,
      roiRes.jpeg.byteOffset,
      roiRes.jpeg.byteLength,
    ).toString("base64");
    const image: LedgerImage = {
      seq: (frame?.seq ?? 0) + round * 1_000_000,
      ts,
      width: roiRes.width,
      height: roiRes.height,
      dataUrl: `data:image/jpeg;base64,${b64}`,
    };
    const xEnd = cx + cw;
    const yEnd = cy + ch;
    const resultText =
      `Attached 1:1 high-resolution crop (${String(roiRes.width)}x${String(roiRes.height)}, source=${roiRes.source}) covering full-screen ${coordSpace} box ` +
      `x=${String(cx)}..${String(xEnd)}, y=${String(cy)}..${String(yEnd)}. ` +
      `Map any target inside this crop back into full-screen ${coordSpace} coordinates when writing next_plan.`;
    const turnText = slowToolResultTurn({
      ts,
      directive: directive.raw,
      result: resultText,
      round,
      maxRounds,
    });
    this.#ledger.appendUser(turnText, [image], {
      ts,
      tag: "slow_tool_roi",
    });
  }
}
