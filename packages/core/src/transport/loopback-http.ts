import http from "node:http";
import { Readable } from "node:stream";

export type LoopbackHttpErrorCode =
  | "LOOPBACK_URL_INVALID"
  | "LOOPBACK_NON_LOCAL_HOST"
  | "LOOPBACK_REDIRECT_DENIED"
  | "LOOPBACK_REQUEST_FAILED"
  | "LOOPBACK_ABORTED";

export class LoopbackHttpError extends Error {
  readonly code: LoopbackHttpErrorCode;

  constructor(code: LoopbackHttpErrorCode, message: string) {
    super(message);
    this.name = "LoopbackHttpError";
    this.code = code;
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const HEADER_SAFE_RE = /^[\x20-\x7e]+$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Strictly validates that `rawUrl` is a plain `http://` loopback URL with no
 * embedded credentials, query string, or hash fragment.
 */
export function parseLoopbackHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LoopbackHttpError(
      "LOOPBACK_URL_INVALID",
      "Invalid loopback URL syntax",
    );
  }
  if (parsed.protocol !== "http:") {
    throw new LoopbackHttpError(
      "LOOPBACK_URL_INVALID",
      "Loopback sidecar URL must use http:",
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new LoopbackHttpError(
      "LOOPBACK_URL_INVALID",
      "Loopback sidecar URL must not contain credentials",
    );
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new LoopbackHttpError(
      "LOOPBACK_URL_INVALID",
      "Loopback sidecar URL must not contain query or fragment",
    );
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new LoopbackHttpError(
      "LOOPBACK_NON_LOCAL_HOST",
      "Sidecar URL hostname is not a loopback interface",
    );
  }
  return parsed;
}

/**
 * Validates a loopback sidecar origin or `/v1` URL and returns a canonical
 * `http://<loopback>:<port>/v1` base URL without duplicate `/v1` segments.
 */
export function normalizeLoopbackApiV1BaseUrl(rawUrl: string): string {
  const parsed = parseLoopbackHttpUrl(rawUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const v1Path =
    cleanPath === "" || cleanPath === "/"
      ? "/v1"
      : cleanPath.endsWith("/v1")
        ? cleanPath
        : `${cleanPath}/v1`;
  return `${parsed.protocol}//${parsed.host}${v1Path}`;
}

async function serializeRequestBody(
  body: unknown,
  headers: Record<string, string>,
): Promise<Buffer | undefined> {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const encoded = new Response(body);
    const contentType = encoded.headers.get("content-type");
    if (contentType && !headers["content-type"]) {
      headers["content-type"] = contentType;
    }
    const ab = await encoded.arrayBuffer();
    return Buffer.from(ab);
  }
  throw new LoopbackHttpError(
    "LOOPBACK_REQUEST_FAILED",
    "Unsupported loopback request body type",
  );
}

/**
 * Direct loopback-only `fetch`-compatible function using `node:http` with:
 * - Zero proxy inheritance (`agent: false`)
 * - Pinned loopback IP resolution (`localhost` -> `127.0.0.1`, blocking DNS rebinding)
 * - Zero HTTP redirect following (any `3xx` response fails closed)
 */
export async function loopbackFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const target = parseLoopbackHttpUrl(rawUrl);
  const signal = init?.signal;
  if (signal?.aborted) {
    throw new LoopbackHttpError("LOOPBACK_ABORTED", "Request aborted");
  }

  const normalizedHeaders: Record<string, string> = {};
  if (init?.headers) {
    const entries =
      init.headers instanceof Headers
        ? Array.from(init.headers.entries())
        : Array.isArray(init.headers)
          ? init.headers
          : Object.entries(init.headers);
    for (const [rawName, rawVal] of entries) {
      if (rawVal === undefined) continue;
      const name = rawName.trim().toLowerCase();
      const val = String(rawVal);
      if (!HEADER_NAME_RE.test(name) || !HEADER_SAFE_RE.test(val)) {
        throw new LoopbackHttpError(
          "LOOPBACK_REQUEST_FAILED",
          "Invalid HTTP header name or value",
        );
      }
      normalizedHeaders[name] = val;
    }
  }

  const bodyBuffer = await serializeRequestBody(init?.body, normalizedHeaders);
  // Multipart encoding yields before the request has an abort listener.
  // Discard audio if its owner muted or rotated the recording meanwhile.
  if (signal?.aborted) {
    throw new LoopbackHttpError("LOOPBACK_ABORTED", "Request aborted");
  }
  if (bodyBuffer && !normalizedHeaders["content-length"]) {
    normalizedHeaders["content-length"] = String(bodyBuffer.byteLength);
  }

  const hostLower = target.hostname.toLowerCase();
  const connectHost =
    hostLower === "::1" || hostLower === "[::1]" ? "::1" : "127.0.0.1";
  const connectPort = target.port.length > 0 ? Number(target.port) : 80;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const req = http.request(
      {
        protocol: "http:",
        host: connectHost,
        port: connectPort,
        method: init?.method ?? "GET",
        path: target.pathname || "/",
        headers: {
          host: target.host,
          ...normalizedHeaders,
        },
        agent: false,
      },
      (res) => {
        if (settled || signal?.aborted) {
          res.destroy();
          fail(new LoopbackHttpError("LOOPBACK_ABORTED", "Request aborted"));
          return;
        }
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          fail(
            new LoopbackHttpError(
              "LOOPBACK_REDIRECT_DENIED",
              `Refused HTTP ${status} redirect from loopback sidecar`,
            ),
          );
          return;
        }

        // This callback runs outside the Promise constructor. A malformed
        // response or a disturbed stream must fail only this request.
        try {
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (typeof value === "string") headers.set(name, value);
            else if (Array.isArray(value)) {
              for (const item of value) headers.append(name, item);
            }
          }
          const noBody =
            status === 204 ||
            status === 205 ||
            init?.method?.toUpperCase() === "HEAD";
          const body = noBody
            ? null
            : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
          const response = new Response(body, {
            status,
            statusText: res.statusMessage ?? "",
            headers,
          });
          // Transfer cancellation to the body only after the web stream
          // has a reader for errors. Bodyless responses still need draining.
          signal?.removeEventListener("abort", onAbort);
          if (!body) res.resume();
          else if (signal) {
            const onStreamAbort = () => {
              res.destroy(
                new LoopbackHttpError("LOOPBACK_ABORTED", "Stream aborted"),
              );
            };
            signal.addEventListener("abort", onStreamAbort, { once: true });
            res.once("close", () =>
              signal.removeEventListener("abort", onStreamAbort),
            );
          }
          settled = true;
          resolve(response);
        } catch {
          res.destroy();
          fail(
            new LoopbackHttpError(
              "LOOPBACK_REQUEST_FAILED",
              "Invalid loopback HTTP response",
            ),
          );
        }
      },
    );

    const onAbort = (): void => {
      req.destroy();
      fail(new LoopbackHttpError("LOOPBACK_ABORTED", "Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", () => {
      fail(
        new LoopbackHttpError(
          "LOOPBACK_REQUEST_FAILED",
          "Loopback HTTP connection failed",
        ),
      );
    });

    if (bodyBuffer && bodyBuffer.byteLength > 0) {
      req.end(bodyBuffer);
    } else {
      req.end();
    }
  });
}
