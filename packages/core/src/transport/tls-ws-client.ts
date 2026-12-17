import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { isLoopbackHostname } from "./loopback-http.js";
import {
  OPCODE_BINARY,
  OPCODE_CLOSE,
  OPCODE_PING,
  OPCODE_PONG,
  OPCODE_TEXT,
  WebSocketFrameDecoder,
  computeAcceptKey,
  encodeCloseFrame,
  encodeWebSocketFrame,
  parseHttpUpgradeResponse,
} from "./rfc6455.js";

export type TlsWebSocketErrorCode =
  | "ws_invalid_url"
  | "ws_header_invalid"
  | "ws_connect_timeout"
  | "ws_connect_failed"
  | "ws_proxy_failed"
  | "ws_upgrade_invalid"
  | "ws_protocol_error"
  | "ws_send_buffer_exceeded"
  | `ws_http_${number}`;

export class TlsWebSocketError extends Error {
  readonly code: TlsWebSocketErrorCode;
  readonly retryable: boolean;

  constructor(code: TlsWebSocketErrorCode, retryable = false) {
    super(code);
    this.name = "TlsWebSocketError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface TlsWebSocketClientOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly proxyUrl?: string;
  readonly handshakeTimeoutMs?: number;
  readonly maxPayloadBytes?: number;
  readonly maxSendBufferBytes?: number;
  readonly allowInsecureLoopbackWsForTesting?: boolean;
}

const MAX_UPGRADE_HEADER_BYTES = 16 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_SEND_BUFFER_BYTES = 1024 * 1024;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_SAFE_RE = /^[\x20-\x7e]+$/;
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  "host",
  "upgrade",
  "connection",
  "sec-websocket-key",
  "sec-websocket-version",
  "proxy-authorization",
]);

function hasConnectionUpgradeToken(value: string | undefined): boolean {
  if (!value) return false;
  return value
    .split(",")
    .some((token) => token.trim().toLowerCase() === "upgrade");
}

function validateCustomHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Array<readonly [string, string]> {
  if (!headers) return [];
  const validated: Array<readonly [string, string]> = [];
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    const lower = name.toLowerCase();
    if (
      !HEADER_NAME_RE.test(name) ||
      FORBIDDEN_CUSTOM_HEADERS.has(lower) ||
      !HEADER_VALUE_SAFE_RE.test(rawValue)
    ) {
      throw new TlsWebSocketError("ws_header_invalid", false);
    }
    validated.push([name, rawValue]);
  }
  return validated;
}

