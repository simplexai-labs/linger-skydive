/**
 * Zero-dependency 1-shot coordinate-space auto-calibration for BYOK VLMs.
 *
 * Generates a compact (~4 KB) deterministic 1920x1080 PNG containing a single
 * high-contrast 121x121 red square centered at pixel `(1536, 864)` — which maps
 * to `(800, 800)` in normalized `0..1000` space. Because the horizontal target
 * regions `[700..900]` (norm1000) and `[1376..1696]` (pixels) are disjoint by
 * 476+ units, a single neutral vision probe reliably classifies any unknown or
 * custom-aliased VLM without maintaining a hardcoded model-name allowlist.
 */
import { deflateSync } from "node:zlib";
import type { ResolvedCoordinateSpace } from "./composition.js";

export const CALIBRATION_IMAGE_WIDTH = 1920;
export const CALIBRATION_IMAGE_HEIGHT = 1080;
export const CALIBRATION_TARGET_PIXELS: readonly [number, number] = [1536, 864];
export const CALIBRATION_TARGET_NORM1000: readonly [number, number] = [
  800, 800,
];
const CALIBRATION_SQUARE_HALF_SIZE = 60;
const MAX_CALIBRATION_TEXT_LEN = 8192;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

let cachedCalibrationPng: Buffer | undefined;
let cachedCalibrationDataUrl: string | undefined;

/**
 * Returns a fresh copy of the deterministic 1920x1080 calibration PNG bytes
 * (white canvas with a 121x121 solid red `#E61919` square centered at `(1536, 864)`).
 */
