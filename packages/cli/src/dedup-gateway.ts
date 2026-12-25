import http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";
import {
  SessionBlobCache,
  hydrateDedupRequest,
  type DedupRequestBody,
} from "@linger-skydive/core";

export interface DedupGatewayOptions {
  readonly upstreamBaseUrl: string;
  readonly host?: string;
  readonly port?: number;
  readonly maxSessions?: number;
  readonly maxImagesPerSession?: number;
  readonly sessionTtlMs?: number;
  readonly fetchFn?: typeof fetch;
}

export interface DedupGatewayHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly cache: SessionBlobCache;
  readonly close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function normalizeUpstreamRoot(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("--upstream requires a valid HTTP(S) base URL");
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported upstream protocol: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function readRequestBody(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function isLoopbackHostname(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase();
  if (!raw) return false;
  const lower =
    raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (lower.includes("[") || lower.includes("]")) return false;
  if (lower === "localhost" || lower === "::1") return true;
  if (lower.endsWith(".localhost") && !lower.startsWith(".")) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(lower) && net.isIPv4(lower)) return true;
  return false;
}

function parseStrictHostAuthority(
  rawHost: string,
): { readonly hostOnly: string; readonly valid: boolean } {
  const trimmed = rawHost.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return { hostOnly: "", valid: false };
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) {
      return { hostOnly: "", valid: false };
    }
    const innerIp = trimmed.slice(1, closeIdx);
    if (!net.isIPv6(innerIp)) {
      return { hostOnly: "", valid: false };
    }
    const hostOnly = trimmed.slice(0, closeIdx + 1);
    const suffix = trimmed.slice(closeIdx + 1);
    if (suffix !== "") {
      if (!/^:\d+$/.test(suffix)) {
        return { hostOnly: "", valid: false };
      }
      const port = Number(suffix.slice(1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { hostOnly: "", valid: false };
      }
    }
    return { hostOnly, valid: true };
  }
  const parts = trimmed.split(":");
  if (parts.length > 2) {
    return { hostOnly: "", valid: false };
  }
  const hostOnly = parts[0] ?? "";
  if (!hostOnly) {
    return { hostOnly: "", valid: false };
  }
  if (parts.length === 2) {
    const portStr = parts[1] ?? "";
    if (!/^\d+$/.test(portStr)) {
      return { hostOnly: "", valid: false };
    }
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { hostOnly: "", valid: false };
    }
  }
  return { hostOnly, valid: true };
}

export function validateGatewayRequestSecurity(
  req: Pick<http.IncomingMessage, "url" | "headers">,
  boundHost: string,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly error: string } {
  const rawUrl = req.url ?? "/";
  if (
    !rawUrl.startsWith("/") ||
    rawUrl.startsWith("//") ||
    rawUrl.includes("\\")
  ) {
    return { ok: false, status: 400, error: "invalid_request_path" };
  }

  const secFetchSiteHeader = req.headers["sec-fetch-site"];
  if (secFetchSiteHeader !== undefined) {
    const values = Array.isArray(secFetchSiteHeader)
      ? secFetchSiteHeader
      : [secFetchSiteHeader];
    const site = values.length === 1 ? values[0]?.trim().toLowerCase() : "";
    if (site !== "same-origin" && site !== "none") {
      return { ok: false, status: 403, error: "forbidden_sec_fetch_site" };
    }
  }

  const originHeader = req.headers.origin;
  if (Array.isArray(originHeader) && originHeader.length > 1) {
    return { ok: false, status: 403, error: "forbidden_origin" };
  }
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (origin !== undefined) {
    try {
      const parsedOrigin = new URL(origin);
      if (
        (parsedOrigin.protocol !== "http:" &&
          parsedOrigin.protocol !== "https:") ||
        !isLoopbackHostname(parsedOrigin.hostname)
      ) {
        return { ok: false, status: 403, error: "forbidden_origin" };
      }
    } catch {
      return { ok: false, status: 403, error: "forbidden_origin" };
    }
  }

  const hostHeader = req.headers.host;
  if (Array.isArray(hostHeader) && hostHeader.length > 1) {
    return { ok: false, status: 403, error: "forbidden_host" };
  }
  const rawHost = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.trim();
  if (!rawHost) {
    return { ok: false, status: 403, error: "forbidden_host" };
  }
  const parsedHost = parseStrictHostAuthority(rawHost);
  if (!parsedHost.valid) {
    return { ok: false, status: 403, error: "forbidden_host" };
  }

  const normalizedBound = boundHost.trim().toLowerCase();
  const bareBound = normalizedBound.replace(/^\[|\]$/g, "");
  const bareHost = parsedHost.hostOnly.replace(/^\[|\]$/g, "").toLowerCase();

  if (isLoopbackHostname(normalizedBound)) {
    if (!isLoopbackHostname(parsedHost.hostOnly)) {
      return { ok: false, status: 403, error: "forbidden_host" };
    }
  } else if (
    normalizedBound === "0.0.0.0" ||
    normalizedBound === "::" ||
    normalizedBound === "[::]"
  ) {
    if (!isLoopbackHostname(parsedHost.hostOnly) && net.isIP(bareHost) === 0) {
      return { ok: false, status: 403, error: "forbidden_host" };
    }
  } else if (
    bareHost !== bareBound &&
    !isLoopbackHostname(parsedHost.hostOnly)
  ) {
    return { ok: false, status: 403, error: "forbidden_host" };
  }

  return { ok: true };
}