async function openConnectTunnel(params: {
  readonly proxyUrl: string;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly signal: AbortSignal;
}): Promise<net.Socket | tls.TLSSocket> {
  let proxy: URL;
  try {
    proxy = new URL(params.proxyUrl);
  } catch {
    throw new TlsWebSocketError("ws_proxy_failed", false);
  }
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw new TlsWebSocketError("ws_proxy_failed", false);
  }
  const proxyPort =
    proxy.port.length > 0
      ? Number(proxy.port)
      : proxy.protocol === "https:"
        ? 443
        : 80;
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");

  return new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    let settled = false;
    const sock: net.Socket | tls.TLSSocket =
      proxy.protocol === "https:"
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            servername: net.isIP(proxyHost) ? undefined : proxyHost,
            rejectUnauthorized: true,
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    const fail = (err: TlsWebSocketError): void => {
      if (settled) return;
      settled = true;
      params.signal.removeEventListener("abort", onAbort);
      sock.destroy();
      reject(err);
    };

    const onAbort = (): void => {
      fail(new TlsWebSocketError("ws_connect_timeout", true));
    };
    if (params.signal.aborted) {
      onAbort();
      return;
    }
    params.signal.addEventListener("abort", onAbort, { once: true });

    let headBuf: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      headBuf =
        headBuf.byteLength === 0 ? chunk : Buffer.concat([headBuf, chunk]);
      if (headBuf.byteLength > MAX_UPGRADE_HEADER_BYTES) {
        fail(new TlsWebSocketError("ws_proxy_failed", false));
        return;
      }
      let parsed;
      try {
        parsed = parseHttpUpgradeResponse(headBuf);
      } catch {
        fail(new TlsWebSocketError("ws_proxy_failed", false));
        return;
      }
      if (!parsed) return;
      sock.off("data", onData);
      sock.off("error", onError);
      sock.off("close", onClose);
      params.signal.removeEventListener("abort", onAbort);
      if (parsed.statusCode !== 200 || parsed.remainder.byteLength > 0) {
        settled = true;
        sock.destroy();
        reject(
          new TlsWebSocketError("ws_proxy_failed", parsed.statusCode >= 500),
        );
        return;
      }
      settled = true;
      resolve(sock);
    };
    const onError = (): void => {
      fail(new TlsWebSocketError("ws_proxy_failed", true));
    };
    const onClose = (): void => {
      fail(new TlsWebSocketError("ws_proxy_failed", true));
    };

    sock.on("data", onData);
    sock.once("error", onError);
    sock.once("close", onClose);

    const authorityHost = params.targetHost.includes(":")
      ? `[${params.targetHost}]`
      : params.targetHost;
    const lines = [
      `CONNECT ${authorityHost}:${params.targetPort} HTTP/1.1`,
      `Host: ${authorityHost}:${params.targetPort}`,
    ];
    if (proxy.username.length > 0 || proxy.password.length > 0) {
      const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      const b64 = Buffer.from(creds, "utf8").toString("base64");
      lines.push(`Proxy-Authorization: Basic ${b64}`);
    }
    lines.push("", "");

    const readyEvent =
      proxy.protocol === "https:" ? "secureConnect" : "connect";
    sock.once(readyEvent, () => {
      sock.write(lines.join("\r\n"));
    });
  });
}

/**
 * Zero-dependency RFC6455 WebSocket client over TLS (`wss://`), using fixed
 * diagnostic-safe error codes and bounded `< 200 ms` teardown.
 */
export class TlsWebSocketClient extends EventEmitter {
  readonly #socket: net.Socket | tls.TLSSocket;
  readonly #decoder: WebSocketFrameDecoder;
  readonly #maxSendBufferBytes: number;
  #closing = false;
  #closed = false;

  private constructor(
    socket: net.Socket | tls.TLSSocket,
    decoder: WebSocketFrameDecoder,
    maxSendBufferBytes: number,
  ) {
    super();
    this.#socket = socket;
    this.#decoder = decoder;
    this.#maxSendBufferBytes = maxSendBufferBytes;
  }

  get isOpen(): boolean {
    return !this.#closed && !this.#closing && !this.#socket.destroyed;
  }

