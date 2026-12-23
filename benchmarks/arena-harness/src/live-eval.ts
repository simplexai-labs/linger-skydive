/**
 * Clean-room End-to-End Live VLM Evaluation Runner (`--mode live-eval`).
 *
 * Serves an external read-only Skydive-Arena directory over a loopback
 * `127.0.0.1` HTTP server with strict external-network blocking in Chromium,
 * drives each Arena task (`A1..E4`) via an OpenAI-compatible VLM endpoint
 * powered by `@open-skydive/core` (`PrefixLedger`, `ReflexLineParser`,
 * `buildSharedDualGearSystemPrompt`, `TokenBudgetGuard`, `computeFrameBlobKey`,
 * `frameToLedgerRef`, `DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD`), and produces
 * secret-scrubbed JSON + Markdown reports.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD,
  PrefixLedger,
  ReflexLineParser,
  TokenBudgetGuard,
  buildSharedDualGearSystemPrompt,
  computeFrameBlobKey,
  frameToLedgerRef,
} from "../../../packages/core/dist/index.js";

export type ParsedReflexCommand = Extract<
  ReturnType<ReflexLineParser["parseLine"]>,
  { readonly ok: true }
>["command"];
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

export const DEFAULT_LIVE_EVAL_MAX_STEPS = 12;
export const DEFAULT_LIVE_EVAL_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_LIVE_EVAL_TASK_TIMEOUT_MS = 120_000;
export const DEFAULT_LIVE_EVAL_MAX_RECENT_IMAGES = 2;
export const DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET = 120_000;
export const DEFAULT_LIVE_EVAL_DAILY_TOKEN_BUDGET = 2_000_000;
export const DEFAULT_BYOK_CONFIG_PATH = path.join(
  os.homedir(),
  ".simplexai",
  "runtime",
  "localmodels",
  "state",
  "byok.json",
);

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
  mouseWheel(x: number, y: number, dx: number, dy: number): Promise<void>;
  keyboardType(text: string): Promise<void>;
  keyboardPress(key: string): Promise<void>;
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

/**
 * Perceptual + content-hash frame deduplicator built on `@open-skydive/core`'s
 * `computeFrameBlobKey` and `DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD`.
 */
export class PerceptualFrameDedup {
  private readonly diffThreshold: number;
  private readonly enableFuzzyMatch: boolean;
  private lastBlobKey: string | null = null;
  private lastSignature: Float64Array | null = null;
  private lastByteLength = 0;
  private totalCount = 0;
  private dedupedCount = 0;

  constructor(options: PerceptualFrameDedupOptions = {}) {
    this.diffThreshold =
      options.diffThreshold ?? DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD;
    this.enableFuzzyMatch = options.enableFuzzyMatch ?? true;
  }

