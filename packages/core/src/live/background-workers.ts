/**
 * Production headless background worker implementations for `DualTrackScheduler`.
 *
 * Provides two isolated, non-physical worker surfaces that strictly NEVER
 * acquire `DesktopActuatorLeaseManager` locks:
 *   1. `PlaywrightBackgroundWorkerPool`: lazy-loaded optional Playwright Chromium
 *      pool managing bounded isolated `BrowserContext`/`Page` instances, virtual
 *      JPEG frame capture (`LiveFrameSource`), DOM summarization, and safe URL
 *      navigation for `workerKind: "playwright"`.
 *   2. `createPtcBackgroundWorkerExecutor`: pure compute `LiveExecutor` backed
 *      by the hardened `runPtcCode()` `node:worker_threads` + `node:vm` sandbox
 *      for `workerKind: "ptc"` (rejecting every `kind === "gui"` command with
 *      `BACKGROUND_PHYSICAL_LOCK_FORBIDDEN`).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SkydiveMode } from "../protocol/types.js";
import type { SafetyGate } from "../safety/safety-gate.js";
import {
  DEFAULT_PTC_MAX_OLD_GEN_MB,
  DEFAULT_PTC_MAX_OUTPUT_BYTES,
  DEFAULT_PTC_TIMEOUT_MS,
  runPtcCode,
  type PtcCodeRunner,
  type PtcExecutionResult,
  type PtcRuntimeOptions,
} from "./ptc-runtime.js";
import type {
  LiveActionResult,
  LiveClock,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveLogger,
} from "./types.js";

export interface PlaywrightMouseLike {
  move(
    x: number,
    y: number,
    options?: { readonly steps?: number },
  ): Promise<void>;
  click(
    x: number,
    y: number,
    options?: { readonly button?: "left" | "right" | "middle" },
  ): Promise<void>;
  dblclick(x: number, y: number): Promise<void>;
  down(options?: {
    readonly button?: "left" | "right" | "middle";
  }): Promise<void>;
  up(options?: {
    readonly button?: "left" | "right" | "middle";
  }): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

export interface PlaywrightKeyboardLike {
  type(text: string): Promise<void>;
  press(key: string): Promise<void>;
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
}

export interface PlaywrightPageLike {
  readonly mouse: PlaywrightMouseLike;
  readonly keyboard: PlaywrightKeyboardLike;
  goto(
    url: string,
    options?: {
      readonly waitUntil?: "load" | "domcontentloaded" | "networkidle";
      readonly timeout?: number;
    },
  ): Promise<unknown>;
  setContent(
    html: string,
    options?: {
      readonly waitUntil?: "load" | "domcontentloaded" | "networkidle";
    },
  ): Promise<void>;
  screenshot(options: {
    readonly type: "jpeg" | "png";
    readonly quality?: number;
  }): Promise<Uint8Array | Buffer>;
  evaluate<T = unknown>(fn: (() => T) | string): Promise<T>;
  url(): string;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PlaywrightRouteRequestLike {
  url(): string;
  resourceType?(): string;
  isNavigationRequest?(): boolean;
}

export interface PlaywrightRouteLike {
  request(): PlaywrightRouteRequestLike;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

export interface PlaywrightBrowserContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  route?(
    url: string,
    handler: (route: PlaywrightRouteLike) => Promise<void> | void,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: {
    readonly viewport?: { readonly width: number; readonly height: number };
  }): Promise<PlaywrightBrowserContextLike>;
  close(): Promise<void>;
  isConnected?(): boolean;
}

export interface PlaywrightModuleLike {
  readonly chromium: {
    launch(options?: {
      readonly headless?: boolean;
      readonly executablePath?: string;
      readonly args?: readonly string[];
    }): Promise<PlaywrightBrowserLike>;
  };
}

export interface PlaywrightBackgroundWorkerPoolOptions {
  readonly playwright?: PlaywrightModuleLike;
  readonly playwrightModulePath?: string;
  readonly executablePath?: string;
  readonly headless?: boolean;
  readonly maxContexts?: number;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly jpegQuality?: number;
  readonly navigationTimeoutMs?: number;
  readonly launchArgs?: readonly string[];
  readonly coordinateSpace?: "norm1000" | "pixels";
  /**
   * Optional origin allowlist (e.g. `["http://127.0.0.1:8080"]`). When omitted,
   * public `http:`/`https:` URLs are allowed while dangerous schemes and
   * private/loopback/link-local hosts (`127.0.0.1`, `localhost`,
   * `169.254.169.254`, RFC1918) are blocked by default to prevent SSRF.
   */
  readonly allowedOrigins?: readonly string[];
  /** Override default private/loopback host blocking when `allowedOrigins` is omitted. */
  readonly blockPrivateNetwork?: boolean;
  /** Allow `about:blank` / `data:` URLs for offline test pages. Defaults to `false`. */
  readonly allowDataUrls?: boolean;
  /** Optional async DNS resolver override for deterministic SSRF tests. */
  readonly dnsLookup?: (
    hostname: string,
  ) => Promise<readonly { readonly address: string }[]>;
  readonly clock?: LiveClock;
  readonly logger?: LiveLogger;
}

export interface PlaywrightBackgroundPageSummary {
  readonly url: string;
  readonly title: string;
  readonly textPreview: string;
}

