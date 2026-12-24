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
import {
  BINARY_KIND_JPEG,
  DEFAULT_HOST_CAPABILITIES,
  LIVE_PARAMS,
  LiveSkydiveHost,
  MODE_SLOW,
  SkydiveControlClient,
  buildLiveSystemPrompt,
  computeVisualDiffRatio,
  parseLiveCommand,
  type ComputerCommandItem,
  type ComputerCommandsData,
  type FullDuplexRuntimeSnapshot,
  type HostToCompanionMessage,
  type LiveCommand,
  type MediaFrameMetaData,
} from "../../../packages/core/dist/index.js";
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

export const DEFAULT_LIVE_EVAL_MAX_STEPS = 24;
export const DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS = 120_000;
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
  readonly context_window?: number;
}

export interface VlmConfigInput {
  readonly byokConfigPath?: string;
  readonly baseUrl?: string;
  readonly pathPrefix?: string;
  readonly endpointPath?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolvedVlmConfig {
  readonly endpointUrl: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly contextWindow?: number;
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
  goto(url: string): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  enterTaskStageIfLobby(
    task: ArenaTaskSpec,
    lang: ArenaLocale,
    seed: string,
  ): Promise<void>;
  dismissAgentGuide(): Promise<string>;
  extractPageContext(): Promise<ArenaPageContext>;
  inspectCompletion(): Promise<ArenaCompletionSignal>;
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
  waitForTimeout(ms: number): Promise<void>;
  getExternalNetworkViolations(): readonly string[];
  close(): Promise<void>;
}

export interface LiveEvalBrowserFactory {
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
  readonly runtimeSnapshot?: FullDuplexRuntimeSnapshot;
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
  readonly activeProviderProfile?: string;
  readonly model: string;
  readonly lang: ArenaLocale;
  readonly seed: string;
  readonly generatedAt: string;
}

export interface LiveEvalReport {
  readonly schemaVersion: "1.0.0";
  readonly mode: "live-eval";
  readonly summary: LiveEvalSummary;
  readonly dimensions: readonly LiveEvalDimensionSummary[];
  readonly tasks: readonly LiveEvalTaskResult[];
  readonly offlineViolations: readonly string[];
  readonly markdown: string;
}

export interface LiveEvalOptions {
  readonly arenaRoot: string;
  readonly vlm: ResolvedVlmConfig;
  readonly browserFactory: LiveEvalBrowserFactory;
  readonly taskCodes?: readonly string[];
  readonly lang?: ArenaLocale;
  readonly seed?: string;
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
  } else if (!/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(cleanBase)) {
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
    (input.baseUrl ? undefined : byok?.path?.trim());
  const endpointPath =
    input.endpointPath?.trim() ||
    (input.baseUrl ? undefined : byok?.endpoint?.trim());

  const endpointUrl = buildChatCompletionsUrl(
    baseUrl,
    pathPrefix,
    endpointPath,
  );

  const model =
    input.model?.trim() ||
    byok?.model_id?.trim() ||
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
    source,
  };
}

