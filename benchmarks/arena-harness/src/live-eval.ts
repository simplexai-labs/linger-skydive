/**
 * Clean-room End-to-End Live VLM Evaluation Runner (`--mode live-eval`).
 *
 * Serves an external read-only Skydive-Arena directory over a loopback
 * `127.0.0.1` HTTP server with strict external-network blocking in Chromium,
 * drives every Arena task (`A1..E4`) end-to-end through a real
 * `LiveSkydiveHost` instance connected over a Unix domain socket (`control.sock`)
 * via `SkydiveControlClient`, and produces secret-scrubbed JSON + Markdown
 * reports including `FullDuplexRuntimeSnapshot` telemetry.
 */

import {
  ChromiumAx,
  AxSetupError,
  webCapabilities,
  axPolicy,
} from "../../shared/chromium-ax.mjs";
import { createTraceWriter } from "../../shared/trace.mjs";
import { installRenderedAudioCapture } from "./rendered-audio.mjs";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  BINARY_KIND_JPEG,
  DEFAULT_HOST_CAPABILITIES,
  LIVE_PARAMS,
  resolveLiveParams,
  LiveSkydiveHost,
  MODE_SLOW,
  OpenAiCompatibleSttAdapter,
  SkydiveControlClient,
  VoiceSessionController,
  buildLiveSystemPrompt,
  computeVisualDiffRatio,
  isLocalOrPrivateLanBaseUrl,
  parseLiveCommand,
  resolveEffectiveCoordinateSpace,
  type ComputerCommandItem,
  type ComputerCommandsData,
  type FullDuplexRuntimeSnapshot,
  type HostToCompanionMessage,
  type LiveCommand,
  type MediaFrameMetaData,
  type ResolvedCoordinateSpace,
  type SttAdapter,
} from "../../../packages/core/dist/index.js";
import {
  DesktopPromptMismatchError,
  assertDesktopSystemPrompt,
  unavailableShell,
  configuredModel,
  defaultTargetOs,
  desktopPromptProfile,
  type DesktopPromptProfile,
} from "../../shared/runtime-config.mjs";
import {
  ARENA_DIMENSIONS,
  ARENA_DIMENSION_ORDER,
  OFFICIAL_ARENA_SEED,
  resolveSelectedTasks,
  type ArenaDimension,
  type ArenaLocale,
  type ArenaTaskSpec,
} from "./catalog.js";

export const LIVE_EVAL_VIEWPORT = Object.freeze({
  width: 1280,
  height: 800,
});

export type ArenaEvalAudioMode = "acoustic-live" | "manifest-oracle";
export type ArenaEvalGameMode = "ladder" | "single";

export const DEFAULT_LIVE_EVAL_AUDIO_MODE: ArenaEvalAudioMode = "acoustic-live";
export const DEFAULT_LIVE_EVAL_ARENA_MODE: ArenaEvalGameMode = "ladder";
export const DEFAULT_LIVE_EVAL_MAX_STEPS = 24;
export const DEFAULT_LADDER_LIVE_EVAL_MAX_STEPS = 120;
export const DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS = 120_000;
export const DEFAULT_LADDER_LIVE_EVAL_TASK_TIMEOUT_MS = 420_000;
export const ARENA_PASS_SCORE_THRESHOLD = 700;
export const DEFAULT_LIVE_EVAL_MAX_RECENT_IMAGES = 2;
export const DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET = 400_000;
export const DEFAULT_LIVE_EVAL_DAILY_TOKEN_BUDGET = 10_000_000;
export const DEFAULT_FRAME_DEDUP_DIFF_THRESHOLD =
  LIVE_PARAMS.activeStreamMinChangeRatio;
export const DEFAULT_BYOK_CONFIG_PATH = path.join(
  os.homedir(),
  ".simplexai",
  "runtime",
  "localmodels",
  "state",
  "byok.json",
);

export interface ParsedReflexCommand {
  readonly verb: string;
  readonly args: readonly (number | string)[];
  readonly rawLine: string;
  readonly button?: "left" | "right" | "middle";
  readonly text?: string;
  readonly keys?: readonly string[];
  readonly waitMs?: number;
  readonly liveCommand?: LiveCommand;
}

export interface ByokCredentialsV2 {
  readonly schema?: string;
  readonly protocol?: string;
  readonly base_url?: string;
  readonly path?: string;
  readonly endpoint?: string;
  readonly api_key?: string;
  readonly model_id?: string;
  readonly model?: string;
  readonly context_window?: number;
  readonly coordinate_space?: "auto" | "pixels" | "norm1000";
}

export interface VlmConfigInput {
  readonly byokConfigPath?: string;
  readonly baseUrl?: string;
  readonly pathPrefix?: string;
  readonly endpointPath?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly coordinateSpace?: "auto" | "pixels" | "norm1000";
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolvedVlmConfig {
  readonly endpointUrl: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly contextWindow?: number;
  readonly coordinateSpace?: "auto" | "pixels" | "norm1000";
  readonly source: "byok-config" | "explicit";
}

export interface FrameDedupDecision {
  readonly blobKey: string;
  readonly isDuplicate: boolean;
  readonly diffRatio: number;
  readonly totalFrames: number;
  readonly dedupedFrames: number;
}

export interface PerceptualFrameDedupOptions {
  readonly diffThreshold?: number;
  readonly enableFuzzyMatch?: boolean;
}

export interface ArenaPageContext {
  readonly title: string;
  readonly promptText: string;
  readonly visibleText: string;
  readonly hasAgentGuide: boolean;
}

export interface ArenaCompletionSignal {
  readonly finished: boolean;
  readonly passed: boolean | "unknown";
  readonly statusText: string;
  readonly score: number | null;
  readonly pageTextExcerpt: string;
}

export interface LiveEvalPage {
  openAx?(): Promise<ChromiumAx>;
  goto(url: string): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  enterTaskStageIfLobby(
    task: ArenaTaskSpec,
    lang: ArenaLocale,
    seed: string,
  ): Promise<void>;
  configureArenaMode?(mode: ArenaEvalGameMode): Promise<void>;
  dismissAgentGuide(): Promise<string>;
  extractPageContext(): Promise<ArenaPageContext>;
  inspectCompletion(): Promise<ArenaCompletionSignal>;
  settleInterruptedLadder?(): Promise<boolean>;
  screenshotJpeg(quality?: number): Promise<Uint8Array>;
  mouseClick(
    x: number,
    y: number,
    button?: "left" | "right" | "middle",
  ): Promise<void>;
  mouseDblClick(x: number, y: number): Promise<void>;
  mouseMove(x: number, y: number): Promise<void>;
  mouseDown(
    x?: number,
    y?: number,
    button?: "left" | "right" | "middle",
  ): Promise<void>;
  mouseUp(
    x?: number,
    y?: number,
    button?: "left" | "right" | "middle",
  ): Promise<void>;
  mouseDrag(x1: number, y1: number, x2: number, y2: number): Promise<void>;
  mouseDragPath?(
    points: ReadonlyArray<readonly [number, number]>,
  ): Promise<void>;
  mouseWheel(x: number, y: number, dx: number, dy: number): Promise<void>;
  keyboardType(text: string): Promise<void>;
  keyboardPress(key: string): Promise<void>;
  keyboardDown?(key: string): Promise<void>;
  keyboardUp?(key: string): Promise<void>;
  drainSpokenCues?(): Promise<readonly string[]>;
  audioCaptureStats?(): Promise<{ failures: number; dropped: number }>;
  waitForTimeout(ms: number): Promise<void>;
  getExternalNetworkViolations(): readonly string[];
  close(): Promise<void>;
}

export interface LiveEvalBrowserFactory {
  readonly supportsChromiumAx?: boolean;
  createPage(allowedOrigin: string): Promise<LiveEvalPage>;
  close?(): Promise<void>;
}

export interface LiveEvalTaskResult {
  readonly taskId: string;
  readonly taskSlug: string;
  readonly dimension: ArenaDimension;
  readonly title: string;
  readonly passed: boolean | "unknown";
  readonly score: number | null;
  readonly arenaStatusText: string;
  readonly stepsTaken: number;
  readonly actionsExecuted: number;
  readonly dedupedFrames: number;
  readonly parseErrors: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly durationMs: number;
  readonly firstActionMs: number | null;
  readonly error: string | null;
  readonly pageTextExcerpt: string;
  readonly offlineViolations: readonly string[];
  readonly audioCapture?: {
    readonly source: "rendered-web-audio";
    readonly requiresAudio: boolean;
    readonly chunks: number;
    readonly delivered: number;
    readonly failures: number;
    readonly dropped: number;
  };
  readonly runtimeSnapshot?: FullDuplexRuntimeSnapshot;
  readonly ax?: ReturnType<ChromiumAx["report"]>;
}

export interface LiveEvalDimensionSummary {
  readonly dimension: ArenaDimension;
  readonly labelEn: string;
  readonly labelZh: string;
  readonly totalTasks: number;
  readonly passedTasks: number;
  readonly failedTasks: number;
  readonly unknownTasks: number;
  readonly passRate: number;
  readonly avgScore: number;
  readonly scoredTasks: number;
  readonly avgSteps: number;
  readonly avgDurationMs: number;
  readonly totalTokens: number;
}

export interface LiveEvalSummary {
  readonly totalTasks: number;
  readonly passedTasks: number;
  readonly failedTasks: number;
  readonly unknownTasks: number;
  readonly passRate: number;
  readonly avgScore: number;
  readonly scoredTasks: number;
  readonly avgSteps: number;
  readonly avgDurationMs: number;
  readonly totalPromptTokens: number;
  readonly totalCompletionTokens: number;
  readonly totalCachedTokens: number;
  readonly totalTokens: number;
  readonly totalDedupedFrames: number;
  readonly totalParseErrors: number;
  readonly totalDualGearTurns?: number;
  readonly totalSlowGearCalls?: number;
  readonly totalFramesIngested?: number;
  readonly totalMotionSamplesRecorded?: number;
  readonly avgCacheHitRatio?: number;
  readonly avgTtftMs?: number | null;
  readonly fastTtftP50Ms?: number | null;
  readonly fastTtftP90Ms?: number | null;
  readonly fastStepStagesP50Ms?: Readonly<Record<string, number>>;
  readonly activeProviderProfile?: string;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly audioMode?: ArenaEvalAudioMode;
  readonly arenaMode?: ArenaEvalGameMode;
  readonly voiceTriage?: {
    readonly stop: number;
    readonly drop: number;
    readonly steer: number;
    readonly new_task: number;
    readonly holdCount: number;
    readonly holdBypassCount: number;
    readonly holdDurationP95Ms: number;
  };
  readonly model: string;
  readonly lang: ArenaLocale;
  readonly seed: string;
  readonly generatedAt: string;
}

export interface LiveEvalReport extends Partial<DesktopPromptProfile> {
  readonly axPolicy?: string;
  readonly schemaVersion: "1.0.0";
  readonly mode: "live-eval";
  readonly summary: LiveEvalSummary;
  readonly dimensions: readonly LiveEvalDimensionSummary[];
  readonly tasks: readonly LiveEvalTaskResult[];
  readonly offlineViolations: readonly string[];
  readonly markdown: string;
}

export interface LiveEvalOptions {
  readonly ax?: "on" | "off";
  readonly traceReportPath?: string;
  readonly arenaRoot: string;
  readonly vlm: ResolvedVlmConfig;
  readonly browserFactory: LiveEvalBrowserFactory;
  readonly taskCodes?: readonly string[];
  readonly lang?: ArenaLocale;
  readonly seed?: string;
  readonly audioMode?: ArenaEvalAudioMode;
  readonly arenaMode?: ArenaEvalGameMode;
  readonly sttAdapter?: SttAdapter;
  readonly sttBaseUrl?: string;
  readonly sttModel?: string;
  readonly sttApiKey?: string;
  readonly maxSteps?: number;
  readonly stepTimeoutMs?: number;
  readonly taskTimeoutMs?: number;
  readonly maxRecentImages?: number;
  readonly jpegQuality?: number;
  readonly maxTokensPerStep?: number;
  readonly temperature?: number;
  readonly taskTokenBudget?: number;
  readonly dailyTokenBudget?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly onTaskStart?: (task: ArenaTaskSpec) => void;
  readonly onStep?: (info: {
    readonly taskCode: string;
    readonly step: number;
    readonly maxSteps: number;
    readonly actionsExecuted: number;
    readonly deduped: boolean;
    readonly statusText: string;
  }) => void;
  readonly onTaskComplete?: (result: LiveEvalTaskResult) => void;
}

export interface ArenaStaticServer {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
});

const BEARER_TOKEN_REGEX = /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}\b/g;
const GENERIC_SK_KEY_REGEX = /\bsk-[A-Za-z0-9_-]{8,}\b/g;

export function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function scrubSecrets(
  text: string,
  secrets: readonly string[] = [],
): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  out = out.replace(BEARER_TOKEN_REGEX, "Bearer [REDACTED]");
  out = out.replace(GENERIC_SK_KEY_REGEX, "[REDACTED]");
  return out;
}

export function scrubObjectSecrets<T>(
  value: T,
  secrets: readonly string[] = [],
): T {
  if (typeof value === "string") {
    return scrubSecrets(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubObjectSecrets(item, secrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/^(?:api_?key|authorization|secret|token)$/i.test(key)) {
        result[key] = "[REDACTED]";
      } else {
        result[key] = scrubObjectSecrets(val, secrets);
      }
    }
    return result as T;
  }
  return value;
}

export function buildChatCompletionsUrl(
  baseUrl: string,
  pathPrefix?: string,
  endpointPath?: string,
): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cleanBase)) {
    throw new Error(
      `Invalid VLM base URL "${cleanBase}": expected http:// or https:// URL.`,
    );
  }
  if (/\/chat\/completions$/i.test(cleanBase)) {
    return cleanBase;
  }

  const normalizedPath = (pathPrefix ?? "").trim();
  const normalizedEndpoint = (endpointPath ?? "/chat/completions").trim();

  const segments: string[] = [cleanBase];
  if (normalizedPath && normalizedPath !== "/") {
    const cleanedPath = "/" + normalizedPath.replace(/^\/+|\/+$/g, "");
    if (!cleanBase.endsWith(cleanedPath)) {
      segments.push(cleanedPath);
    }
  } else if (
    !normalizedPath &&
    !/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(cleanBase)
  ) {
    segments.push("/v1");
  }

  if (normalizedEndpoint && normalizedEndpoint !== "/") {
    const cleanedEndpoint = "/" + normalizedEndpoint.replace(/^\/+|\/+$/g, "");
    const joined = segments.join("");
    if (!joined.endsWith(cleanedEndpoint)) {
      segments.push(cleanedEndpoint);
    }
  }

  return segments.join("");
}

export function loadByokCredentials(configPath: string): ByokCredentialsV2 {
  const resolved = path.resolve(expandHomePath(configPath));
  if (!existsSync(resolved)) {
    throw new Error(`BYOK config file does not exist: ${resolved}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to parse BYOK config JSON (${resolved}): ${detail}`,
      { cause: err },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`BYOK config (${resolved}) must be a JSON object.`);
  }
  return parsed as ByokCredentialsV2;
}

export function resolveVlmEndpointConfig(
  input: VlmConfigInput,
): ResolvedVlmConfig {
  const env = input.env ?? process.env;
  let byok: ByokCredentialsV2 | undefined;
  let source: "byok-config" | "explicit" = "explicit";

  if (input.byokConfigPath && input.byokConfigPath.trim().length > 0) {
    byok = loadByokCredentials(input.byokConfigPath);
    source = "byok-config";
  }

  const baseUrl =
    input.baseUrl?.trim() ||
    byok?.base_url?.trim() ||
    env.OPENAI_BASE_URL?.trim() ||
    env.SKYDIVE_BASE_URL?.trim() ||
    "";

  if (!baseUrl) {
    throw new Error(
      "Missing VLM endpoint configuration. Pass --byok-config <path> or --base-url <url> (or set OPENAI_BASE_URL).",
    );
  }

  const pathPrefix =
    input.pathPrefix?.trim() ||
    (input.baseUrl?.trim() || !byok?.base_url?.trim()
      ? "/"
      : byok.path?.trim() || "/v1");
  const endpointPath =
    input.endpointPath?.trim() ||
    (input.baseUrl?.trim() ? undefined : byok?.endpoint?.trim());

  const endpointUrl = buildChatCompletionsUrl(
    baseUrl,
    pathPrefix,
    endpointPath,
  );

  const model =
    input.model?.trim() ||
    configuredModel(byok) ||
    env.SKYDIVE_MODEL?.trim() ||
    env.OPENAI_MODEL?.trim() ||
    "";

  if (!model) {
    throw new Error(
      "Missing VLM model identifier. Pass --model <modelId> or provide model_id in --byok-config.",
    );
  }

  const apiKey =
    input.apiKey?.trim() ||
    byok?.api_key?.trim() ||
    env.OPENAI_API_KEY?.trim() ||
    "";

  const inheritsByokCoordinateSpace =
    !input.baseUrl?.trim() &&
    !input.pathPrefix?.trim() &&
    !input.endpointPath?.trim() &&
    model === configuredModel(byok);
  const rawCoordSpace = (
    input.coordinateSpace ??
    (inheritsByokCoordinateSpace && typeof byok?.coordinate_space === "string"
      ? byok.coordinate_space
      : "")
  )
    .trim()
    .toLowerCase();
  const coordinateSpace =
    rawCoordSpace === "auto" ||
    rawCoordSpace === "pixels" ||
    rawCoordSpace === "norm1000"
      ? rawCoordSpace
      : undefined;

  return {
    endpointUrl,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    apiKey,
    ...(typeof byok?.context_window === "number" &&
    Number.isFinite(byok.context_window) &&
    byok.context_window > 0
      ? { contextWindow: byok.context_window }
      : {}),
    ...(coordinateSpace ? { coordinateSpace } : {}),
    source,
  };
}

function computeFrameContentKey(bytes: Uint8Array): string {
  const hex = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return `sha256:${hex}`;
}

/**
 * Perceptual + SHA-256 content-hash frame deduplicator built on
 * `@linger-skydive/core`'s `computeVisualDiffRatio` and `LIVE_PARAMS`.
 */
export class PerceptualFrameDedup {
  private readonly diffThreshold: number;
  private readonly enableFuzzyMatch: boolean;
  private lastBlobKey: string | null = null;
  private lastBytes: Uint8Array | null = null;
  private lastSignature: Float64Array | null = null;
  private lastByteLength = 0;
  private totalCount = 0;
  private dedupedCount = 0;

  constructor(options: PerceptualFrameDedupOptions = {}) {
    this.diffThreshold =
      options.diffThreshold ?? DEFAULT_FRAME_DEDUP_DIFF_THRESHOLD;
    this.enableFuzzyMatch = options.enableFuzzyMatch ?? true;
  }

  observe(bytes: Uint8Array): FrameDedupDecision {
    this.totalCount += 1;
    const blobKey = computeFrameContentKey(bytes);
    const signature = computeByteProfileSignature(bytes);

    if (this.lastBlobKey === null) {
      this.lastBlobKey = blobKey;
      this.lastBytes = bytes;
      this.lastSignature = signature;
      this.lastByteLength = bytes.byteLength;
      return {
        blobKey,
        isDuplicate: false,
        diffRatio: 1,
        totalFrames: this.totalCount,
        dedupedFrames: this.dedupedCount,
      };
    }

    if (blobKey === this.lastBlobKey) {
      this.dedupedCount += 1;
      return {
        blobKey,
        isDuplicate: true,
        diffRatio: 0,
        totalFrames: this.totalCount,
        dedupedFrames: this.dedupedCount,
      };
    }

    const visualDiff = this.lastBytes
      ? computeVisualDiffRatio(this.lastBytes, bytes)
      : 1;
    const signatureDiff = this.lastSignature
      ? computeSignatureDistance(
          this.lastSignature,
          signature,
          this.lastByteLength,
          bytes.byteLength,
        )
      : 1;
    const diffRatio = Math.min(visualDiff, signatureDiff);

    if (this.enableFuzzyMatch && diffRatio <= this.diffThreshold) {
      this.dedupedCount += 1;
      return {
        blobKey,
        isDuplicate: true,
        diffRatio,
        totalFrames: this.totalCount,
        dedupedFrames: this.dedupedCount,
      };
    }

    this.lastBlobKey = blobKey;
    this.lastBytes = bytes;
    this.lastSignature = signature;
    this.lastByteLength = bytes.byteLength;
    return {
      blobKey,
      isDuplicate: false,
      diffRatio,
      totalFrames: this.totalCount,
      dedupedFrames: this.dedupedCount,
    };
  }

  reset(): void {
    this.lastBlobKey = null;
    this.lastBytes = null;
    this.lastSignature = null;
    this.lastByteLength = 0;
    this.totalCount = 0;
    this.dedupedCount = 0;
  }

  get stats(): {
    readonly totalFrames: number;
    readonly dedupedFrames: number;
    readonly uniqueFrames: number;
    readonly lastBlobKey: string | null;
  } {
    return {
      totalFrames: this.totalCount,
      dedupedFrames: this.dedupedCount,
      uniqueFrames: this.totalCount - this.dedupedCount,
      lastBlobKey: this.lastBlobKey,
    };
  }
}

function computeByteProfileSignature(bytes: Uint8Array): Float64Array {
  const bins = new Float64Array(64);
  const len = bytes.byteLength;
  if (len === 0) {
    return bins;
  }
  const stride = Math.max(1, Math.floor(len / 2048));
  let samples = 0;
  for (let i = 0; i < len; i += stride) {
    const val = bytes[i] ?? 0;
    const binIdx = val >> 2;
    bins[binIdx] = (bins[binIdx] ?? 0) + 1;
    samples += 1;
  }
  if (samples > 0) {
    for (let i = 0; i < bins.length; i += 1) {
      bins[i] = (bins[i] ?? 0) / samples;
    }
  }
  return bins;
}

function computeSignatureDistance(
  a: Float64Array,
  b: Float64Array,
  lenA: number,
  lenB: number,
): number {
  let histL1 = 0;
  for (let i = 0; i < a.length; i += 1) {
    histL1 += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  }
  const normalizedHistDiff = histL1 / 2;
  const maxLen = Math.max(lenA, lenB, 1);
  const lenDiff = Math.abs(lenA - lenB) / maxLen;
  return Math.max(normalizedHistDiff, lenDiff);
}

/**
 * Starts a strictly read-only loopback (`127.0.0.1`) HTTP static server
 * confined to `arenaRoot`. Prevents directory traversal and forbids writes.
 */