export interface PlaywrightBackgroundWorker {
  readonly workerId: string;
  readonly page: PlaywrightPageLike;
  readonly context: PlaywrightBrowserContextLike;
  readonly executor: LiveExecutor & { readonly isPhysicalDesktop: false };
  readonly frames: LiveFrameSource;
  readonly captureFrame: () => Promise<LiveFrame | undefined>;
  readonly navigate: (url: string) => Promise<void>;
  readonly setContent: (html: string) => Promise<void>;
  readonly readPageSummary: () => Promise<PlaywrightBackgroundPageSummary>;
  readonly getActionLog: () => readonly string[];
  readonly close: () => Promise<void>;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;
const DEFAULT_MAX_CONTEXTS = 4;
const DEFAULT_JPEG_QUALITY = 80;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;
const DEFAULT_LAUNCH_ARGS = Object.freeze([
  "--disable-dev-shm-usage",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
]);

const BLOCKED_SCHEMES = new Set([
  "file:",
  "javascript:",
  "vbscript:",
  "chrome:",
  "chrome-extension:",
  "devtools:",
  "edge:",
  "about:",
]);

const MODIFIER_MAP: Readonly<Record<string, string>> = Object.freeze({
  cmd: "Meta",
  command: "Meta",
  meta: "Meta",
  super: "Meta",
  win: "Meta",
  ctrl: "Control",
  control: "Control",
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
  shift: "Shift",
  enter: "Enter",
  return: "Enter",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: " ",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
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
  pagedown: "PageDown",
});

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function normalizePlaywrightKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (MODIFIER_MAP[lower] !== undefined) return MODIFIER_MAP[lower];
  if (trimmed.length === 1) return trimmed;
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

function normalizePlaywrightChord(raw: string): string {
  return raw
    .split("+")
    .map((part) => normalizePlaywrightKey(part))
    .filter(Boolean)
    .join("+");
}

function normalizeMouseButton(raw: unknown): "left" | "right" | "middle" {
  const s = typeof raw === "string" ? raw.toLowerCase() : "left";
  if (s === "right" || s === "middle") return s;
  return "left";
}

function projectToViewport(
  rawX: unknown,
  rawY: unknown,
  viewport: { readonly width: number; readonly height: number },
  coordSpace: "norm1000" | "pixels",
): readonly [number, number] {
  const nx = Number(rawX ?? 0);
  const ny = Number(rawY ?? 0);
  const safeX = Number.isFinite(nx) ? nx : 0;
  const safeY = Number.isFinite(ny) ? ny : 0;
  const px =
    coordSpace === "norm1000"
      ? (clamp(safeX, 0, 1000) / 1000) * viewport.width
      : safeX;
  const py =
    coordSpace === "norm1000"
      ? (clamp(safeY, 0, 1000) / 1000) * viewport.height
      : safeY;
  return [
    clamp(Math.round(px), 0, Math.max(0, viewport.width - 1)),
    clamp(Math.round(py), 0, Math.max(0, viewport.height - 1)),
  ];
}

/**
 * Resolves an existing system Chromium/Chrome executable if Playwright's
 * bundled binary is absent.
 */
export function resolveBackgroundChromiumExecutable(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const localAppData = env.LOCALAPPDATA?.trim();
  const candidates = [
    env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ...(localAppData
      ? [join(localAppData, "Google", "Chrome", "Application", "chrome.exe")]
      : []),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    !h ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h === "::"
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 127 || a === 10 || a === 0 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (!h.includes(":")) {
    return false;
  }
  if (h.includes("%")) {
    return true;
  }
  let v6: string;
  try {
    v6 = new URL(`http://[${h}]/`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return true;
  }
  if (v6 === "::1" || v6 === "::") {
    return true;
  }
  const mappedOrCompatV4Hex =
    /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (mappedOrCompatV4Hex) {
    const hi = parseInt(mappedOrCompatV4Hex[1]!, 16);
    const lo = parseInt(mappedOrCompatV4Hex[2]!, 16);
    const dotted = `${String((hi >> 8) & 0xff)}.${String(hi & 0xff)}.${String((lo >> 8) & 0xff)}.${String(lo & 0xff)}`;
    return isPrivateOrLoopbackHost(dotted);
  }
  const mappedOrCompatV4Dotted =
    /^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(v6);
  if (mappedOrCompatV4Dotted) {
    return isPrivateOrLoopbackHost(mappedOrCompatV4Dotted[1]!);
  }
  // Reject ULA (fc00::/7), link-local (fe80::/10), NAT64 (64:ff9b::/96 & 64:ff9b:1::/48),
  // 6to4 (2002::/16), and single-group IPv4-compatible IPv6 (::0..::ffff -> 0.0.x.x).
  if (
    /^::[0-9a-f]{1,4}$/.test(v6) ||
    /^f[cd][0-9a-f]{2}:/.test(v6) ||
    /^fe[89ab][0-9a-f]:/.test(v6) ||
    v6.startsWith("64:ff9b:") ||
    v6.startsWith("2002:")
  ) {
    return true;
  }
  return false;
}

async function validateBackgroundBrowserUrlWithDns(
  rawUrl: string,
  options: {
    readonly allowedOrigins?: readonly string[];
    readonly blockPrivateNetwork?: boolean;
    readonly allowDataUrls?: boolean;
  },
  resolver: (
    hostname: string,
  ) => Promise<readonly { readonly address: string }[]>,
): Promise<
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string }
> {
  const checked = validateBackgroundBrowserUrl(rawUrl, options);
  if (!checked.ok) return checked;
  if (
    (options.allowedOrigins && options.allowedOrigins.length > 0) ||
    options.blockPrivateNetwork === false
  ) {
    return checked;
  }
  let parsed: URL;
  try {
    parsed = new URL(checked.url);
  } catch {
    return checked;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return checked;
  }
  const host = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host || isIP(host) !== 0) {
    return checked;
  }
  let records: readonly { readonly address: string }[];
  try {
    records = await resolver(host);
  } catch {
    return { ok: false, error: `unresolvable_host:${parsed.hostname}` };
  }
  if (records.length === 0) {
    return { ok: false, error: `unresolvable_host:${parsed.hostname}` };
  }
  for (const record of records) {
    if (isPrivateOrLoopbackHost(record.address)) {
      return {
        ok: false,
        error: `blocked_resolved_private_host:${parsed.hostname}`,
      };
    }
  }
  return checked;
}

/**
 * Validates navigation targets for background Playwright workers so compromised
 * model output cannot navigate to local `file://`, `chrome://`, cloud metadata,
 * loopback, or disallowed external origins.
 */
export function validateBackgroundBrowserUrl(
  rawUrl: string,
  options?: {
    readonly allowedOrigins?: readonly string[];
    readonly blockPrivateNetwork?: boolean;
    readonly allowDataUrls?: boolean;
  },
):
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: "empty_url" };
  if (options?.allowDataUrls && trimmed === "about:blank") {
    return { ok: true, url: trimmed };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `invalid_url:${trimmed.slice(0, 80)}` };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === "data:") {
    if (options?.allowDataUrls) {
      return { ok: true, url: parsed.toString() };
    }
    return { ok: false, error: "blocked_scheme:data:" };
  }
  if (BLOCKED_SCHEMES.has(proto) || (proto !== "http:" && proto !== "https:")) {
    return { ok: false, error: `blocked_scheme:${proto}` };
  }
  if (options?.allowedOrigins && options.allowedOrigins.length > 0) {
    const normalizedAllowed = new Set<string>();
    for (const entry of options.allowedOrigins) {
      try {
        normalizedAllowed.add(new URL(entry).origin);
      } catch {
        // Ignore malformed allowlist entries rather than widening access.
      }
    }
    if (!normalizedAllowed.has(parsed.origin)) {
      return { ok: false, error: `disallowed_origin:${parsed.origin}` };
    }
    return { ok: true, url: parsed.toString() };
  }
  if (
    options?.blockPrivateNetwork !== false &&
    isPrivateOrLoopbackHost(parsed.hostname)
  ) {
    return { ok: false, error: `blocked_private_host:${parsed.hostname}` };
  }
  return { ok: true, url: parsed.toString() };
}

