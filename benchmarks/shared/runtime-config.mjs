/**
 * Shared, machine-agnostic configuration, Playwright/Chromium resolution,
 * portable manifest loading, and exact statistical helpers for the
 * authoritative `linger-skydive` benchmark suites.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(MODULE_DIR, "..", "..");
export const DEFAULT_CORE_DIST = path.join(
  REPO_ROOT,
  "packages",
  "core",
  "dist",
  "index.js",
);
export const DEFAULT_BYOK_PATH = path.join(
  os.homedir(),
  ".simplexai",
  "runtime",
  "localmodels",
  "state",
  "byok.json",
);
const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const VALID_TARGET_OS = new Set(["macos", "windows", "linux"]);
const VALID_ARENA_LANGS = new Set(["zh", "en"]);

// The simulated desktop has no shell or access to the operator's files.
export async function unavailableShell() {
  return {
    ok: false,
    summary: "Shell unavailable on this desktop.",
    reason: "unavailable",
  };
}

export function configuredModel(config) {
  const id = typeof config?.model_id === "string" ? config.model_id.trim() : "";
  return id || (typeof config?.model === "string" ? config.model.trim() : "");
}

// Fingerprint the default desktop system instruction for this exact core and
// configuration. This is not a hash of dynamic frames, history or task text.
export function desktopPromptProfile(core, targetOs, endpoint) {
  if (core.LIVE_PARAMS?.executionStepLimit !== null) {
    throw new Error(
      "Core build lacks the external step cutoff. Rebuild this checkout before evaluating.",
    );
  }
  const coordinateSpace = core.resolveEffectiveCoordinateSpace(
    endpoint.coordinateSpace ?? "auto",
    "openai-compatible",
    endpoint.model,
  );
  const system = core.buildLiveSystemPrompt({ os: targetOs, coordinateSpace });
  return {
    promptPolicy: "desktop-raw-v2",
    fastMaxTokens: core.LIVE_PARAMS.fastMaxTokens,
    postActionSettleMs: core.LIVE_PARAMS.postActionSettleMs,
    postActionFreshTimeoutMs: core.LIVE_PARAMS.postActionFreshTimeoutMs,
    desktopMaxSteps: core.LIVE_PARAMS.maxStepsPerTask,
    systemPromptSha256: createHash("sha256").update(system).digest("hex"),
    targetOs,
    coordinateSpace,
  };
}

// A misconfigured harness invalidates the whole report, even in runners
// that normally catch per-task failures and continue.
export class DesktopPromptMismatchError extends Error {}

export function assertDesktopSystemPrompt(host, profile) {
  const actual = createHash("sha256")
    .update(host.loop.ledger.systemPrompt)
    .digest("hex");
  if (actual !== profile.systemPromptSha256) {
    throw new DesktopPromptMismatchError(
      "Benchmark system prompt differs from the default desktop host",
    );
  }
}

export function matchesPromptProfile(report, expected) {
  return (
    report?.promptPolicy === expected.promptPolicy &&
    report?.desktopMaxSteps === expected.desktopMaxSteps &&
    report?.fastMaxTokens === expected.fastMaxTokens &&
    report?.postActionSettleMs === expected.postActionSettleMs &&
    report?.postActionFreshTimeoutMs === expected.postActionFreshTimeoutMs &&
    report?.systemPromptSha256 === expected.systemPromptSha256 &&
    report?.targetOs === expected.targetOs &&
    report?.coordinateSpace === expected.coordinateSpace
  );
}

export function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

/**
 * Clamp an ROI rectangle cleanly inside `[0, width) x [0, height)` so
 * right/bottom-edge requests never wrap scanlines or exceed image bounds.
 */