export async function startArenaStaticServer(
  arenaRoot: string,
): Promise<ArenaStaticServer> {
  const resolvedRoot = path.resolve(arenaRoot);
  if (!existsSync(resolvedRoot)) {
    throw new Error(`Arena root does not exist: ${resolvedRoot}`);
  }
  const rootDir = statSync(resolvedRoot).isFile()
    ? path.dirname(resolvedRoot)
    : resolvedRoot;

  const server = http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    let pathname: string;
    try {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    if (pathname === "/" || pathname === "") {
      pathname = "/index.html";
    }
    const relPath = pathname.replace(/^\/+/, "");
    const candidate = path.resolve(rootDir, relPath);
    const relativeToRoot = path.relative(rootDir, candidate);
    if (
      relativeToRoot.startsWith("..") ||
      path.isAbsolute(relativeToRoot) ||
      relPath.includes("\0")
    ) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let filePath = candidate;
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, "index.html");
    }

    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const body = readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": body.byteLength,
      "Cache-Control": "no-store",
    });
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Failed to resolve loopback HTTP server address.");
  }

  return {
    host: "127.0.0.1",
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export function buildArenaTaskUrl(
  baseUrl: string,
  arenaRootDir: string,
  task: ArenaTaskSpec,
  lang: ArenaLocale,
  seed: string,
): string {
  const qs = `lang=${encodeURIComponent(lang)}&seed=${encodeURIComponent(seed)}`;
  const directHtml = path.join(arenaRootDir, `${task.id}.html`);
  if (existsSync(directHtml) && statSync(directHtml).isFile()) {
    return `${baseUrl}/${encodeURIComponent(task.id)}.html?${qs}`;
  }
  return `${baseUrl}/index.html?${qs}#${encodeURIComponent(task.id)}`;
}

export function mapNormalizedToViewport(
  x: number,
  y: number,
  viewport: {
    readonly width: number;
    readonly height: number;
  } = LIVE_EVAL_VIEWPORT,
): { readonly x: number; readonly y: number } {
  const clampX = Math.max(0, Math.min(1000, x));
  const clampY = Math.max(0, Math.min(1000, y));
  return {
    x: Math.round((clampX / 1000) * viewport.width),
    y: Math.round((clampY / 1000) * viewport.height),
  };
}

const KEY_NAME_MAP: Readonly<Record<string, string>> = Object.freeze({
  enter: "Enter",
  return: "Enter",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  backspace: "Backspace",
  bksp: "Backspace",
  delete: "Delete",
  del: "Delete",
  space: "Space",
  spacebar: "Space",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pgup: "PageUp",
  pagedown: "PageDown",
  pgdn: "PageDown",
  insert: "Insert",
  cmd: "Meta",
  command: "Meta",
  meta: "Meta",
  super: "Meta",
  win: "Meta",
  ctrl: "Control",
  control: "Control",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
});

export function normalizePlaywrightKeyCombo(keys: readonly string[]): string {
  return keys
    .map((raw) => {
      const token = raw.trim();
      const lower = token.toLowerCase();
      if (KEY_NAME_MAP[lower]) {
        return KEY_NAME_MAP[lower];
      }
      if (/^f([1-9]|1[0-2])$/i.test(token)) {
        return token.toUpperCase();
      }
      return token;
    })
    .filter(Boolean)
    .join("+");
}

function escapeDoubleQuoted(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
}

function jsonObjectToLiveLines(obj: Record<string, unknown>): string[] {
  if (Array.isArray(obj.commands)) {
    const out: string[] = [];
    for (const item of obj.commands) {
      if (typeof item === "string") {
        out.push(item);
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        out.push(...jsonObjectToLiveLines(item as Record<string, unknown>));
      }
    }
    return out;
  }
  if (Array.isArray(obj.actions)) {
    const out: string[] = [];
    for (const item of obj.actions) {
      if (typeof item === "string") {
        out.push(item);
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        out.push(...jsonObjectToLiveLines(item as Record<string, unknown>));
      }
    }
    return out;
  }

  const rawVerb = String(obj.verb ?? obj.action ?? obj.type ?? "")
    .trim()
    .toLowerCase();
  if (!rawVerb) {
    return [];
  }
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v)
      ? v
      : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))
        ? Number(v)
        : null;

  switch (rawVerb) {
    case "click": {
      const x = num(obj.x);
      const y = num(obj.y);
      const button =
        typeof obj.button === "string" ? ` ${obj.button.toLowerCase()}` : "";
      if (x !== null && y !== null) {
        return [`click ${x} ${y}${button}`];
      }
      return [];
    }
    case "double_click":
    case "dblclick": {
      const x = num(obj.x);
      const y = num(obj.y);
      return x !== null && y !== null ? [`double_click ${x} ${y}`] : [];
    }
    case "right_click": {
      const x = num(obj.x);
      const y = num(obj.y);
      return x !== null && y !== null ? [`right_click ${x} ${y}`] : [];
    }
    case "move": {
      const x = num(obj.x);
      const y = num(obj.y);
      return x !== null && y !== null ? [`move ${x} ${y}`] : [];
    }
    case "drag": {
      const x1 = num(obj.x1 ?? obj.fromX ?? obj.startX);
      const y1 = num(obj.y1 ?? obj.fromY ?? obj.startY);
      const x2 = num(obj.x2 ?? obj.toX ?? obj.endX);
      const y2 = num(obj.y2 ?? obj.toY ?? obj.endY);
      return x1 !== null && y1 !== null && x2 !== null && y2 !== null
        ? [`drag ${x1} ${y1} ${x2} ${y2}`]
        : [];
    }
    case "scroll": {
      const x = num(obj.x) ?? 640;
      const y = num(obj.y) ?? 400;
      const dx = num(obj.dx) ?? 0;
      const dy = num(obj.dy) ?? 200;
      return [`scroll ${x} ${y} ${dx} ${dy}`];
    }
    case "type": {
      const text = String(obj.text ?? obj.value ?? "");
      return [`type "${escapeDoubleQuoted(text)}"`];
    }
    case "press":
    case "hotkey": {
      const key = String(obj.key ?? obj.keys ?? obj.combo ?? "").trim();
      return key ? [`${rawVerb} ${key}`] : [];
    }
    case "hold_key": {
      const key = String(obj.key ?? "").trim();
      const ms = num(obj.ms ?? obj.durationMs) ?? 300;
      return key ? [`hold_key ${key} ${Math.round(ms)}`] : [];
    }
    case "wait": {
      const ms = num(obj.ms ?? obj.durationMs ?? obj.waitMs) ?? 500;
      return [`wait ${Math.max(50, Math.round(ms))}`];
    }
    case "done": {
      const summary = String(obj.summary ?? obj.text ?? obj.reason ?? "");
      return summary ? [`done "${escapeDoubleQuoted(summary)}"`] : ["done"];
    }
    case "noop":
      return ["noop"];
    default:
      return [];
  }
}

function rescueDirectionalScrollLine(line: string): string | null {
  const match =
    /^scroll\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(up|down|left|right)(?:\s+(-?\d+(?:\.\d+)?))?$/i.exec(
      line.trim(),
    );
  if (!match) {
    return null;
  }
  const x = match[1]!;
  const y = match[2]!;
  const dir = match[3]!.toLowerCase();
  const amount = match[4] ? Math.abs(Number(match[4])) : 3;
  const deltaPx = amount <= 20 ? Math.round(amount * 120) : Math.round(amount);
  if (dir === "down") return `scroll ${x} ${y} 0 ${deltaPx}`;
  if (dir === "up") return `scroll ${x} ${y} 0 ${-deltaPx}`;
  if (dir === "right") return `scroll ${x} ${y} ${deltaPx} 0`;
  return `scroll ${x} ${y} ${-deltaPx} 0`;
}