function resolveUpstreamTargetUrl(
  upstreamBase: string,
  reqUrl: string,
): string {
  if (!reqUrl.startsWith("/") || reqUrl.startsWith("//")) {
    throw new Error("invalid_request_path");
  }
  const upstreamParsed = new URL(upstreamBase);
  const baseEndsWithV1 = /\/v1$/i.test(upstreamBase);
  const pathAndQuery = reqUrl;
  const candidate =
    baseEndsWithV1 && /^\/v1(\/|$|\?)/i.test(pathAndQuery)
      ? `${upstreamBase}${pathAndQuery.slice(3) || "/"}`
      : `${upstreamBase}${pathAndQuery}`;
  const resolved = new URL(candidate);
  if (resolved.origin !== upstreamParsed.origin) {
    throw new Error("upstream_origin_mismatch");
  }
  return resolved.toString();
}

function extractSessionId(req: http.IncomingMessage): string {
  const raw = req.headers["x-linger-skydive-session-id"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = val?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "default";
}

export async function startDedupGatewayServer(
  options: DedupGatewayOptions,
): Promise<DedupGatewayHandle> {
  const upstreamBase = normalizeUpstreamRoot(options.upstreamBaseUrl);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 18792;
  const fetchFn = options.fetchFn ?? fetch;

  const cache = new SessionBlobCache({
    maxSessions: options.maxSessions,
    maxImagesPerSession: options.maxImagesPerSession,
    sessionTtlMs: options.sessionTtlMs,
  });

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const sec = validateGatewayRequestSecurity(req, host);
    if (!sec.ok) {
      res.writeHead(sec.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: sec.error }));
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?", 1)[0] ?? "/";

    if (method === "GET" && pathname === "/health") {
      const payload = JSON.stringify({
        ok: true,
        service: "linger-skydive-dedup-gateway",
        sessions: cache.sessionCount,
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody =
        method === "GET" || method === "HEAD"
          ? Buffer.alloc(0)
          : await readRequestBody(req);
    } catch (err) {
      const status =
        err instanceof Error && err.message === "payload_too_large" ? 413 : 400;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request_body" }));
      return;
    }

    let outgoingBody: Buffer | undefined =
      rawBody.byteLength > 0 ? rawBody : undefined;

    if (
      method === "POST" &&
      (pathname === "/v1/chat/completions" || pathname === "/chat/completions")
    ) {
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawBody.toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }

      if (
        parsedBody &&
        typeof parsedBody === "object" &&
        !Array.isArray(parsedBody) &&
        Array.isArray((parsedBody as { readonly messages?: unknown }).messages)
      ) {
        const sessionId = extractSessionId(req);
        const hydrated = hydrateDedupRequest(
          cache,
          sessionId,
          parsedBody as DedupRequestBody,
        );
        if (!hydrated.ok) {
          const errPayload = JSON.stringify({
            error: "missing_frame_blobs",
            missingKeys: hydrated.missingKeys,
          });
          res.writeHead(409, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(errPayload),
          });
          res.end(errPayload);
          return;
        }
        outgoingBody = Buffer.from(JSON.stringify(hydrated.body), "utf8");
      }
    }

    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
      forwardHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    if (outgoingBody && !forwardHeaders["content-type"]) {
      forwardHeaders["content-type"] = "application/json";
    }

    const controller = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const targetUrl = resolveUpstreamTargetUrl(upstreamBase, rawUrl);
      const upstreamResp = await fetchFn(targetUrl, {
        method,
        headers: forwardHeaders,
        ...(outgoingBody ? { body: new Uint8Array(outgoingBody) } : {}),
        signal: controller.signal,
      });

      const respHeaders: Record<string, string> = {};
      upstreamResp.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
          respHeaders[key] = value;
        }
      });
      res.writeHead(upstreamResp.status, respHeaders);

      if (!upstreamResp.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstreamResp.body);
      nodeStream.on("error", () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "upstream_unreachable",
            detail: err instanceof Error ? err.message : String(err),
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort =
    typeof addr === "object" && addr !== null ? addr.port : requestedPort;
  const boundHost = host.includes(":") ? `[${host}]` : host;
  const baseV1Url = `http://${boundHost}:${String(actualPort)}/v1`;

  return {
    url: baseV1Url,
    host,
    port: actualPort,
    cache,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export function parseDedupGatewayOptions(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DedupGatewayOptions {
  let upstream = env.SKYDIVE_UPSTREAM_URL?.trim() ?? "";
  let host = "127.0.0.1";
  let port = 18792;
  let maxSessions = 64;
  let maxImagesPerSession = 128;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const next = args[i + 1];
    if (arg === "--upstream" && next) {
      upstream = next;
      i += 1;
    } else if (arg === "--host" && next) {
      host = next;
      i += 1;
    } else if (arg === "--port" && next) {
      const n = Number(next);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error(`Invalid --port: ${next}`);
      }
      port = n;
      i += 1;
    } else if (arg === "--max-sessions" && next) {
      maxSessions = Math.max(1, Math.floor(Number(next) || 64));
      i += 1;
    } else if (arg === "--max-images" && next) {
      maxImagesPerSession = Math.max(1, Math.floor(Number(next) || 128));
      i += 1;
    }
  }

  if (!upstream) {
    throw new Error(
      "dedup-gateway requires --upstream <http(s)://host:port/v1>",
    );
  }

  return {
    upstreamBaseUrl: upstream,
    host,
    port,
    maxSessions,
    maxImagesPerSession,
  };
}

export async function runDedupGateway(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const opts = parseDedupGatewayOptions(args, env);
  const handle = await startDedupGatewayServer(opts);
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      event: "skydive.dedup_gateway.listening",
      url: handle.url,
      upstream: opts.upstreamBaseUrl,
    })}\n`,
  );

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      void handle.close().then(resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