function computeFrameContentKey(bytes: Uint8Array): string {
  const hex = createHash("sha256")
    .update(bytes)
    .digest("hex")
    .slice(0, 16);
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
  viewport: { readonly width: number; readonly height: number } = LIVE_EVAL_VIEWPORT,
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
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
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
      return summary
        ? [`done "${escapeDoubleQuoted(summary)}"`]
        : ["done"];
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
      const args = hasCoords
        ? [Number(cmd.args.x), Number(cmd.args.y)]
        : [];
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
  const withoutThink = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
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
  viewport: { readonly width: number; readonly height: number } = LIVE_EVAL_VIEWPORT,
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
        const hasCoords = cmd.args.length >= 2 && typeof cmd.args[0] === "number";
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
        const hasCoords = cmd.args.length >= 2 && typeof cmd.args[0] === "number";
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

export const ARENA_CUSTOM_INSTRUCTIONS = [
  `Skydive-Arena Browser Evaluation Mode: viewport is ${LIVE_EVAL_VIEWPORT.width}x${LIVE_EVAL_VIEWPORT.height} image pixels.`,
  "If the stage displays a Start / Begin / 开始 button, click it first.",
  'Perform actions directly inside the Arena canvas/stage and emit `done "summary"` immediately once completion, pass/fail, or final score is visible.',
].join("\n");

export function buildArenaSystemPrompt(): string {
  const osTarget = process.platform === "win32" ? "windows" : "macos";
  return buildLiveSystemPrompt({
    os: osTarget,
    customInstructions: ARENA_CUSTOM_INSTRUCTIONS,
  });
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
        ? Object.values(rawClips as Readonly<Record<string, ArenaVoiceClipEntry>>)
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

function buildArenaLiveTaskPrompt(params: {
  readonly task: ArenaTaskSpec;
  readonly lang: ArenaLocale;
  readonly seed: string;
  readonly pageContext: ArenaPageContext;
}): string {
  const lines: string[] = [
    `Complete Interactive Arena task ${params.task.code} (${params.task.id}, dimension ${params.task.dimension}, locale=${params.lang}, seed=${params.seed}).`,
    `Viewport resolution: ${LIVE_EVAL_VIEWPORT.width}x${LIVE_EVAL_VIEWPORT.height} pixels (use exact pixel coordinates 0..${LIVE_EVAL_VIEWPORT.width} x 0..${LIVE_EVAL_VIEWPORT.height}).`,
  ];
  if (params.pageContext.title) {
    lines.push(`Page Title: ${params.pageContext.title}`);
  }
  if (params.pageContext.promptText) {
    lines.push(`Task Goal: ${params.pageContext.promptText}`);
  }
  if (params.pageContext.visibleText) {
    lines.push(
      `Initial Visible Stage Text: ${params.pageContext.visibleText.slice(0, 500)}`,
    );
  }
  lines.push(
    "Click Start / Begin / 开始 if present, interact directly with the stage until completion, and emit `done \"summary\"` when finished.",
  );
  return lines.join("\n");
}

const NEGATED_PASS_PHRASES_RE =
  /未通过|不通过|没通过|未能通过|未完成|没完成/g;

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
        passed = rawScore >= 600;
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
  const nextRoundRe = /(?:下一局|下一关|下一轮|\bnext\s+(?:round|level|stage)\b)/i;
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

  const passRegex =
    /\b(?:PASS|PASSED|SUCCESS|COMPLETED|WELL DONE|VICTORY)\b|任务完成|挑战完成|挑战成功|通关|恭喜完成|已通过|通过/i;
  const failRegex =
    /\b(?:FAIL|FAILED|GAME OVER|TIMED OUT|TIMEOUT)\b|未通过|不通过|没通过|挑战失败|任务失败|失败|超时/i;

  const sanitizedCombined = stripNegatedPassPhrases(combinedStatus);
  const sanitizedExcerpt = stripNegatedPassPhrases(bodyExcerpt);
  const hasPassSignal =
    passRegex.test(sanitizedCombined) || passRegex.test(sanitizedExcerpt);
  const hasFailSignal =
    failRegex.test(combinedStatus) || failRegex.test(bodyExcerpt);

  const finished =
    Boolean(signals.doneSelectorVisible) ||
    Boolean(signals.resultText && signals.resultText.trim().length > 0) ||
    hasPassSignal ||
    hasFailSignal;

  if (finished) {
    let passed: boolean | "unknown" = "unknown";
    if (hasFailSignal && !hasPassSignal) {
      passed = false;
    } else if (hasPassSignal && !hasFailSignal) {
      passed = true;
    } else if (score !== null) {
      passed = score >= 600;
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
  const lines: string[] = [
    "# Skydive-Arena Live VLM Evaluation Report",
    "",
    `- **Model**: \`${summary.model}\``,
    ...(summary.activeProviderProfile
      ? [`- **Provider Profile**: \`${summary.activeProviderProfile}\``]
      : []),
    `- **Locale**: \`${summary.lang}\``,
    `- **Seed**: \`${summary.seed}\``,
    `- **Generated At**: \`${summary.generatedAt}\``,
    `- **Pass Rate**: **${summary.passedTasks}/${summary.totalTasks}** (${(summary.passRate * 100).toFixed(1)}%) — Failed: ${summary.failedTasks}, Unknown: ${summary.unknownTasks}`,
    `- **Avg Steps**: ${summary.avgSteps.toFixed(1)} | **Avg Duration**: ${Math.round(summary.avgDurationMs)} ms${summary.avgTtftMs !== undefined && summary.avgTtftMs !== null ? ` | **Avg TTFT**: ${Math.round(summary.avgTtftMs)} ms` : ""}`,
    `- **Total Tokens**: ${summary.totalTokens} (prompt: ${summary.totalPromptTokens}, completion: ${summary.totalCompletionTokens}, cached: ${summary.totalCachedTokens}${summary.avgCacheHitRatio !== undefined ? `, cache hit: ${(summary.avgCacheHitRatio * 100).toFixed(1)}%` : ""})`,
    `- **Live Runtime**: dual-gear turns=${summary.totalDualGearTurns ?? 0}, slow-gear calls=${summary.totalSlowGearCalls ?? 0}, frames ingested=${summary.totalFramesIngested ?? 0}, motion samples=${summary.totalMotionSamplesRecorded ?? 0}`,
    `- **Deduped Frames**: ${summary.totalDedupedFrames} | **Parse Errors**: ${summary.totalParseErrors}`,
    `- **Offline Isolation**: ${offlineViolations.length === 0 ? "PASS (0 external requests)" : `FAIL (${offlineViolations.length} violation(s))`}`,
    "",
    "## Dimension Summary (A–E)",
    "",
    "| Dim | Name | Passed | Failed | Unknown | Pass Rate | Avg Steps | Avg Duration (ms) | Tokens |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const dim of dimensions) {
    const label =
      summary.lang === "zh" ? `${dim.labelZh} (${dim.labelEn})` : dim.labelEn;
    lines.push(
      `| ${dim.dimension} | ${label} | ${dim.passedTasks}/${dim.totalTasks} | ${dim.failedTasks} | ${dim.unknownTasks} | ${(dim.passRate * 100).toFixed(1)}% | ${dim.avgSteps.toFixed(1)} | ${Math.round(dim.avgDurationMs)} | ${dim.totalTokens} |`,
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
      task.passed === true ? "PASS" : task.passed === false ? "FAIL" : "UNKNOWN";
    const scoreLabel = task.score !== null ? String(Math.round(task.score)) : "-";
    const firstActionLabel =
      task.firstActionMs !== null ? String(Math.round(task.firstActionMs)) : "-";
    const snap = task.runtimeSnapshot;
    const slowLabel = snap ? String(snap.slowGearCalls) : "-";
    const framesLabel = snap ? String(snap.framesIngested) : "-";
    const cacheLabel = snap
      ? `${(snap.cacheHitRatio * 100).toFixed(1)}%`
      : "-";
    const ttftLabel =
      snap?.lastTtftMs !== undefined ? String(Math.round(snap.lastTtftMs)) : "-";
    const note = (task.error ?? task.arenaStatusText ?? "")
      .replace(/\|/g, "\\|")
      .replace(/\s+/g, " ")
      .slice(0, 80);
    const title = task.title.replace(/\|/g, "\\|").slice(0, 32);
    lines.push(
      `| ${task.taskId} (\`${task.taskSlug}\`) | ${task.dimension} | ${title} | ${passedLabel} | ${scoreLabel} | ${task.stepsTaken} | ${task.actionsExecuted} | ${slowLabel} | ${framesLabel} | ${task.dedupedFrames} | ${task.parseErrors} | ${task.promptTokens + task.completionTokens} | ${cacheLabel} | ${ttftLabel} | ${firstActionLabel} | ${Math.round(task.durationMs)} | ${note} |`,
    );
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
): Promise<{
  readonly ok: boolean;
  readonly executed: number;
  readonly error?: string;
}> {
  let executed = 0;
  const cmds: readonly ComputerCommandItem[] = batch.cmds;

  try {
    for (let i = 0; i < cmds.length; i += 1) {
      const item = cmds[i]!;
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
              (wp) => [Math.round(Number(wp.x)), Math.round(Number(wp.y))] as const,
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

function createLiveEvalFetchBridge(params: {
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

export async function runArenaLiveEval(
  options: LiveEvalOptions,
): Promise<LiveEvalReport> {
  const lang: ArenaLocale = options.lang ?? "zh";
  const seed = options.seed ?? OFFICIAL_ARENA_SEED;
  const maxSteps = options.maxSteps ?? DEFAULT_LIVE_EVAL_MAX_STEPS;
  const stepTimeoutMs =
    options.stepTimeoutMs ?? DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS;
  const taskTimeoutMs =
    options.taskTimeoutMs ?? DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS;
  const jpegQuality = options.jpegQuality ?? 80;
  const maxTokensPerStep = options.maxTokensPerStep ?? 512;
  const taskTokenBudget =
    options.taskTokenBudget ?? DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET;
  const dailyTokenBudget =
    options.dailyTokenBudget ?? DEFAULT_LIVE_EVAL_DAILY_TOKEN_BUDGET;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const secrets = options.vlm.apiKey ? [options.vlm.apiKey] : [];

  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error(`maxSteps must be a positive integer, received ${maxSteps}`);
  }

  const tasks = resolveSelectedTasks(options.taskCodes);
  const resolvedRoot = path.resolve(options.arenaRoot);
  const arenaRootDir = statSync(resolvedRoot).isFile()
    ? path.dirname(resolvedRoot)
    : resolvedRoot;

  const hostBaseUrl = options.vlm.endpointUrl.replace(
    /\/chat\/completions\/?$/i,
    "",
  );
  const voiceManifestMap = loadArenaVoiceManifestMap(arenaRootDir);
  const staticServer = await startArenaStaticServer(arenaRootDir);

  const taskResults: LiveEvalTaskResult[] = [];
  const allOfflineViolations: string[] = [];
  let uncachedDailyTokensUsed = 0;

  try {
    for (const task of tasks) {
      options.onTaskStart?.(task);
      const dedup = new PerceptualFrameDedup();
      const taskStartMs = now();
      let stepsTaken = 0;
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

      const page = await options.browserFactory.createPage(staticServer.baseUrl);
      const socketDir = mkdtempSync(
        path.join(
          process.platform === "win32" ? os.tmpdir() : "/tmp",
          "sk-arena-",
        ),
      );
      let host: LiveSkydiveHost | undefined;
      let companion: SkydiveControlClient | undefined;
      let motionPollTimer: ReturnType<typeof setInterval> | undefined;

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
          pageContext = {
            ...pageContext,
            promptText: guidePrompt,
          };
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
            targetOs:
              process.platform === "win32"
                ? "windows"
                : process.platform === "linux"
                  ? "linux"
                  : "macos",
            settings: {
              mode: "drive",
              provider: "openai-compatible",
              modelName: options.vlm.model,
              baseUrl: hostBaseUrl,
              supportsVision: true,
              spokenRepliesEnabled: false,
              systemPrompt: ARENA_CUSTOM_INSTRUCTIONS,
            },
            modelConfigResolver: () => ({
              provider: "openai-compatible",
              model: options.vlm.model,
              baseUrl: hostBaseUrl,
              ...(options.vlm.apiKey ? { apiKey: options.vlm.apiKey } : {}),
              supportsVision: true,
              fetchFn: evalFetch,
            }),
            params: {
              maxStepsPerTask: maxSteps,
              fastMaxTokens: maxTokensPerStep,
              postActionSettleMs: 120,
              postActionFreshTimeoutMs: 400,
            },
          });

          await host.start();

          companion = new SkydiveControlClient({
            socketPath: host.socketPath,
            authToken: host.authToken,
            capabilities: [
              "vision",
              "ax",
              "ink",
              "settings",
              "permissions",
              ...DEFAULT_HOST_CAPABILITIES,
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

          const pushCompanionViewportFrame = async (opts?: {
            readonly requestId?: string;
            readonly observeDedup?: boolean;
            readonly skipIfUnchanged?: boolean;
          }): Promise<FrameDedupDecision | null> => {
            if (!companion?.isConnected) return null;
            const jpegBytes = await page.screenshotJpeg(jpegQuality);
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
              frontmost_app: "Chromium",
              frontmost_bundle_id: "org.chromium.Chromium",
              ...(opts?.requestId ? { request_id: opts.requestId } : {}),
            };
            if (companion.isConnected) {
              const frameTimestamp = now();
              recentCompanionFrames.push({
                seq: companionSeq,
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
                companionSeq,
                jpegBytes,
              );
            }
            return decision;
          };

          const recentSpokenCues: string[] = [];
          const drainAndForwardSpokenCues = async (): Promise<void> => {
            if (!page.drainSpokenCues || !host) return;
            const cues = await page.drainSpokenCues();
            const drainAtMs = now();
            for (const rawCue of cues) {
              const trimmedRaw = rawCue.trim();
              if (!trimmedRaw) continue;
              let resolvedCue = trimmedRaw;
              let onsetAnchorTag = "";
              const pcmMatch =
                /^__pcm_sha256__:([0-9a-f]{64})(?:@(\d+)ms)?$/i.exec(
                  trimmedRaw,
                );
              if (pcmMatch?.[1]) {
                const mapped = voiceManifestMap.get(pcmMatch[1].toLowerCase());
                if (!mapped) continue;
                resolvedCue = mapped;
                const ageMs = pcmMatch[2] ? Number(pcmMatch[2]) : 0;
                const onsetMs =
                  drainAtMs - (Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0);
                const anchorSeq = resolveAnchorFrameSeq(onsetMs);
                if (anchorSeq !== undefined) {
                  onsetAnchorTag = ` (voice_onset_frame=seq#${String(anchorSeq)})`;
                }
              }
              if (resolvedCue.length > 0) {
                const formatted = `[Arena spoken audio cue${onsetAnchorTag}]: ${resolvedCue}`;
                recentSpokenCues.push(formatted);
                if (recentSpokenCues.length > 12) {
                  recentSpokenCues.splice(0, recentSpokenCues.length - 12);
                }
                if (host.isRunning) {
                  host.pushLiveSpeech(formatted, { preempt: false });
                }
              }
            }
          };

          let messageQueue: Promise<void> = Promise.resolve();
          companion.on("message", (msg: HostToCompanionMessage) => {
            if (msg.type === "session.created") {
              exclusionEpoch = msg.data.exclusion_epoch ?? 0;
              resolveSessionCreated?.();
              return;
            }
            if (msg.type === "ui.excluded_windows") {
              exclusionEpoch = msg.data.exclusion_epoch;
              return;
            }

            messageQueue = messageQueue
              .then(async () => {
                if (!companion?.isConnected) return;

                if (msg.type === "computer.inspect.request") {
                  await pushCompanionViewportFrame({
                    requestId: msg.data.request_id,
                    observeDedup: false,
                  });
                  return;
                }

                if (msg.type === "computer.commands") {
                  busyExecutingBatch = true;
                  try {
                    const batchRes = await executeCompanionBatchOnPage(
                      page,
                      msg.data,
                      staticServer.baseUrl,
                      heldState,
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

                    await page.waitForTimeout(80);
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
          await pushCompanionViewportFrame({ observeDedup: true });
          await Promise.race([
            initialFrameIngested,
            new Promise<void>((resolve) => setTimeout(resolve, 500)),
          ]);
          await drainAndForwardSpokenCues();

          // Background motion, spoken-cue & completion watcher for animated Arena
          // tasks (`cups`, `penguin`, `stop`, etc.) during `wait` / Slow gear.
          motionPollTimer = setInterval(() => {
            if (busyExecutingBatch || arenaFinishedEarly || !companion?.isConnected) {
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

          const taskDeadlineMs = taskStartMs + taskTimeoutMs;
          const taskTimeoutTimer = setTimeout(() => {
            timedOut = true;
            if (host) {
              void host.stopSession("user_stop");
            }
          }, taskTimeoutMs);
          taskTimeoutTimer.unref?.();

          let baseRoundPrompt = buildArenaLiveTaskPrompt({
            task,
            lang,
            seed,
            pageContext,
          });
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
              const roundPrompt =
                recentSpokenCues.length > 0
                  ? `${baseRoundPrompt}\nSpoken audio cues heard so far:\n${recentSpokenCues.join("\n")}`
                  : baseRoundPrompt;
              const roundResult = await host.runTurn(roundPrompt, {
                mode: "drive",
              });
              await messageQueue;

              stepsTaken += roundResult.telemetry?.turnsUsed ?? 1;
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
              await pushCompanionViewportFrame({ observeDedup: true });

              const settleCheck = await page.inspectCompletion();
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

              baseRoundPrompt =
                "The interactive Arena stage is still running and has not reached final settlement yet. Observe the current screen (and any spoken cues) and continue acting until the stage finishes.";
            }
          } finally {
            clearTimeout(taskTimeoutTimer);
            if (motionPollTimer) {
              clearInterval(motionPollTimer);
              motionPollTimer = undefined;
            }
          }

          await messageQueue;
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

          const finalCompletion = await page.inspectCompletion();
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
        const raw = err instanceof Error ? err.message : String(err);
        errorMsg = scrubSecrets(raw, secrets);
      } finally {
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
          ...(runtimeSnapshot ? { runtimeSnapshot } : {}),
        },
        secrets,
      );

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
      const unknownTasks = dimTasks.filter((t) => t.passed === "unknown").length;
      return {
        dimension: dim,
        labelEn: meta.labelEn,
        labelZh: meta.labelZh,
        totalTasks: dimTasks.length,
        passedTasks,
        failedTasks,
        unknownTasks,
        passRate: dimTasks.length > 0 ? passedTasks / dimTasks.length : 0,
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

  const summary: LiveEvalSummary = {
    totalTasks: taskResults.length,
    passedTasks,
    failedTasks,
    unknownTasks,
    passRate: taskResults.length > 0 ? passedTasks / taskResults.length : 0,
    avgSteps: computeAvg(taskResults.map((t) => t.stepsTaken)),
    avgDurationMs: computeAvg(taskResults.map((t) => t.durationMs)),
    totalPromptTokens,
    totalCompletionTokens,
    totalCachedTokens,
    totalTokens: totalPromptTokens + totalCompletionTokens,
    totalDedupedFrames: taskResults.reduce((acc, t) => acc + t.dedupedFrames, 0),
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
    ...(snapshots[0]?.activeProviderProfile
      ? { activeProviderProfile: snapshots[0].activeProviderProfile }
      : {}),
    model: scrubSecrets(options.vlm.model, secrets),
    lang,
    seed,
    generatedAt: new Date(now()).toISOString(),
  };

  const baseReport: Omit<LiveEvalReport, "markdown"> = scrubObjectSecrets(
    {
      schemaVersion: "1.0.0" as const,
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
  addInitScript?(script: (() => void) | string): Promise<void>;
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface PlaywrightLocatorLike {
  first(): PlaywrightLocatorLike;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  selectOption(value: string): Promise<void>;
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
    readonly windowPosition?: { readonly x: number; readonly y: number };
    readonly windowSize?: { readonly width: number; readonly height: number };
  },
): Promise<LiveEvalBrowserFactory> {
  const chromeCandidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));
  const existingChrome = chromeCandidates.find((p) => existsSync(p));

  const launchArgs = ["--enable-unsafe-swiftshader"];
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
    async createPage(allowedOrigin: string): Promise<LiveEvalPage> {
      const context = await browser.newContext({
        viewport: {
          width: LIVE_EVAL_VIEWPORT.width,
          height: LIVE_EVAL_VIEWPORT.height,
        },
      });
      if (typeof context.addInitScript === "function") {
        await context.addInitScript(() => {
          interface SpokenCueRecord {
            readonly seq: number;
            readonly text: string;
            readonly onsetPerfMs?: number;
          }
          interface AudioBufferLike {
            readonly sampleRate: number;
            readonly numberOfChannels: number;
            readonly length: number;
            getChannelData(channel: number): Float32Array;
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
            speechSynthesis?: {
              speak?: (utterance: { readonly text?: unknown }) => void;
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
          if (synth && typeof synth.speak === "function") {
            const origSpeak = synth.speak.bind(synth);
            synth.speak = (utterance: { readonly text?: unknown }) => {
              const txt = String(utterance?.text ?? "").trim();
              if (txt.length > 0) {
                pushCue(txt);
              }
              return origSpeak(utterance);
            };
          }

          // Also capture Web Audio 24 kHz mono PCM16 voice clips at actual playback onset.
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
                buf.numberOfChannels === 1 &&
                buf.sampleRate === 24_000 &&
                buf.length >= 1_200 &&
                g.crypto?.subtle
              ) {
                try {
                  const ch = buf.getChannelData(0);
                  const pcmBytes = new Uint8Array(ch.length * 2);
                  const view = new DataView(pcmBytes.buffer);
                  for (let i = 0; i < ch.length; i += 1) {
                    const sample = ch[i] ?? 0;
                    const s16 = Math.max(
                      -32_768,
                      Math.min(32_767, Math.round(sample * 32_768)),
                    );
                    view.setInt16(i * 2, s16, true);
                  }
                  const nowAudioSec = this.context?.currentTime ?? 0;
                  const delayMs =
                    typeof when === "number" && when > nowAudioSec
                      ? Math.round((when - nowAudioSec) * 1000)
                      : 0;
                  let cancelled = false;
                  let timerId: ReturnType<typeof setTimeout> | undefined;
                  this.__skydiveCueCancel = () => {
                    cancelled = true;
                    if (timerId !== undefined) {
                      clearTimeout(timerId);
                      timerId = undefined;
                    }
                  };
                  const subtle = g.crypto.subtle;
                  const emitAtOnset = (): void => {
                    if (cancelled) return;
                    const onsetPerfMs = Math.round(performance.now());
                    void subtle
                      .digest("SHA-256", pcmBytes)
                      .then((hashBuf) => {
                        if (cancelled) return;
                        const bytes = new Uint8Array(hashBuf);
                        let hex = "";
                        for (let i = 0; i < bytes.length; i += 1) {
                          hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
                        }
                        pushCue(`__pcm_sha256__:${hex}`, onsetPerfMs);
                      })
                      .catch(() => {});
                  };
                  if (delayMs <= 0) {
                    emitAtOnset();
                  } else {
                    timerId = setTimeout(emitAtOnset, delayMs);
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
        });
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
        async dismissAgentGuide(): Promise<string> {
          let extracted = "";
          const guide = await resolveLocator("#agentGuide");
          if ((await guide.count()) > 0 && (await guide.isVisible())) {
            const promptLoc = await resolveLocator(
              "#agentGuide #prompt, #prompt",
            );
            if ((await promptLoc.count()) > 0) {
              extracted = (
                (await promptLoc
                  .textContent({ timeout: 1_000 })
                  .catch(() => null)) ?? ""
              ).trim();
            }
            if (!extracted) {
              await guide.click().catch(() => {});
              await page.waitForTimeout(120);
              const promptAfter = await resolveLocator(
                "#agentGuide #prompt, #prompt",
              );
              if ((await promptAfter.count()) > 0) {
                extracted = (
                  (await promptAfter
                    .textContent({ timeout: 1_000 })
                    .catch(() => null)) ?? ""
                ).trim();
              }
            }
            const closeBtn = await resolveLocator(
              "#agentGuide #close, #agentGuide #guideClose, #close, #guideClose, #agentGuide button[data-close], #agentGuide .close",
            );
            if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible())) {
              await closeBtn.click().catch(() => {});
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
              const promptText = pick([
                "#goal",
                "#prompt",
                "#instruction",
                ".instruction",
                ".prompt",
                "h1",
                "header",
              ]);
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
              const arenaResult = w.__arenaResult ?? null;
              const doneEl = d.querySelector(".done, [data-done='true']");
              const doneSelectorVisible = isElemVisible(doneEl);
              const resultText = visibleTextOf([
                "#result",
                "[data-result]",
                ".result",
                ".done",
              ]);
              const scoreText = visibleTextOf([
                "#scoreValue",
                "#score",
                "[data-score]",
                ".result .score",
              ]);
              const statusText = visibleTextOf([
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
        async drainSpokenCues(): Promise<readonly string[]> {
          return page.evaluate(() => {
            interface CueWindowLike {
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
                    raw.startsWith("__pcm_sha256__:") &&
                    typeof item.onsetPerfMs === "number"
                  ) {
                    const ageMs = Math.max(0, nowPerfMs - item.onsetPerfMs);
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