function liveCommandToParsedAction(cmd: LiveCommand): ParsedReflexCommand {
  switch (cmd.verb) {
    case "click": {
      const x = Number(cmd.args.x ?? 0);
      const y = Number(cmd.args.y ?? 0);
      const rawButton = String(cmd.args.button ?? "left").toLowerCase();
      const button: "left" | "right" | "middle" =
        rawButton === "right" || rawButton === "middle" ? rawButton : "left";
      return {
        verb: "click",
        args: button === "left" ? [x, y] : [x, y, button],
        button,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "double_click":
    case "right_click":
    case "move": {
      const x = Number(cmd.args.x ?? 0);
      const y = Number(cmd.args.y ?? 0);
      return {
        verb: cmd.verb,
        args: [x, y],
        ...(cmd.verb === "right_click" ? { button: "right" as const } : {}),
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "mouse_down":
    case "mouse_up": {
      const hasCoords =
        typeof cmd.args.x === "number" && typeof cmd.args.y === "number";
      const args = hasCoords ? [Number(cmd.args.x), Number(cmd.args.y)] : [];
      return {
        verb: cmd.verb,
        args,
        button: "left",
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "drag":
      return {
        verb: "drag",
        args: [
          Number(cmd.args.x1 ?? 0),
          Number(cmd.args.y1 ?? 0),
          Number(cmd.args.x2 ?? 0),
          Number(cmd.args.y2 ?? 0),
        ],
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    case "scroll":
      return {
        verb: "scroll",
        args: [
          Number(cmd.args.x ?? 0),
          Number(cmd.args.y ?? 0),
          Number(cmd.args.dx ?? 0),
          Number(cmd.args.dy ?? 0),
        ],
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    case "type": {
      const text = String(cmd.args.text ?? "");
      return {
        verb: "type",
        args: [text],
        text,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "press": {
      const key = String(cmd.args.key ?? "");
      const keys = key.split("+").filter(Boolean);
      return {
        verb: "press",
        args: [key],
        keys,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "hotkey": {
      const combo = String(cmd.args.keys ?? "");
      const keys = combo.split("+").filter(Boolean);
      return {
        verb: "hotkey",
        args: [combo],
        keys,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "hold_key": {
      const key = String(cmd.args.key ?? "");
      const ms = Number(cmd.args.ms ?? 200);
      return {
        verb: "hold_key",
        args: [key, ms],
        keys: [key],
        waitMs: ms,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "key_down":
    case "key_up": {
      const key = String(cmd.args.key ?? "");
      return {
        verb: cmd.verb,
        args: [key],
        keys: [key],
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "wait": {
      const waitMs = Number(cmd.args.ms ?? 250);
      return {
        verb: "wait",
        args: [waitMs],
        waitMs,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "done": {
      const summary =
        typeof cmd.args.summary === "string" ? cmd.args.summary : "done";
      return {
        verb: "done",
        args: [summary],
        text: summary,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    case "say": {
      const text = String(cmd.args.text ?? "");
      return {
        verb: "say",
        args: [text],
        text,
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
    }
    default:
      return {
        verb: cmd.verb,
        args: [],
        rawLine: cmd.raw,
        liveCommand: cmd,
      };
  }
}

export interface ParsedModelActions {
  readonly commands: readonly ParsedReflexCommand[];
  readonly parseErrors: readonly string[];
  readonly sanitizedLines: readonly string[];
}

export function parseModelActions(rawContent: string): ParsedModelActions {
  const withoutThink = rawContent
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  if (!withoutThink) {
    return {
      commands: [],
      parseErrors: ["Model returned empty content."],
      sanitizedLines: [],
    };
  }

  const fencedMatches = [
    ...withoutThink.matchAll(/```(?:[a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g),
  ];
  const candidateBody =
    fencedMatches.length > 0
      ? fencedMatches.map((m) => (m[1] ?? "").trim()).join("\n")
      : withoutThink;

  const trimmedBody = candidateBody.trim();
  const commands: ParsedReflexCommand[] = [];
  const parseErrors: string[] = [];
  const sanitizedLines: string[] = [];

  if (
    (trimmedBody.startsWith("{") && trimmedBody.endsWith("}")) ||
    (trimmedBody.startsWith("[") && trimmedBody.endsWith("]"))
  ) {
    try {
      const parsedJson: unknown = JSON.parse(trimmedBody);
      let rescuedLines: string[] = [];
      if (Array.isArray(parsedJson)) {
        for (const item of parsedJson) {
          if (typeof item === "string") {
            rescuedLines.push(item);
          } else if (item && typeof item === "object" && !Array.isArray(item)) {
            rescuedLines.push(
              ...jsonObjectToLiveLines(item as Record<string, unknown>),
            );
          }
        }
      } else if (parsedJson && typeof parsedJson === "object") {
        rescuedLines = jsonObjectToLiveLines(
          parsedJson as Record<string, unknown>,
        );
      }

      if (rescuedLines.length > 0) {
        for (const line of rescuedLines) {
          const parsedCmd = parseLiveCommand(line);
          if (parsedCmd) {
            commands.push(liveCommandToParsedAction(parsedCmd));
            sanitizedLines.push(parsedCmd.raw);
          } else {
            parseErrors.push(`JSON rescue parse error: "${line.slice(0, 80)}"`);
          }
        }
        return { commands, parseErrors, sanitizedLines };
      }
    } catch {
      // Fall through to live grammar line-by-line parsing.
    }
  }

  const lines = candidateBody
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("```"));

  for (const line of lines) {
    const cleaned = line.replace(/^[-*]\s+/, "").trim();
    if (!cleaned) {
      continue;
    }

    const rescuedScroll = rescueDirectionalScrollLine(cleaned);
    const candidate = rescuedScroll ?? cleaned;
    const parsedCmd = parseLiveCommand(candidate);
    if (parsedCmd) {
      commands.push(liveCommandToParsedAction(parsedCmd));
      sanitizedLines.push(parsedCmd.raw);
      continue;
    }

    parseErrors.push(`Unparseable line "${cleaned.slice(0, 80)}"`);
  }

  return { commands, parseErrors, sanitizedLines };
}

/**
 * Normalizes non-canonical Fast-gear model output (fenced JSON actions or
 * directional `scroll X Y down N`) into live grammar lines while leaving
 * Slow-gear JSON reflections and valid live grammar lines intact.
 */
function normalizeFastGearContentForLiveLoop(rawContent: string): string {
  const withoutThink = rawContent
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  if (!withoutThink) {
    return rawContent;
  }
  const fencedMatches = [
    ...withoutThink.matchAll(/```(?:[a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g),
  ];
  const body = (
    fencedMatches.length > 0
      ? fencedMatches.map((m) => (m[1] ?? "").trim()).join("\n")
      : withoutThink
  ).trim();

  if (
    (body.startsWith("{") && body.endsWith("}")) ||
    (body.startsWith("[") && body.endsWith("]"))
  ) {
    try {
      const parsedJson: unknown = JSON.parse(body);
      const rescued = Array.isArray(parsedJson)
        ? parsedJson.flatMap((item) =>
            typeof item === "string"
              ? [item]
              : item && typeof item === "object"
                ? jsonObjectToLiveLines(item as Record<string, unknown>)
                : [],
          )
        : parsedJson && typeof parsedJson === "object"
          ? jsonObjectToLiveLines(parsedJson as Record<string, unknown>)
          : [];
      if (rescued.length > 0) {
        return rescued.join("\n") + "\n";
      }
    } catch {
      // Keep line-by-line normalization below.
    }
  }

  const outLines: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("```")) continue;
    const rescuedScroll = rescueDirectionalScrollLine(
      trimmed.replace(/^[-*]\s+/, ""),
    );
    outLines.push(rescuedScroll ?? rawLine);
  }
  return outLines.length > 0 ? outLines.join("\n") + "\n" : rawContent;
}

export interface ActionExecutionSummary {
  readonly executedCount: number;
  readonly sawDone: boolean;
  readonly doneSummary: string | null;
  readonly receipts: readonly string[];
}

export async function executeReflexCommandsOnPage(
  page: LiveEvalPage,
  commands: readonly ParsedReflexCommand[],
  viewport: {
    readonly width: number;
    readonly height: number;
  } = LIVE_EVAL_VIEWPORT,
): Promise<ActionExecutionSummary> {
  let executedCount = 0;
  let sawDone = false;
  let doneSummary: string | null = null;
  const receipts: string[] = [];

  for (const cmd of commands) {
    switch (cmd.verb) {
      case "click": {
        const x = Number(cmd.args[0] ?? 500);
        const y = Number(cmd.args[1] ?? 500);
        const pt = mapNormalizedToViewport(x, y, viewport);
        const button = cmd.button ?? "left";
        await page.mouseClick(pt.x, pt.y, button);
        executedCount += 1;
        receipts.push(`click(${pt.x},${pt.y},${button})`);
        break;
      }
      case "double_click": {
        const x = Number(cmd.args[0] ?? 500);
        const y = Number(cmd.args[1] ?? 500);
        const pt = mapNormalizedToViewport(x, y, viewport);
        await page.mouseDblClick(pt.x, pt.y);
        executedCount += 1;
        receipts.push(`double_click(${pt.x},${pt.y})`);
        break;
      }
      case "right_click": {
        const x = Number(cmd.args[0] ?? 500);
        const y = Number(cmd.args[1] ?? 500);
        const pt = mapNormalizedToViewport(x, y, viewport);
        await page.mouseClick(pt.x, pt.y, "right");
        executedCount += 1;
        receipts.push(`right_click(${pt.x},${pt.y})`);
        break;
      }
      case "move": {
        const x = Number(cmd.args[0] ?? 500);
        const y = Number(cmd.args[1] ?? 500);
        const pt = mapNormalizedToViewport(x, y, viewport);
        await page.mouseMove(pt.x, pt.y);
        executedCount += 1;
        receipts.push(`move(${pt.x},${pt.y})`);
        break;
      }
      case "drag": {
        const x1 = Number(cmd.args[0] ?? 500);
        const y1 = Number(cmd.args[1] ?? 500);
        const x2 = Number(cmd.args[2] ?? 500);
        const y2 = Number(cmd.args[3] ?? 500);
        const p1 = mapNormalizedToViewport(x1, y1, viewport);
        const p2 = mapNormalizedToViewport(x2, y2, viewport);
        await page.mouseDrag(p1.x, p1.y, p2.x, p2.y);
        executedCount += 1;
        receipts.push(`drag(${p1.x},${p1.y}->${p2.x},${p2.y})`);
        break;
      }
      case "mouse_down": {
        const hasCoords =
          cmd.args.length >= 2 && typeof cmd.args[0] === "number";
        if (hasCoords) {
          const pt = mapNormalizedToViewport(
            Number(cmd.args[0]),
            Number(cmd.args[1]),
            viewport,
          );
          await page.mouseDown(pt.x, pt.y, cmd.button ?? "left");
          receipts.push(`mouse_down(${pt.x},${pt.y})`);
        } else {
          await page.mouseDown(undefined, undefined, cmd.button ?? "left");
          receipts.push("mouse_down()");
        }
        executedCount += 1;
        break;
      }
      case "mouse_up": {
        const hasCoords =
          cmd.args.length >= 2 && typeof cmd.args[0] === "number";
        if (hasCoords) {
          const pt = mapNormalizedToViewport(
            Number(cmd.args[0]),
            Number(cmd.args[1]),
            viewport,
          );
          await page.mouseUp(pt.x, pt.y, cmd.button ?? "left");
          receipts.push(`mouse_up(${pt.x},${pt.y})`);
        } else {
          await page.mouseUp(undefined, undefined, cmd.button ?? "left");
          receipts.push("mouse_up()");
        }
        executedCount += 1;
        break;
      }
      case "scroll": {
        const x = Number(cmd.args[0] ?? 500);
        const y = Number(cmd.args[1] ?? 500);
        const dx = Number(cmd.args[2] ?? 0);
        const dy = Number(cmd.args[3] ?? 200);
        const pt = mapNormalizedToViewport(x, y, viewport);
        await page.mouseWheel(pt.x, pt.y, dx, dy);
        executedCount += 1;
        receipts.push(`scroll(${pt.x},${pt.y},${dx},${dy})`);
        break;
      }
      case "type": {
        const text = cmd.text ?? String(cmd.args[0] ?? "");
        await page.keyboardType(text);
        executedCount += 1;
        receipts.push(`type(${JSON.stringify(text.slice(0, 40))})`);
        break;
      }
      case "press":
      case "hotkey": {
        const keys =
          cmd.keys && cmd.keys.length > 0
            ? cmd.keys
            : String(cmd.args[0] ?? "").split("+");
        const combo = normalizePlaywrightKeyCombo(keys);
        if (combo) {
          await page.keyboardPress(combo);
          executedCount += 1;
          receipts.push(`${cmd.verb}(${combo})`);
        }
        break;
      }
      case "wait": {
        const ms = Math.min(
          5_000,
          Math.max(0, cmd.waitMs ?? Number(cmd.args[0] ?? 300)),
        );
        await page.waitForTimeout(ms);
        executedCount += 1;
        receipts.push(`wait(${ms}ms)`);
        break;
      }
      case "done": {
        sawDone = true;
        doneSummary = cmd.text ?? "done";
        receipts.push(`done(${JSON.stringify(doneSummary)})`);
        return { executedCount, sawDone, doneSummary, receipts };
      }
      case "say": {
        receipts.push(`say(${JSON.stringify((cmd.text ?? "").slice(0, 60))})`);
        break;
      }
      case "noop": {
        receipts.push(cmd.verb);
        break;
      }
      default: {
        receipts.push(`ignored(${cmd.verb})`);
        break;
      }
    }
  }

  return { executedCount, sawDone, doneSummary, receipts };
}

export interface VlmCallResult {
  readonly content: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
}

function extractAssistantText(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    return "";
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return "";
  }
  const first = choices[0] as {
    message?: { content?: unknown };
    delta?: { content?: unknown };
    text?: unknown;
  };
  const content =
    first?.message?.content ?? first?.delta?.content ?? first?.text;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function extractUsage(payload: unknown): {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
} {
  if (!payload || typeof payload !== "object") {
    return { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  }
  const usage = (payload as { usage?: Record<string, unknown> }).usage;
  if (!usage || typeof usage !== "object") {
    return { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  }
  const promptTokens =
    typeof usage.prompt_tokens === "number" &&
    Number.isFinite(usage.prompt_tokens)
      ? Math.max(0, Math.round(usage.prompt_tokens))
      : 0;
  const completionTokens =
    typeof usage.completion_tokens === "number" &&
    Number.isFinite(usage.completion_tokens)
      ? Math.max(0, Math.round(usage.completion_tokens))
      : 0;
  const details = usage.prompt_tokens_details as
    | { cached_tokens?: unknown }
    | undefined;
  const cachedTokens =
    typeof details?.cached_tokens === "number" &&
    Number.isFinite(details.cached_tokens)
      ? Math.max(0, Math.round(details.cached_tokens))
      : typeof usage.cached_tokens === "number" &&
          Number.isFinite(usage.cached_tokens)
        ? Math.max(0, Math.round(usage.cached_tokens))
        : 0;
  return { promptTokens, completionTokens, cachedTokens };
}

export async function callVlmChatCompletion(params: {
  readonly vlm: ResolvedVlmConfig;
  readonly messages: readonly unknown[];
  readonly temperature: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}): Promise<VlmCallResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (params.vlm.apiKey) {
    headers.Authorization = `Bearer ${params.vlm.apiKey}`;
  }

  const body = JSON.stringify({
    model: params.vlm.model,
    messages: params.messages,
    temperature: params.temperature,
    max_tokens: params.maxTokens,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  let response: Response;
  try {
    response = await params.fetchImpl(params.vlm.endpointUrl, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `VLM request failed: ${scrubSecrets(rawMsg, [params.vlm.apiKey])}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    let errText: string;
    try {
      errText = (await response.text()).slice(0, 300);
    } catch {
      errText = response.statusText;
    }
    throw new Error(
      `VLM HTTP ${response.status}: ${scrubSecrets(errText, [params.vlm.apiKey])}`,
    );
  }

  const json: unknown = await response.json();
  const content = extractAssistantText(json);
  const usage = extractUsage(json);
  return {
    content,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedTokens: usage.cachedTokens,
  };
}

function loadArenaVoiceManifestMap(arenaRootDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const manifestPath = path.join(arenaRootDir, "voice", "manifest.json");
  if (!existsSync(manifestPath)) return map;
  try {
    interface ArenaVoiceClipEntry {
      readonly pcm_sha256?: unknown;
      readonly text?: unknown;
      readonly asr?: unknown;
    }
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      readonly clips?:
        | readonly ArenaVoiceClipEntry[]
        | Readonly<Record<string, ArenaVoiceClipEntry>>;
    };
    // Upstream `voice/manifest.json` keys `clips` by `"<lang>.<clip>"`; also accept arrays.
    const rawClips = parsed.clips;
    const clipList: readonly ArenaVoiceClipEntry[] = Array.isArray(rawClips)
      ? (rawClips as readonly ArenaVoiceClipEntry[])
      : rawClips && typeof rawClips === "object"
        ? Object.values(
            rawClips as Readonly<Record<string, ArenaVoiceClipEntry>>,
          )
        : [];
    for (const clip of clipList) {
      if (!clip || typeof clip !== "object") continue;
      const sha =
        typeof clip.pcm_sha256 === "string"
          ? clip.pcm_sha256.trim().toLowerCase()
          : "";
      const text =
        typeof clip.text === "string" && clip.text.trim().length > 0
          ? clip.text.trim()
          : typeof clip.asr === "string" && clip.asr.trim().length > 0
            ? clip.asr.trim()
            : "";
      if (sha && text) {
        map.set(sha, text);
      }
    }
  } catch {
    // Ignore optional voice manifest read errors on custom synthetic test arenas.
  }
  return map;
}

/** Only text the player can copy from the task guide, never page chrome or a generated fallback. */
export function buildArenaLiveTaskPrompt(
  guidePrompt: string,
  pageContext: ArenaPageContext,
): string {
  const task =
    guidePrompt.trim() ||
    (pageContext.hasAgentGuide ? "" : pageContext.promptText.trim());
  if (!task)
    throw new Error("Arena task instruction missing (empty agent guide)");
  return task;
}

const NEGATED_PASS_PHRASES_RE =
  /未通过|不通过|没通过|未能通过|未完成|没完成|通过\s*\d+\s*\/\s*\d+/g;

function stripNegatedPassPhrases(text: string): string {
  return text.replace(NEGATED_PASS_PHRASES_RE, " ");
}

function parseArenaScoreText(txt: string | undefined): number | null {
  if (!txt) return null;
  const slashThousandMatch = /(\d+(?:\.\d+)?)\s*\/\s*1000\b/i.exec(txt);
  if (slashThousandMatch) {
    const val = Number(slashThousandMatch[1]);
    return Number.isFinite(val) ? val : null;
  }
  const labeledMatch =
    /(?:最终得分|总分|得分|分数|成绩|final\s+score|\bscore)\s*(?:[:：=]\s*|\s+)(\d+(?:\.\d+)?)/i.exec(
      txt,
    );
  if (labeledMatch) {
    const val = Number(labeledMatch[1]);
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

export function classifyCompletionFromSignals(signals: {
  readonly arenaResult?: unknown;
  readonly resultText?: string;
  readonly scoreText?: string;
  readonly statusText?: string;
  readonly bannerText?: string;
  readonly doneSelectorVisible?: boolean;
  readonly bodyText: string;
}): ArenaCompletionSignal {
  const bodyExcerpt = signals.bodyText
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);

  if (signals.arenaResult && typeof signals.arenaResult === "object") {
    const obj = signals.arenaResult as Record<string, unknown>;
    const rawScore =
      typeof obj.score === "number" && Number.isFinite(obj.score)
        ? obj.score
        : null;
    const statusStr = String(
      obj.status ?? obj.message ?? obj.result ?? "",
    ).trim();
    const sanitizedStatus = stripNegatedPassPhrases(statusStr);
    const explicitPassed =
      typeof obj.passed === "boolean"
        ? obj.passed
        : typeof obj.pass === "boolean"
          ? obj.pass
          : null;
    const finished =
      obj.done === true ||
      obj.finished === true ||
      explicitPassed !== null ||
      rawScore !== null ||
      /\b(pass|passed|fail|failed|complete|completed|done)\b|未通过|不通过|通过|失败|完成/i.test(
        statusStr,
      );
    if (finished) {
      let passed: boolean | "unknown" = "unknown";
      if (explicitPassed !== null) {
        passed = explicitPassed;
      } else if (
        /\b(fail|failed|error|timeout)\b|未通过|不通过|没通过|失败|超时/i.test(
          statusStr,
        )
      ) {
        passed = false;
      } else if (
        /\b(pass|passed|success|complete|completed|win)\b|通过|成功|完成/i.test(
          sanitizedStatus,
        )
      ) {
        passed = true;
      } else if (rawScore !== null) {
        passed = rawScore >= ARENA_PASS_SCORE_THRESHOLD;
      }
      return {
        finished: true,
        passed,
        statusText:
          statusStr ||
          (rawScore !== null ? `score=${rawScore}` : String(passed)),
        score: rawScore,
        pageTextExcerpt: bodyExcerpt,
      };
    }
  }

  const combinedStatus = [
    signals.resultText,
    signals.statusText,
    signals.scoreText,
    signals.bannerText,
  ]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim())
    .join(" | ");

  const score =
    parseArenaScoreText(signals.scoreText) ??
    parseArenaScoreText(signals.resultText) ??
    parseArenaScoreText(combinedStatus) ??
    parseArenaScoreText(bodyExcerpt);

  // Guard against inter-level intermission screens (e.g.
  // "L1 未通过 550 / 1000 下一局 · L2 ... 4 秒后自动开始 结束并结算").
  const nextRoundRe =
    /(?:下一局|下一关|下一轮|\bnext\s+(?:round|level|stage)\b)/i;
  const autoStartRe = /(?:自动开始|\bauto[\s-]*start\b)/i;
  const countdownAutoStartRe =
    /(?:\d+\s*(?:秒|s)\s*后?\s*自动开始|\bauto[\s-]*start\s+in\s+\d+)/i;
  const isInterLevelIntermission =
    ((nextRoundRe.test(combinedStatus) || nextRoundRe.test(bodyExcerpt)) &&
      (autoStartRe.test(combinedStatus) || autoStartRe.test(bodyExcerpt))) ||
    countdownAutoStartRe.test(combinedStatus) ||
    countdownAutoStartRe.test(bodyExcerpt);

  if (isInterLevelIntermission) {
    return {
      finished: false,
      passed: "unknown",
      statusText: combinedStatus,
      score,
      pageTextExcerpt: bodyExcerpt,
    };
  }

  const isLadderSummary =
    /测试完成|\btest\s+complete\b/i.test(combinedStatus) ||
    /测试完成|\btest\s+complete\b/i.test(bodyExcerpt);
  const passRegex =
    /\b(?:PASS|PASSED|SUCCESS|COMPLETED|WELL DONE|VICTORY|CLEARED)\b|任务完成|挑战完成|挑战成功|通关|恭喜完成|已通过|通过/i;
  const failRegex =
    /\b(?:FAIL|FAILED|GAME OVER|TIMED OUT|TIMEOUT|INVALID ROUND|TEST STOPPED|KEEP GOING)\b|未通过|不通过|没通过|挑战失败|任务失败|失败|超时|本轮无效|测试已停止|再试一次/i;

  const sanitizedCombined = stripNegatedPassPhrases(combinedStatus);
  const sanitizedExcerpt = stripNegatedPassPhrases(bodyExcerpt);
  const hasPassSignal =
    passRegex.test(sanitizedCombined) || passRegex.test(sanitizedExcerpt);
  const hasFailSignal =
    failRegex.test(combinedStatus) || failRegex.test(bodyExcerpt);

  const finished =
    Boolean(signals.doneSelectorVisible) ||
    Boolean(signals.resultText && signals.resultText.trim().length > 0) ||
    isLadderSummary ||
    hasPassSignal ||
    hasFailSignal;

  if (finished) {
    let passed: boolean | "unknown" = "unknown";
    if (hasFailSignal && !hasPassSignal) {
      passed = false;
    } else if (isLadderSummary && score !== null) {
      passed = score >= ARENA_PASS_SCORE_THRESHOLD;
    } else if (hasPassSignal && !hasFailSignal) {
      passed = true;
    } else if (score !== null) {
      passed = score >= ARENA_PASS_SCORE_THRESHOLD;
    }
    return {
      finished: true,
      passed,
      statusText:
        combinedStatus || (score !== null ? `score=${score}` : "finished"),
      score,
      pageTextExcerpt: bodyExcerpt,
    };
  }

  return {
    finished: false,
    passed: "unknown",
    statusText: combinedStatus,
    score,
    pageTextExcerpt: bodyExcerpt,
  };
}

function computeAvg(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function formatLiveEvalReportMarkdown(
  report: Omit<LiveEvalReport, "markdown">,
): string {
  const { summary, dimensions, tasks, offlineViolations } = report;
  const summaryAvgScore =
    typeof summary.avgScore === "number" && Number.isFinite(summary.avgScore)
      ? summary.avgScore
      : tasks.length > 0
        ? tasks.reduce((acc, t) => acc + (t.score ?? 0), 0) / tasks.length
        : 0;
  const summaryScoredTasks =
    typeof summary.scoredTasks === "number" &&
    Number.isFinite(summary.scoredTasks)
      ? summary.scoredTasks
      : tasks.filter(
          (t) => typeof t.score === "number" && Number.isFinite(t.score),
        ).length;
  const lines: string[] = [
    "# Skydive-Arena Live VLM Evaluation Report",
    "",
    `- **Model**: \`${summary.model}\``,
    `- **Web AX**: ${report.axPolicy ?? "off"}`,
    ...(summary.activeProviderProfile
      ? [`- **Provider Profile**: \`${summary.activeProviderProfile}\``]
      : []),
    ...(summary.coordinateSpace
      ? [`- **Coordinate Space**: \`${summary.coordinateSpace}\``]
      : []),
    ...(summary.arenaMode || summary.audioMode
      ? [
          `- **Arena Mode**: \`${summary.arenaMode ?? "ladder"}\` | **Audio Mode**: \`${summary.audioMode ?? "acoustic-live"}\``,
        ]
      : []),
    ...(summary.voiceTriage
      ? [
          `- **Voice Triage**: stop=${String(summary.voiceTriage.stop)}, drop=${String(summary.voiceTriage.drop)}, steer=${String(summary.voiceTriage.steer)}, new_task=${String(summary.voiceTriage.new_task)}, holds=${String(summary.voiceTriage.holdCount)}, bypasses=${String(summary.voiceTriage.holdBypassCount)}, hold_p95=${String(Math.round(summary.voiceTriage.holdDurationP95Ms))} ms`,
        ]
      : []),
    `- **Locale**: \`${summary.lang}\``,
    `- **Seed**: \`${summary.seed}\``,
    `- **Generated At**: \`${summary.generatedAt}\``,
    `- **Mean Score (0..1000)**: **${summaryAvgScore.toFixed(1)} / 1000** (scored tasks: ${summaryScoredTasks}/${summary.totalTasks})`,
    `- **Pass Rate**: **${summary.passedTasks}/${summary.totalTasks}** (${(summary.passRate * 100).toFixed(1)}%) — Failed: ${summary.failedTasks}, Unknown: ${summary.unknownTasks}`,
    `- **Avg Steps**: ${summary.avgSteps.toFixed(1)} | **Avg Duration**: ${Math.round(summary.avgDurationMs)} ms${summary.avgTtftMs !== undefined && summary.avgTtftMs !== null ? ` | **Avg TTFT**: ${Math.round(summary.avgTtftMs)} ms` : ""}${summary.fastTtftP50Ms !== undefined && summary.fastTtftP50Ms !== null ? ` | **Fast Step TTFT P50**: ${summary.fastTtftP50Ms.toFixed(1)} ms${summary.fastTtftP90Ms !== undefined && summary.fastTtftP90Ms !== null ? ` (P90: ${summary.fastTtftP90Ms.toFixed(1)} ms)` : ""}` : ""}`,
    ...(summary.fastStepStagesP50Ms &&
    Object.keys(summary.fastStepStagesP50Ms).length > 0
      ? [
          `- **Fast Step Stages P50 (ms)**: ${Object.entries(
            summary.fastStepStagesP50Ms,
          )
            .map(([k, v]) => `${k}=${v.toFixed(1)}`)
            .join(", ")}`,
        ]
      : []),
    `- **Total Tokens**: ${summary.totalTokens} (prompt: ${summary.totalPromptTokens}, completion: ${summary.totalCompletionTokens}, cached: ${summary.totalCachedTokens}${summary.avgCacheHitRatio !== undefined ? `, cache hit: ${(summary.avgCacheHitRatio * 100).toFixed(1)}%` : ""})`,
    `- **Live Runtime**: dual-gear turns=${summary.totalDualGearTurns ?? 0}, slow-gear calls=${summary.totalSlowGearCalls ?? 0}, frames ingested=${summary.totalFramesIngested ?? 0}, motion samples=${summary.totalMotionSamplesRecorded ?? 0}`,
    `- **Deduped Frames**: ${summary.totalDedupedFrames} | **Parse Errors**: ${summary.totalParseErrors}`,
    `- **Offline Isolation**: ${offlineViolations.length === 0 ? "PASS (0 external requests)" : `FAIL (${offlineViolations.length} violation(s))`}`,
    "",
    "## Dimension Summary (A–E)",
    "",
    "| Dim | Name | Mean Score | Passed | Failed | Unknown | Pass Rate | Avg Steps | Avg Duration (ms) | Tokens |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const dim of dimensions) {
    const label =
      summary.lang === "zh" ? `${dim.labelZh} (${dim.labelEn})` : dim.labelEn;
    const dimAvgScore =
      typeof dim.avgScore === "number" && Number.isFinite(dim.avgScore)
        ? dim.avgScore
        : 0;
    lines.push(
      `| ${dim.dimension} | ${label} | ${dimAvgScore.toFixed(1)} | ${dim.passedTasks}/${dim.totalTasks} | ${dim.failedTasks} | ${dim.unknownTasks} | ${(dim.passRate * 100).toFixed(1)}% | ${dim.avgSteps.toFixed(1)} | ${Math.round(dim.avgDurationMs)} | ${dim.totalTokens} |`,
    );
  }

  lines.push(
    "",
    "## Per-Task Results",
    "",
    "| Task | Dim | Title | Passed | Score | Steps | Actions | Slow Calls | Frames | Dedup | Parse Err | Tokens | Cache % | TTFT (ms) | First Action (ms) | Duration (ms) | Status / Error |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );

  for (const task of tasks) {
    const passedLabel =
      task.passed === true
        ? "PASS"
        : task.passed === false
          ? "FAIL"
          : "UNKNOWN";
    const scoreLabel =
      task.score !== null ? String(Math.round(task.score)) : "-";
    const firstActionLabel =
      task.firstActionMs !== null
        ? String(Math.round(task.firstActionMs))
        : "-";
    const snap = task.runtimeSnapshot;
    const slowLabel = snap ? String(snap.slowGearCalls) : "-";
    const framesLabel = snap ? String(snap.framesIngested) : "-";
    const cacheLabel = snap ? `${(snap.cacheHitRatio * 100).toFixed(1)}%` : "-";
    const ttftLabel =
      snap?.fastTtft?.all?.p50Ms !== undefined
        ? String(Math.round(snap.fastTtft.all.p50Ms))
        : snap?.lastTtftMs !== undefined
          ? String(Math.round(snap.lastTtftMs))
          : "-";
    const note = (task.error ?? task.arenaStatusText ?? "")
      .replace(/\|/g, "\\|")
      .replace(/\s+/g, " ")
      .slice(0, 80);
    const title = task.title.replace(/\|/g, "\\|").slice(0, 32);
    lines.push(
      `| ${task.taskId} (\`${task.taskSlug}\`) | ${task.dimension} | ${title} | ${passedLabel} | ${scoreLabel} | ${task.stepsTaken} | ${task.actionsExecuted} | ${slowLabel} | ${framesLabel} | ${task.dedupedFrames} | ${task.parseErrors} | ${task.promptTokens + task.completionTokens} | ${cacheLabel} | ${ttftLabel} | ${firstActionLabel} | ${Math.round(task.durationMs)} | ${note} |`,
    );
  }

  if (tasks.some((task) => task.audioCapture)) {
    lines.push(
      "",
      "## Live audio coverage",
      "",
      "Only rendered Web Audio reaches speech recognition. Browser speech synthesis and standalone media playback are outside this capture path. Non-speech sounds may yield no transcript. Scores include tasks with no usable audio.",
      "",
      "| Task | Audio required | PCM chunks | Transcripts delivered | Capture errors | Queue drops |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
    );
    for (const task of tasks) {
      const stats = task.audioCapture;
      if (stats)
        lines.push(
          [
            "",
            task.taskId,
            stats.requiresAudio ? "yes" : "no",
            stats.chunks,
            stats.delivered,
            stats.failures,
            stats.dropped,
            "",
          ]
            .join(" | ")
            .trim(),
        );
    }
  }

  if (offlineViolations.length > 0) {
    lines.push("", "## Offline Isolation Violations", "");
    for (const v of offlineViolations) {
      lines.push(`- ${v}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

interface CompanionHeldState {
  readonly mouseButtons: Set<"left" | "right" | "middle">;
  readonly keys: Set<string>;
  cursorX: number;
  cursorY: number;
  hasMovedCursor: boolean;
}

async function executeCompanionBatchOnPage(
  page: LiveEvalPage,
  batch: ComputerCommandsData,
  allowedOrigin: string,
  heldState: CompanionHeldState,
  ax?: ChromiumAx,
): Promise<{
  readonly ok: boolean;
  readonly executed: number;
  readonly error?: string;
}> {
  let executed = 0;
  const cmds: readonly ComputerCommandItem[] = batch.cmds;

  try {
    for (let i = 0; i < cmds.length; i += 1) {
      let item = cmds[i]!;
      if (item.element && ax) item = { ...item, target: await ax.verify(item) };
      const next = cmds[i + 1];

      // Combine paired `[move X Y, hold/release mouse btn]` emitted by
      // `CompanionExecutor` for `mouse_down` / `mouse_up` into one page call.
      if (
        item.verb === "move" &&
        next &&
        (next.verb === "hold" || next.verb === "release") &&
        next.args[0] === "mouse"
      ) {
        const x = Math.round(Number(item.target?.x ?? item.args[0] ?? 640));
        const y = Math.round(Number(item.target?.y ?? item.args[1] ?? 400));
        const rawBtn = String(next.args[1] ?? "left").toLowerCase();
        const btn: "left" | "right" | "middle" =
          rawBtn === "right" || rawBtn === "middle" ? rawBtn : "left";
        if (next.verb === "hold") {
          await page.mouseDown(x, y, btn);
          heldState.mouseButtons.add(btn);
        } else {
          await page.mouseUp(x, y, btn);
          heldState.mouseButtons.delete(btn);
        }
        heldState.cursorX = x;
        heldState.cursorY = y;
        heldState.hasMovedCursor = true;
        executed += 1;
        i += 1;
        continue;
      }

      switch (item.verb) {
        case "click": {
          const x = Math.round(Number(item.target?.x ?? item.args[0] ?? 640));
          const y = Math.round(Number(item.target?.y ?? item.args[1] ?? 400));
          const rawBtn = String(item.args[2] ?? "left").toLowerCase();
          const btn: "left" | "right" | "middle" =
            rawBtn === "right" || rawBtn === "middle" ? rawBtn : "left";
          await page.mouseClick(x, y, btn);
          heldState.cursorX = x;
          heldState.cursorY = y;
          heldState.hasMovedCursor = true;
          executed += 1;
          break;
        }

        case "double": {
          const x = Math.round(Number(item.target?.x ?? item.args[0] ?? 640));
          const y = Math.round(Number(item.target?.y ?? item.args[1] ?? 400));
          await page.mouseDblClick(x, y);
          heldState.cursorX = x;
          heldState.cursorY = y;
          heldState.hasMovedCursor = true;
          executed += 1;
          break;
        }

        case "move": {
          const x = Math.round(Number(item.target?.x ?? item.args[0] ?? 640));
          const y = Math.round(Number(item.target?.y ?? item.args[1] ?? 400));
          await page.mouseMove(x, y);
          heldState.cursorX = x;
          heldState.cursorY = y;
          heldState.hasMovedCursor = true;
          executed += 1;
          break;
        }

        case "drag": {
          if (Array.isArray(item.waypoints) && item.waypoints.length >= 2) {
            const pts: Array<readonly [number, number]> = item.waypoints.map(
              (wp) =>
                [Math.round(Number(wp.x)), Math.round(Number(wp.y))] as const,
            );
            const firstPt = pts[0]!;
            const lastPt = pts[pts.length - 1]!;
            if (page.mouseDragPath) {
              await page.mouseDragPath(pts);
            } else {
              await page.mouseDown(firstPt[0], firstPt[1], "left");
              for (let k = 1; k < pts.length; k += 1) {
                const p = pts[k]!;
                await page.mouseMove(p[0], p[1]);
              }
              await page.mouseUp(lastPt[0], lastPt[1], "left");
            }
            heldState.cursorX = lastPt[0];
            heldState.cursorY = lastPt[1];
            heldState.hasMovedCursor = true;
            executed += 1;
            break;
          }
          const x1 = Math.round(Number(item.target?.x ?? item.args[0] ?? 640));
          const y1 = Math.round(Number(item.target?.y ?? item.args[1] ?? 400));
          const x2 = Math.round(
            Number(item.end_target?.x ?? item.args[2] ?? 640),
          );
          const y2 = Math.round(
            Number(item.end_target?.y ?? item.args[3] ?? 400),
          );
          await page.mouseDrag(x1, y1, x2, y2);
          heldState.cursorX = x2;
          heldState.cursorY = y2;
          heldState.hasMovedCursor = true;
          executed += 1;
          break;
        }

        case "scroll": {
          const x = Math.round(Number(item.target?.x ?? item.args[0] ?? 640));
          const y = Math.round(Number(item.target?.y ?? item.args[1] ?? 400));
          const dx = Math.round(Number(item.args[2] ?? 0));
          const dy = Math.round(Number(item.args[3] ?? 200));
          await page.mouseWheel(x, y, dx, dy);
          heldState.cursorX = x;
          heldState.cursorY = y;
          heldState.hasMovedCursor = true;
          executed += 1;
          break;
        }

        case "type": {
          const text = String(item.args[0] ?? "");
          await page.keyboardType(text);
          executed += 1;
          break;
        }

        case "press": {
          const rawCombo = item.args.map((a) => String(a)).join("+");
          const combo = normalizePlaywrightKeyCombo(rawCombo.split("+"));
          if (combo) {
            await page.keyboardPress(combo);
            executed += 1;
          }
          break;
        }

        case "hold": {
          if (item.args[0] === "mouse") {
            const rawBtn = String(item.args[1] ?? "left").toLowerCase();
            const btn: "left" | "right" | "middle" =
              rawBtn === "right" || rawBtn === "middle" ? rawBtn : "left";
            const tx = item.target ? Math.round(item.target.x) : undefined;
            const ty = item.target ? Math.round(item.target.y) : undefined;
            await page.mouseDown(tx, ty, btn);
            heldState.mouseButtons.add(btn);
            executed += 1;
          } else {
            const rawKey = String(item.args[0] ?? "");
            const combo = normalizePlaywrightKeyCombo(rawKey.split("+"));
            if (combo) {
              if (page.keyboardDown) {
                await page.keyboardDown(combo);
              } else {
                await page.keyboardPress(combo);
              }
              heldState.keys.add(combo);
              executed += 1;
            }
          }
          break;
        }

        case "release": {
          if (item.args[0] === "all") {
            for (const btn of [...heldState.mouseButtons]) {
              await page.mouseUp(undefined, undefined, btn);
              heldState.mouseButtons.delete(btn);
            }
            for (const key of [...heldState.keys]) {
              if (page.keyboardUp) {
                await page.keyboardUp(key);
              }
              heldState.keys.delete(key);
            }
          } else if (item.args[0] === "mouse") {
            const rawBtn = String(item.args[1] ?? "left").toLowerCase();
            const btn: "left" | "right" | "middle" =
              rawBtn === "right" || rawBtn === "middle" ? rawBtn : "left";
            const tx = item.target ? Math.round(item.target.x) : undefined;
            const ty = item.target ? Math.round(item.target.y) : undefined;
            await page.mouseUp(tx, ty, btn);
            heldState.mouseButtons.delete(btn);
            executed += 1;
          } else {
            const rawKey = String(item.args[0] ?? "");
            const combo = normalizePlaywrightKeyCombo(rawKey.split("+"));
            if (combo) {
              if (page.keyboardUp) {
                await page.keyboardUp(combo);
              }
              heldState.keys.delete(combo);
            }
          }
          break;
        }

        case "open": {
          const target = String(item.args[0] ?? "").trim();
          if (
            /^https?:\/\//i.test(target) &&
            isAllowedLoopbackUrl(target, allowedOrigin)
          ) {
            await page.goto(target);
            executed += 1;
          }
          break;
        }

        default:
          break;
      }
    }
    return { ok: true, executed };
  } catch (err) {
    return {
      ok: false,
      executed,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isSlowGearRequestBody(rawBody: string | undefined): boolean {
  if (!rawBody) return false;
  try {
    const parsed = JSON.parse(rawBody) as {
      readonly messages?: readonly { readonly content?: unknown }[];
    };
    const msgs = parsed.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return false;
    const lastContent = msgs[msgs.length - 1]?.content;
    const text =
      typeof lastContent === "string"
        ? lastContent
        : JSON.stringify(lastContent ?? "");
    return text.includes(MODE_SLOW);
  } catch {
    return false;
  }
}

export function computeUncachedTokens(usage: {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
}): number {
  return (
    Math.max(0, usage.promptTokens - usage.cachedTokens) +
    Math.max(0, usage.completionTokens)
  );
}

interface TaskTokenUsageAccumulator {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  uncachedTaskTokensUsed: number;
  uncachedDailyTokensUsed: number;
  budgetError: string | null;
}

export async function probeHostFrameDedupCapability(params: {
  readonly hostBaseUrl: string;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<boolean> {
  if (!isLocalOrPrivateLanBaseUrl(params.hostBaseUrl)) {
    return false;
  }
  let origin: string;
  try {
    origin = new URL(params.hostBaseUrl).origin;
  } catch {
    return false;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), params.timeoutMs ?? 1500);
  timer.unref?.();
  try {
    const headers: Record<string, string> = {};
    const apiKey = params.apiKey?.trim() ?? "";
    if (apiKey.length > 0) {
      headers.authorization = `Bearer ${apiKey}`;
    }
    const res = await params.fetchImpl(`${origin}/health`, {
      method: "GET",
      headers,
      signal: ac.signal,
    });
    if (!res.ok) return false;
    const headerFlag = res.headers.get("x-linger-frame-dedup");
    const json = (await res.json().catch(() => null)) as {
      readonly linger_frame_dedup?: unknown;
      readonly service?: unknown;
    } | null;
    return (
      headerFlag === "1" ||
      headerFlag?.toLowerCase() === "true" ||
      json?.linger_frame_dedup === true ||
      json?.service === "linger-skydive-dedup-gateway"
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createLiveEvalFetchBridge(params: {
  readonly baseFetch: typeof fetch;
  readonly vlm: ResolvedVlmConfig;
  readonly hostBaseUrl: string;
  readonly stepTimeoutMs: number;
  readonly taskTokenBudget: number;
  readonly dailyTokenBudget: number;
  readonly secrets: readonly string[];
  readonly usage: TaskTokenUsageAccumulator;
  readonly onBudgetExceeded: (reason: string) => void;
}): typeof fetch {
  let hostOrigin: string | null = null;
  try {
    hostOrigin = new URL(params.hostBaseUrl).origin;
  } catch {
    hostOrigin = null;
  }

  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    // Serve `/models` directly from BYOK `contextWindow` when explicitly known,
    // or forward gracefully so servers without `/v1/models` never crash.
    if (method === "GET" && /\/models(?:\?.*)?$/i.test(rawUrl)) {
      if (params.vlm.contextWindow) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: params.vlm.model,
                max_model_len: params.vlm.contextWindow,
              },
            ],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          },
        );
      }
      try {
        return await params.baseFetch(rawUrl, init);
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    }

    // Forward self-hosted dedup/vision gateway auxiliary endpoints as raw JSON
    // rather than rewriting them to `/chat/completions` or SSE-bridging them.
    let parsedRawUrl: URL | null;
    try {
      parsedRawUrl = new URL(rawUrl);
    } catch {
      parsedRawUrl = null;
    }
    const isAuxiliaryGatewayRequest =
      hostOrigin !== null &&
      parsedRawUrl !== null &&
      parsedRawUrl.origin === hostOrigin &&
      ((method === "GET" &&
        (/^\/health$/i.test(parsedRawUrl.pathname) ||
          /^\/v1\/loads$/i.test(parsedRawUrl.pathname))) ||
        (method === "POST" &&
          /\/vision\/preencode$/i.test(parsedRawUrl.pathname)));
    if (isAuxiliaryGatewayRequest) {
      const auxTimeoutMs = Math.min(
        method === "POST" ? 10_000 : 5_000,
        params.stepTimeoutMs,
      );
      const auxTimeoutController = new AbortController();
      const auxTimer = setTimeout(
        () => auxTimeoutController.abort(),
        auxTimeoutMs,
      );
      auxTimer.unref?.();
      const auxSignal = init?.signal
        ? AbortSignal.any([init.signal, auxTimeoutController.signal])
        : auxTimeoutController.signal;
      try {
        const auxRes = await params.baseFetch(rawUrl, {
          ...init,
          signal: auxSignal,
        });
        const auxText = await auxRes.text().catch(() => auxRes.statusText);
        if (!auxRes.ok) {
          return new Response(scrubSecrets(auxText, params.secrets), {
            status: auxRes.status,
            statusText: scrubSecrets(auxRes.statusText, params.secrets),
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        const headers = new Headers();
        auxRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower === "content-encoding" || lower === "content-length") {
            return;
          }
          headers.set(key, value);
        });
        return new Response(auxText, {
          status: auxRes.status,
          statusText: auxRes.statusText,
          headers,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `VLM gateway auxiliary request failed: ${scrubSecrets(msg, params.secrets)}`,
          { cause: err },
        );
      } finally {
        clearTimeout(auxTimer);
      }
    }

    const targetUrl = /\/chat\/completions(?:\?.*)?$/i.test(rawUrl)
      ? params.vlm.endpointUrl
      : rawUrl.startsWith(params.hostBaseUrl)
        ? params.vlm.endpointUrl
        : rawUrl;

    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const isSlowGear = isSlowGearRequestBody(rawBody);

    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(),
      params.stepTimeoutMs,
    );
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeoutController.signal])
      : timeoutController.signal;

    let response: Response;
    try {
      response = await params.baseFetch(targetUrl, {
        ...init,
        signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `VLM request failed: ${scrubSecrets(msg, params.secrets)}`,
        { cause: err },
      );
    }

    if (!response.ok) {
      clearTimeout(timer);
      const rawErrText = await response.text().catch(() => response.statusText);
      const scrubbed = scrubSecrets(rawErrText, params.secrets);
      return new Response(scrubbed, {
        status: response.status,
        statusText: scrubSecrets(response.statusText, params.secrets),
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const recordTokens = (u: {
      readonly promptTokens: number;
      readonly completionTokens: number;
      readonly cachedTokens: number;
    }): void => {
      if (u.promptTokens === 0 && u.completionTokens === 0) return;
      const uncachedDelta = computeUncachedTokens(u);
      params.usage.promptTokens += u.promptTokens;
      params.usage.completionTokens += u.completionTokens;
      params.usage.cachedTokens += u.cachedTokens;
      params.usage.uncachedTaskTokensUsed += uncachedDelta;
      params.usage.uncachedDailyTokensUsed += uncachedDelta;

      if (params.usage.uncachedTaskTokensUsed > params.taskTokenBudget) {
        const reason = `Uncached token budget exceeded (task=${params.usage.uncachedTaskTokensUsed}/${params.taskTokenBudget})`;
        params.usage.budgetError = reason;
        params.onBudgetExceeded(reason);
      } else if (
        params.usage.uncachedDailyTokensUsed > params.dailyTokenBudget
      ) {
        const reason = `Daily uncached token budget exceeded (${params.usage.uncachedDailyTokensUsed}/${params.dailyTokenBudget})`;
        params.usage.budgetError = reason;
        params.onBudgetExceeded(reason);
      }
    };

    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();

    // Bridge non-streaming JSON responses (mock servers or non-SSE proxies) into
    // OpenAI SSE chunks so `LiveModelClient` streams them natively.
    if (!contentType.includes("text/event-stream")) {
      let rawText: string;
      try {
        rawText = await response.text();
      } finally {
        clearTimeout(timer);
      }

      const trimmed = rawText.trim();
      if (trimmed.startsWith("data:")) {
        for (const line of trimmed.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === "[DONE]") continue;
          try {
            recordTokens(extractUsage(JSON.parse(dataStr)));
          } catch {
            // Ignore malformed SSE fragment.
          }
        }
        return new Response(trimmed + "\n\n", {
          status: response.status,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch {
        return new Response(`data: ${trimmed}\n\ndata: [DONE]\n\n`, {
          status: response.status,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }

      recordTokens(extractUsage(parsedJson));
      const rawContent = extractAssistantText(parsedJson);
      const normalizedContent = isSlowGear
        ? rawContent
        : normalizeFastGearContentForLiveLoop(rawContent);

      const ssePayload =
        parsedJson && typeof parsedJson === "object"
          ? {
              ...(parsedJson as Record<string, unknown>),
              choices: [
                {
                  index: 0,
                  delta: { content: normalizedContent },
                  finish_reason: "stop",
                },
              ],
            }
          : {
              choices: [
                {
                  index: 0,
                  delta: { content: normalizedContent },
                  finish_reason: "stop",
                },
              ],
            };

      return new Response(
        `data: ${JSON.stringify(ssePayload)}\n\ndata: [DONE]\n\n`,
        {
          status: response.status,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        },
      );
    }

    // Real `text/event-stream`: pass chunks straight through to `LiveModelClient`
    // while observing `usage` frames and releasing the per-step timer on stream end.
    const upstreamBody = response.body;
    if (!upstreamBody) {
      clearTimeout(timer);
      return response;
    }

    const decoder = new TextDecoder("utf-8");
    let sseRemainder = "";
    const inspectSseLines = (textChunk: string): void => {
      sseRemainder += textChunk;
      let nl = sseRemainder.indexOf("\n");
      while (nl !== -1) {
        const line = sseRemainder.slice(0, nl).trim();
        sseRemainder = sseRemainder.slice(nl + 1);
        if (line.startsWith("data:")) {
          const payload = line.slice(5).trim();
          if (payload && payload !== "[DONE]" && payload.includes('"usage"')) {
            try {
              recordTokens(extractUsage(JSON.parse(payload)));
            } catch {
              // Ignore partial line.
            }
          }
        }
        nl = sseRemainder.indexOf("\n");
      }
    };

    const passthrough = new ReadableStream<Uint8Array>({
      async start(controller) {
        const reader = upstreamBody.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              inspectSseLines(decoder.decode(value, { stream: true }));
              controller.enqueue(value);
            }
          }
          inspectSseLines(decoder.decode() + "\n");
          controller.close();
        } catch (err) {
          controller.error(err);
        } finally {
          clearTimeout(timer);
          try {
            reader.releaseLock();
          } catch {
            // Already released.
          }
        }
      },
      cancel() {
        clearTimeout(timer);
      },
    });

    return new Response(passthrough, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function bytesIdentical(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  return Buffer.compare(a, b) === 0;
}

const MIDI_NOTE_NAMES = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
] as const;

export function hzToMidiNoteLabel(hz: number): {
  readonly midi: number;
  readonly note: string;
  readonly hz: number;
} {
  const midi = Math.round(69 + 12 * Math.log2(Math.max(1, hz) / 440));
  const octave = Math.floor(midi / 12) - 1;
  const name = MIDI_NOTE_NAMES[((midi % 12) + 12) % 12] ?? "C";
  return {
    midi,
    note: `${name}${String(octave)}`,
    hz: Math.round(hz),
  };
}

/**
 * YIN cumulative-mean-normalized-difference fundamental frequency estimator
 * (de Cheveigné & Kawahara 2002) for causal black-box musical melody perception.
 */
export function detectYinFundamentalHz(
  samples: Float32Array,
  sampleRate: number,
  minHz = 240,
  maxHz = 880,
  aperiodicityThreshold = 0.18,
): { readonly hz: number; readonly aperiodicity: number } | null {
  if (samples.length < 256 || sampleRate <= 0) return null;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms < 0.01) return null;

  const minTau = Math.max(2, Math.floor(sampleRate / maxHz));
  const maxTau = Math.min(
    Math.floor(samples.length / 2),
    Math.ceil(sampleRate / minHz),
  );
  if (maxTau <= minTau + 2) return null;

  const windowLen = samples.length - maxTau;
  const diff = new Float32Array(maxTau + 1);
  const cmnd = new Float32Array(maxTau + 1);
  cmnd[0] = 1;
  let runningSum = 0;

  for (let tau = 1; tau <= maxTau; tau += 1) {
    let d = 0;
    for (let j = 0; j < windowLen; j += 1) {
      const delta = (samples[j] ?? 0) - (samples[j + tau] ?? 0);
      d += delta * delta;
    }
    diff[tau] = d;
    runningSum += d;
    cmnd[tau] = runningSum > 0 ? (d * tau) / runningSum : 1;
  }

  let bestTau = -1;
  for (let tau = minTau; tau <= maxTau; tau += 1) {
    if ((cmnd[tau] ?? 1) < aperiodicityThreshold) {
      while (tau + 1 <= maxTau && (cmnd[tau + 1] ?? 1) < (cmnd[tau] ?? 1)) {
        tau += 1;
      }
      bestTau = tau;
      break;
    }
  }

  if (bestTau < 0) {
    let minVal = 1;
    for (let tau = minTau; tau <= maxTau; tau += 1) {
      const val = cmnd[tau] ?? 1;
      if (val < minVal) {
        minVal = val;
        bestTau = tau;
      }
    }
    if (bestTau < 0 || minVal > aperiodicityThreshold * 1.35) {
      return null;
    }
  }

  const aperiodicity = cmnd[bestTau] ?? 1;
  let refinedTau = bestTau;
  if (bestTau > 1 && bestTau < maxTau) {
    const s0 = cmnd[bestTau - 1] ?? aperiodicity;
    const s1 = aperiodicity;
    const s2 = cmnd[bestTau + 1] ?? aperiodicity;
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-6) {
      refinedTau = bestTau + (s2 - s0) / denom;
    }
  }

  const hz = sampleRate / Math.max(1, refinedTau);
  if (!Number.isFinite(hz) || hz < minHz * 0.95 || hz > maxHz * 1.05) {
    return null;
  }
  return { hz, aperiodicity };
}

export function resolveSystemChromiumExecutable(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const localAppData = env.LOCALAPPDATA?.trim();
  const candidates = [
    env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    localAppData
      ? path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")
      : undefined,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((p): p is string => Boolean(p && p.length > 0));
  return candidates.find((p) => existsSync(p));
}

interface ManagedLocalSttSidecar {
  readonly adapter: SttAdapter;
  close(): Promise<void>;
}

function findLocalSenseVoicePythonAndModel(): {
  readonly pythonBin: string;
  readonly modelDir: string;
  readonly scriptPath: string;
} | null {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../..",
  );
  const scriptPath = path.join(repoRoot, "scripts", "standalone-voice.py");
  if (!existsSync(scriptPath)) return null;

  const home = os.homedir();
  const modelCandidates = [
    process.env.SKYDIVE_SENSEVOICE_MODEL_DIR?.trim(),
    path.join(home, ".linger-skydive", "models", "sensevoice"),
    path.join(home, "whi1597", "models", "speech", "sensevoice-small"),
    path.join(home, ".cache", "sherpa-onnx", "sensevoice"),
  ].filter((p): p is string => Boolean(p));

  const modelDir = modelCandidates.find(
    (dir) =>
      existsSync(path.join(dir, "model.int8.onnx")) &&
      existsSync(path.join(dir, "tokens.txt")),
  );
  if (!modelDir) return null;

  const isWin = process.platform === "win32";
  const venvBinRel = isWin
    ? path.join("Scripts", "python.exe")
    : path.join("bin", "python");
  const pythonCandidates = [
    process.env.SKYDIVE_VOICE_PYTHON?.trim(),
    path.join(home, ".linger-skydive", "venv", venvBinRel),
    path.join(repoRoot, ".venv", venvBinRel),
  ].filter((p): p is string => Boolean(p));

  const pythonBin = pythonCandidates.find((p) => existsSync(p));
  if (!pythonBin) return null;

  return { pythonBin, modelDir, scriptPath };
}

async function resolveAcousticLiveSttSidecar(
  options: LiveEvalOptions,
  fetchImpl: typeof fetch,
): Promise<ManagedLocalSttSidecar | null> {
  if (options.sttAdapter) {
    return {
      adapter: options.sttAdapter,
      async close() {},
    };
  }

  const explicitSttBaseUrl =
    options.sttBaseUrl?.trim() || process.env.SKYDIVE_STT_BASE_URL?.trim();
  if (explicitSttBaseUrl) {
    const adapter = new OpenAiCompatibleSttAdapter({
      baseUrl: explicitSttBaseUrl,
      model:
        options.sttModel?.trim() ||
        process.env.SKYDIVE_STT_MODEL?.trim() ||
        "sensevoice-small-int8",
      apiKey:
        options.sttApiKey?.trim() ||
        process.env.SKYDIVE_STT_API_KEY?.trim() ||
        "",
      preferredSampleRate: 24_000,
      fetchFn: fetchImpl,
    });
    return {
      adapter,
      async close() {},
    };
  }

  const localInstall = findLocalSenseVoicePythonAndModel();
  if (!localInstall) return null;

  const child: ChildProcess = spawn(
    localInstall.pythonBin,
    [
      localInstall.scriptPath,
      "--serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--model-dir",
      localInstall.modelDir,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let readyBaseUrl: string;
  try {
    readyBaseUrl = await new Promise<string>((resolve, reject) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out starting local SenseVoice STT sidecar (${stderrBuf.slice(0, 200)})`,
          ),
        );
      }, 15_000);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        for (const line of stdoutBuf.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(trimmed) as {
              readonly event?: unknown;
              readonly baseUrl?: unknown;
            };
            if (
              parsed.event === "ready" &&
              typeof parsed.baseUrl === "string"
            ) {
              clearTimeout(timer);
              resolve(parsed.baseUrl);
              return;
            }
          } catch {
            // Wait for complete JSON line.
          }
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Local SenseVoice STT exited early (${String(code)}): ${stderrBuf.slice(0, 200)}`,
          ),
        );
      });
    });
  } catch {
    child.kill("SIGTERM");
    return null;
  }

  const adapter = new OpenAiCompatibleSttAdapter({
    baseUrl: readyBaseUrl,
    model: "sensevoice-small-int8",
    preferredSampleRate: 24_000,
    fetchFn: fetchImpl,
  });

  return {
    adapter,
    async close() {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore
            }
            resolve();
          }, 1_500);
          timer.unref?.();
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

async function transcribePcm24kViaVoiceSession(
  pcm24kBytes: Uint8Array,
  sttAdapter: SttAdapter,
  lang: ArenaLocale,
): Promise<string> {
  if (pcm24kBytes.byteLength < 960) return "";
  let capturedTranscript = "";
  const voiceSession = new VoiceSessionController({
    sttAdapter,
    voiceMode: "push-to-talk",
    handsFree: false,
    useNeuralVad: false,
    minVoicedMs: 120,
    vadOptions: {
      sampleRate: 24_000,
      minDb: -45,
    },
    isAgentBusy: () => false,
    onSendAudioClear: () => {},
    onTranscript: (text) => {
      capturedTranscript = text.trim();
    },
    onStopRequested: () => {},
  });

  try {
    voiceSession.handleAudioStart(24_000, true);
    const frameBytes = 960; // 20 ms @ 24 kHz mono PCM16
    let seq = 0;
    for (
      let offset = 0;
      offset < pcm24kBytes.byteLength;
      offset += frameBytes
    ) {
      seq += 1;
      const chunk = pcm24kBytes.subarray(
        offset,
        Math.min(pcm24kBytes.byteLength, offset + frameBytes),
      );
      voiceSession.handleMicPcm16(chunk, seq);
    }
    const returned = await voiceSession.handleAudioEnd(true);
    const resolved = (returned ?? capturedTranscript).trim();
    if (resolved.length > 0) {
      return resolved;
    }
    // Fallback direct WAV transcription if clip envelope had soft onset below EnergyVAD floor
    const { encodePcm16ToWav } =
      await import("../../../packages/core/dist/index.js");
    const wav = encodePcm16ToWav(pcm24kBytes, 24_000, 1);
    const direct = await sttAdapter.transcribe(wav, {
      language: lang === "zh" ? "zh" : "en",
    });
    return direct.text.trim();
  } catch {
    return "";
  } finally {
    voiceSession.dispose();
  }
}

export async function runArenaLiveEval(
  options: LiveEvalOptions,
): Promise<LiveEvalReport> {
  const lang: ArenaLocale = options.lang ?? "zh";
  const seed = options.seed ?? OFFICIAL_ARENA_SEED;
  const audioMode: ArenaEvalAudioMode =
    options.audioMode ?? DEFAULT_LIVE_EVAL_AUDIO_MODE;
  const arenaMode: ArenaEvalGameMode =
    options.arenaMode ?? DEFAULT_LIVE_EVAL_ARENA_MODE;
  const maxSteps = options.maxSteps ?? DEFAULT_LIVE_EVAL_MAX_STEPS;
  const stepTimeoutMs =
    options.stepTimeoutMs ?? DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS;
  const taskTimeoutMs =
    options.taskTimeoutMs ?? DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS;
  const jpegQuality = options.jpegQuality ?? 80;
  const maxTokensPerStep =
    options.maxTokensPerStep ?? LIVE_PARAMS.fastMaxTokens;
  const taskTokenBudget =
    options.taskTokenBudget ?? DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET;
  const dailyTokenBudget =
    options.dailyTokenBudget ?? DEFAULT_LIVE_EVAL_DAILY_TOKEN_BUDGET;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const secrets = [options.vlm.apiKey, options.sttApiKey ?? ""].filter(
    (s) => s.trim().length > 0,
  );

  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error(
      `maxSteps must be a positive integer, received ${maxSteps}`,
    );
  }

  const axMode =
    options.ax ?? (options.browserFactory.supportsChromiumAx ? "on" : "off");
  const profile = {
    ...desktopPromptProfile(
      { resolveEffectiveCoordinateSpace, buildLiveSystemPrompt, LIVE_PARAMS },
      defaultTargetOs(),
      options.vlm,
    ),
    fastMaxTokens: maxTokensPerStep,
    axPolicy: axPolicy(axMode, defaultTargetOs(), resolveLiveParams()),
  };
  const effectiveCoordinateSpace = profile.coordinateSpace;

  const tasks = resolveSelectedTasks(options.taskCodes);
  const resolvedRoot = path.resolve(options.arenaRoot);
  const arenaRootDir = statSync(resolvedRoot).isFile()
    ? path.dirname(resolvedRoot)
    : resolvedRoot;

  if (options.traceReportPath) {
    const relative = path.relative(
      arenaRootDir,
      path.resolve(options.traceReportPath),
    );
    if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep)) {
      throw new Error("Trace output must be outside the read-only arenaRoot");
    }
  }
  const traces = options.traceReportPath
    ? createTraceWriter(
        options.traceReportPath,
        "arena",
        { ...profile, model: options.vlm.model },
        secrets,
      )
    : undefined;

  const hostBaseUrl = options.vlm.endpointUrl.replace(
    /\/chat\/completions\/?$/i,
    "",
  );
  // Because Arena wraps `fetch` via `createLiveEvalFetchBridge`, `LiveModelClient`
  // intentionally skips implicit auto-probing when `fetchFn` is provided. Probe
  // self-hosted loopback/LAN gateways once up front so `linger-blob://` dedup and
  // background `VisionQueue` pre-encoding stay active during Arena live-eval.
  const hostSupportsFrameDedup = await probeHostFrameDedupCapability({
    hostBaseUrl,
    apiKey: options.vlm.apiKey,
    fetchImpl,
  });
  // Strictly forbid reading `voice/manifest.json` in `acoustic-live` mode!
  const voiceManifestMap =
    audioMode === "manifest-oracle"
      ? loadArenaVoiceManifestMap(arenaRootDir)
      : new Map<string, string>();
  const sttSidecar =
    audioMode === "acoustic-live"
      ? await resolveAcousticLiveSttSidecar(options, fetchImpl)
      : null;
  const staticServer = await startArenaStaticServer(arenaRootDir);

  const taskResults: LiveEvalTaskResult[] = [];
  const allOfflineViolations: string[] = [];
  let uncachedDailyTokensUsed = 0;

  try {
    for (const task of tasks) {
      const trace = traces?.start(task.code);
      options.onTaskStart?.(task);
      const dedup = new PerceptualFrameDedup();
      const taskStartMs = now();
      let stepsTaken = 0;
      let audioChunks = 0;
      let deliveredCues = 0;
      let captureStats = { failures: 0, dropped: 0 };
      let actionsExecuted = 0;
      let parseErrors = 0;
      let promptTokens = 0;
      let completionTokens = 0;
      let cachedTokens = 0;
      let firstActionMs: number | null = null;
      let passed: boolean | "unknown" = "unknown";
      let score: number | null = null;
      let arenaStatusText = "";
      let pageTextExcerpt = "";
      let title = `${task.code} (${task.id})`;
      let errorMsg: string | null = null;
      let pageViolations: readonly string[] = [];
      let runtimeSnapshot: FullDuplexRuntimeSnapshot | undefined;

      const page = await options.browserFactory.createPage(
        staticServer.baseUrl,
      );
      const socketDir = mkdtempSync(
        path.join(
          process.platform === "win32" ? os.tmpdir() : "/tmp",
          "sk-arena-",
        ),
      );
      let host: LiveSkydiveHost | undefined;
      let companion: SkydiveControlClient | undefined;
      let ax: ChromiumAx | undefined;
      let motionPollTimer: ReturnType<typeof setInterval> | undefined;
      let cuePollTimer: ReturnType<typeof setInterval> | undefined;
      let activeCueDrain: Promise<void> | undefined;
      let cueDrainNeedsFollowUp = false;

      try {
        if (axMode === "on") {
          if (!page.openAx) throw new AxSetupError("Chromium AX unavailable");
          ax = await page.openAx();
        }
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
        if (page.configureArenaMode) {
          await page.configureArenaMode(arenaMode);
        }

        const guidePrompt = await page.dismissAgentGuide();
        const pageContext = await page.extractPageContext();
        if (pageContext.title) {
          title = pageContext.title;
        }
        const preCompletion = await page.inspectCompletion();
        pageTextExcerpt = preCompletion.pageTextExcerpt;
        if (preCompletion.statusText) {
          arenaStatusText = preCompletion.statusText;
        }
        if (preCompletion.score !== null) {
          score = preCompletion.score;
        }

        if (preCompletion.finished) {
          passed = preCompletion.passed;
        } else {
          const roundPrompt = buildArenaLiveTaskPrompt(
            guidePrompt,
            pageContext,
          );
          const usageAcc: TaskTokenUsageAccumulator = {
            promptTokens: 0,
            completionTokens: 0,
            cachedTokens: 0,
            uncachedTaskTokensUsed: 0,
            uncachedDailyTokensUsed,
            budgetError: null,
          };

          const evalFetch = createLiveEvalFetchBridge({
            baseFetch: fetchImpl,
            vlm: options.vlm,
            hostBaseUrl,
            stepTimeoutMs,
            taskTokenBudget,
            dailyTokenBudget,
            secrets,
            usage: usageAcc,
            onBudgetExceeded: () => {
              if (host) {
                void host.stopSession("user_stop");
              }
            },
          });

          host = new LiveSkydiveHost({
            baseDir: socketDir,
            dbPath: ":memory:",
            ...(hostSupportsFrameDedup ? { frameDedup: true } : {}),
            targetOs: profile.targetOs,
            enableHostDirectOpen: false,
            enableLocalScreenCaptureFallback: false,
            voiceIntent: false,
            settings: {
              mode: "drive",
              provider: "openai-compatible",
              modelName: options.vlm.model,
              baseUrl: hostBaseUrl,
              coordinateSpace: effectiveCoordinateSpace,
              supportsVision: true,
              spokenRepliesEnabled: false,
            },
            modelConfigResolver: () => ({
              provider: "openai-compatible",
              model: options.vlm.model,
              baseUrl: hostBaseUrl,
              ...(options.vlm.apiKey ? { apiKey: options.vlm.apiKey } : {}),
              supportsVision: true,
              fetchFn: evalFetch,
            }),
            shellRunner: unavailableShell,
            params: {
              executionStepLimit: maxSteps,
              fastMaxTokens: maxTokensPerStep,
            },
          });

          trace?.attach(host);
          await host.start();
          assertDesktopSystemPrompt(host, profile);

          companion = new SkydiveControlClient({
            socketPath: host.socketPath,
            authToken: host.authToken,
            capabilities: [
              "vision",
              "ink",
              "settings",
              "permissions",
              ...webCapabilities(DEFAULT_HOST_CAPABILITIES, ax),
            ],
          });

          let exclusionEpoch = 0;
          let companionSeq = 0;
          let captureMonotonicMs = Math.max(100, Math.round(performance.now()));
          let lastPushedBytes: Uint8Array | null = null;
          let busyExecutingBatch = false;
          let arenaFinishedEarly = false;
          let timedOut = false;
          const heldState: CompanionHeldState = {
            mouseButtons: new Set(),
            keys: new Set(),
            cursorX: Math.round(LIVE_EVAL_VIEWPORT.width / 2),
            cursorY: Math.round(LIVE_EVAL_VIEWPORT.height / 2),
            hasMovedCursor: false,
          };

          let resolveSessionCreated: (() => void) | undefined;
          const sessionCreatedPromise = new Promise<void>((resolve) => {
            resolveSessionCreated = resolve;
          });

          const recentCompanionFrames: Array<{
            readonly seq: number;
            readonly pushedAtMs: number;
          }> = [];
          const resolveAnchorFrameSeq = (
            onsetMs: number,
          ): number | undefined => {
            for (let i = recentCompanionFrames.length - 1; i >= 0; i -= 1) {
              const entry = recentCompanionFrames[i];
              if (entry && entry.pushedAtMs <= onsetMs + 60) {
                return entry.seq;
              }
            }
            return recentCompanionFrames[0]?.seq;
          };

          const framesStopped = () =>
            timedOut || arenaFinishedEarly || !!usageAcc.budgetError;
          const pushCompanionViewportFrame = async (opts?: {
            readonly requestId?: string;
            readonly observeDedup?: boolean;
            readonly skipIfUnchanged?: boolean;
          }): Promise<FrameDedupDecision | null> => {
            if (!companion?.isConnected || framesStopped()) return null;
            const jpegBytes = await page.screenshotJpeg(jpegQuality);
            if (!companion.isConnected || framesStopped()) return null;
            if (
              opts?.skipIfUnchanged &&
              bytesIdentical(lastPushedBytes, jpegBytes)
            ) {
              return null;
            }
            const decision =
              opts?.observeDedup !== false ? dedup.observe(jpegBytes) : null;
            lastPushedBytes = jpegBytes;
            companionSeq += 1;
            captureMonotonicMs = Math.max(
              captureMonotonicMs + 16,
              Math.round(performance.now()),
            );
            const meta: MediaFrameMetaData = {
              seq: companionSeq,
              frame_gen: 1,
              exclusion_epoch: exclusionEpoch,
              display_id: 1,
              width: LIVE_EVAL_VIEWPORT.width,
              height: LIVE_EVAL_VIEWPORT.height,
              scale: 1,
              active_display_rect: [
                0,
                0,
                LIVE_EVAL_VIEWPORT.width,
                LIVE_EVAL_VIEWPORT.height,
              ],
              displays: [
                {
                  display_id: 1,
                  rect: [
                    0,
                    0,
                    LIVE_EVAL_VIEWPORT.width,
                    LIVE_EVAL_VIEWPORT.height,
                  ],
                  x: 0,
                  y: 0,
                  width: LIVE_EVAL_VIEWPORT.width,
                  height: LIVE_EVAL_VIEWPORT.height,
                  scale: 1,
                  is_active: true,
                  is_primary: true,
                },
              ],
              cursor: {
                x: heldState.cursorX,
                y: heldState.cursorY,
              },
              // Do not set `last_pointer_marker` here because the harness JPEG
              // does not draw a crosshair; omitting it lets LiveSkydiveHost
              // stamp the real red crosshair on post-action frames.
              capture_monotonic_ms: captureMonotonicMs,
              ...(ax ? { capture_pid: ax.pid } : {}),
              frontmost_app: "Chromium",
              frontmost_bundle_id: "org.chromium.Chromium",
              ...(opts?.requestId ? { request_id: opts.requestId } : {}),
            };
            const table = ax && (await ax.frame(meta));
            if (!companion.isConnected || framesStopped()) return null;
            const frameTimestamp = now();
            recentCompanionFrames.push({
              seq: meta.seq,
              pushedAtMs: frameTimestamp,
            });
            if (recentCompanionFrames.length > 24) {
              recentCompanionFrames.splice(
                0,
                recentCompanionFrames.length - 24,
              );
            }
            companion.sendJson("media.frame.meta", meta);
            companion.sendBinary(
              BINARY_KIND_JPEG,
              frameTimestamp,
              meta.seq,
              jpegBytes,
            );
            if (table) companion.sendJson("ax.elements", table);
            return decision;
          };

          // A cue can arrive while Slow is finishing or while input is
          // being released. Retire it only when Fast takes it into a message.
          type Cue = {
            args: Parameters<LiveSkydiveHost["pushLiveSpeech"]>;
            sent: boolean;
          };
          const pendingCues = new Set<Cue>();
          const flushPendingCues = (): void => {
            if (!host?.loop.acceptsLiveSpeech) return;
            for (const cue of pendingCues) {
              if (cue.sent) continue;
              cue.sent = true;
              const [text, options] = cue.args;
              const accepted = host.pushLiveSpeech(text, {
                ...options,
                onConsumed: () => {
                  if (pendingCues.delete(cue)) {
                    deliveredCues++;
                    trace?.add("audio.consumed", {
                      deliveredCues,
                      anchorSeq: options?.anchorCompanionSeq,
                    });
                  }
                },
              });
              trace?.add("audio.forwarded", {
                accepted,
                anchorSeq: options?.anchorCompanionSeq,
              });
              if (!accepted) pendingCues.delete(cue);
            }
          };
          host.loop.on((event) => {
            if (event.type === "task.started" && event.kind === "task") {
              for (const cue of pendingCues) cue.sent = false;
              flushPendingCues();
            }
          });
          const runCueDrainOnce = async (): Promise<void> => {
            if (!page.drainSpokenCues || !host) return;
            const cues = await page.drainSpokenCues();
            const drainAtMs = now();
            for (const rawCue of cues) {
              const trimmedRaw = rawCue.trim();
              if (!trimmedRaw) continue;
              let resolvedCue = "";
              let isPitchCue = false;
              let cueOnsetMs: number | undefined;
              let cueAnchorSeq: number | undefined;

              const pcmLiveMatch =
                /^__pcm16_24k_b64__:([A-Za-z0-9+/=]+)(?:@(\d+)ms)?$/i.exec(
                  trimmedRaw,
                );
              const pcmOracleMatch =
                /^__pcm_sha256__:([0-9a-f]{64})(?:@(\d+)ms)?$/i.exec(
                  trimmedRaw,
                );
              const pitchAgeMatch = /^(\[AUDIO PITCH\].*?)(?:@(\d+)ms)?$/i.exec(
                trimmedRaw,
              );

              // No direct page text, pitch classification or lookup in live mode.
              if (audioMode === "acoustic-live" && !pcmLiveMatch?.[1]) continue;
              if (pcmLiveMatch?.[1]) {
                audioChunks++;
                if (audioMode === "acoustic-live" && sttSidecar) {
                  const pcmBytes = new Uint8Array(
                    Buffer.from(pcmLiveMatch[1], "base64"),
                  );
                  resolvedCue = await transcribePcm24kViaVoiceSession(
                    pcmBytes,
                    sttSidecar.adapter,
                    lang,
                  );
                }
                const ageMs = pcmLiveMatch[2] ? Number(pcmLiveMatch[2]) : 0;
                const onsetMs =
                  drainAtMs - (Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0);
                cueOnsetMs = onsetMs;
                const anchorSeq = resolveAnchorFrameSeq(onsetMs);
                if (anchorSeq !== undefined) {
                  cueAnchorSeq = anchorSeq;
                }
              } else if (pcmOracleMatch?.[1]) {
                if (audioMode !== "manifest-oracle") {
                  continue;
                }
                const mapped = voiceManifestMap.get(
                  pcmOracleMatch[1].toLowerCase(),
                );
                if (!mapped) continue;
                resolvedCue = mapped;
                const ageMs = pcmOracleMatch[2] ? Number(pcmOracleMatch[2]) : 0;
                const onsetMs =
                  drainAtMs - (Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0);
                cueOnsetMs = onsetMs;
                const anchorSeq = resolveAnchorFrameSeq(onsetMs);
                if (anchorSeq !== undefined) {
                  cueAnchorSeq = anchorSeq;
                }
              } else if (pitchAgeMatch?.[1]) {
                isPitchCue = true;
                const ageMs = pitchAgeMatch[2]
                  ? Number(pitchAgeMatch[2])
                  : undefined;
                resolvedCue =
                  ageMs !== undefined && Number.isFinite(ageMs)
                    ? `${pitchAgeMatch[1]} (onset_age=${String(Math.max(0, ageMs))}ms)`
                    : pitchAgeMatch[1];
              } else {
                resolvedCue = trimmedRaw;
              }

              if (resolvedCue.length > 0) {
                pendingCues.add({
                  sent: false,
                  args: [
                    resolvedCue,
                    {
                      channel: "ambient",
                      preempt: !isPitchCue,
                      ...(cueOnsetMs !== undefined
                        ? { onsetMs: cueOnsetMs }
                        : {}),
                      ...(cueAnchorSeq !== undefined
                        ? { anchorCompanionSeq: cueAnchorSeq }
                        : {}),
                    },
                  ],
                });
              }
            }
            flushPendingCues();
          };
          const drainAndForwardSpokenCues = (opts?: {
            readonly forceFollowUp?: boolean;
          }): Promise<void> => {
            if (activeCueDrain) {
              if (opts?.forceFollowUp !== false) {
                cueDrainNeedsFollowUp = true;
              }
              return activeCueDrain;
            }
            const runner = (async (): Promise<void> => {
              do {
                cueDrainNeedsFollowUp = false;
                await runCueDrainOnce();
              } while (cueDrainNeedsFollowUp && !arenaFinishedEarly);
            })().finally(() => {
              activeCueDrain = undefined;
            });
            activeCueDrain = runner;
            return runner;
          };

          let messageQueue: Promise<void> = Promise.resolve();
          // The turn loop runs outside the companion handlers. Serialize its
          // captures with motion polls, inspect requests and post-action frames.
          const queueTurnFrame = () => {
            messageQueue = messageQueue.then(async () => {
              await pushCompanionViewportFrame({ observeDedup: true });
            });
            return messageQueue;
          };
          companion.on("message", (msg: HostToCompanionMessage) => {
            if (msg.type === "session.created") {
              exclusionEpoch = msg.data.exclusion_epoch ?? 0;
              ax?.negotiate(msg.data, "drive");
              resolveSessionCreated?.();
              return;
            }
            if (msg.type === "ui.excluded_windows") {
              exclusionEpoch = msg.data.exclusion_epoch ?? exclusionEpoch;
              return;
            }

            messageQueue = messageQueue
              .then(async () => {
                if (!companion?.isConnected) return;

                if (msg.type === "computer.inspect.request") {
                  if (msg.data.ax_frame_seq !== undefined) {
                    const table = await ax?.request(msg.data);
                    if (table && companion.isConnected && !framesStopped())
                      companion.sendJson("ax.elements", table);
                    return;
                  }
                  trace?.add("device.inspect", { rect: msg.data.rect });
                  await pushCompanionViewportFrame({
                    requestId: msg.data.request_id,
                    observeDedup: false,
                  });
                  return;
                }

                if (msg.type === "computer.commands") {
                  trace?.device(msg.data);
                  busyExecutingBatch = true;
                  try {
                    const batchRes = await executeCompanionBatchOnPage(
                      page,
                      msg.data,
                      staticServer.baseUrl,
                      heldState,
                      ax,
                    );
                    actionsExecuted += batchRes.executed;
                    if (batchRes.executed > 0 && firstActionMs === null) {
                      firstActionMs = Math.max(0, now() - taskStartMs);
                    }

                    if (companion.isConnected) {
                      companion.sendJson("computer.command.results", {
                        cmd_id: msg.data.cmd_id,
                        ok: batchRes.ok,
                        status: batchRes.ok ? "succeeded" : "error",
                        code: batchRes.ok ? "ok" : "execution_failed",
                        ...(batchRes.error ? { error: batchRes.error } : {}),
                      });
                      trace?.add("device.receipt", {
                        cmdId: msg.data.cmd_id,
                        ok: batchRes.ok,
                        executed: batchRes.executed,
                        error: batchRes.error,
                      });
                    }

                    // Do not push post-action frames or fire onStep for
                    // end-of-task `release all` cleanup batches.
                    const isReleaseAllCleanup =
                      msg.data.cmds.length === 1 &&
                      msg.data.cmds[0]?.verb === "release" &&
                      msg.data.cmds[0]?.args[0] === "all";
                    if (isReleaseAllCleanup) {
                      return;
                    }

                    const isKeyOnlyBatch =
                      msg.data.cmds.length > 0 &&
                      msg.data.cmds.every(
                        (c) =>
                          c.verb === "press" ||
                          c.verb === "type" ||
                          ((c.verb === "hold" || c.verb === "release") &&
                            c.args[0] !== "mouse"),
                      );
                    await page.waitForTimeout(isKeyOnlyBatch ? 24 : 80);
                    await drainAndForwardSpokenCues();
                    const frameDecision = await pushCompanionViewportFrame({
                      observeDedup: true,
                    });

                    const postCompletion = await page.inspectCompletion();
                    pageTextExcerpt = postCompletion.pageTextExcerpt;
                    if (postCompletion.statusText) {
                      arenaStatusText = postCompletion.statusText;
                    }
                    if (postCompletion.score !== null) {
                      score = postCompletion.score;
                    }

                    options.onStep?.({
                      taskCode: task.code,
                      step: Math.max(1, stepsTaken + 1),
                      maxSteps,
                      actionsExecuted: batchRes.executed,
                      deduped: frameDecision?.isDuplicate ?? false,
                      statusText: arenaStatusText,
                    });

                    if (postCompletion.finished && !arenaFinishedEarly) {
                      passed = postCompletion.passed;
                      arenaFinishedEarly = true;
                      if (host) {
                        void host.stopSession("user_stop");
                      }
                    }
                  } finally {
                    busyExecutingBatch = false;
                  }
                }
              })
              .catch(() => {
                // Prevent individual UDS handler error from breaking queue.
              });
          });

          await companion.connect(true);
          await Promise.race([
            sessionCreatedPromise,
            new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
          ]);

          ax?.checkDelivery(profile.axPolicy, "drive");
          companion.sendJson("permissions.status", {
            screen_recording: "granted",
            accessibility: "granted",
            microphone: "not_determined",
            relaunch_required: false,
          });

          // Stream initial Arena viewport frame into `LiveSkydiveHost` and wait
          // until the UDS server ingests it before starting `runTurn`.
          const initialFrameIngested = new Promise<void>((resolve) => {
            host!.once("frame", () => resolve());
          });
          await queueTurnFrame();
          await Promise.race([
            initialFrameIngested,
            new Promise<void>((resolve) => setTimeout(resolve, 500)),
          ]);
          await drainAndForwardSpokenCues();

          // Background motion, spoken-cue & completion watcher for animated Arena
          // tasks (`cups`, `penguin`, `stop`, etc.) during `wait` / Slow gear.
          motionPollTimer = setInterval(() => {
            if (
              busyExecutingBatch ||
              arenaFinishedEarly ||
              !companion?.isConnected
            ) {
              return;
            }
            messageQueue = messageQueue
              .then(async () => {
                if (
                  busyExecutingBatch ||
                  arenaFinishedEarly ||
                  !companion?.isConnected
                ) {
                  return;
                }
                await drainAndForwardSpokenCues();
                await pushCompanionViewportFrame({
                  observeDedup: false,
                  skipIfUnchanged: true,
                });
                const liveCompletion = await page.inspectCompletion();
                if (liveCompletion.pageTextExcerpt) {
                  pageTextExcerpt = liveCompletion.pageTextExcerpt;
                }
                if (liveCompletion.statusText) {
                  arenaStatusText = liveCompletion.statusText;
                }
                if (liveCompletion.score !== null) {
                  score = liveCompletion.score;
                }
                if (liveCompletion.finished && !arenaFinishedEarly) {
                  passed = liveCompletion.passed;
                  arenaFinishedEarly = true;
                  if (host) {
                    void host.stopSession("user_stop");
                  }
                }
              })
              .catch(() => {});
          }, 180);
          motionPollTimer.unref?.();

          // Fast decoupled audio-cue watcher (zero screenshots) so voice onset
          // and diagnostic pitch cues wake `wait` within ~50 ms instead of ~180 ms.
          cuePollTimer = setInterval(() => {
            if (
              busyExecutingBatch ||
              arenaFinishedEarly ||
              activeCueDrain ||
              !companion?.isConnected
            ) {
              return;
            }
            void drainAndForwardSpokenCues({ forceFollowUp: false }).catch(
              () => {},
            );
          }, 50);
          cuePollTimer.unref?.();

          const taskDeadlineMs = taskStartMs + taskTimeoutMs;
          const taskTimeoutTimer = setTimeout(() => {
            timedOut = true;
            if (host) {
              void host.stopSession("user_stop");
            }
          }, taskTimeoutMs);
          taskTimeoutTimer.unref?.();

          let lastDoneSummary: string | undefined;
          let fallbackInputTokens = 0;
          let fallbackOutputTokens = 0;
          let fallbackCachedTokens = 0;

          try {
            while (
              stepsTaken < maxSteps &&
              !arenaFinishedEarly &&
              !timedOut &&
              !usageAcc.budgetError &&
              now() < taskDeadlineMs
            ) {
              await drainAndForwardSpokenCues();
              trace?.beginTurn(roundPrompt, maxSteps - stepsTaken);
              const roundResult = await host.runTurn(roundPrompt, {
                mode: "drive",
                maxTurns: maxSteps - stepsTaken,
              });
              await messageQueue;

              trace?.endTurn(roundResult);
              stepsTaken += Math.max(1, roundResult.telemetry?.turnsUsed ?? 1);
              parseErrors += roundResult.parseErrors.length;
              fallbackInputTokens += roundResult.telemetry?.inputTokens ?? 0;
              fallbackOutputTokens += roundResult.telemetry?.outputTokens ?? 0;
              fallbackCachedTokens +=
                roundResult.telemetry?.cachedInputTokens ?? 0;
              if (roundResult.doneSummary) {
                lastDoneSummary = roundResult.doneSummary;
              }
              if (
                firstActionMs === null &&
                roundResult.telemetry?.ttfaMs !== undefined
              ) {
                firstActionMs = roundResult.telemetry.ttfaMs;
              }

              const isNonFatalRoundYield =
                roundResult.status === "paused" ||
                roundResult.error === "paused" ||
                roundResult.status === "max_steps" ||
                roundResult.error === "max_steps";
              if (
                !roundResult.ok &&
                !isNonFatalRoundYield &&
                !arenaFinishedEarly &&
                !roundResult.cancelledReason
              ) {
                const rawErr =
                  roundResult.error ?? "LiveSkydiveHost turn failed";
                const normalizedErr = rawErr.replace(
                  /^Chat completion failed with HTTP (\d+)/i,
                  "VLM HTTP $1",
                );
                errorMsg = scrubSecrets(normalizedErr, secrets);
                break;
              }

              const roundCheck = await page.inspectCompletion();
              trace?.add("arena.checked", {
                stage: "round",
                finished: roundCheck.finished,
                passed: roundCheck.passed,
                score: roundCheck.score,
                stepsTaken,
                timedOut,
                budgetError: usageAcc.budgetError,
              });
              pageTextExcerpt = roundCheck.pageTextExcerpt || pageTextExcerpt;
              if (roundCheck.statusText) {
                arenaStatusText = roundCheck.statusText;
              }
              if (roundCheck.score !== null) {
                score = roundCheck.score;
              }
              if (roundCheck.finished) {
                passed = roundCheck.passed;
                break;
              }

              if (
                stepsTaken >= maxSteps ||
                arenaFinishedEarly ||
                timedOut ||
                usageAcc.budgetError ||
                now() >= taskDeadlineMs
              ) {
                break;
              }

              // Model emitted premature `done` (e.g. right after clicking Start)
              // while gameplay is still active — settle briefly, stream a fresh
              // frame, and continue on the SAME `LiveSkydiveHost` instance so
              // the live KV prefix cache is preserved.
              await page.waitForTimeout(350);
              await drainAndForwardSpokenCues();
              await queueTurnFrame();

              const settleCheck = await page.inspectCompletion();
              trace?.add("arena.checked", {
                stage: "settled",
                finished: settleCheck.finished,
                passed: settleCheck.passed,
                score: settleCheck.score,
              });
              pageTextExcerpt = settleCheck.pageTextExcerpt || pageTextExcerpt;
              if (settleCheck.statusText) {
                arenaStatusText = settleCheck.statusText;
              }
              if (settleCheck.score !== null) {
                score = settleCheck.score;
              }
              if (settleCheck.finished) {
                passed = settleCheck.passed;
                break;
              }
            }
          } finally {
            clearTimeout(taskTimeoutTimer);
            if (cuePollTimer) {
              clearInterval(cuePollTimer);
              cuePollTimer = undefined;
            }
            if (motionPollTimer) {
              clearInterval(motionPollTimer);
              motionPollTimer = undefined;
            }
          }

          await messageQueue;
          await activeCueDrain?.catch(() => {});
          runtimeSnapshot = host.getFullDuplexRuntimeSnapshot();

          promptTokens =
            usageAcc.promptTokens > 0
              ? usageAcc.promptTokens
              : fallbackInputTokens;
          completionTokens =
            usageAcc.completionTokens > 0
              ? usageAcc.completionTokens
              : fallbackOutputTokens;
          cachedTokens =
            usageAcc.cachedTokens > 0
              ? usageAcc.cachedTokens
              : fallbackCachedTokens;
          uncachedDailyTokensUsed = usageAcc.uncachedDailyTokensUsed;

          let finalCompletion = await page.inspectCompletion();
          if (
            arenaMode === "ladder" &&
            !finalCompletion.finished &&
            typeof page.settleInterruptedLadder === "function"
          ) {
            const settled = await page
              .settleInterruptedLadder()
              .catch(() => false);
            if (settled) {
              await page.waitForTimeout(120);
              finalCompletion = await page.inspectCompletion();
            }
          }
          pageTextExcerpt = finalCompletion.pageTextExcerpt || pageTextExcerpt;
          if (finalCompletion.statusText) {
            arenaStatusText = finalCompletion.statusText;
          }
          if (finalCompletion.score !== null) {
            score = finalCompletion.score;
          }
          if (finalCompletion.finished) {
            passed = finalCompletion.passed;
          } else if (lastDoneSummary && !arenaStatusText) {
            arenaStatusText = `Model emitted done: ${lastDoneSummary}`;
          }

          if (usageAcc.budgetError) {
            errorMsg = usageAcc.budgetError;
          } else if (timedOut && !finalCompletion.finished) {
            errorMsg = `Task timeout after ${taskTimeoutMs}ms`;
          }
        }
      } catch (err) {
        if (err instanceof AxSetupError) throw err;
        if (err instanceof DesktopPromptMismatchError) {
          trace?.finish({
            status: "exception",
            error: "system_prompt_mismatch",
          });
          throw err;
        }
        const raw = err instanceof Error ? err.message : String(err);
        errorMsg = scrubSecrets(raw, secrets);
      } finally {
        if (cuePollTimer) {
          clearInterval(cuePollTimer);
        }
        if (motionPollTimer) {
          clearInterval(motionPollTimer);
        }
        if (companion) {
          await companion.close().catch(() => {});
        }
        if (host) {
          if (!runtimeSnapshot) {
            try {
              runtimeSnapshot = host.getFullDuplexRuntimeSnapshot();
            } catch {
              // Ignore snapshot failure on partial init.
            }
          }
          await host.stop("shutdown").catch(() => {});
        }
        rmSync(socketDir, { recursive: true, force: true });

        pageViolations = page
          .getExternalNetworkViolations()
          .map((v) => scrubSecrets(`[${task.code}] ${v}`, secrets));
        for (const v of pageViolations) {
          allOfflineViolations.push(v);
        }
        if (audioMode === "acoustic-live" && page.audioCaptureStats) {
          captureStats = await page
            .audioCaptureStats()
            .catch(() => ({ failures: 1, dropped: 0 }));
        }
        await page.close();
      }

      const durationMs = Math.max(0, now() - taskStartMs);
      const taskResult: LiveEvalTaskResult = scrubObjectSecrets(
        {
          taskId: task.code,
          taskSlug: task.id,
          dimension: task.dimension,
          title,
          passed,
          score,
          arenaStatusText,
          stepsTaken,
          actionsExecuted,
          dedupedFrames: dedup.stats.dedupedFrames,
          parseErrors,
          promptTokens,
          completionTokens,
          cachedTokens,
          durationMs,
          firstActionMs,
          error: errorMsg,
          pageTextExcerpt,
          offlineViolations: pageViolations,
          ...(audioMode === "acoustic-live"
            ? {
                audioCapture: {
                  source: "rendered-web-audio" as const,
                  requiresAudio: task.requiresAudio,
                  chunks: audioChunks,
                  delivered: deliveredCues,
                  ...captureStats,
                },
              }
            : {}),
          ...(runtimeSnapshot ? { runtimeSnapshot } : {}),
          ...(ax ? { ax: ax.report(runtimeSnapshot) } : {}),
        },
        secrets,
      );

      trace?.finish({
        status: "scored",
        passed,
        score,
        stepsTaken,
        actionsExecuted,
        parseErrors,
        error: errorMsg,
        audioChunks,
        deliveredCues,
      });
      taskResults.push(taskResult);
      options.onTaskComplete?.(taskResult);
    }
  } finally {
    if (sttSidecar) {
      await sttSidecar.close().catch(() => {});
    }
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
      const scoredTasks = dimTasks.filter(
        (t) => typeof t.score === "number" && Number.isFinite(t.score),
      ).length;
      const avgScore =
        dimTasks.length > 0
          ? dimTasks.reduce((acc, t) => acc + (t.score ?? 0), 0) /
            dimTasks.length
          : 0;
      return {
        dimension: dim,
        labelEn: meta.labelEn,
        labelZh: meta.labelZh,
        totalTasks: dimTasks.length,
        passedTasks,
        failedTasks,
        unknownTasks,
        passRate: dimTasks.length > 0 ? passedTasks / dimTasks.length : 0,
        avgScore,
        scoredTasks,
        avgSteps: computeAvg(dimTasks.map((t) => t.stepsTaken)),
        avgDurationMs: computeAvg(dimTasks.map((t) => t.durationMs)),
        totalTokens: dimTasks.reduce(
          (acc, t) => acc + t.promptTokens + t.completionTokens,
          0,
        ),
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
  const totalPromptTokens = taskResults.reduce(
    (acc, t) => acc + t.promptTokens,
    0,
  );
  const totalCompletionTokens = taskResults.reduce(
    (acc, t) => acc + t.completionTokens,
    0,
  );
  const totalCachedTokens = taskResults.reduce(
    (acc, t) => acc + t.cachedTokens,
    0,
  );

  const snapshots = taskResults
    .map((t) => t.runtimeSnapshot)
    .filter((s): s is FullDuplexRuntimeSnapshot => s !== undefined);
  const ttftSamples = snapshots
    .map((s) => s.lastTtftMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const medianOf = (vals: readonly number[]): number | null => {
    if (vals.length === 0) return null;
    const sorted = [...vals].sort((a, b) => a - b);
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil(sorted.length * 0.5) - 1),
    );
    return Number((sorted[idx] ?? 0).toFixed(1));
  };
  const fastTtftP50Samples = snapshots
    .map((s) => s.fastTtft?.all?.p50Ms)
    .filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0,
    );
  const fastTtftP90Samples = snapshots
    .map((s) => s.fastTtft?.all?.p90Ms)
    .filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0,
    );
  const stageBuckets: Record<string, number[]> = Object.create(null);
  for (const s of snapshots) {
    const stages = s.fastTtft?.stages;
    if (!stages) continue;
    for (const [k, stat] of Object.entries(stages)) {
      if (
        stat &&
        typeof stat.p50Ms === "number" &&
        Number.isFinite(stat.p50Ms) &&
        stat.p50Ms >= 0
      ) {
        (stageBuckets[k] ??= []).push(stat.p50Ms);
      }
    }
  }
  const fastStepStagesP50Ms: Record<string, number> = {};
  for (const [k, arr] of Object.entries(stageBuckets)) {
    const m = medianOf(arr);
    if (m !== null) fastStepStagesP50Ms[k] = m;
  }
  const voiceTriageAgg = {
    stop: snapshots.reduce((acc, s) => acc + (s.voiceTriage?.stop ?? 0), 0),
    drop: snapshots.reduce((acc, s) => acc + (s.voiceTriage?.drop ?? 0), 0),
    steer: snapshots.reduce((acc, s) => acc + (s.voiceTriage?.steer ?? 0), 0),
    new_task: snapshots.reduce(
      (acc, s) => acc + (s.voiceTriage?.new_task ?? 0),
      0,
    ),
    holdCount: snapshots.reduce(
      (acc, s) => acc + (s.voiceTriage?.holdCount ?? 0),
      0,
    ),
    holdBypassCount: snapshots.reduce(
      (acc, s) => acc + (s.voiceTriage?.holdBypassCount ?? 0),
      0,
    ),
    holdDurationP95Ms: snapshots.reduce(
      (mx, s) => Math.max(mx, s.voiceTriage?.holdDurationP95Ms ?? 0),
      0,
    ),
  };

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
    totalPromptTokens,
    totalCompletionTokens,
    totalCachedTokens,
    totalTokens: totalPromptTokens + totalCompletionTokens,
    totalDedupedFrames: taskResults.reduce(
      (acc, t) => acc + t.dedupedFrames,
      0,
    ),
    totalParseErrors: taskResults.reduce((acc, t) => acc + t.parseErrors, 0),
    totalDualGearTurns: snapshots.reduce((acc, s) => acc + s.dualGearTurns, 0),
    totalSlowGearCalls: snapshots.reduce((acc, s) => acc + s.slowGearCalls, 0),
    totalFramesIngested: snapshots.reduce(
      (acc, s) => acc + s.framesIngested,
      0,
    ),
    totalMotionSamplesRecorded: snapshots.reduce(
      (acc, s) => acc + s.motionSamplesRecorded,
      0,
    ),
    avgCacheHitRatio:
      totalPromptTokens > 0
        ? totalCachedTokens / totalPromptTokens
        : computeAvg(snapshots.map((s) => s.cacheHitRatio)),
    avgTtftMs: ttftSamples.length > 0 ? computeAvg(ttftSamples) : null,
    ...(fastTtftP50Samples.length > 0
      ? { fastTtftP50Ms: medianOf(fastTtftP50Samples) }
      : {}),
    ...(fastTtftP90Samples.length > 0
      ? { fastTtftP90Ms: medianOf(fastTtftP90Samples) }
      : {}),
    ...(Object.keys(fastStepStagesP50Ms).length > 0
      ? { fastStepStagesP50Ms }
      : {}),
    ...(snapshots[0]?.activeProviderProfile
      ? { activeProviderProfile: snapshots[0].activeProviderProfile }
      : {}),
    coordinateSpace: effectiveCoordinateSpace,
    audioMode,
    arenaMode,
    voiceTriage: voiceTriageAgg,
    model: scrubSecrets(options.vlm.model, secrets),
    lang,
    seed,
    generatedAt: new Date(now()).toISOString(),
  };

  const baseReport: Omit<LiveEvalReport, "markdown"> = scrubObjectSecrets(
    {
      schemaVersion: "1.0.0" as const,
      ...profile,
      ...(audioMode === "manifest-oracle"
        ? { promptPolicy: "diagnostic-oracle-v1" }
        : {}),
      mode: "live-eval" as const,
      summary,
      dimensions,
      tasks: taskResults,
      offlineViolations: allOfflineViolations,
    },
    secrets,
  );

  return {
    ...baseReport,
    markdown: scrubSecrets(formatLiveEvalReportMarkdown(baseReport), secrets),
  };
}

export interface PlaywrightLike {
  readonly chromium: {
    launch(options?: Record<string, unknown>): Promise<PlaywrightBrowserLike>;
  };
}

interface PlaywrightBrowserLike {
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

interface PlaywrightContextLike {
  addInitScript?<A = undefined>(
    script: ((arg: A) => void) | string,
    arg?: A,
  ): Promise<void>;
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface PlaywrightLocatorLike {
  first(): PlaywrightLocatorLike;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string): Promise<void>;
  selectOption(value: string): Promise<void>;
  inputValue(options?: { timeout?: number }): Promise<string>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
}

interface PlaywrightPageLike {
  goto(
    url: string,
    options?: { waitUntil?: string; timeout?: number },
  ): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  route(
    pattern: string,
    handler: (route: {
      request(): { url(): string; method(): string };
      abort(reason?: string): Promise<void>;
      continue(): Promise<void>;
    }) => Promise<void>,
  ): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  locator(selector: string): PlaywrightLocatorLike;
  frameLocator(selector: string): {
    locator(selector: string): PlaywrightLocatorLike;
  };
  evaluate<R, A = undefined>(fn: (arg: A) => R, arg?: A): Promise<R>;
  screenshot(options: { type: "jpeg"; quality?: number }): Promise<Uint8Array>;
  mouse: {
    click(
      x: number,
      y: number,
      options?: { button?: "left" | "right" | "middle" },
    ): Promise<void>;
    dblclick(x: number, y: number): Promise<void>;
    move(x: number, y: number, options?: { steps?: number }): Promise<void>;
    down(options?: { button?: "left" | "right" | "middle" }): Promise<void>;
    up(options?: { button?: "left" | "right" | "middle" }): Promise<void>;
    wheel(dx: number, dy: number): Promise<void>;
  };
  keyboard: {
    type(text: string, options?: { delay?: number }): Promise<void>;
    press(key: string): Promise<void>;
    down?(key: string): Promise<void>;
    up?(key: string): Promise<void>;
  };
  waitForTimeout(ms: number): Promise<void>;
}

export function isAllowedLoopbackUrl(
  rawUrl: string,
  allowedOrigin: string,
): boolean {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("about:")
  ) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const allowed = new URL(allowedOrigin);
    if (parsed.origin === allowed.origin) {
      return true;
    }
    if (
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      parsed.port === allowed.port &&
      parsed.protocol === allowed.protocol
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function createPlaywrightLiveEvalBrowser(
  playwright: PlaywrightLike,
  options: {
    readonly headless: boolean;
    readonly audioMode?: ArenaEvalAudioMode;
    readonly captureAudio?: boolean;
    readonly windowPosition?: { readonly x: number; readonly y: number };
    readonly windowSize?: { readonly width: number; readonly height: number };
  },
): Promise<LiveEvalBrowserFactory> {
  const existingChrome = resolveSystemChromiumExecutable(process.env);
  const effectiveAudioMode: ArenaEvalAudioMode =
    options.audioMode ?? DEFAULT_LIVE_EVAL_AUDIO_MODE;

  const launchArgs = [
    "--enable-unsafe-swiftshader",
    "--autoplay-policy=no-user-gesture-required",
  ];
  if (!options.headless && options.windowPosition) {
    launchArgs.push(
      `--window-position=${options.windowPosition.x},${options.windowPosition.y}`,
    );
  }
  if (!options.headless && options.windowSize) {
    launchArgs.push(
      `--window-size=${options.windowSize.width},${options.windowSize.height}`,
    );
  }

  const browser = await playwright.chromium.launch({
    headless: options.headless,
    args: launchArgs,
    ...(existingChrome ? { executablePath: existingChrome } : {}),
  });

  return {
    supportsChromiumAx: true,
    async createPage(allowedOrigin: string): Promise<LiveEvalPage> {
      const context = await browser.newContext({
        viewport: {
          width: LIVE_EVAL_VIEWPORT.width,
          height: LIVE_EVAL_VIEWPORT.height,
        },
      });
      const captureAudio = options.captureAudio !== false;
      if (captureAudio && effectiveAudioMode === "acoustic-live") {
        await context.addInitScript?.(installRenderedAudioCapture);
      } else if (captureAudio && typeof context.addInitScript === "function") {
        await context.addInitScript((audioMode: ArenaEvalAudioMode) => {
          interface SpokenCueRecord {
            readonly seq: number;
            readonly text: string;
            readonly onsetPerfMs?: number;
          }
          interface AudioBufferLike {
            readonly sampleRate: number;
            readonly numberOfChannels: number;
            readonly length: number;
            readonly duration?: number;
            getChannelData(channel: number): Float32Array;
          }
          interface BiquadFilterLike {
            type: string;
            readonly frequency: { value: number };
            readonly Q: { value: number };
            connect(dest: unknown): unknown;
          }
          interface AnalyserLike {
            fftSize: number;
            getFloatTimeDomainData(array: Float32Array): void;
            connect(dest: unknown): unknown;
          }
          interface GainNodeLike {
            readonly gain: { value: number };
            connect(dest: unknown): unknown;
          }
          interface AudioContextLike {
            readonly currentTime: number;
            readonly sampleRate: number;
            readonly destination: unknown;
            __skydivePitchTapped?: boolean;
            createBiquadFilter(): BiquadFilterLike;
            createAnalyser(): AnalyserLike;
            createGain(): GainNodeLike;
          }
          interface AudioNodeProtoLike {
            disconnect?(...args: unknown[]): unknown;
            readonly context?: AudioContextLike | null;
            connect(
              destination: unknown,
              output?: number,
              input?: number,
            ): unknown;
          }
          interface AudioBufferSourceLike {
            readonly buffer?: AudioBufferLike | null;
            readonly context?: { readonly currentTime: number } | null;
            __skydiveCueCancel?: () => void;
            start(when?: number, offset?: number, duration?: number): void;
            stop(when?: number): void;
          }
          const g = globalThis as unknown as {
            __skydiveSpokenCues?: SpokenCueRecord[];
            __skydiveSpokenCueSeq?: number;
            btoa?: (bin: string) => string;
            speechSynthesis?: {
              speak?: (utterance: { readonly text?: unknown }) => void;
            };
            AudioNode?: {
              readonly prototype?: AudioNodeProtoLike;
            };
            AudioBufferSourceNode?: {
              readonly prototype?: AudioBufferSourceLike;
            };
            crypto?: {
              readonly subtle?: {
                digest(
                  algorithm: string,
                  data: Uint8Array,
                ): Promise<ArrayBuffer>;
              };
            };
          };
          g.__skydiveSpokenCues = [];
          g.__skydiveSpokenCueSeq = 0;
          let activeSpeechClips = 0;

          const pushCue = (text: string, onsetPerfMs?: number): void => {
            if (!text) return;
            g.__skydiveSpokenCueSeq = (g.__skydiveSpokenCueSeq ?? 0) + 1;
            g.__skydiveSpokenCues?.push({
              seq: g.__skydiveSpokenCueSeq,
              text,
              ...(onsetPerfMs !== undefined ? { onsetPerfMs } : {}),
            });
          };

          const synth = g.speechSynthesis;
          // The desktop agent cannot read browser TTS source text or computed
          // reference/match labels. Keep both behind the diagnostic mode.
          if (
            audioMode === "manifest-oracle" &&
            synth &&
            typeof synth.speak === "function"
          ) {
            const origSpeak = synth.speak.bind(synth);
            synth.speak = (utterance: { readonly text?: unknown }) => {
              const txt = String(utterance?.text ?? "").trim();
              if (txt.length > 0) {
                pushCue(txt);
              }
              return origSpeak(utterance);
            };
          }

          // Causal black-box Web Audio 8192-FFT spectral-onset pitch tap at
          // AudioContext.destination for pure-melody challenges (B2 Chorus).
          // Tracks monophonic melodic salience cleanly even across overlapping
          // note tails without sub-octave doubling or YIN overlap dropouts.
          const noteNames = [
            "C",
            "C#",
            "D",
            "D#",
            "E",
            "F",
            "F#",
            "G",
            "G#",
            "A",
            "A#",
            "B",
          ];
          const estimateDominantPitch = (
            dbBuf: Float32Array,
            prevDbBuf: Float32Array | null,
            sr: number,
            fftSize: number,
          ): {
            readonly hz: number;
            readonly midi: number;
            readonly db: number;
            readonly onsetJumpDb: number;
          } | null => {
            const binHz = sr / fftSize;
            const minBin = Math.max(2, Math.floor(220 / binHz));
            const maxBin = Math.min(dbBuf.length - 3, Math.ceil(960 / binHz));
            if (maxBin <= minBin + 2) return null;

            let bestBin = -1;
            let bestDb = -68;
            for (let k = minBin; k <= maxBin; k += 1) {
              const v = dbBuf[k] ?? -120;
              if (
                v > bestDb &&
                v >= (dbBuf[k - 1] ?? -120) &&
                v >= (dbBuf[k + 1] ?? -120)
              ) {
                bestDb = v;
                bestBin = k;
              }
            }
            if (bestBin < 0) return null;

            // Check monophonic salience vs strongest unrelated peak (> 3 bins away
            // and not the 2nd/3rd harmonic of the candidate fundamental) so
            // polyphonic accompaniment chords do not emit noisy pitch lines.
            let runnerUpDb = -120;
            for (let k = minBin; k <= maxBin; k += 1) {
              if (Math.abs(k - bestBin) <= 3) continue;
              const ratio = k / bestBin;
              if (
                Math.abs(ratio - 2) < 0.08 ||
                Math.abs(ratio - 3) < 0.08 ||
                Math.abs(ratio - 0.5) < 0.05
              ) {
                continue;
              }
              const v = dbBuf[k] ?? -120;
              if (v > runnerUpDb) runnerUpDb = v;
            }
            // During overlapping note tails, prefer the highest rising onset peak
            // if a new note attacked strongly (>= 12 dB jump) within 14 dB of best.
            let usedOnsetOverride = false;
            if (prevDbBuf) {
              let bestOnsetBin = -1;
              let bestOnsetJump = 12;
              for (let k = minBin; k <= maxBin; k += 1) {
                const v = dbBuf[k] ?? -120;
                if (
                  v < bestDb - 14 ||
                  v < -62 ||
                  v < (dbBuf[k - 1] ?? -120) ||
                  v < (dbBuf[k + 1] ?? -120)
                ) {
                  continue;
                }
                const rawPrev = prevDbBuf[k];
                const prevClamped =
                  typeof rawPrev === "number" && Number.isFinite(rawPrev)
                    ? Math.max(-100, rawPrev)
                    : -100;
                const jump = v - prevClamped;
                if (jump > bestOnsetJump) {
                  bestOnsetJump = jump;
                  bestOnsetBin = k;
                }
              }
              if (bestOnsetBin >= 0 && Math.abs(bestOnsetBin - bestBin) > 2) {
                bestBin = bestOnsetBin;
                bestDb = dbBuf[bestOnsetBin] ?? bestDb;
                usedOnsetOverride = true;
              }
            }
            if (!usedOnsetOverride && bestDb - runnerUpDb < 6) {
              return null;
            }

            // Reject harmonic-only peak if its sub-octave carries >= -8 dB energy.
            const rawHalfBin = Math.round(bestBin / 2);
            let bestHalfBin = -1;
            let bestHalfDb = -120;
            for (
              let hb = Math.max(minBin, rawHalfBin - 1);
              hb <= Math.min(maxBin, rawHalfBin + 1);
              hb += 1
            ) {
              const hv = dbBuf[hb] ?? -120;
              if (hv > bestHalfDb) {
                bestHalfDb = hv;
                bestHalfBin = hb;
              }
            }
            if (bestHalfBin >= minBin && bestHalfDb >= bestDb - 8) {
              bestBin = bestHalfBin;
              bestDb = bestHalfDb;
            }

            const y0 = dbBuf[bestBin - 1] ?? bestDb;
            const y1 = bestDb;
            const y2 = dbBuf[bestBin + 1] ?? bestDb;
            const denom = y0 - 2 * y1 + y2;
            const shift =
              Math.abs(denom) > 1e-6
                ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom))
                : 0;
            const hz = (bestBin + shift) * binHz;
            if (!Number.isFinite(hz) || hz < 215 || hz > 980) return null;
            const midi = Math.round(69 + 12 * Math.log2(hz / 440));
            const rawPrevBest = prevDbBuf ? prevDbBuf[bestBin] : undefined;
            const prevBestClamped =
              typeof rawPrevBest === "number" && Number.isFinite(rawPrevBest)
                ? Math.max(-100, rawPrevBest)
                : -100;
            const onsetJumpDb = prevDbBuf ? bestDb - prevBestClamped : 0;
            return { hz, midi, db: bestDb, onsetJumpDb };
          };

          const nodeProto = g.AudioNode?.prototype;
          if (
            audioMode === "manifest-oracle" &&
            nodeProto &&
            typeof nodeProto.connect === "function"
          ) {
            const origConnect = nodeProto.connect;
            const origDisconnect = nodeProto.disconnect;
            const tappedNodes = new WeakSet<object>();
            const pitchBusByCtx = new WeakMap<object, object>();
            let internalTapConnect = false;
            if (origDisconnect) {
              nodeProto.disconnect = function (
                this: object,
                ...args: unknown[]
              ): unknown {
                if (args.length === 0) {
                  tappedNodes.delete(this);
                }
                return origDisconnect.apply(this, args);
              };
            }
            nodeProto.connect = function (
              this: AudioNodeProtoLike,
              destination: unknown,
              output?: number,
              input?: number,
            ): unknown {
              const res =
                input !== undefined
                  ? origConnect.call(this, destination, output, input)
                  : output !== undefined
                    ? origConnect.call(this, destination, output)
                    : origConnect.call(this, destination);
              const ctx = this.context;
              if (
                !internalTapConnect &&
                ctx &&
                typeof (ctx as { startRendering?: unknown }).startRendering !==
                  "function" &&
                destination === ctx.destination &&
                typeof ctx.createBiquadFilter === "function" &&
                typeof ctx.createAnalyser === "function" &&
                typeof ctx.createGain === "function"
              ) {
                let sharedHp = pitchBusByCtx.get(ctx);
                if (!sharedHp && !ctx.__skydivePitchTapped) {
                  ctx.__skydivePitchTapped = true;
                  try {
                    internalTapConnect = true;
                    const hp = ctx.createBiquadFilter();
                    hp.type = "highpass";
                    hp.frequency.value = 200;
                    hp.Q.value = 0.707;
                    const analyser = ctx.createAnalyser();
                    analyser.fftSize = 8192;
                    (
                      analyser as unknown as { smoothingTimeConstant?: number }
                    ).smoothingTimeConstant = 0;
                    const zeroGain = ctx.createGain();
                    zeroGain.gain.value = 0;
                    hp.connect(analyser);
                    analyser.connect(zeroGain);
                    zeroGain.connect(ctx.destination);
                    sharedHp = hp;
                    pitchBusByCtx.set(ctx, hp);
                    tappedNodes.add(hp);
                    tappedNodes.add(analyser);
                    tappedNodes.add(zeroGain);

                    const binCount =
                      (
                        analyser as unknown as {
                          readonly frequencyBinCount?: number;
                        }
                      ).frequencyBinCount ?? 4096;
                    const freqBuf = new Float32Array(binCount);
                    let prevFreqBuf: Float32Array | null = null;
                    let candidateMidi = -1;
                    let candidateFrames = 0;
                    let lastEmittedMidi = -1;
                    let silentFrames = 0;
                    let referenceLen = 0;
                    let referenceRel = "";
                    let referencePhraseIdx = 0;
                    let emittedEarlyAtLen = false;
                    let phraseIndex = 0;
                    let lastPhraseEndMs = 0;
                    let phraseStartMs = 0;
                    let lastNoteAtMs = 0;
                    let sawSpeechSinceLastPhrase = false;
                    const phraseNotes: Array<{
                      readonly label: string;
                      readonly midi: number;
                      readonly atMs: number;
                    }> = [];
                    const emitPhrase = (
                      notes: ReadonlyArray<{
                        readonly label: string;
                        readonly midi: number;
                        readonly atMs: number;
                      }>,
                      status: "ended" | "onset" | "cont",
                      isReference: boolean,
                    ): void => {
                      if (notes.length < 2) return;
                      phraseIndex += 1;
                      if (isReference) {
                        referencePhraseIdx = phraseIndex;
                      }
                      const baseMidi = notes[0]!.midi;
                      const rel = notes
                        .map((n) => {
                          const d = n.midi - baseMidi;
                          return d > 0 ? `+${String(d)}` : String(d);
                        })
                        .join(",");
                      const gapMs =
                        lastPhraseEndMs > 0
                          ? Math.max(
                              0,
                              Math.round(phraseStartMs - lastPhraseEndMs),
                            )
                          : 0;
                      const gapTag = gapMs > 0 ? ` gap=${String(gapMs)}ms` : "";
                      const lastAtMs = Math.round(
                        notes[notes.length - 1]!.atMs,
                      );
                      const contourTag = isReference
                        ? ` [REF #${String(referencePhraseIdx)}]`
                        : referenceRel
                          ? rel === referenceRel
                            ? ` [MATCH=YES vs #${String(referencePhraseIdx)} ref=[${referenceRel}]]`
                            : ` [MATCH=NO vs #${String(referencePhraseIdx)} ref=[${referenceRel}]]`
                          : "";
                      pushCue(
                        `[AUDIO PITCH] #${String(phraseIndex)} (${status}, len=${String(notes.length)}${gapTag}) rel=[${rel}]${contourTag} | ${notes.map((n) => n.label).join(" -> ")}`,
                        lastAtMs,
                      );
                    };
                    const flushPhrase = (): void => {
                      if (phraseNotes.length === 0) return;
                      const notes = phraseNotes.splice(0, phraseNotes.length);
                      const gapMs =
                        lastPhraseEndMs > 0
                          ? Math.round(phraseStartMs - lastPhraseEndMs)
                          : 0;
                      let becameRef = false;
                      if (
                        (sawSpeechSinceLastPhrase || gapMs > 4500) &&
                        notes.length >= 4 &&
                        notes.length <= 10
                      ) {
                        referenceLen = 0;
                        referenceRel = "";
                        referencePhraseIdx = 0;
                        sawSpeechSinceLastPhrase = false;
                      }
                      if (
                        referenceLen === 0 &&
                        notes.length >= 4 &&
                        notes.length <= 10
                      ) {
                        const baseMidi = notes[0]!.midi;
                        referenceLen = notes.length;
                        referenceRel = notes
                          .map((n) => {
                            const d = n.midi - baseMidi;
                            return d > 0 ? `+${String(d)}` : String(d);
                          })
                          .join(",");
                        becameRef = true;
                      }
                      if (!emittedEarlyAtLen && notes.length >= 2) {
                        emitPhrase(notes, "ended", becameRef);
                      } else if (
                        emittedEarlyAtLen &&
                        referenceLen > 0 &&
                        notes.length > referenceLen
                      ) {
                        emitPhrase(notes.slice(-referenceLen), "cont", false);
                      }
                      emittedEarlyAtLen = false;
                      lastPhraseEndMs = performance.now();
                    };

                    const pitchTimer = setInterval(() => {
                      if (
                        (ctx as { readonly state?: string }).state === "closed"
                      ) {
                        flushPhrase();
                        clearInterval(pitchTimer);
                        pitchBusByCtx.delete(ctx);
                        try {
                          (
                            hp as unknown as { disconnect?: () => void }
                          ).disconnect?.();
                          (
                            analyser as unknown as { disconnect?: () => void }
                          ).disconnect?.();
                          (
                            zeroGain as unknown as { disconnect?: () => void }
                          ).disconnect?.();
                        } catch {
                          // Ignore teardown disconnect failures.
                        }
                        return;
                      }
                      if (activeSpeechClips > 0) {
                        sawSpeechSinceLastPhrase = true;
                        candidateMidi = -1;
                        candidateFrames = 0;
                        return;
                      }
                      (
                        analyser as unknown as {
                          getFloatFrequencyData(target: Float32Array): void;
                        }
                      ).getFloatFrequencyData(freqBuf);
                      const est = estimateDominantPitch(
                        freqBuf,
                        prevFreqBuf,
                        ctx.sampleRate || 48_000,
                        8192,
                      );
                      if (!prevFreqBuf) {
                        prevFreqBuf = new Float32Array(binCount);
                      }
                      prevFreqBuf.set(freqBuf);
                      if (!est) {
                        silentFrames += 1;
                        candidateMidi = -1;
                        candidateFrames = 0;
                        if (silentFrames >= 2) {
                          lastEmittedMidi = -1;
                        }
                        if (silentFrames >= 12 && phraseNotes.length > 0) {
                          flushPhrase();
                        }
                        return;
                      }
                      if (
                        est.onsetJumpDb >= 20 &&
                        est.midi === lastEmittedMidi &&
                        performance.now() - lastNoteAtMs >= 220
                      ) {
                        // Re-articulated repeated note attack onset.
                        lastEmittedMidi = -1;
                      }
                      silentFrames = 0;
                      if (est.midi === candidateMidi) {
                        candidateFrames += 1;
                      } else {
                        candidateMidi = est.midi;
                        candidateFrames = 1;
                      }
                      if (
                        candidateFrames >= 2 &&
                        est.midi !== lastEmittedMidi
                      ) {
                        lastEmittedMidi = est.midi;
                        const nowNoteMs = performance.now();
                        lastNoteAtMs = nowNoteMs;
                        if (phraseNotes.length === 0) {
                          phraseStartMs = nowNoteMs;
                          if (
                            sawSpeechSinceLastPhrase ||
                            (lastPhraseEndMs > 0 &&
                              nowNoteMs - lastPhraseEndMs > 4500)
                          ) {
                            referenceLen = 0;
                            referenceRel = "";
                            referencePhraseIdx = 0;
                            sawSpeechSinceLastPhrase = false;
                          }
                        }
                        const oct = Math.floor(est.midi / 12) - 1;
                        const nm =
                          noteNames[((est.midi % 12) + 12) % 12] ?? "C";
                        phraseNotes.push({
                          label: `${nm}${String(oct)}(${String(Math.round(est.hz))}Hz)`,
                          midi: est.midi,
                          atMs: nowNoteMs,
                        });
                        if (
                          referenceLen >= 4 &&
                          phraseNotes.length === referenceLen
                        ) {
                          emitPhrase(phraseNotes, "onset", false);
                          emittedEarlyAtLen = true;
                        } else if (
                          referenceLen >= 4 &&
                          phraseNotes.length >= referenceLen + 4
                        ) {
                          emitPhrase(
                            phraseNotes.slice(-referenceLen),
                            "cont",
                            false,
                          );
                          phraseNotes.splice(
                            0,
                            phraseNotes.length - referenceLen,
                          );
                          emittedEarlyAtLen = true;
                        } else if (
                          referenceLen === 0 &&
                          phraseNotes.length >= 12
                        ) {
                          flushPhrase();
                        }
                      }
                    }, 25);
                  } catch {
                    // Ignore non-standard Web Audio tap failures.
                  } finally {
                    internalTapConnect = false;
                  }
                }
                // Tap EVERY distinct AudioNode connected to ctx.destination
                // (not just the very first per-note GainNode!).
                if (sharedHp && !tappedNodes.has(this)) {
                  tappedNodes.add(this);
                  try {
                    internalTapConnect = true;
                    origConnect.call(this, sharedHp);
                  } catch {
                    // Ignore non-standard Web Audio fan-in failures.
                  } finally {
                    internalTapConnect = false;
                  }
                }
              }
              return res;
            };
          }

          // Diagnostic mode only. The manifest uses complete source fingerprints.
          const proto = g.AudioBufferSourceNode?.prototype;
          if (
            proto &&
            typeof proto.start === "function" &&
            typeof proto.stop === "function"
          ) {
            const origStart = proto.start;
            const origStop = proto.stop;

            proto.start = function (
              this: AudioBufferSourceLike,
              when?: number,
              offset?: number,
              duration?: number,
            ): void {
              const buf = this.buffer;
              if (
                buf &&
                buf.numberOfChannels >= 1 &&
                buf.sampleRate >= 8_000 &&
                buf.length >= Math.floor(buf.sampleRate * 0.15)
              ) {
                try {
                  const srcRate = buf.sampleRate;
                  const ch = buf.getChannelData(0);
                  const startSample =
                    typeof offset === "number" && offset > 0
                      ? Math.min(ch.length, Math.floor(offset * srcRate))
                      : 0;
                  const maxSamples =
                    typeof duration === "number" && duration > 0
                      ? Math.floor(duration * srcRate)
                      : ch.length - startSample;
                  const slice = ch.subarray(
                    startSample,
                    Math.min(ch.length, startSample + Math.max(0, maxSamples)),
                  );

                  const targetLen =
                    srcRate === 24_000
                      ? slice.length
                      : Math.max(
                          1,
                          Math.round((slice.length * 24_000) / srcRate),
                        );
                  const pcmBytes = new Uint8Array(targetLen * 2);
                  const view = new DataView(pcmBytes.buffer);
                  let sumSq = 0;
                  for (let i = 0; i < targetLen; i += 1) {
                    const srcIdx =
                      srcRate === 24_000
                        ? i
                        : Math.min(
                            slice.length - 1,
                            Math.floor((i * srcRate) / 24_000),
                          );
                    const sample = slice[srcIdx] ?? 0;
                    sumSq += sample * sample;
                    const s16 = Math.max(
                      -32_768,
                      Math.min(32_767, Math.round(sample * 32_768)),
                    );
                    view.setInt16(i * 2, s16, true);
                  }
                  const rms = targetLen > 0 ? Math.sqrt(sumSq / targetLen) : 0;

                  if (rms >= 0.004 && targetLen >= 2_400) {
                    const nowAudioSec = this.context?.currentTime ?? 0;
                    const delayMs =
                      typeof when === "number" && when > nowAudioSec
                        ? Math.round((when - nowAudioSec) * 1000)
                        : 0;
                    const playDurationMs = Math.round(
                      (targetLen / 24_000) * 1000,
                    );
                    let cancelled = false;
                    let speechActive = false;
                    let timerId: ReturnType<typeof setTimeout> | undefined;
                    let endTimerId: ReturnType<typeof setTimeout> | undefined;
                    this.__skydiveCueCancel = () => {
                      cancelled = true;
                      if (speechActive) {
                        speechActive = false;
                        activeSpeechClips = Math.max(0, activeSpeechClips - 1);
                      }
                      if (timerId !== undefined) {
                        clearTimeout(timerId);
                        timerId = undefined;
                      }
                      if (endTimerId !== undefined) {
                        clearTimeout(endTimerId);
                        endTimerId = undefined;
                      }
                    };
                    const emitAtOnset = (): void => {
                      if (cancelled) return;
                      speechActive = true;
                      activeSpeechClips += 1;
                      endTimerId = setTimeout(() => {
                        if (speechActive) {
                          speechActive = false;
                          activeSpeechClips = Math.max(
                            0,
                            activeSpeechClips - 1,
                          );
                        }
                      }, playDurationMs);
                      const onsetPerfMs = Math.round(performance.now());
                      if (audioMode === "manifest-oracle" && g.crypto?.subtle) {
                        void g.crypto.subtle
                          .digest("SHA-256", pcmBytes)
                          .then((hashBuf) => {
                            if (cancelled) return;
                            const bytes = new Uint8Array(hashBuf);
                            let hex = "";
                            for (let i = 0; i < bytes.length; i += 1) {
                              hex += (bytes[i] ?? 0)
                                .toString(16)
                                .padStart(2, "0");
                            }
                            pushCue(`__pcm_sha256__:${hex}`, onsetPerfMs);
                          })
                          .catch(() => {});
                      }
                    };
                    if (delayMs <= 0) {
                      emitAtOnset();
                    } else {
                      timerId = setTimeout(emitAtOnset, delayMs);
                    }
                  }
                } catch {
                  // Ignore non-standard audio buffer access errors.
                }
              }
              if (duration !== undefined) {
                origStart.call(this, when, offset, duration);
              } else if (offset !== undefined) {
                origStart.call(this, when, offset);
              } else if (when !== undefined) {
                origStart.call(this, when);
              } else {
                origStart.call(this);
              }
            };

            proto.stop = function (
              this: AudioBufferSourceLike,
              when?: number,
            ): void {
              const nowAudioSec = this.context?.currentTime ?? 0;
              if (when === undefined || when <= nowAudioSec + 0.005) {
                this.__skydiveCueCancel?.();
              } else {
                const stopDelayMs = Math.round((when - nowAudioSec) * 1000);
                setTimeout(() => {
                  this.__skydiveCueCancel?.();
                }, stopDelayMs);
              }
              if (when !== undefined) {
                origStop.call(this, when);
              } else {
                origStop.call(this);
              }
            };
          }
        }, effectiveAudioMode);
      }
      const page = await context.newPage();
      const violations: string[] = [];

      await page.route("**/*", async (route) => {
        const req = route.request();
        const url = req.url();
        if (!isAllowedLoopbackUrl(url, allowedOrigin)) {
          violations.push(`Blocked external ${req.method()} request: ${url}`);
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
      });

      page.on("websocket", (ws: unknown) => {
        const wsUrl =
          ws &&
          typeof ws === "object" &&
          "url" in ws &&
          typeof (ws as { url: unknown }).url === "function"
            ? String((ws as { url(): string }).url())
            : "unknown";
        if (!isAllowedLoopbackUrl(wsUrl, allowedOrigin)) {
          violations.push(`Blocked external websocket: ${wsUrl}`);
        }
      });

      const resolveLocator = async (
        selector: string,
      ): Promise<PlaywrightLocatorLike> => {
        const top = page.locator(selector).first();
        if ((await top.count()) > 0 && (await top.isVisible())) {
          return top;
        }
        const cupFrame = page.locator("#cupGame");
        if ((await cupFrame.count()) > 0 && (await cupFrame.isVisible())) {
          const inner = page.frameLocator("#cupGame").locator(selector).first();
          if ((await inner.count()) > 0) {
            return inner;
          }
        }
        return top;
      };

      return {
        openAx: () => ChromiumAx.connect(page),
        async goto(url: string): Promise<void> {
          await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: 15_000,
          });
          await page.waitForTimeout(250);
        },
        async setViewportSize(size: {
          width: number;
          height: number;
        }): Promise<void> {
          await page.setViewportSize(size);
        },
        async enterTaskStageIfLobby(
          task: ArenaTaskSpec,
          lang: ArenaLocale,
          seed: string,
        ): Promise<void> {
          const tileSelector = task.isEmbeddedCups
            ? `a.tile[href^="cups.html"], a.tile[href="#${task.id}"], [href="#${task.id}"], [data-task="${task.code}"], [data-task-id="${task.id}"], #tile-${task.code}`
            : `a.tile[href="#${task.id}"], [href="#${task.id}"], [data-task="${task.code}"], [data-task-id="${task.id}"], #tile-${task.code}`;
          const tile = page.locator(tileSelector).first();
          if ((await tile.count()) > 0 && (await tile.isVisible())) {
            const langBtn = page
              .locator(`[data-lang="${lang}"], #lang-${lang}`)
              .first();
            if ((await langBtn.count()) > 0 && (await langBtn.isVisible())) {
              await langBtn.click().catch(() => {});
            }
            const seedEl = page.locator("#seed, [data-seed-input]").first();
            if ((await seedEl.count()) > 0 && (await seedEl.isVisible())) {
              try {
                await seedEl.selectOption(seed);
              } catch {
                await seedEl.fill(seed).catch(() => {});
              }
            }
            await tile.click();
            await page.waitForTimeout(300);
          }
        },
        async configureArenaMode(mode: ArenaEvalGameMode): Promise<void> {
          if (mode === "ladder") return;
          // `cups.html` uses `#modes .mode[data-v="drill"]` for single-level runs.
          const cupDrillBtn = await resolveLocator(
            '#modes .mode[data-v="drill"]',
          );
          if (
            (await cupDrillBtn.count()) > 0 &&
            (await cupDrillBtn.isVisible())
          ) {
            await cupDrillBtn.click().catch(() => {});
            await page.waitForTimeout(100);
            return;
          }
          // `arena.js` tasks open `#choose` -> `#mode [data-value="single"]` -> `#save`.
          const chooseBtn = await resolveLocator("#choose");
          if ((await chooseBtn.count()) > 0 && (await chooseBtn.isVisible())) {
            await chooseBtn.click().catch(() => {});
            await page.waitForTimeout(120);
            const singleBtn = await resolveLocator(
              '#mode [data-value="single"]',
            );
            if (
              (await singleBtn.count()) > 0 &&
              (await singleBtn.isVisible())
            ) {
              await singleBtn.click().catch(() => {});
              await page.waitForTimeout(80);
            }
            const saveBtn = await resolveLocator("#save");
            if ((await saveBtn.count()) > 0 && (await saveBtn.isVisible())) {
              await saveBtn.click().catch(() => {});
              await page.waitForTimeout(120);
            }
          }
        },
        async dismissAgentGuide(): Promise<string> {
          let extracted = "";
          const guide = await resolveLocator("#agentGuide");
          if ((await guide.count()) > 0 && (await guide.isVisible())) {
            const readInstruction = async (): Promise<string> => {
              const loc = await resolveLocator("#agentGuide #prompt, #prompt");
              if (!(await loc.count())) return "";
              // The official copy button reads textarea.value, not its initial text node.
              const text = await loc
                .inputValue({ timeout: 1_000 })
                .catch(() =>
                  loc.textContent({ timeout: 1_000 }).catch(() => null),
                );
              return text?.trim() ?? "";
            };
            extracted = await readInstruction();
            if (!extracted) {
              await guide.click({ timeout: 1_000 }).catch(() => {});
              await page.waitForTimeout(120);
              extracted = await readInstruction();
            }
            const closeBtn = await resolveLocator(
              "#agentGuide #close, #agentGuide #guideClose, #close, #guideClose, #agentGuide button[data-close], #agentGuide .close",
            );
            if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible())) {
              await closeBtn.click({ timeout: 1_000 }).catch(() => {});
              await page.waitForTimeout(100);
            } else {
              await page.keyboard.press("Escape").catch(() => {});
              await page.waitForTimeout(100);
            }
          }
          return extracted;
        },
        async extractPageContext(): Promise<ArenaPageContext> {
          return page.evaluate(() => {
            interface DomElementLike {
              readonly value?: string;
              readonly textContent: string | null;
              readonly contentDocument?: DomDocumentLike | null;
            }
            interface DomDocumentLike {
              readonly title?: string;
              readonly body?: { readonly innerText?: string } | null;
              querySelector(selector: string): DomElementLike | null;
            }
            const browserGlobal = globalThis as unknown as {
              readonly document: DomDocumentLike;
            };
            const doc = browserGlobal.document;
            const collectFromDoc = (d: DomDocumentLike) => {
              const pick = (selectors: string[]): string => {
                for (const sel of selectors) {
                  const el = d.querySelector(sel);
                  if (el) {
                    const txt = (el.value ?? el.textContent ?? "").trim();
                    if (txt.length > 0) return txt;
                  }
                }
                return "";
              };
              const promptText = pick(["#prompt", "#instruction", "#goal"]);
              const visibleText = (d.body?.innerText ?? "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 1200);
              const hasAgentGuide = Boolean(d.querySelector("#agentGuide"));
              return {
                title: d.title ?? "",
                promptText,
                visibleText,
                hasAgentGuide,
              };
            };

            const primary = collectFromDoc(doc);
            const iframe = doc.querySelector("#cupGame");
            if (iframe?.contentDocument) {
              const inner = collectFromDoc(iframe.contentDocument);
              return {
                title: inner.title || primary.title,
                promptText: inner.promptText || primary.promptText,
                visibleText: inner.visibleText || primary.visibleText,
                hasAgentGuide: primary.hasAgentGuide || inner.hasAgentGuide,
              };
            }
            return primary;
          });
        },
        async inspectCompletion(): Promise<ArenaCompletionSignal> {
          const raw = await page.evaluate(() => {
            interface DomRectLike {
              readonly width: number;
              readonly height: number;
            }
            interface DomElementLike {
              readonly textContent: string | null;
              readonly contentDocument?: DomDocumentLike | null;
              readonly contentWindow?: DomWindowLike | null;
              getBoundingClientRect(): DomRectLike;
            }
            interface DomDocumentLike {
              readonly body?: { readonly innerText?: string } | null;
              querySelector(selector: string): DomElementLike | null;
            }
            interface DomWindowLike {
              readonly __arenaResult?: unknown;
              readonly localStorage?: {
                getItem(key: string): string | null;
              };
              getComputedStyle(el: DomElementLike): {
                readonly display: string;
                readonly visibility: string;
                readonly opacity: string;
              };
            }
            const browserGlobal = globalThis as unknown as {
              readonly document: DomDocumentLike;
              readonly window: DomWindowLike;
            };
            const readDoc = (d: DomDocumentLike, w: DomWindowLike) => {
              const isElemVisible = (el: DomElementLike | null): boolean => {
                if (!el) return false;
                const style = w.getComputedStyle(el);
                if (
                  style.display === "none" ||
                  style.visibility === "hidden" ||
                  Number(style.opacity) === 0
                ) {
                  return false;
                }
                const rect = el.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
              };
              const visibleTextOf = (selectors: string[]): string => {
                for (const sel of selectors) {
                  const el = d.querySelector(sel);
                  if (el && isElemVisible(el)) {
                    const txt = (el.textContent ?? "").trim();
                    if (txt) return txt;
                  }
                }
                return "";
              };
              let arenaResult: unknown = w.__arenaResult ?? null;
              const isFinalArenaResultDom =
                isElemVisible(d.querySelector(".result #retry")) &&
                !isElemVisible(d.querySelector(".result #stopRun"));
              const isFinalCupsResultDom = isElemVisible(
                d.querySelector("#ovResults.show #resultsCard, #rAgain"),
              );

              if (!arenaResult && w.localStorage) {
                try {
                  if (isFinalArenaResultDom) {
                    const rawHist = w.localStorage.getItem("lca.2.history");
                    const parsedHist = rawHist
                      ? (JSON.parse(rawHist) as unknown)
                      : null;
                    if (Array.isArray(parsedHist) && parsedHist.length > 0) {
                      const newest = parsedHist[0] as Record<string, unknown>;
                      if (
                        newest &&
                        typeof newest.score === "number" &&
                        Number.isFinite(newest.score)
                      ) {
                        const heading = visibleTextOf([".result > h2"]);
                        arenaResult = {
                          done: true,
                          score: newest.score,
                          passed: newest.score >= 700,
                          status:
                            heading ||
                            `${String(newest.plan ?? "finished")} score=${String(newest.score)}`,
                        };
                      }
                    }
                  } else if (isFinalCupsResultDom) {
                    const rawRuns = w.localStorage.getItem(
                      "livecua.arena.A1.runs.v1.1",
                    );
                    const parsedRuns = rawRuns
                      ? (JSON.parse(rawRuns) as unknown)
                      : null;
                    if (Array.isArray(parsedRuns) && parsedRuns.length > 0) {
                      const latest = parsedRuns[
                        parsedRuns.length - 1
                      ] as Record<string, unknown>;
                      const sum = latest?.summary as
                        | Record<string, unknown>
                        | undefined;
                      if (
                        sum &&
                        typeof sum.score === "number" &&
                        Number.isFinite(sum.score)
                      ) {
                        const maxPts =
                          typeof sum.max === "number" && sum.max > 0
                            ? sum.max
                            : 1000;
                        const normScore = Math.round(
                          (sum.score / maxPts) * 1000,
                        );
                        arenaResult = {
                          done: true,
                          score: normScore,
                          passed: normScore >= 700,
                          status: `A1 cups finished (${String(sum.correct ?? 0)}/${String(sum.rounds ?? 0)}, score=${String(normScore)}/1000)`,
                        };
                      }
                    }
                  }
                } catch {
                  // Fall back to DOM selectors below.
                }
              }

              const doneEl = d.querySelector(
                ".done, [data-done='true'], .result #retry, #ovResults.show #rAgain",
              );
              const doneSelectorVisible =
                isElemVisible(doneEl) &&
                !isElemVisible(d.querySelector(".result #stopRun"));
              const resultText = visibleTextOf([
                "#result",
                "[data-result]",
                ".result",
                "#ovResults.show #resultsCard",
                ".done",
              ]);
              const scoreText = visibleTextOf([
                ".result > .big",
                "#resultsCard .big",
                "#scoreValue",
                "#score",
                "[data-score]",
                ".result .score",
              ]);
              const statusText = visibleTextOf([
                ".result > h2",
                "#resultsCard h2",
                "#statusValue",
                "[data-status]",
                ".status",
              ]);
              const bannerText = visibleTextOf([
                ".toast",
                ".banner",
                "[role='status']",
                "[role='alert']",
              ]);
              const bodyText = (d.body?.innerText ?? "").slice(0, 2000);
              return {
                arenaResult,
                doneSelectorVisible,
                resultText,
                scoreText,
                statusText,
                bannerText,
                bodyText,
              };
            };

            const top = readDoc(browserGlobal.document, browserGlobal.window);
            const iframe = browserGlobal.document.querySelector("#cupGame");
            if (iframe?.contentDocument && iframe.contentWindow) {
              const inner = readDoc(
                iframe.contentDocument,
                iframe.contentWindow,
              );
              if (
                inner.arenaResult ||
                inner.doneSelectorVisible ||
                inner.resultText ||
                inner.scoreText
              ) {
                return inner;
              }
            }
            return top;
          });

          return classifyCompletionFromSignals(raw);
        },
        async settleInterruptedLadder(): Promise<boolean> {
          return page.evaluate(() => {
            const g = globalThis as unknown as {
              readonly document: {
                querySelector(selector: string): {
                  click?: () => void;
                  getClientRects?: () => { readonly length: number };
                } | null;
              };
            };
            const stopBtn = g.document.querySelector(".result #stopRun");
            if (
              stopBtn &&
              typeof stopBtn.click === "function" &&
              (stopBtn.getClientRects?.().length ?? 1) > 0
            ) {
              stopBtn.click();
              return true;
            }
            const exitBtn = g.document.querySelector("#exit");
            if (
              exitBtn &&
              typeof exitBtn.click === "function" &&
              (exitBtn.getClientRects?.().length ?? 1) > 0
            ) {
              exitBtn.click();
              return Boolean(g.document.querySelector(".result > .big"));
            }
            return false;
          });
        },
        async screenshotJpeg(quality = 80): Promise<Uint8Array> {
          return page.screenshot({ type: "jpeg", quality });
        },
        async mouseClick(x, y, button = "left"): Promise<void> {
          await page.mouse.click(x, y, { button });
        },
        async mouseDblClick(x, y): Promise<void> {
          await page.mouse.dblclick(x, y);
        },
        async mouseMove(x, y): Promise<void> {
          await page.mouse.move(x, y);
        },
        async mouseDown(x, y, button = "left"): Promise<void> {
          if (typeof x === "number" && typeof y === "number") {
            await page.mouse.move(x, y);
          }
          await page.mouse.down({ button });
        },
        async mouseUp(x, y, button = "left"): Promise<void> {
          if (typeof x === "number" && typeof y === "number") {
            await page.mouse.move(x, y);
          }
          await page.mouse.up({ button });
        },
        async mouseDrag(x1, y1, x2, y2): Promise<void> {
          await page.mouse.move(x1, y1);
          await page.mouse.down({ button: "left" });
          await page.mouse.move(x2, y2, { steps: 10 });
          await page.mouse.up({ button: "left" });
        },
        async mouseDragPath(points): Promise<void> {
          if (points.length < 2) return;
          const first = points[0]!;
          await page.mouse.move(first[0], first[1]);
          await page.mouse.down({ button: "left" });
          for (let i = 1; i < points.length; i += 1) {
            const pt = points[i]!;
            await page.mouse.move(pt[0], pt[1]);
          }
          await page.mouse.up({ button: "left" });
        },
        async mouseWheel(x, y, dx, dy): Promise<void> {
          await page.mouse.move(x, y);
          await page.mouse.wheel(dx, dy);
        },
        async keyboardType(text: string): Promise<void> {
          await page.keyboard.type(text, { delay: 15 });
        },
        async keyboardPress(key: string): Promise<void> {
          await page.keyboard.press(key);
        },
        async keyboardDown(key: string): Promise<void> {
          if (page.keyboard.down) {
            await page.keyboard.down(key);
          } else {
            await page.keyboard.press(key);
          }
        },
        async keyboardUp(key: string): Promise<void> {
          if (page.keyboard.up) {
            await page.keyboard.up(key);
          }
        },
        async audioCaptureStats() {
          return page.evaluate(() => {
            type Stats = { failures: number; dropped: number; blocks: number };
            type Source = { __skydiveAudioStats?: Stats };
            const root = globalThis as unknown as Source & {
              document: {
                querySelector(
                  selector: string,
                ): { contentWindow?: Source } | null;
              };
            };
            const top = root.__skydiveAudioStats;
            const frame =
              root.document.querySelector("#cupGame")?.contentWindow
                ?.__skydiveAudioStats;
            return {
              failures: (top?.failures ?? 1) + (frame?.failures ?? 0),
              dropped: (top?.dropped ?? 0) + (frame?.dropped ?? 0),
            };
          });
        },
        async drainSpokenCues(): Promise<readonly string[]> {
          return page.evaluate(() => {
            interface CueWindowLike {
              performance?: { now(): number };
              __skydiveSpokenCues?: Array<{
                readonly seq: number;
                readonly text: string;
                readonly onsetPerfMs?: number;
              }>;
            }
            interface FrameElementLike {
              readonly contentWindow?: CueWindowLike | null;
            }
            const browserGlobal = globalThis as unknown as CueWindowLike & {
              readonly document: {
                querySelector(selector: string): FrameElementLike | null;
              };
            };
            const nowPerfMs = Math.round(performance.now());
            const collected: string[] = [];
            const drainFrom = (w: CueWindowLike | null | undefined): void => {
              if (!w || !Array.isArray(w.__skydiveSpokenCues)) return;
              const items = w.__skydiveSpokenCues.splice(
                0,
                w.__skydiveSpokenCues.length,
              );
              for (const item of items) {
                if (item && typeof item.text === "string" && item.text.trim()) {
                  const raw = item.text.trim();
                  if (
                    (raw.startsWith("__pcm_sha256__:") ||
                      raw.startsWith("__pcm16_24k_b64__:") ||
                      raw.startsWith("[AUDIO PITCH]")) &&
                    typeof item.onsetPerfMs === "number"
                  ) {
                    const ageMs = Math.max(
                      0,
                      Math.round(w.performance?.now() ?? nowPerfMs) -
                        item.onsetPerfMs,
                    );
                    collected.push(`${raw}@${String(ageMs)}ms`);
                  } else {
                    collected.push(raw);
                  }
                }
              }
            };
            drainFrom(browserGlobal);
            const iframe = browserGlobal.document.querySelector("#cupGame");
            drainFrom(iframe?.contentWindow);
            return collected;
          });
        },
        async waitForTimeout(ms: number): Promise<void> {
          await page.waitForTimeout(ms);
        },
        getExternalNetworkViolations(): readonly string[] {
          return [...violations];
        },
        async close(): Promise<void> {
          await context.close();
        },
      };
    },
    async close(): Promise<void> {
      await browser.close();
    },
  };
}