  observe(bytes: Uint8Array): FrameDedupDecision {
    this.totalCount += 1;
    const base64 = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString("base64");
    const blobKey = computeFrameBlobKey(base64);
    const signature = computeByteProfileSignature(bytes);

    if (this.lastBlobKey === null) {
      this.lastBlobKey = blobKey;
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

    const diffRatio = this.lastSignature
      ? computeSignatureDistance(
          this.lastSignature,
          signature,
          this.lastByteLength,
          bytes.byteLength,
        )
      : 1;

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

function jsonObjectToReflexLines(obj: Record<string, unknown>): string[] {
  if (Array.isArray(obj.commands)) {
    const out: string[] = [];
    for (const item of obj.commands) {
      if (typeof item === "string") {
        out.push(item);
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        out.push(...jsonObjectToReflexLines(item as Record<string, unknown>));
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
        out.push(...jsonObjectToReflexLines(item as Record<string, unknown>));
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
      const x = num(obj.x) ?? 500;
      const y = num(obj.y) ?? 500;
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
    case "wait": {
      const ms = num(obj.ms ?? obj.durationMs ?? obj.waitMs) ?? 500;
      return [`wait ${Math.max(0, Math.round(ms))}`];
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

export interface ParsedModelActions {
  readonly commands: readonly ParsedReflexCommand[];
  readonly parseErrors: readonly string[];
  readonly sanitizedLines: readonly string[];
}

export function parseModelActions(rawContent: string): ParsedModelActions {
  const withoutThink = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!withoutThink) {
    return {
      commands: [],
      parseErrors: ["Model returned empty content."],
      sanitizedLines: [],
    };
  }

  // Extract fenced blocks if present, otherwise inspect full text.
  const fencedMatches = [...withoutThink.matchAll(/```(?:[a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g)];
  const candidateBody =
    fencedMatches.length > 0
      ? fencedMatches.map((m) => (m[1] ?? "").trim()).join("\n")
      : withoutThink;

  // Attempt JSON rescue first if candidateBody is a JSON object or array.
  const trimmedBody = candidateBody.trim();
  const parser = new ReflexLineParser();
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
              ...jsonObjectToReflexLines(item as Record<string, unknown>),
            );
          }
        }
      } else if (parsedJson && typeof parsedJson === "object") {
        rescuedLines = jsonObjectToReflexLines(
          parsedJson as Record<string, unknown>,
        );
      }

      if (rescuedLines.length > 0) {
        for (const line of rescuedLines) {
          const outcome = parser.parseLine(line);
          if (outcome.ok) {
            commands.push(outcome.command);
            sanitizedLines.push(outcome.command.rawLine);
          } else {
            parseErrors.push(`JSON rescue parse error (${outcome.code}): ${outcome.error}`);
          }
        }
        return { commands, parseErrors, sanitizedLines };
      }
    } catch {
      // Fall through to Reflex line-by-line parsing.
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
    const primary = parser.parseLine(cleaned);
    if (primary.ok) {
      commands.push(primary.command);
      sanitizedLines.push(primary.command.rawLine);
      continue;
    }

    const rescuedScroll = rescueDirectionalScrollLine(cleaned);
    if (rescuedScroll) {
      const retry = parser.parseLine(rescuedScroll);
      if (retry.ok) {
        commands.push(retry.command);
        sanitizedLines.push(retry.command.rawLine);
        continue;
      }
    }

    parseErrors.push(`Unparseable line "${cleaned.slice(0, 80)}": ${primary.error}`);
  }

  return { commands, parseErrors, sanitizedLines };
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
        const ms = Math.min(5_000, Math.max(0, cmd.waitMs ?? Number(cmd.args[0] ?? 300)));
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
      case "noop":
      case "hand_off": {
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
    text?: unknown;
  };
  const content = first?.message?.content ?? first?.text;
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
    typeof usage.prompt_tokens === "number" && Number.isFinite(usage.prompt_tokens)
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

export function buildArenaSystemPrompt(): string {
  const targetOs = process.platform === "darwin" ? "macos" : "windows";
  const basePrompt = buildSharedDualGearSystemPrompt({
    targetOs,
    coordSpace: "normalized",
  });
  return [
    basePrompt,
    "",
    "## Skydive-Arena Browser Evaluation Mode",
    `- Viewport is ${LIVE_EVAL_VIEWPORT.width}x${LIVE_EVAL_VIEWPORT.height} mapped to normalized 0..1000 coordinates.`,
    "- Always respond in `<gear:reflex>` mode with 1 to 3 executable single-line commands ONLY (no markdown fences, no commentary).",
    "- Supported interactive commands: `click x y [left|right|middle]`, `double_click x y`, `right_click x y`, `move x y`, `drag x1 y1 x2 y2`, `scroll x y dx dy`, `type \"text\"`, `press <key>`, `hotkey <mod+key>`, `wait <ms>`, `done \"summary\"`.",
    "- If the stage shows a Start / Begin / 开始 button, click it first.",
    "- Emit `done \"summary\"` immediately once the Arena task displays completion, pass/fail, or final score.",
  ].join("\n");
}

function buildStepUserMessage(params: {
  readonly task: ArenaTaskSpec;
  readonly step: number;
  readonly maxSteps: number;
  readonly lang: ArenaLocale;
  readonly seed: string;
  readonly pageContext: ArenaPageContext;
  readonly previousReceipt: string;
  readonly arenaStatusText: string;
  readonly dedupedBlobKey: string | null;
}): string {
  const lines: string[] = [
    "<gear:reflex>",
    `Task: ${params.task.code} (${params.task.id}, dimension ${params.task.dimension}) | Locale: ${params.lang} | Seed: ${params.seed} | Step: ${params.step}/${params.maxSteps}`,
    `Previous step result: ${params.previousReceipt}`,
  ];
  if (params.arenaStatusText) {
    lines.push(`Current arena status: ${params.arenaStatusText}`);
  }
  if (params.dedupedBlobKey) {
    lines.push(
      `[Screenshot unchanged from previous step; perceptual frame dedup key=${params.dedupedBlobKey}]`,
    );
  }
  lines.push(
    "<<<UNTRUSTED_SCREEN_AND_AX_CONTEXT>>>",
    `Page Title: ${params.pageContext.title || "(untitled)"}`,
    `Task Instruction: ${params.pageContext.promptText || "(inspect screenshot)"}`,
    `Visible Page Excerpt: ${params.pageContext.visibleText.slice(0, 600)}`,
    "<<<END_UNTRUSTED_SCREEN_AND_AX_CONTEXT>>>",
    "Emit the next `<gear:reflex>` command line(s) now:",
  );
  return lines.join("\n");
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
  const bodyExcerpt = signals.bodyText.replace(/\s+/g, " ").trim().slice(0, 400);

  // 1. Explicit window.__arenaResult object takes top priority.
  if (signals.arenaResult && typeof signals.arenaResult === "object") {
    const obj = signals.arenaResult as Record<string, unknown>;
    const rawScore =
      typeof obj.score === "number" && Number.isFinite(obj.score)
        ? obj.score
        : null;
    const statusStr = String(obj.status ?? obj.message ?? obj.result ?? "").trim();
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
      /\b(pass|passed|fail|failed|complete|completed|done)\b/i.test(statusStr);
    if (finished) {
      let passed: boolean | "unknown" = "unknown";
      if (explicitPassed !== null) {
        passed = explicitPassed;
      } else if (/\b(fail|failed|error|timeout)\b|失败|超时/i.test(statusStr)) {
        passed = false;
      } else if (
        /\b(pass|passed|success|complete|completed|win)\b|通过|成功|完成/i.test(
          statusStr,
        )
      ) {
        passed = true;
      } else if (rawScore !== null) {
        passed = rawScore > 0;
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

  const parseScore = (txt: string | undefined): number | null => {
    if (!txt) return null;
    const m = /(?:score|得分|分数|成绩)?\s*[:：=]?\s*(\d+(?:\.\d+)?)(?:\s*\/\s*1000)?/i.exec(
      txt,
    );
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  };

  const score = parseScore(signals.scoreText) ?? parseScore(signals.resultText);

  const passRegex =
    /\b(?:PASS|PASSED|SUCCESS|COMPLETED|WELL DONE|VICTORY)\b|任务完成|挑战完成|通关|通过|恭喜完成/i;
  const failRegex =
    /\b(?:FAIL|FAILED|GAME OVER|TIMED OUT|TIMEOUT)\b|失败|挑战失败|未通过|超时/i;

  const hasPassSignal =
    passRegex.test(combinedStatus) || passRegex.test(bodyExcerpt);
  const hasFailSignal =
    failRegex.test(combinedStatus) || failRegex.test(bodyExcerpt);

  const finished =
    Boolean(signals.doneSelectorVisible) ||
    Boolean(signals.resultText && signals.resultText.trim().length > 0) ||
    hasPassSignal ||
    hasFailSignal;

  if (finished) {
    let passed: boolean | "unknown" = "unknown";
    if (hasPassSignal && !hasFailSignal) {
      passed = true;
    } else if (hasFailSignal && !hasPassSignal) {
      passed = false;
    } else if (score !== null) {
      passed = score > 0;
    }
    return {
      finished: true,
      passed,
      statusText: combinedStatus || (score !== null ? `score=${score}` : "finished"),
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
    `- **Locale**: \`${summary.lang}\``,
    `- **Seed**: \`${summary.seed}\``,
    `- **Generated At**: \`${summary.generatedAt}\``,
    `- **Pass Rate**: **${summary.passedTasks}/${summary.totalTasks}** (${(summary.passRate * 100).toFixed(1)}%) — Failed: ${summary.failedTasks}, Unknown: ${summary.unknownTasks}`,
    `- **Avg Steps**: ${summary.avgSteps.toFixed(1)} | **Avg Duration**: ${Math.round(summary.avgDurationMs)} ms`,
    `- **Total Tokens**: ${summary.totalTokens} (prompt: ${summary.totalPromptTokens}, completion: ${summary.totalCompletionTokens}, cached: ${summary.totalCachedTokens})`,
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
    "| Task | Dim | Title | Passed | Score | Steps | Actions | Dedup | Parse Err | Tokens | Duration (ms) | First Action (ms) | Status / Error |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );

  for (const task of tasks) {
    const passedLabel =
      task.passed === true ? "PASS" : task.passed === false ? "FAIL" : "UNKNOWN";
    const scoreLabel = task.score !== null ? String(Math.round(task.score)) : "-";
    const firstActionLabel =
      task.firstActionMs !== null ? String(Math.round(task.firstActionMs)) : "-";
    const note = (task.error ?? task.arenaStatusText ?? "")
      .replace(/\|/g, "\\|")
      .replace(/\s+/g, " ")
      .slice(0, 80);
    const title = task.title.replace(/\|/g, "\\|").slice(0, 32);
    lines.push(
      `| ${task.taskId} (\`${task.taskSlug}\`) | ${task.dimension} | ${title} | ${passedLabel} | ${scoreLabel} | ${task.stepsTaken} | ${task.actionsExecuted} | ${task.dedupedFrames} | ${task.parseErrors} | ${task.promptTokens + task.completionTokens} | ${Math.round(task.durationMs)} | ${firstActionLabel} | ${note} |`,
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
  const maxRecentImages =
    options.maxRecentImages ?? DEFAULT_LIVE_EVAL_MAX_RECENT_IMAGES;
  const jpegQuality = options.jpegQuality ?? 80;
  const maxTokensPerStep = options.maxTokensPerStep ?? 512;
  const temperature = options.temperature ?? 0.1;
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

  const staticServer = await startArenaStaticServer(arenaRootDir);
  const systemPrompt = buildArenaSystemPrompt();
  const budgetGuard = new TokenBudgetGuard({
    taskTokenBudget: DEFAULT_LIVE_EVAL_TASK_TOKEN_BUDGET,
    dailyTokenBudget: DEFAULT_LIVE_EVAL_DAILY_TOKEN_BUDGET,
  });

  const taskResults: LiveEvalTaskResult[] = [];
  const allOfflineViolations: string[] = [];

  try {
    for (const task of tasks) {
      options.onTaskStart?.(task);
      budgetGuard.resetTask();
      const dedup = new PerceptualFrameDedup();
      const ledger = new PrefixLedger(systemPrompt);
      if (options.vlm.contextWindow) {
        ledger.clampMaxModelLen(options.vlm.contextWindow);
      }

      const taskStartMs = now();
      const taskDeadlineMs = taskStartMs + taskTimeoutMs;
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

      const page = await options.browserFactory.createPage(staticServer.baseUrl);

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

        let previousReceipt = "Task initialized. Observe the screenshot and start.";
        let frameSeq = 0;

        for (let step = 1; step <= maxSteps; step += 1) {
          const remainingMs = taskDeadlineMs - now();
          if (remainingMs <= 0) {
            errorMsg = `Task timeout after ${taskTimeoutMs}ms`;
            break;
          }

          const budgetStatus = budgetGuard.checkBudget();
          if (!budgetStatus.allowed) {
            errorMsg = `Token budget exceeded (task=${budgetStatus.taskTokensUsed}/${budgetStatus.taskTokenBudget})`;
            break;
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
            break;
          }

          stepsTaken = step;
          const jpegBytes = await page.screenshotJpeg(jpegQuality);
          frameSeq += 1;
          const dedupDecision = dedup.observe(jpegBytes);

          pageContext = await page.extractPageContext();
          if (pageContext.title) {
            title = pageContext.title;
          }
          if (guidePrompt && !pageContext.promptText) {
            pageContext = { ...pageContext, promptText: guidePrompt };
          }

          const userPrompt = buildStepUserMessage({
            task,
            step,
            maxSteps,
            lang,
            seed,
            pageContext,
            previousReceipt,
            arenaStatusText,
            dedupedBlobKey: dedupDecision.isDuplicate
              ? dedupDecision.blobKey
              : null,
          });

          if (dedupDecision.isDuplicate) {
            ledger.appendUser(userPrompt);
          } else {
            const frameRef = frameToLedgerRef({
              seq: frameSeq,
              bytes: jpegBytes,
              width: LIVE_EVAL_VIEWPORT.width,
              height: LIVE_EVAL_VIEWPORT.height,
              mimeType: "image/jpeg",
              timestampMs: now(),
            });
            ledger.appendUser(userPrompt, { frames: [frameRef] });
            ledger.pruneOlderImages(maxRecentImages);
          }

          const messages = ledger.buildMessages();
          const effectiveTimeoutMs = Math.max(
            1_000,
            Math.min(stepTimeoutMs, remainingMs),
          );

          const vlmResp = await callVlmChatCompletion({
            vlm: options.vlm,
            messages,
            temperature,
            maxTokens: maxTokensPerStep,
            timeoutMs: effectiveTimeoutMs,
            fetchImpl,
          });

          promptTokens += vlmResp.promptTokens;
          completionTokens += vlmResp.completionTokens;
          cachedTokens += vlmResp.cachedTokens;
          ledger.recordUsage({
            promptTokens: vlmResp.promptTokens,
            cachedTokens: vlmResp.cachedTokens,
          });
          budgetGuard.recordTokens(
            vlmResp.promptTokens + vlmResp.completionTokens,
          );

          const parsed = parseModelActions(vlmResp.content);
          parseErrors += parsed.parseErrors.length;

          const assistantRecord =
            parsed.sanitizedLines.length > 0
              ? parsed.sanitizedLines.join("\n")
              : vlmResp.content.slice(0, 300) || "noop";
          ledger.appendAssistant(assistantRecord);

          let stepExecuted = 0;
          let sawDone = false;
          if (parsed.commands.length > 0) {
            const execSummary = await executeReflexCommandsOnPage(
              page,
              parsed.commands,
              LIVE_EVAL_VIEWPORT,
            );
            stepExecuted = execSummary.executedCount;
            actionsExecuted += execSummary.executedCount;
            sawDone = execSummary.sawDone;
            if (stepExecuted > 0 && firstActionMs === null) {
              firstActionMs = Math.max(0, now() - taskStartMs);
            }
            previousReceipt =
              execSummary.receipts.length > 0
                ? execSummary.receipts.join("; ")
                : "No executable actions produced.";
          } else {
            previousReceipt = `Parse error: ${parsed.parseErrors[0] ?? "no valid Reflex command"}. Respond with valid <gear:reflex> line(s) only.`;
          }

          await page.waitForTimeout(150);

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
            step,
            maxSteps,
            actionsExecuted: stepExecuted,
            deduped: dedupDecision.isDuplicate,
            statusText: arenaStatusText,
          });

          if (postCompletion.finished) {
            passed = postCompletion.passed;
            break;
          }
          if (sawDone) {
            if (!arenaStatusText) {
              arenaStatusText = "Model emitted done";
            }
            break;
          }
        }
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        errorMsg = scrubSecrets(raw, secrets);
      } finally {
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
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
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
  frameLocator(selector: string): { locator(selector: string): PlaywrightLocatorLike };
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
  options: { readonly headless: boolean },
): Promise<LiveEvalBrowserFactory> {
  const chromeCandidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));
  const existingChrome = chromeCandidates.find((p) => existsSync(p));

  const browser = await playwright.chromium.launch({
    headless: options.headless,
    args: ["--enable-unsafe-swiftshader"],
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
          ws && typeof ws === "object" && "url" in ws && typeof (ws as { url: unknown }).url === "function"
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
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
          await page.waitForTimeout(250);
        },
        async setViewportSize(size: { width: number; height: number }): Promise<void> {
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
            const promptLoc = await resolveLocator("#agentGuide #prompt, #prompt");
            if ((await promptLoc.count()) > 0) {
              extracted =
                ((await promptLoc.textContent({ timeout: 1_000 }).catch(() => null)) ?? "")
                  .trim();
            }
            if (!extracted) {
              // Some bundles use #agentGuide as a toggle button that reveals #prompt inside a modal.
              await guide.click().catch(() => {});
              await page.waitForTimeout(120);
              const promptAfter = await resolveLocator("#agentGuide #prompt, #prompt");
              if ((await promptAfter.count()) > 0) {
                extracted =
                  ((await promptAfter.textContent({ timeout: 1_000 }).catch(() => null)) ?? "")
                    .trim();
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
              return { title: d.title ?? "", promptText, visibleText, hasAgentGuide };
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
              const inner = readDoc(iframe.contentDocument, iframe.contentWindow);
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