  static async connect(
    options: TlsWebSocketClientOptions,
    externalSignal?: AbortSignal,
  ): Promise<TlsWebSocketClient> {
    let target: URL;
    try {
      target = new URL(options.url);
    } catch {
      throw new TlsWebSocketError("ws_invalid_url", false);
    }

    if (target.username.length > 0 || target.password.length > 0) {
      throw new TlsWebSocketError("ws_invalid_url", false);
    }

    const isWss = target.protocol === "wss:";
    const isLoopbackTestWs =
      target.protocol === "ws:" &&
      options.allowInsecureLoopbackWsForTesting === true &&
      isLoopbackHostname(target.hostname);
    if (!isWss && !isLoopbackTestWs) {
      throw new TlsWebSocketError("ws_invalid_url", false);
    }

    const reqPath = `${target.pathname || "/"}${target.search}`;
    if (!HEADER_VALUE_SAFE_RE.test(reqPath)) {
      throw new TlsWebSocketError("ws_invalid_url", false);
    }
    const customHeaders = validateCustomHeaders(options.headers);

    const targetHost = target.hostname.replace(/^\[|\]$/g, "");
    const targetPort =
      target.port.length > 0 ? Number(target.port) : isWss ? 443 : 80;
    const handshakeTimeoutMs =
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

    const handshakeAbort = new AbortController();
    const timer = setTimeout(() => {
      handshakeAbort.abort();
    }, handshakeTimeoutMs);
    timer.unref?.();

    const onExternalAbort = (): void => {
      handshakeAbort.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        throw new TlsWebSocketError("ws_connect_timeout", true);
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let rawSocket: net.Socket | tls.TLSSocket | undefined;
    try {
      if (isWss && options.proxyUrl) {
        const tunnel = await openConnectTunnel({
          proxyUrl: options.proxyUrl,
          targetHost,
          targetPort,
          signal: handshakeAbort.signal,
        });
        rawSocket = tls.connect({
          socket: tunnel,
          servername: net.isIP(targetHost) ? undefined : targetHost,
          ALPNProtocols: ["http/1.1"],
          rejectUnauthorized: true,
        });
      } else if (isWss) {
        rawSocket = tls.connect({
          host: targetHost,
          port: targetPort,
          servername: net.isIP(targetHost) ? undefined : targetHost,
          ALPNProtocols: ["http/1.1"],
          rejectUnauthorized: true,
        });
      } else {
        const connectHost = targetHost === "::1" ? "::1" : "127.0.0.1";
        rawSocket = net.connect({ host: connectHost, port: targetPort });
      }

      const socket = rawSocket;
      const secKey = randomBytes(16).toString("base64");
      const expectedAccept = computeAcceptKey(secKey);

      const remainder = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        let headBuf: Buffer = Buffer.alloc(0);

        const fail = (err: TlsWebSocketError): void => {
          if (settled) return;
          settled = true;
          handshakeAbort.signal.removeEventListener("abort", onAbort);
          socket.destroy();
          reject(err);
        };

        const onAbort = (): void => {
          fail(new TlsWebSocketError("ws_connect_timeout", true));
        };
        if (handshakeAbort.signal.aborted) {
          onAbort();
          return;
        }
        handshakeAbort.signal.addEventListener("abort", onAbort, {
          once: true,
        });

        const onData = (chunk: Buffer): void => {
          headBuf =
            headBuf.byteLength === 0 ? chunk : Buffer.concat([headBuf, chunk]);
          if (headBuf.byteLength > MAX_UPGRADE_HEADER_BYTES) {
            fail(new TlsWebSocketError("ws_upgrade_invalid", false));
            return;
          }
          let parsed;
          try {
            parsed = parseHttpUpgradeResponse(headBuf);
          } catch {
            fail(new TlsWebSocketError("ws_upgrade_invalid", false));
            return;
          }
          if (!parsed) return;

          socket.off("data", onData);
          socket.off("error", onError);
          socket.off("close", onClose);
          handshakeAbort.signal.removeEventListener("abort", onAbort);

          if (parsed.statusCode !== 101) {
            settled = true;
            socket.destroy();
            reject(
              new TlsWebSocketError(
                `ws_http_${parsed.statusCode}`,
                parsed.statusCode === 429 || parsed.statusCode >= 500,
              ),
            );
            return;
          }
          if (
            parsed.headers.upgrade?.toLowerCase() !== "websocket" ||
            !hasConnectionUpgradeToken(parsed.headers.connection) ||
            parsed.headers["sec-websocket-accept"] !== expectedAccept
          ) {
            settled = true;
            socket.destroy();
            reject(new TlsWebSocketError("ws_upgrade_invalid", false));
            return;
          }

          settled = true;
          resolve(parsed.remainder);
        };

        const onError = (): void => {
          fail(
            new TlsWebSocketError(
              handshakeAbort.signal.aborted
                ? "ws_connect_timeout"
                : "ws_connect_failed",
              true,
            ),
          );
        };
        const onClose = (): void => {
          fail(new TlsWebSocketError("ws_connect_failed", true));
        };

        socket.on("data", onData);
        socket.once("error", onError);
        socket.once("close", onClose);

        const lines = [
          `GET ${reqPath} HTTP/1.1`,
          `Host: ${target.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${secKey}`,
          "Sec-WebSocket-Version: 13",
          ...customHeaders.map(([k, v]) => `${k}: ${v}`),
          "",
          "",
        ];
        const readyEvent = isWss ? "secureConnect" : "connect";
        socket.once(readyEvent, () => {
          socket.write(lines.join("\r\n"));
        });
      });

      const decoder = new WebSocketFrameDecoder({
        requireMasked: false,
        rejectMasked: true,
        maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
      });
      const client = new TlsWebSocketClient(
        socket,
        decoder,
        options.maxSendBufferBytes ?? DEFAULT_MAX_SEND_BUFFER_BYTES,
      );
      client.#attach(remainder);
      return client;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  sendText(text: string): boolean {
    return this.#writeFrame(OPCODE_TEXT, Buffer.from(text, "utf8"));
  }

  sendJson(payload: unknown): boolean {
    return this.sendText(JSON.stringify(payload));
  }

  sendBinary(bytes: Uint8Array): boolean {
    return this.#writeFrame(OPCODE_BINARY, bytes);
  }

  abort(): void {
    this.#closing = true;
    this.#closed = true;
    if (!this.#socket.destroyed) {
      this.#socket.destroy();
    }
  }

  async close(code = 1000, timeoutMs = 200): Promise<void> {
    if (this.#closed) return;
    this.#closing = true;
    if (this.#socket.destroyed) {
      this.#closed = true;
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        this.#closed = true;
        if (!this.#socket.destroyed) {
          this.#socket.destroy();
        }
        resolve();
      };
      const forceTimer = setTimeout(finish, Math.max(20, timeoutMs));
      forceTimer.unref?.();
      this.#socket.once("close", finish);
      try {
        this.#socket.write(encodeCloseFrame(code, "", true), () => {
          this.#socket.end();
        });
      } catch {
        finish();
      }
    });
  }

  #writeFrame(opcode: number, payload: Uint8Array): boolean {
    if (!this.isOpen) return false;
    if (
      this.#socket.writableLength + payload.byteLength >
      this.#maxSendBufferBytes
    ) {
      this.#failProtocol("ws_send_buffer_exceeded");
      return false;
    }
    this.#socket.write(encodeWebSocketFrame(opcode, payload, true));
    return true;
  }

  #attach(initialRemainder: Buffer): void {
    this.#socket.on("data", (chunk: Buffer) => {
      this.#onChunk(chunk);
    });
    this.#socket.on("error", () => {
      if (!this.#closing && !this.#closed) {
        this.emit("error", new TlsWebSocketError("ws_connect_failed", true));
      }
    });
    this.#socket.on("close", () => {
      const wasClosed = this.#closed;
      this.#closed = true;
      if (!wasClosed) {
        this.emit("close", { code: 1006, clean: this.#closing });
      }
    });

    if (initialRemainder.byteLength > 0) {
      queueMicrotask(() => {
        if (!this.#closed) {
          this.#onChunk(initialRemainder);
        }
      });
    }
  }

  #onChunk(chunk: Buffer): void {
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch {
      this.#failProtocol("ws_protocol_error");
      return;
    }
    for (const frame of frames) {
      switch (frame.opcode) {
        case OPCODE_TEXT:
          this.emit("text", frame.payload.toString("utf8"));
          break;
        case OPCODE_BINARY:
          this.emit("binary", frame.payload);
          break;
        case OPCODE_PING:
          if (this.isOpen) {
            this.#socket.write(
              encodeWebSocketFrame(OPCODE_PONG, frame.payload, true),
            );
          }
          break;
        case OPCODE_PONG:
          break;
        case OPCODE_CLOSE: {
          const closeCode =
            frame.payload.byteLength >= 2
              ? frame.payload.readUInt16BE(0)
              : 1000;
          if (!this.#closing && !this.#socket.destroyed) {
            this.#closing = true;
            try {
              this.#socket.end(encodeCloseFrame(closeCode, "", true));
            } catch {
              this.#socket.destroy();
            }
          }
          this.#closed = true;
          this.emit("close", { code: closeCode, clean: true });
          return;
        }
        default:
          this.#failProtocol("ws_protocol_error");
          return;
      }
    }
  }

  #failProtocol(code: TlsWebSocketErrorCode): void {
    if (this.#closed) return;
    this.#closing = true;
    this.#closed = true;
    this.emit("error", new TlsWebSocketError(code, false));
    this.#socket.destroy();
    this.emit("close", { code: 1002, clean: false });
  }
}