export function buildCoordinateCalibrationPng(): Buffer {
  if (!cachedCalibrationPng) {
    const width = CALIBRATION_IMAGE_WIDTH;
    const height = CALIBRATION_IMAGE_HEIGHT;
    const [cx, cy] = CALIBRATION_TARGET_PIXELS;
    const xMin = cx - CALIBRATION_SQUARE_HALF_SIZE;
    const xMax = cx + CALIBRATION_SQUARE_HALF_SIZE;
    const yMin = cy - CALIBRATION_SQUARE_HALF_SIZE;
    const yMax = cy + CALIBRATION_SQUARE_HALF_SIZE;

    // 1 filter byte + 3 RGB bytes per pixel per scanline.
    const stride = 1 + width * 3;
    const whiteRow = Buffer.alloc(stride, 0xff);
    whiteRow[0] = 0; // PNG filter type: None

    const squareRow = Buffer.from(whiteRow);
    for (let x = xMin; x <= xMax; x += 1) {
      const offset = 1 + x * 3;
      squareRow[offset] = 0xe6;
      squareRow[offset + 1] = 0x19;
      squareRow[offset + 2] = 0x19;
    }

    const raw = Buffer.allocUnsafe(stride * height);
    for (let y = 0; y < height; y += 1) {
      const src = y >= yMin && y <= yMax ? squareRow : whiteRow;
      src.copy(raw, y * stride);
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type: Truecolor RGB
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace

    const idat = deflateSync(raw, { level: 6 });
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    cachedCalibrationPng = Buffer.concat([
      signature,
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", idat),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
  }
  return Buffer.from(cachedCalibrationPng);
}

/**
 * Returns the cached `data:image/png;base64,...` URI for the calibration PNG.
 */
export function buildCoordinateCalibrationPngDataUrl(): string {
  if (!cachedCalibrationDataUrl) {
    cachedCalibrationDataUrl = `data:image/png;base64,${buildCoordinateCalibrationPng().toString("base64")}`;
  }
  return cachedCalibrationDataUrl;
}

const THINK_BLOCK_RE =
  /<(?:think|thinking|reasoning)>[\s\S]*?<\/(?:think|thinking|reasoning)>/gi;
const THINK_OPEN_TAIL_RE = /<(?:think|thinking|reasoning)>[\s\S]*$/i;
const POINT_TAG_GLOBAL_RE =
  /<[|\uFF5C]point[|\uFF5C]>\s*(?:[[({]+\s*)?(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)(?:\s*[\])}]+)?\s*<(?:\/[|\uFF5C]|[|\uFF5C]\/)point[|\uFF5C]>/gi;
// Linear-time separator: `(?:\s*,\s*|\s+)` avoids nested `\s*` + `\s+` backtracking.
const PAIR_GLOBAL_RE =
  /(?:^|[^\d.-])(\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(\d+(?:\.\d+)?)(?=$|[^\d.])/g;

/**
 * Extracts a single `(x, y)` numeric coordinate pair from a calibration reply
 * (supporting bare `x y`, `click x y`, `[x, y]`, `(x, y)`, and native point
 * tags such as `<|point|>[[800,800]]<|/point|>`). Strips inline `<think>`
 * blocks, caps untrusted input length to guarantee linear-time matching, and
 * prefers the last pair matching a valid calibration target box over leading
 * image-dimension (`1920 1080`) or range (`0 1000`) mentions.
 */
export function extractCalibrationPoint(
  rawText: string,
): readonly [number, number] | undefined {
  const bounded = rawText.slice(0, MAX_CALIBRATION_TEXT_LEN);
  const cleaned = bounded
    .replace(THINK_BLOCK_RE, " ")
    .replace(THINK_OPEN_TAIL_RE, " ")
    .trim();
  if (!cleaned) return undefined;

  let lastTaggedMatch: readonly [number, number] | undefined;
  for (const tagMatch of cleaned.matchAll(POINT_TAG_GLOBAL_RE)) {
    const x = Number(tagMatch[1]);
    const y = Number(tagMatch[2]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      lastTaggedMatch = [x, y];
    }
  }
  if (lastTaggedMatch) return lastTaggedMatch;

  let lastClassified: readonly [number, number] | undefined;
  let lastNonDimension: readonly [number, number] | undefined;
  let dimensionFallback: readonly [number, number] | undefined;

  for (const match of cleaned.matchAll(PAIR_GLOBAL_RE)) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x === CALIBRATION_IMAGE_WIDTH && y === CALIBRATION_IMAGE_HEIGHT) {
      dimensionFallback = [x, y];
      continue;
    }
    lastNonDimension = [x, y];
    if (classifyCalibratedCoordinatePoint(x, y) !== undefined) {
      lastClassified = [x, y];
    }
  }
  return lastClassified ?? lastNonDimension ?? dimensionFallback;
}

/**
 * Classifies a returned `(x, y)` coordinate against the disjoint calibration
 * target boxes (`[700..900] x [700..900]` -> `norm1000`,
 * `[1376..1696] x [704..1024]` -> `pixels`). Returns `undefined` when outside
 * both boxes so callers fall back cleanly to default resolution.
 */
export function classifyCalibratedCoordinatePoint(
  x: number,
  y: number,
): ResolvedCoordinateSpace | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const [nx, ny] = CALIBRATION_TARGET_NORM1000;
  if (Math.abs(x - nx) <= 100 && Math.abs(y - ny) <= 100) {
    return "norm1000";
  }
  const [px, py] = CALIBRATION_TARGET_PIXELS;
  if (Math.abs(x - px) <= 160 && Math.abs(y - py) <= 160) {
    return "pixels";
  }
  return undefined;
}

export interface ProbeCoordinateSpaceOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  /** Optional explicit chat completions path (defaults to `/chat/completions`). */
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface ProbeCoordinateSpaceResult {
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly rawPoint?: readonly [number, number];
  readonly rawText?: string;
  readonly elapsedMs: number;
  readonly error?: string;
}

function resolveProbeEndpointUrl(baseUrl: string, endpoint?: string): string {
  const parsed = new URL(baseUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported calibration URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Calibration URL must not embed credentials");
  }
  const rawSuffix = endpoint?.trim() || "/chat/completions";
  if (
    !rawSuffix.startsWith("/") ||
    rawSuffix.startsWith("//") ||
    /[?#\s\\]/.test(rawSuffix) ||
    rawSuffix.length > 256
  ) {
    throw new Error("Invalid calibration endpoint path");
  }
  const suffix = rawSuffix.replace(/\/+$/, "") || "/chat/completions";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = basePath.endsWith(suffix)
    ? basePath
    : `${basePath}${suffix}`;
  return parsed.toString();
}

function sanitizeProbeError(message: string, apiKey?: string): string {
  let out = message;
  const trimmedKey = apiKey?.replace(/[\r\n]+/g, "").trim();
  if (trimmedKey) {
    out = out.split(trimmedKey).join("[REDACTED]");
  }
  out = out.replace(
    /([?&](?:api[_-]?key|key|token|access_token|secret)=)[^&\s]+/gi,
    "$1[REDACTED]",
  );
  return out;
}

function extractChatCompletionText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { readonly choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0] as
    | {
        readonly message?: {
          readonly content?: unknown;
        };
      }
    | undefined;
  const content = first?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (
          part &&
          typeof part === "object" &&
          typeof (part as { readonly text?: unknown }).text === "string"
        ) {
          return (part as { readonly text: string }).text;
        }
        return "";
      })
      .join(" ")
      .trim();
  }
  return "";
}