export function clampRoiRect(roi, width, height) {
  const minW = Math.min(16, width);
  const minH = Math.min(16, height);
  const rw = clamp(Math.ceil(Number(roi[2])), minW, width);
  const rh = clamp(Math.ceil(Number(roi[3])), minH, height);
  const rx = clamp(Math.floor(Number(roi[0])), 0, Math.max(0, width - rw));
  const ry = clamp(Math.floor(Number(roi[1])), 0, Math.max(0, height - rh));
  return { rx, ry, rw, rh };
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function mean(values) {
  if (!values.length) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

export function hostDescriptor() {
  return `${os.platform()}-${os.arch()} (${os.cpus().length} cores)`;
}

export function defaultTargetOs(platform = process.platform) {
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "macos";
}

export function validateTargetOs(raw) {
  const value = String(raw || "")
    .trim()
    .toLowerCase();
  if (!VALID_TARGET_OS.has(value)) {
    throw new Error(
      `Invalid --target-os "${raw}": expected "macos", "windows", or "linux".`,
    );
  }
  return value;
}

export function validateArenaLang(raw) {
  const value = String(raw || "")
    .trim()
    .toLowerCase();
  if (!VALID_ARENA_LANGS.has(value)) {
    throw new Error(`Invalid --arena-lang "${raw}": expected "zh" or "en".`);
  }
  return value;
}

/**
 * Pick a base temp directory that keeps `LiveSkydiveHost`'s worst-case Unix
 * domain socket path (`<base>/<prefix>XXXXXX/linger-skydive-<uid>-ffffffff/settings.sock`)
 * strictly within the 103-byte POSIX `sun_path` limit.
 */
export function pickSocketTempBase(
  sysTmp = os.tmpdir(),
  prefix = "sd-",
  uid = typeof process.getuid === "function"
    ? String(process.getuid())
    : "9999999999",
  platform = process.platform,
  hasRootTmp = existsSync("/tmp"),
) {
  if (platform === "win32") {
    return sysTmp;
  }
  const worstCase = path.join(
    sysTmp,
    `${prefix}XXXXXX`,
    `linger-skydive-${uid}-ffffffff`,
    "settings.sock",
  );
  if (
    Buffer.byteLength(worstCase, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES &&
    hasRootTmp
  ) {
    return "/tmp";
  }
  return sysTmp;
}

/**
 * Create a short temporary directory suitable for Unix domain sockets (<=103 B)
 * on POSIX and regular temp storage on Windows.
 */
export function makeSocketTempDir(prefix = "sd-") {
  const base = pickSocketTempBase(os.tmpdir(), prefix);
  return mkdtempSync(path.join(base, prefix));
}

/**
 * Normalize an OpenAI-compatible base URL + optional path prefix into a clean
 * `/v1`-style base URL without doubling `/v1/v1`.
 */
export function normalizeBaseUrl(rawBaseUrl, rawPathPrefix = "") {
  const base = String(rawBaseUrl || "")
    .trim()
    .replace(/\/+$/, "");
  if (!base) return "";
  const suffix = String(rawPathPrefix || "").trim();
  if (!suffix) return base;
  const normSuffix = `/${suffix.replace(/^\/+/, "").replace(/\/+$/, "")}`;
  if (normSuffix === "/" || base.endsWith(normSuffix)) {
    return base;
  }
  return `${base}${normSuffix}`;
}

export function sanitizeUrlForReport(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return String(rawUrl || "")
      .replace(/[?#].*$/, "")
      .replace(/\/\/[^/]*@/, "//")
      .replace(/\/+$/, "");
  }
}

function assertNoEmbeddedUrlCredentials(rawUrl) {
  let parsed = null;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // Fallback regex check below handles unparseable URL strings.
  }
  if (parsed) {
    if (parsed.username || parsed.password) {
      throw new Error(
        `VLM base URL must not embed credentials (user:pass@): ${sanitizeUrlForReport(rawUrl)}. Pass credentials via --api-key, OPENAI_API_KEY, or BYOK api_key instead.`,
      );
    }
    return;
  }
  if (/\/\/[^/]*@/.test(String(rawUrl || ""))) {
    throw new Error(
      `VLM base URL must not embed credentials (user:pass@): ${sanitizeUrlForReport(rawUrl)}.`,
    );
  }
}

/**
 * Resolve VLM endpoint configuration in deterministic precedence order:
 *   1. Explicit CLI flags (`baseUrl`, `model`, `apiKey`)
 *   2. Explicit `--byok` file (or `SKYDIVE_BYOK_CONFIG` / `BYOK_PATH` env)
 *   3. Environment variables (`OPENAI_BASE_URL`/`SKYDIVE_BASE_URL`, `OPENAI_MODEL`/`SKYDIVE_MODEL`, `OPENAI_API_KEY`/`SKYDIVE_API_KEY`)
 *   4. Default `~/.simplexai/runtime/localmodels/state/byok.json` ONLY when no explicit URL/model or BYOK path was supplied
 */
export function resolveVlmEndpoint(options = {}, env = process.env) {
  const explicitByok =
    options.byokPath ||
    env.SKYDIVE_BYOK_CONFIG?.trim() ||
    env.BYOK_PATH?.trim() ||
    "";
  const explicitBaseUrl = options.baseUrl?.trim() || "";
  const explicitModel = options.model?.trim() || "";
  const explicitApiKey = options.apiKey?.trim() || "";

  const envBaseUrl =
    env.OPENAI_BASE_URL?.trim() || env.SKYDIVE_BASE_URL?.trim() || "";
  const envModel = env.OPENAI_MODEL?.trim() || env.SKYDIVE_MODEL?.trim() || "";
  const envApiKey =
    env.OPENAI_API_KEY?.trim() || env.SKYDIVE_API_KEY?.trim() || "";

  let byokData = null;
  let byokUsedPath = "";
  const shouldLoadDefaultByok =
    !explicitByok &&
    !explicitBaseUrl &&
    !envBaseUrl &&
    existsSync(DEFAULT_BYOK_PATH);

  const candidateByok =
    explicitByok || (shouldLoadDefaultByok ? DEFAULT_BYOK_PATH : "");
  if (candidateByok) {
    const resolvedByok = path.resolve(candidateByok);
    if (!existsSync(resolvedByok)) {
      throw new Error(`BYOK config file not found: ${resolvedByok}`);
    }
    byokData = JSON.parse(readFileSync(resolvedByok, "utf8"));
    byokUsedPath = resolvedByok;
  }

  const byokBaseUrl = byokData?.base_url
    ? normalizeBaseUrl(byokData.base_url, byokData.path || "/v1")
    : "";
  const byokModel = configuredModel(byokData);
  const byokApiKey =
    typeof byokData?.api_key === "string" ? byokData.api_key.trim() : "";

  const baseUrl = normalizeBaseUrl(
    explicitBaseUrl || byokBaseUrl || envBaseUrl,
  );
  const model = explicitModel || byokModel || envModel;
  const apiKey = explicitApiKey || byokApiKey || envApiKey;

  if (!baseUrl) {
    throw new Error(
      "Missing VLM base URL. Pass --base-url <url> (or --byok <path>, or set OPENAI_BASE_URL).",
    );
  }
  assertNoEmbeddedUrlCredentials(baseUrl);
  if (!model) {
    throw new Error(
      "Missing VLM model ID. Pass --model <id> (or --byok <path>, or set OPENAI_MODEL).",
    );
  }

  // A coordinate override belongs to its configured endpoint/model only.
  const coord =
    typeof byokData?.coordinate_space === "string"
      ? byokData.coordinate_space.trim().toLowerCase()
      : "";
  const coordinateSpace =
    !explicitBaseUrl &&
    model === byokModel &&
    (coord === "norm1000" || coord === "pixels")
      ? coord
      : "auto";

  return {
    coordinateSpace,
    baseUrl,
    safeEndpoint: sanitizeUrlForReport(baseUrl),
    model,
    apiKey,
    byokPath: byokUsedPath || undefined,
    modelOverridden: Boolean(explicitModel),
    source: explicitBaseUrl ? "cli" : byokUsedPath ? "byok" : "env",
  };
}

/**
 * Locate a Playwright module entry path portably across macOS, Linux, and Windows.
 * Explicit paths that do not exist fail closed rather than silently falling back.
 */
export function resolvePlaywrightEntryPath(customPath, env = process.env) {
  const explicitRaw =
    String(customPath || "").trim() ||
    String(env.PLAYWRIGHT_MODULE_PATH || "").trim() ||
    String(env.PLAYWRIGHT_PKG || "").trim();
  if (explicitRaw) {
    const resolved = path.resolve(explicitRaw);
    if (!existsSync(resolved)) {
      throw new Error(`Playwright module path not found: ${resolved}`);
    }
    const idx = path.join(resolved, "index.js");
    return existsSync(idx) ? idx : resolved;
  }

  const req = createRequire(import.meta.url);
  for (const pkg of ["playwright", "playwright-core"]) {
    try {
      return req.resolve(pkg);
    } catch {
      // keep probing
    }
  }

  let dir = REPO_ROOT;
  for (let depth = 0; depth < 5; depth += 1) {
    for (const pkg of ["playwright", "playwright-core"]) {
      const direct = path.join(dir, "node_modules", pkg, "index.js");
      if (existsSync(direct)) return direct;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return undefined;
}

export async function loadPlaywright(customPath, env = process.env) {
  const entry = resolvePlaywrightEntryPath(customPath, env);
  if (!entry) {
    throw new Error(
      "Playwright not found. Install playwright (`pnpm add -D playwright` or `npm i -g playwright`) or set PLAYWRIGHT_MODULE_PATH=/path/to/playwright/index.js.",
    );
  }
  const mod = await import(pathToFileURL(entry).href);
  const pw = mod.default ?? mod;
  if (!pw?.chromium) {
    throw new Error(
      `Loaded Playwright module at ${entry} has no chromium export.`,
    );
  }
  return { playwright: pw, entryPath: entry };
}

/**
 * Resolve a system Chrome/Chromium/Edge binary when PLAYWRIGHT_CHROMIUM_EXECUTABLE
 * or a standard OS browser path exists; returns `undefined` to let Playwright
 * fall back to its own bundled Chromium.
 */
export function resolveChromiumExecutable(customPath, env = process.env) {
  const explicit =
    String(customPath || "").trim() ||
    String(env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || "").trim();
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new Error(`Chromium executable not found: ${explicit}`);
    }
    return explicit;
  }

  const localAppData = env.LOCALAPPDATA || "";
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            ...(localAppData
              ? [
                  path.join(
                    localAppData,
                    "Google",
                    "Chrome",
                    "Application",
                    "chrome.exe",
                  ),
                ]
              : []),
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
            "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
          ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Load a grounding manifest in either JSON (`{ suite, seed, items: [...] }`)
 * or JSONL (one item per line; converts `[x1, y1, x2, y2]` `bbox` -> `[x, y, w, h]`
 * and honors `absent: true` / `refusal: true`).
 */
export function loadGroundingManifest(manifestPath) {
  const resolved = path.resolve(manifestPath);
  if (!existsSync(resolved)) {
    throw new Error(`Grounding manifest not found: ${resolved}`);
  }
  const raw = readFileSync(resolved, "utf8").trim();
  if (!raw) {
    throw new Error(`Grounding manifest is empty: ${resolved}`);
  }
  if (resolved.endsWith(".jsonl") || !raw.startsWith("{")) {
    const items = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, idx) => {
        const row = JSON.parse(line);
        const isRefusal = row.refusal === true || row.absent === true;
        let coords = [];
        if (Array.isArray(row.box_coordinates)) {
          coords = row.box_coordinates;
        } else if (Array.isArray(row.bbox) && row.bbox.length === 4) {
          const [x1, y1, x2, y2] = row.bbox.map(Number);
          coords = [x1, y1, x2 - x1, y2 - y1];
        }
        return {
          idx: row.idx ?? idx,
          id: String(row.id ?? `sample_${idx}`),
          jpeg: row.jpeg,
          jpeg_path: row.jpeg_path ?? row.image_path ?? row.image,
          origW: Number(row.origW ?? row.width ?? row.shotW),
          origH: Number(row.origH ?? row.height ?? row.shotH),
          instruction:
            typeof (row.instruction ?? row.prompt) === "string"
              ? (row.instruction ?? row.prompt)
              : "",
          box_type: String(row.box_type ?? (isRefusal ? "refusal" : "bbox")),
          box_coordinates: coords,
          buckets: Array.isArray(row.buckets) ? row.buckets : [],
        };
      });
    return {
      manifestPath: resolved,
      suite: path.basename(resolved, path.extname(resolved)),
      seed: null,
      items,
    };
  }

  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed.items)) {
    throw new Error(`Manifest ${resolved} is missing an items[] array.`);
  }
  return {
    manifestPath: resolved,
    suite: String(parsed.suite || path.basename(path.dirname(resolved))),
    seed: parsed.seed ?? null,
    items: parsed.items.map((item) => ({
      ...item,
      instruction:
        typeof item?.instruction === "string" ? item.instruction : "",
    })),
  };
}