async function loadOptionalPlaywrightModule(
  customPath?: string,
): Promise<PlaywrightModuleLike> {
  const envPath = process.env.PLAYWRIGHT_MODULE_PATH?.trim();
  const candidates: string[] = [];
  if (customPath?.trim()) candidates.push(customPath.trim());
  if (envPath) candidates.push(envPath);
  const req = createRequire(import.meta.url);

  for (const cand of candidates) {
    try {
      const mod = (await import(
        cand.startsWith("file:") ? cand : pathToFileURL(cand).href
      )) as unknown as {
        readonly default?: Partial<PlaywrightModuleLike>;
        readonly chromium?: Partial<PlaywrightModuleLike["chromium"]>;
      };
      if (typeof mod.chromium?.launch === "function") {
        return mod as PlaywrightModuleLike;
      }
      if (typeof mod.default?.chromium?.launch === "function") {
        return mod.default as PlaywrightModuleLike;
      }
    } catch {
      try {
        const mod = req(cand) as unknown as Partial<PlaywrightModuleLike>;
        if (typeof mod.chromium?.launch === "function") {
          return mod as PlaywrightModuleLike;
        }
      } catch {
        // Try next candidate.
      }
    }
  }

  try {
    const mod = req("playwright") as unknown as Partial<PlaywrightModuleLike>;
    if (typeof mod.chromium?.launch === "function") {
      return mod as PlaywrightModuleLike;
    }
  } catch {
    // Fall through to descriptive error.
  }
  throw new Error(
    "Playwright is not installed. Set PLAYWRIGHT_MODULE_PATH or pass playwright / playwrightModulePath to PlaywrightBackgroundWorkerPool.",
  );
}