/**
 * Probes an OpenAI-compatible vision endpoint with the 4 KB synthetic
 * 1920x1080 calibration image to empirically determine whether the model
 * natively outputs `norm1000` (`0..1000`) or raw `pixels` coordinates.
 *
 * Never throws: network, URL validation, timeout, HTTP, or parse errors return
 * `{ elapsedMs, error }` with credentials redacted.
 */
export async function probeModelCoordinateSpace(
  options: ProbeCoordinateSpaceOptions,
): Promise<ProbeCoordinateSpaceResult> {
  const startedAt = Date.now();
  const fetchFn = options.fetchFn ?? fetch;
  const cleanApiKey = options.apiKey?.replace(/[\r\n]+/g, "").trim();

  let url: string;
  try {
    url = resolveProbeEndpointUrl(options.baseUrl, options.endpoint);
  } catch (err) {
    return {
      elapsedMs: Math.max(0, Date.now() - startedAt),
      error: sanitizeProbeError(
        err instanceof Error ? err.message : String(err),
        cleanApiKey,
      ),
    };
  }

  const timeoutMs = Math.max(500, options.timeoutMs ?? 15_000);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (cleanApiKey) {
    headers.Authorization = `Bearer ${cleanApiKey}`;
  }

  const baseBody = {
    model: options.model.trim(),
    max_tokens: 128,
    temperature: 0,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: buildCoordinateCalibrationPngDataUrl() },
          },
          {
            type: "text",
            text: "Locate the center of the solid red square in this image. Reply ONLY with two numbers: x y",
          },
        ],
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return { elapsedMs: 0, error: "aborted" };
    }
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    const send = (body: Record<string, unknown>) =>
      fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

    let response = await send({ ...baseBody, reasoning_effort: "none" });
    if (response.status === 400) {
      // Some OpenAI-compatible gateways reject `reasoning_effort: "none"`.
      await response.body?.cancel().catch(() => {});
      response = await send(baseBody);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {
        elapsedMs: Math.max(0, Date.now() - startedAt),
        error: `HTTP ${String(response.status)}`,
      };
    }
    const json: unknown = await response.json();
    const rawText = extractChatCompletionText(json)
      .slice(0, MAX_CALIBRATION_TEXT_LEN)
      .trim();
    const rawPoint = extractCalibrationPoint(rawText);
    const coordinateSpace = rawPoint
      ? classifyCalibratedCoordinatePoint(rawPoint[0], rawPoint[1])
      : undefined;
    return {
      ...(coordinateSpace ? { coordinateSpace } : {}),
      ...(rawPoint ? { rawPoint } : {}),
      ...(rawText ? { rawText } : {}),
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (err) {
    return {
      elapsedMs: Math.max(0, Date.now() - startedAt),
      error: sanitizeProbeError(
        err instanceof Error ? err.message : String(err),
        cleanApiKey,
      ),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}