function isContainedRegularFile(realRoot, candidatePath) {
  if (!candidatePath || !existsSync(candidatePath)) return undefined;
  let realCand;
  try {
    realCand = realpathSync(candidatePath);
    if (!statSync(realCand).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const rel = path.relative(realRoot, realCand);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return realCand;
}

/**
 * Portably locate an item's JPEG image while strictly confining reads inside
 * `manifestDir` (blocks path traversal, foreign host file reads, and symlinks
 * pointing outside the manifest directory).
 */
export function resolveManifestImagePath(manifestPath, item) {
  const rawPath = item?.jpeg_path || item?.image_path || item?.image;
  if (!rawPath || typeof rawPath !== "string") {
    return undefined;
  }
  const manifestDir = path.dirname(path.resolve(manifestPath));
  if (!existsSync(manifestDir)) {
    return undefined;
  }
  const realManifestDir = realpathSync(manifestDir);

  // 1. Verbatim path only if strictly contained under manifestDir.
  const direct = isContainedRegularFile(realManifestDir, rawPath);
  if (direct) return direct;

  // 2. Relative path resolved against manifestDir (confined).
  if (!path.isAbsolute(rawPath)) {
    const relCandidate = isContainedRegularFile(
      realManifestDir,
      path.resolve(realManifestDir, rawPath),
    );
    if (relCandidate) return relCandidate;
  }

  // 3. Relocated cross-machine absolute path -> basename lookup under manifestDir.
  const baseName = path.basename(rawPath.replace(/\\/g, "/"));
  if (!baseName || baseName === "." || baseName === "..") {
    return undefined;
  }
  for (const subdir of ["jpegs", "images", ""]) {
    const candidate = subdir
      ? path.join(realManifestDir, subdir, baseName)
      : path.join(realManifestDir, baseName);
    const confined = isContainedRegularFile(realManifestDir, candidate);
    if (confined) return confined;
  }
  return undefined;
}

export function loadItemJpegBuffer(manifestPath, item) {
  if (typeof item.jpeg === "string" && item.jpeg.length > 0) {
    return Buffer.from(item.jpeg, "base64");
  }
  const imgPath = resolveManifestImagePath(manifestPath, item);
  if (!imgPath) {
    throw new Error(
      `Could not find confined JPEG for item "${item.id}" (referenced "${item.jpeg_path || item.image_path || ""}" under ${path.dirname(path.resolve(manifestPath))}).`,
    );
  }
  return readFileSync(imgPath);
}

/**
 * Exact Wilson 95% binomial confidence interval in percentage points `[lo, hi]`.
 */
export function wilsonCi95(passed, total, z = 1.959963984540054) {
  if (
    !Number.isFinite(passed) ||
    !Number.isFinite(total) ||
    !Number.isFinite(z) ||
    total <= 0
  ) {
    return [0, 0];
  }
  const p = clamp(passed / total, 0, 1);
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return [
    Number(Math.max(0, (center - half) * 100).toFixed(1)),
    Number(Math.min(100, (center + half) * 100).toFixed(1)),
  ];
}

function logGamma(z) {
  // Lanczos approximation (g = 7, n = 9) accurate to ~1e-13.
  const coeffs = [
    0.9999999999998099, 676.5203681218851, -1259.1392167224028,
    771.3234287776531, -176.6150291621406, 12.507343278686905,
    -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  let x = coeffs[0];
  const zm1 = z - 1;
  for (let i = 1; i < coeffs.length; i += 1) {
    x += coeffs[i] / (zm1 + i);
  }
  const t = zm1 + 7.5;
  return (
    0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x)
  );
}

/**
 * Exact two-sided binomial paired McNemar test over matched item IDs.
 */
export function pairedMcNemarExact(refMap, targetMap) {
  if (!refMap || !targetMap) {
    return { nPaired: 0, refOnly: 0, targetOnly: 0, net: 0, p: 1.0 };
  }
  let nPaired = 0;
  let refOnly = 0;
  let targetOnly = 0;
  for (const [id, refOk] of Object.entries(refMap)) {
    if (!Object.prototype.hasOwnProperty.call(targetMap, id)) continue;
    nPaired += 1;
    const refFlag = Boolean(refOk);
    const tgtFlag = Boolean(targetMap[id]);
    if (refFlag && !tgtFlag) refOnly += 1;
    else if (!refFlag && tgtFlag) targetOnly += 1;
  }
  const n = refOnly + targetOnly;
  if (n === 0) {
    return { nPaired, refOnly: 0, targetOnly: 0, net: 0, p: 1.0 };
  }
  const m = Math.min(refOnly, targetOnly);
  const logHalfN = -n * Math.log(2);
  let tail = 0;
  for (let i = 0; i <= m; i += 1) {
    const logProb =
      logGamma(n + 1) - logGamma(i + 1) - logGamma(n - i + 1) + logHalfN;
    tail += Math.exp(logProb);
  }
  return {
    nPaired,
    refOnly,
    targetOnly,
    net: targetOnly - refOnly,
    p: Math.min(1.0, 2.0 * tail),
  };
}

/** Classify a turn independently of the label. A clarification or an
 * unverified completion cannot earn credit for deliberate restraint. */
export function groundingOutcome(turn, clicks, actions) {
  if (clicks > 0) return "point";
  if (
    !turn ||
    turn.parseErrors?.length ||
    turn.errorCode ||
    turn.cancelledReason
  )
    return "error";
  if (turn.status === "paused") {
    if (turn.reason === "needs_clarification") return "clarification";
    if (turn.reason === "target_not_found" && actions === 0) return "refusal";
  }
  return turn.ok && turn.status === "completed" ? "no_action" : "error";
}

/**
 * Official OSWorld-G / ScreenSpot-Pro point-in-bbox / point-in-polygon / refusal scorer.
 * For `refusal`, callers may pass `options.abstained` (default `true` for pure geometric
 * scoring) so failed/errored turns are never credited as valid refusals.
 */
export function officialGroundingScore(point, sample, options = {}) {
  if (!sample) return false;
  const btype = sample.box_type;
  const coords = sample.box_coordinates;
  if (btype === "refusal") {
    if (options.abstained === false) return false;
    if (!point) return true;
    return point[0] < 0 && point[1] < 0;
  }
  if (!point || point[0] < 0 || point[1] < 0) return false;
  if (!Array.isArray(coords)) return false;
  if (btype === "bbox") {
    if (coords.length < 4) return false;
    const [x, y, w, h] = coords;
    return (
      point[0] >= x && point[0] <= x + w && point[1] >= y && point[1] <= y + h
    );
  }
  if (btype === "polygon") {
    if (coords.length < 6) return false;
    const [px, py] = point;
    const n = Math.floor(coords.length / 2);
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = coords[i * 2];
      const yi = coords[i * 2 + 1];
      const xj = coords[j * 2];
      const yj = coords[j * 2 + 1];
      if (
        yi > py !== yj > py &&
        px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
      ) {
        inside = !inside;
      }
    }
    return inside;
  }
  return false;
}

export function validateSafeTag(tag) {
  const trimmed = String(tag || "").trim();
  if (
    !trimmed ||
    !/^[A-Za-z0-9._-]+$/.test(trimmed) ||
    trimmed.includes("..")
  ) {
    throw new Error(
      `Invalid --tag "${tag}": use only letters, digits, '.', '_', and '-' (no path separators or '..').`,
    );
  }
  return trimmed;
}