async function sleepWithAbort(
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (ms <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Bounded pool of isolated headless Playwright `BrowserContext`/`Page` workers
 * usable concurrently alongside the single foreground physical desktop track.
 */
export class PlaywrightBackgroundWorkerPool {
  readonly #options: PlaywrightBackgroundWorkerPoolOptions;
  readonly #maxContexts: number;
  readonly #viewport: { readonly width: number; readonly height: number };
  readonly #jpegQuality: number;
  readonly #navigationTimeoutMs: number;
  readonly #coordSpace: "norm1000" | "pixels";
  readonly #clock: LiveClock;
  readonly #logger: LiveLogger | undefined;

  #browserPromise: Promise<PlaywrightBrowserLike> | undefined;
  #browser: PlaywrightBrowserLike | undefined;
  #activeContexts = 0;
  #workerSeq = 0;
  #closed = false;
  readonly #waiters: Array<{
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
  }> = [];
  readonly #openWorkers = new Set<PlaywrightBackgroundWorker>();

  constructor(options: PlaywrightBackgroundWorkerPoolOptions = {}) {
    this.#options = options;
    this.#maxContexts = Math.max(
      1,
      Math.floor(options.maxContexts ?? DEFAULT_MAX_CONTEXTS),
    );
    this.#viewport = options.viewport ?? DEFAULT_VIEWPORT;
    this.#jpegQuality = clamp(
      Math.round(options.jpegQuality ?? DEFAULT_JPEG_QUALITY),
      30,
      95,
    );
    this.#navigationTimeoutMs = Math.max(
      500,
      Math.floor(options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS),
    );
    this.#coordSpace = options.coordinateSpace ?? "norm1000";
    this.#clock = options.clock ?? Date.now;
    this.#logger = options.logger;
  }

  get maxContexts(): number {
    return this.#maxContexts;
  }

  get activeContextCount(): number {
    return this.#activeContexts;
  }

  get waitingCount(): number {
    return this.#waiters.length;
  }

  async acquireWorker(options?: {
    readonly workerId?: string;
    readonly initialUrl?: string;
    readonly initialHtml?: string;
    readonly coordinateSpace?: "norm1000" | "pixels";
    readonly viewport?: { readonly width: number; readonly height: number };
    readonly signal?: AbortSignal;
  }): Promise<PlaywrightBackgroundWorker> {
    if (this.#closed) {
      throw new Error("PlaywrightBackgroundWorkerPool is closed");
    }
    await this.#acquireSlot(options?.signal);
    if (this.#closed || options?.signal?.aborted) {
      this.#releaseSlot();
      throw new Error(
        this.#closed
          ? "PlaywrightBackgroundWorkerPool is closed"
          : "PlaywrightBackgroundWorkerPool acquire aborted",
      );
    }

    const viewport = options?.viewport ?? this.#viewport;
    const coordSpace = options?.coordinateSpace ?? this.#coordSpace;
    const workerId =
      options?.workerId?.trim() || `pw_bg_${String(++this.#workerSeq)}`;
    const urlPolicy = {
      allowedOrigins: this.#options.allowedOrigins,
      blockPrivateNetwork: this.#options.blockPrivateNetwork,
      allowDataUrls: this.#options.allowDataUrls,
    };
    const resolver =
      this.#options.dnsLookup ??
      ((hostname: string) =>
        dnsLookup(hostname, { all: true, verbatim: true }));
    let allowBlankPage = options?.initialUrl === undefined;
    const assertAllowedPageUrl = async (rawUrl: string): Promise<void> => {
      if (rawUrl === "about:blank" && allowBlankPage) {
        return;
      }
      const checked = await validateBackgroundBrowserUrlWithDns(
        rawUrl,
        urlPolicy,
        resolver,
      );
      if (!checked.ok) {
        throw new Error(`PLAYWRIGHT_URL_BLOCKED: ${checked.error}`);
      }
    };

    const signal = options?.signal;
    let context: PlaywrightBrowserContextLike | undefined;
    let worker: PlaywrightBackgroundWorker | undefined;
    let closingContext: Promise<void> | undefined;
    let releasing: Promise<void> | undefined;
    let workerClosed = false;
    let latestFrame: LiveFrame | undefined;
    const freshWaiters = new Set<() => void>();
    let releaseOnClose: (() => Promise<void>) | undefined;
    const checkActive = (actionSignal?: AbortSignal): void => {
      if (signal?.aborted || actionSignal?.aborted) throw new Error("aborted");
      if (workerClosed || this.#closed)
        throw new Error("playwright_worker_closed");
    };
    const closeContext = (): Promise<void> => {
      if (closingContext) return closingContext;
      signal?.removeEventListener("abort", onAbort);
      closingContext = (context?.close() ?? Promise.resolve())
        .catch(() => undefined)
        .finally(() => this.#releaseSlot());
      return closingContext;
    };
    const close = (): Promise<void> => {
      if (!workerClosed) {
        workerClosed = true;
        latestFrame = undefined;
        for (const notify of freshWaiters) notify();
        if (worker) this.#openWorkers.delete(worker);
      }
      // Revocation must interrupt even a pending graceful input release.
      if (signal?.aborted || !releaseOnClose) return closeContext();
      return (releasing ??= releaseOnClose().finally(closeContext));
    };
    const onAbort = (): void => {
      void close();
    };
    try {
      const browser = await this.#ensureBrowser();
      checkActive();
      context = await browser.newContext({ viewport });
      checkActive();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (typeof context.route === "function") {
        await context.route("**/*", async (route) => {
          if (workerClosed || this.#closed) return;
          const reqUrl = route.request().url();
          if (reqUrl === "about:blank" && allowBlankPage) {
            await route.continue();
            return;
          }
          const checked = await validateBackgroundBrowserUrlWithDns(
            reqUrl,
            urlPolicy,
            resolver,
          );
          if (workerClosed || this.#closed) return;
          if (!checked.ok) {
            await route.abort("blockedbyclient");
            return;
          }
          await route.continue();
        });
      }
      checkActive();
      const page = await context.newPage();
      checkActive();

      let lastFrameTs = 0;
      const pushFrame = (frame: LiveFrame): void => {
        latestFrame = frame;
        lastFrameTs = frame.ts;
        for (const notify of [...freshWaiters]) {
          freshWaiters.delete(notify);
          notify();
        }
      };
      const actionLog: string[] = [];
      let frameSeq = 0;
      const heldMouseButtons = new Set<"left" | "right" | "middle">();
      const heldKeys = new Set<string>();
      let anyHeld = false;

      const captureFrame = async (
        actionSignal?: AbortSignal,
      ): Promise<LiveFrame | undefined> => {
        const cancelled = () =>
          workerClosed || this.#closed || actionSignal?.aborted;
        if (cancelled()) return undefined;
        try {
          await assertAllowedPageUrl(page.url());
          if (cancelled()) return undefined;
          const raw = await page.screenshot({
            type: "jpeg",
            quality: this.#jpegQuality,
          });
          if (cancelled()) return undefined;
          const jpeg =
            raw instanceof Uint8Array ? raw : new Uint8Array(Buffer.from(raw));
          frameSeq += 1;
          const nowTs = Math.max(this.#clock(), lastFrameTs + 1);
          const frame: LiveFrame = {
            seq: frameSeq,
            ts: nowTs,
            captureMonotonicMs: Math.round(performance.now()),
            jpeg,
            width: viewport.width,
            height: viewport.height,
            sourceWidth: viewport.width,
            sourceHeight: viewport.height,
            companionSeq: frameSeq,
            frameGen: 1,
          };
          pushFrame(frame);
          return frame;
        } catch (err) {
          if (cancelled()) return undefined;
          this.#logger?.warn?.("skydive.bg_playwright.screenshot_failed", {
            workerId,
            error: err instanceof Error ? err.message : String(err),
          });
          if (
            err instanceof Error &&
            err.message.includes("PLAYWRIGHT_URL_BLOCKED")
          ) {
            throw err;
          }
          return latestFrame;
        }
      };

      const releaseAllInputs = async (force = false): Promise<void> => {
        for (const button of [...heldMouseButtons]) {
          if (signal?.aborted || (workerClosed && !force)) break;
          await page.mouse.up({ button }).catch(() => undefined);
        }
        heldMouseButtons.clear();
        for (const key of [...heldKeys]) {
          if (signal?.aborted || (workerClosed && !force)) break;
          await page.keyboard.up(key).catch(() => undefined);
        }
        heldKeys.clear();
      };
      releaseOnClose = () => releaseAllInputs(true);

      const frames: LiveFrameSource = {
        latest: () => latestFrame,
        waitFresh: async (afterTs, timeoutMs, actionSignal) => {
          const cancelled = () =>
            workerClosed || this.#closed || actionSignal?.aborted;
          if (cancelled()) return { frame: undefined, fresh: false };
          if (latestFrame && latestFrame.ts > afterTs) {
            return { frame: latestFrame, fresh: true };
          }
          const pulled = await captureFrame(actionSignal).catch(
            () => latestFrame,
          );
          if (cancelled()) return { frame: undefined, fresh: false };
          if (pulled && pulled.ts > afterTs) {
            return { frame: pulled, fresh: true };
          }
          await new Promise<void>((resolve) => {
            const onDone = (): void => {
              clearTimeout(timer);
              freshWaiters.delete(onDone);
              actionSignal?.removeEventListener("abort", onDone);
              resolve();
            };
            const timer = setTimeout(onDone, Math.max(0, timeoutMs));
            timer.unref?.();
            freshWaiters.add(onDone);
            actionSignal?.addEventListener("abort", onDone, { once: true });
          });
          if (cancelled()) return { frame: undefined, fresh: false };
          return {
            frame: latestFrame,
            fresh: latestFrame !== undefined && latestFrame.ts > afterTs,
          };
        },
        capture: captureFrame,
      };

      const navigate = async (
        rawUrl: string,
        actionSignal?: AbortSignal,
      ): Promise<void> => {
        checkActive(actionSignal);
        const checked = await validateBackgroundBrowserUrlWithDns(
          rawUrl,
          urlPolicy,
          resolver,
        );
        checkActive(actionSignal);
        if (!checked.ok) {
          throw new Error(`PLAYWRIGHT_URL_BLOCKED: ${checked.error}`);
        }
        allowBlankPage = false;
        await page.goto(checked.url, {
          waitUntil: "domcontentloaded",
          timeout: this.#navigationTimeoutMs,
        });
        checkActive(actionSignal);
        await assertAllowedPageUrl(page.url());
        checkActive(actionSignal);
        await captureFrame(actionSignal);
        checkActive(actionSignal);
      };

      const setContent = async (html: string): Promise<void> => {
        checkActive();
        allowBlankPage = true;
        await page.setContent(html, { waitUntil: "load" });
        checkActive();
        await captureFrame();
        checkActive();
      };

      const readPageSummary =
        async (): Promise<PlaywrightBackgroundPageSummary> => {
          checkActive();
          const url = page.url();
          await assertAllowedPageUrl(url);
          checkActive();
          const summary = await page.evaluate(() => {
            const doc = (
              globalThis as unknown as {
                document?: {
                  title?: string;
                  body?: { innerText?: string };
                };
              }
            ).document;
            const title = String(doc?.title ?? "");
            const textPreview = String(doc?.body?.innerText ?? "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 1200);
            return { title, textPreview };
          });
          checkActive();
          return {
            url,
            title: summary.title,
            textPreview: summary.textPreview,
          };
        };

      const executor: LiveExecutor & { readonly isPhysicalDesktop: false } = {
        isPhysicalDesktop: false,
        get hasActiveHeldInput(): boolean {
          return heldMouseButtons.size > 0 || heldKeys.size > 0;
        },
        get hasHeldInput(): boolean {
          return anyHeld || heldMouseButtons.size > 0 || heldKeys.size > 0;
        },
        get isMouseHeld(): boolean {
          return heldMouseButtons.size > 0;
        },
        beginTask: () => {
          anyHeld = false;
        },
        endTask: async () => {
          await releaseAllInputs();
        },
        releaseAll: async () => {
          await releaseAllInputs();
        },
        execute: async (
          cmd: LiveCommand,
          _frame: LiveFrame | undefined,
          commandSignal: AbortSignal,
        ): Promise<LiveActionResult> => {
          const startedAt = this.#clock();
          const activePage = (): PlaywrightPageLike => {
            checkActive(commandSignal);
            return page;
          };
          const wait = (ms: number) =>
            sleepWithAbort(
              ms,
              signal ? AbortSignal.any([signal, commandSignal]) : commandSignal,
            );
          try {
            checkActive(commandSignal);
            switch (cmd.verb) {
              case "open_url": {
                const rawUrl = String(cmd.args.url ?? "");
                await navigate(rawUrl, commandSignal);
                actionLog.push(`open_url(${rawUrl})`);
                break;
              }
              case "move": {
                const [x, y] = projectToViewport(
                  cmd.args.x,
                  cmd.args.y,
                  viewport,
                  coordSpace,
                );
                await activePage().mouse.move(x, y, {
                  steps: heldMouseButtons.size > 0 ? 6 : 1,
                });
                actionLog.push(`move(${String(x)},${String(y)})`);
                break;
              }
              case "click":
              case "right_click": {
                const [x, y] = projectToViewport(
                  cmd.args.x,
                  cmd.args.y,
                  viewport,
                  coordSpace,
                );
                const button =
                  cmd.verb === "right_click"
                    ? "right"
                    : normalizeMouseButton(cmd.args.button);
                await activePage().mouse.move(x, y);
                await activePage().mouse.click(x, y, { button });
                actionLog.push(`click(${String(x)},${String(y)},${button})`);
                break;
              }
              case "double_click": {
                const [x, y] = projectToViewport(
                  cmd.args.x,
                  cmd.args.y,
                  viewport,
                  coordSpace,
                );
                await activePage().mouse.move(x, y);
                await activePage().mouse.dblclick(x, y);
                actionLog.push(`double(${String(x)},${String(y)})`);
                break;
              }
              case "drag": {
                const [x1, y1] = projectToViewport(
                  cmd.args.x1,
                  cmd.args.y1,
                  viewport,
                  coordSpace,
                );
                const [x2, y2] = projectToViewport(
                  cmd.args.x2,
                  cmd.args.y2,
                  viewport,
                  coordSpace,
                );
                await activePage().mouse.move(x1, y1);
                await activePage().mouse.down({ button: "left" });
                heldMouseButtons.add("left");
                anyHeld = true;
                await activePage().mouse.move(x2, y2, { steps: 10 });
                await activePage().mouse.up({ button: "left" });
                heldMouseButtons.delete("left");
                actionLog.push(
                  `drag(${String(x1)},${String(y1)}->${String(x2)},${String(y2)})`,
                );
                break;
              }
              case "mouse_down": {
                const [x, y] = projectToViewport(
                  cmd.args.x,
                  cmd.args.y,
                  viewport,
                  coordSpace,
                );
                const button = normalizeMouseButton(cmd.args.button);
                await activePage().mouse.move(x, y);
                await activePage().mouse.down({ button });
                heldMouseButtons.add(button);
                anyHeld = true;
                actionLog.push(`mouse_down(${String(x)},${String(y)})`);
                break;
              }
              case "mouse_up": {
                const [x, y] = projectToViewport(
                  cmd.args.x,
                  cmd.args.y,
                  viewport,
                  coordSpace,
                );
                const button = normalizeMouseButton(cmd.args.button);
                await activePage().mouse.move(x, y, {
                  steps: heldMouseButtons.size > 0 ? 6 : 1,
                });
                await activePage().mouse.up({ button });
                heldMouseButtons.delete(button);
                actionLog.push(`mouse_up(${String(x)},${String(y)})`);
                break;
              }
              case "scroll": {
                const defaultX =
                  coordSpace === "norm1000" ? 500 : viewport.width / 2;
                const defaultY =
                  coordSpace === "norm1000" ? 500 : viewport.height / 2;
                const [x, y] = projectToViewport(
                  cmd.args.x ?? defaultX,
                  cmd.args.y ?? defaultY,
                  viewport,
                  coordSpace,
                );
                const normDelta = (v: unknown): number => {
                  const n = Math.round(Number(v ?? 0));
                  if (n === 0) return 0;
                  return Math.abs(n) <= 20 ? n * 60 : n;
                };
                const dx = normDelta(cmd.args.dx);
                const dy = normDelta(cmd.args.dy);
                await activePage().mouse.move(x, y);
                await activePage().mouse.wheel(dx, dy);
                actionLog.push(`scroll(${String(dx)},${String(dy)})`);
                break;
              }
              case "type": {
                const text = String(cmd.args.text ?? "");
                if (text) {
                  await activePage().keyboard.type(text);
                  actionLog.push(`type(${JSON.stringify(text).slice(0, 32)})`);
                }
                break;
              }
              case "press": {
                const key = normalizePlaywrightChord(
                  String(cmd.args.key ?? ""),
                );
                if (key) {
                  await activePage().keyboard.press(key);
                  actionLog.push(`press(${key})`);
                }
                break;
              }
              case "hotkey": {
                const keys = normalizePlaywrightChord(
                  String(cmd.args.keys ?? ""),
                );
                if (keys) {
                  await activePage().keyboard.press(keys);
                  actionLog.push(`hotkey(${keys})`);
                }
                break;
              }
              case "key_down": {
                const key = normalizePlaywrightKey(String(cmd.args.key ?? ""));
                if (key) {
                  await activePage().keyboard.down(key);
                  heldKeys.add(key);
                  anyHeld = true;
                  actionLog.push(`key_down(${key})`);
                }
                break;
              }
              case "key_up": {
                const key = normalizePlaywrightKey(String(cmd.args.key ?? ""));
                if (key) {
                  await activePage().keyboard.up(key);
                  heldKeys.delete(key);
                  actionLog.push(`key_up(${key})`);
                }
                break;
              }
              case "hold_key": {
                const key = normalizePlaywrightKey(String(cmd.args.key ?? ""));
                const ms = clamp(
                  Math.round(Number(cmd.args.ms ?? cmd.args.durationMs ?? 200)),
                  20,
                  5_000,
                );
                if (key) {
                  await activePage().keyboard.down(key);
                  heldKeys.add(key);
                  anyHeld = true;
                  try {
                    await wait(ms);
                  } finally {
                    if (!workerClosed)
                      await page.keyboard.up(key).catch(() => undefined);
                    heldKeys.delete(key);
                  }
                  actionLog.push(`hold_key(${key},${String(ms)})`);
                }
                break;
              }
              case "wait": {
                const ms = clamp(
                  Math.round(Number(cmd.args.ms ?? 200)),
                  0,
                  2_500,
                );
                await wait(ms);
                actionLog.push(`wait(${String(ms)})`);
                break;
              }
              case "say":
              case "done":
              case "noop":
              case "clear":
                actionLog.push(cmd.raw);
                break;
              default:
                return {
                  command: cmd,
                  ok: false,
                  error: `playwright_unsupported_verb:${cmd.verb}`,
                  startedAt,
                  finishedAt: this.#clock(),
                };
            }

            checkActive(commandSignal);
            let postFrame: LiveFrame | undefined;
            if (cmd.kind === "gui" && cmd.verb !== "open_url") {
              postFrame = await captureFrame(commandSignal);
              checkActive(commandSignal);
            }
            const finishedAt =
              postFrame?.ts ?? Math.max(this.#clock(), startedAt);
            return {
              command: cmd,
              ok: true,
              startedAt,
              finishedAt,
            };
          } catch (err) {
            return {
              command: cmd,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              startedAt,
              finishedAt: this.#clock(),
            };
          }
        },
      };

      // Seed initial frame so step 1 has an immediate virtual screenshot.
      if (options?.initialUrl) await navigate(options.initialUrl);
      else if (options?.initialHtml !== undefined)
        await setContent(options.initialHtml);
      else await captureFrame();

      checkActive();
      worker = {
        workerId,
        page,
        context,
        executor,
        frames,
        captureFrame,
        navigate,
        setContent,
        readPageSummary,
        getActionLog: () => actionLog.slice(),
        close,
      };
      this.#openWorkers.add(worker);
      return worker;
    } catch (err) {
      await close();
      throw err;
    }
  }

  async runWithWorker<T>(
    fn: (worker: PlaywrightBackgroundWorker) => Promise<T>,
    options?: Parameters<PlaywrightBackgroundWorkerPool["acquireWorker"]>[0],
  ): Promise<T> {
    const worker = await this.acquireWorker(options);
    try {
      return await fn(worker);
    } finally {
      await worker.close();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#waiters.length > 0) {
      this.#waiters
        .shift()
        ?.reject(new Error("PlaywrightBackgroundWorkerPool closed"));
    }
    const open = [...this.#openWorkers];
    await Promise.allSettled(open.map((w) => w.close()));
    const browser =
      this.#browser ?? (await this.#browserPromise?.catch(() => undefined));
    this.#browser = undefined;
    this.#browserPromise = undefined;
    if (browser) {
      await browser.close().catch(() => undefined);
    }
  }

  async #ensureBrowser(): Promise<PlaywrightBrowserLike> {
    if (this.#browser) {
      const alive =
        this.#browser.isConnected === undefined || this.#browser.isConnected();
      if (alive) return this.#browser;
      this.#browser = undefined;
      this.#browserPromise = undefined;
    }
    if (!this.#browserPromise) {
      this.#browserPromise = (async () => {
        const pw =
          this.#options.playwright ??
          (await loadOptionalPlaywrightModule(
            this.#options.playwrightModulePath,
          ));
        const executablePath =
          this.#options.executablePath ?? resolveBackgroundChromiumExecutable();
        const launchOpts: {
          readonly headless: boolean;
          readonly executablePath?: string;
          readonly args: readonly string[];
        } = {
          headless: this.#options.headless ?? true,
          ...(executablePath ? { executablePath } : {}),
          args: this.#options.launchArgs ?? DEFAULT_LAUNCH_ARGS,
        };
        const browser = await pw.chromium.launch(launchOpts);
        this.#browser = browser;
        return browser;
      })();
      this.#browserPromise.catch(() => {
        this.#browserPromise = undefined;
      });
    }
    return this.#browserPromise;
  }

  #acquireSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        new Error("PlaywrightBackgroundWorkerPool acquire aborted"),
      );
    }
    if (this.#activeContexts < this.#maxContexts) {
      this.#activeContexts += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (err: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = (): void => {
        const idx = this.#waiters.indexOf(waiter);
        if (idx >= 0) this.#waiters.splice(idx, 1);
        reject(new Error("PlaywrightBackgroundWorkerPool acquire aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  #releaseSlot(): void {
    const next = this.#waiters.shift();
    if (next) {
      next.resolve();
      return;
    }
    this.#activeContexts = Math.max(0, this.#activeContexts - 1);
  }
}

export interface PtcBackgroundWorkerExecutorOptions {
  readonly runner?: PtcCodeRunner;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxOldGenMb?: number;
  readonly useWorker?: boolean;
  readonly safetyGate?: SafetyGate;
  readonly mode?: SkydiveMode;
  readonly allowedReadRoot?: string;
  readonly clock?: LiveClock;
}

export interface PtcBackgroundWorkerExecutor extends LiveExecutor {
  readonly isPhysicalDesktop: false;
  readonly runCode: (
    code: string,
    callOptions?: Partial<PtcRuntimeOptions>,
  ) => Promise<PtcExecutionResult>;
  readonly getResults: () => readonly PtcExecutionResult[];
  readonly getLastResult: () => PtcExecutionResult | undefined;
}

/**
 * Pure-compute background `LiveExecutor` backed by the hardened `runPtcCode()`
 * worker-thread sandbox. Never acquires physical locks and refuses every
 * `kind === "gui"` command with `BACKGROUND_PHYSICAL_LOCK_FORBIDDEN`.
 */
export function createPtcBackgroundWorkerExecutor(
  options: PtcBackgroundWorkerExecutorOptions = {},
): PtcBackgroundWorkerExecutor {
  const runner = options.runner ?? runPtcCode;
  const clock = options.clock ?? Date.now;
  const results: PtcExecutionResult[] = [];

  const basePtcOptions: PtcRuntimeOptions = {
    timeoutMs: options.timeoutMs ?? DEFAULT_PTC_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_PTC_MAX_OUTPUT_BYTES,
    maxOldGenMb: options.maxOldGenMb ?? DEFAULT_PTC_MAX_OLD_GEN_MB,
    useWorker: options.useWorker ?? true,
    ...(options.safetyGate ? { safetyGate: options.safetyGate } : {}),
    ...(options.mode ? { mode: options.mode } : {}),
    ...(options.allowedReadRoot
      ? { allowedReadRoot: options.allowedReadRoot }
      : {}),
  };

  const runCode = async (
    code: string,
    callOptions?: Partial<PtcRuntimeOptions>,
  ): Promise<PtcExecutionResult> => {
    const res = await runner(code, {
      ...basePtcOptions,
      ...callOptions,
    });
    results.push(res);
    return res;
  };

  return {
    isPhysicalDesktop: false,
    hasActiveHeldInput: false,
    hasHeldInput: false,
    isMouseHeld: false,
    beginTask: () => {},
    endTask: () => Promise.resolve(),
    releaseAll: () => Promise.resolve(),
    runCode,
    getResults: () => results.slice(),
    getLastResult: () => results[results.length - 1],
    execute: async (
      cmd: LiveCommand,
      _frame: LiveFrame | undefined,
      signal: AbortSignal,
    ): Promise<LiveActionResult> => {
      const startedAt = clock();
      if (cmd.kind === "gui") {
        return {
          command: cmd,
          ok: false,
          error: `BACKGROUND_PHYSICAL_LOCK_FORBIDDEN: PTC worker cannot execute GUI command "${cmd.verb}"`,
          startedAt,
          finishedAt: clock(),
        };
      }
      if (cmd.verb === "wait") {
        const ms = clamp(Math.round(Number(cmd.args.ms ?? 100)), 0, 2_500);
        await sleepWithAbort(ms, signal);
        return { command: cmd, ok: true, startedAt, finishedAt: clock() };
      }
      return { command: cmd, ok: true, startedAt, finishedAt: clock() };
    },
  };
}
