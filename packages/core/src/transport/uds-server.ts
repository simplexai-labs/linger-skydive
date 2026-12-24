import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  AUTH_TIMEOUT_MS,
  SKYDIVE_PROTOCOL_VERSION,
  SKYDIVE_PROTOCOL_VERSION_STRING,
  createNoopLogger,
  type AuthData,
  type CompanionToHostMessage,
  type SkydiveBinaryFrame,
  type SkydiveBinaryKind,
  type SkydiveEnvelope,
  type SkydiveLogger,
} from "../protocol/index.js";
import {
  ProtocolValidationError,
  decodeBinaryFrame,
  encodeBinaryFrame,
  parseEnvelopeJson,
  validateCompanionMessage,
} from "../protocol/codec.js";
import {
  OPCODE_BINARY,
  OPCODE_CLOSE,
  OPCODE_PING,
  OPCODE_PONG,
  OPCODE_TEXT,
  WebSocketFrameDecoder,
  WebSocketProtocolError,
  computeAcceptKey,
  encodeCloseFrame,
  encodeWebSocketFrame,
  parseHttpUpgradeRequest,
} from "./rfc6455.js";
import {
  createSecureSocketDir,
  generateAuthToken,
  isWindowsNamedPipePath,
  prepareExistingSocketPath,
  verifyAuthToken,
  type SecureSocketLocation,
} from "./socket-dir.js";
import type {
  SkydiveCompanionTransport,
  SkydiveTransportKind,
} from "./companion-transport.js";

export interface SkydiveControlServerOptions {
  readonly socketPath?: string;
  readonly baseDir?: string;
  readonly sessionId?: string;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
  readonly logger?: SkydiveLogger;
}

interface ClientConnection {
  readonly socket: net.Socket;
  readonly decoder: WebSocketFrameDecoder;
  upgraded: boolean;
  authenticated: boolean;
  closing: boolean;
  httpBuffer: Buffer;
  authTimer: NodeJS.Timeout | undefined;
}

const MAX_HTTP_UPGRADE_HEADER_BYTES = 16 * 1024;

export class SkydiveControlServer
  extends EventEmitter
  implements SkydiveCompanionTransport
{
  readonly kind: SkydiveTransportKind = "uds";
  readonly #logger: SkydiveLogger;
  readonly #authToken: string;
  readonly #authTimeoutMs: number;
  readonly #customSocketPath: string | undefined;
  readonly #baseDir: string | undefined;
  readonly #sessionId: string | undefined;
  readonly #utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  #server: net.Server | undefined;
  #location: SecureSocketLocation | undefined;
  #activeClient: ClientConnection | undefined;
  #pendingClients = new Set<ClientConnection>();
  #seq = 0;
  #negotiatedEnvelopeVersion: string = SKYDIVE_PROTOCOL_VERSION_STRING;
  #closed = false;

  constructor(options: SkydiveControlServerOptions = {}) {
    super();
    this.#logger = options.logger ?? createNoopLogger();
    this.#authToken = options.authToken ?? generateAuthToken();
    this.#authTimeoutMs = options.authTimeoutMs ?? AUTH_TIMEOUT_MS;
    this.#customSocketPath = options.socketPath;
    this.#baseDir = options.baseDir;
    this.#sessionId = options.sessionId;
  }

  get socketPath(): string {
    if (!this.#location) {
      throw new Error("SkydiveControlServer has not started yet");
    }
    return this.#location.socketPath;
  }

  get endpoint(): string {
    return this.socketPath;
  }

  get dirPath(): string {
    if (!this.#location) {
      throw new Error("SkydiveControlServer has not started yet");
    }
    return this.#location.dirPath;
  }

  get authToken(): string {
    return this.#authToken;
  }

  get isClientConnected(): boolean {
    return (
      this.#activeClient !== undefined && !this.#activeClient.socket.destroyed
    );
  }

  async start(): Promise<string> {
    if (this.#server) {
      return this.socketPath;
    }
    this.#closed = false;

    if (this.#customSocketPath) {
      prepareExistingSocketPath(this.#customSocketPath);
      this.#location = {
        dirPath: isWindowsNamedPipePath(this.#customSocketPath)
          ? ""
          : path.dirname(this.#customSocketPath),
        socketPath: this.#customSocketPath,
        ownedByServer: false,
      };
    } else {
      this.#location = createSecureSocketDir({
        baseDir: this.#baseDir,
        sessionId: this.#sessionId,
      });
    }

    const socketPath = this.#location.socketPath;
    const server = net.createServer((socket) => {
      this.#handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(socketPath);
    });

    this.#server = server;
    server.on("error", (error) => {
      this.#logger.error("skydive.transport.server_error", {
        error: error.message,
      });
      this.emit("error", error);
    });

    this.#logger.info("skydive.transport.listening", {
      socket_path: socketPath,
    });
    return socketPath;
  }

  sendJson<TData extends object>(
    type: string,
    data: TData,
    id?: string,
  ): boolean {
    const client = this.#activeClient;
    if (!client || !client.authenticated || client.socket.destroyed) {
      return false;
    }
    this.#seq += 1;
    const envelope: SkydiveEnvelope<string, TData> = {
      type,
      id: id ?? `srv-${this.#seq}`,
      seq: this.#seq,
      ts: Date.now(),
      v: this.#negotiatedEnvelopeVersion,
      data,
    };
    const payload = Buffer.from(JSON.stringify(envelope), "utf8");
    client.socket.write(encodeWebSocketFrame(OPCODE_TEXT, payload, false));
    return true;
  }

  sendBinary(
    kind: SkydiveBinaryKind,
    ts: number,
    seq: number,
    payload: Uint8Array,
  ): boolean {
    const client = this.#activeClient;
    if (!client || !client.authenticated || client.socket.destroyed) {
      return false;
    }
    const framePayload = encodeBinaryFrame(kind, ts, seq, payload);
    client.socket.write(
      encodeWebSocketFrame(OPCODE_BINARY, framePayload, false),
    );
    return true;
  }

  async close(timeoutMs = 250): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;

    const trackedSockets: net.Socket[] = [];
    for (const pending of this.#pendingClients) {
      trackedSockets.push(pending.socket);
      this.#closeConnection(pending, 1001, "server_shutdown");
    }
    this.#pendingClients.clear();

    let notifyDisconnected = false;
    if (this.#activeClient) {
      notifyDisconnected = this.#activeClient.authenticated;
      trackedSockets.push(this.#activeClient.socket);
      this.#closeConnection(this.#activeClient, 1001, "server_shutdown");
      this.#activeClient = undefined;
      this.#negotiatedEnvelopeVersion = SKYDIVE_PROTOCOL_VERSION_STRING;
    }
    if (notifyDisconnected) {
      this.emit("disconnected");
    }

    const server = this.#server;
    this.#server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(forceTimer);
          resolve();
        };
        const forceTimer = setTimeout(
          () => {
            for (const sock of trackedSockets) {
              if (!sock.destroyed) {
                sock.destroy();
              }
            }
            finish();
          },
          Math.max(20, timeoutMs),
        );
        forceTimer.unref?.();
        server.close(() => finish());
      });
    } else {
      for (const sock of trackedSockets) {
        if (!sock.destroyed) {
          sock.destroy();
        }
      }
    }

    if (this.#location) {
      try {
        if (!isWindowsNamedPipePath(this.#location.socketPath)) {
          rmSync(this.#location.socketPath, { force: true });
        }
        if (this.#location.ownedByServer && this.#location.dirPath) {
          rmSync(this.#location.dirPath, { recursive: true, force: true });
        }
      } catch {
        // Best-effort socket cleanup on shutdown.
      }
      this.#location = undefined;
    }
  }

  #handleConnection(socket: net.Socket): void {
    if (this.#closed) {
      socket.destroy();
      return;
    }

    if (this.#activeClient && !this.#activeClient.socket.destroyed) {
      this.#logger.warn("skydive.transport.rejected_concurrent_client");
      socket.destroy();
      this.emit("clientRejected", { reason: "concurrent_client" });
      return;
    }

    const conn: ClientConnection = {
      socket,
      decoder: new WebSocketFrameDecoder({ requireMasked: true }),
      upgraded: false,
      authenticated: false,
      closing: false,
      httpBuffer: Buffer.alloc(0),
      authTimer: undefined,
    };
    this.#pendingClients.add(conn);

    conn.authTimer = setTimeout(() => {
      if (!conn.authenticated) {
        this.#logger.warn("skydive.transport.auth_timeout");
        this.#closeConnection(conn, 4001, "auth_timeout");
        this.emit("clientRejected", { reason: "auth_timeout" });
      }
    }, this.#authTimeoutMs);
    conn.authTimer.unref();

    socket.on("data", (chunk: Buffer) => {
      this.#onSocketData(conn, chunk);
    });

    socket.on("close", () => {
      if (conn.authTimer) {
        clearTimeout(conn.authTimer);
        conn.authTimer = undefined;
      }
      this.#pendingClients.delete(conn);
      if (this.#activeClient === conn) {
        this.#activeClient = undefined;
        this.#negotiatedEnvelopeVersion = SKYDIVE_PROTOCOL_VERSION_STRING;
        this.#logger.info("skydive.transport.client_disconnected");
        this.emit("disconnected");
      }
    });

    socket.on("error", (error) => {
      this.#logger.warn("skydive.transport.socket_error", {
        error: error.message,
      });
    });
  }

  #onSocketData(conn: ClientConnection, chunk: Buffer): void {
    if (this.#closed || conn.closing || conn.socket.destroyed) return;
    if (!conn.upgraded) {
      conn.httpBuffer =
        conn.httpBuffer.byteLength === 0
          ? chunk
          : Buffer.concat([conn.httpBuffer, chunk]);

      const headerEnd = conn.httpBuffer.indexOf("\r\n\r\n");
      const headerByteLen =
        headerEnd === -1 ? conn.httpBuffer.byteLength : headerEnd + 4;
      if (headerByteLen > MAX_HTTP_UPGRADE_HEADER_BYTES) {
        conn.closing = true;
        conn.socket.write(
          "HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n",
        );
        conn.socket.destroy();
        return;
      }

      let parsed;
      try {
        parsed = parseHttpUpgradeRequest(conn.httpBuffer);
      } catch (error) {
        this.#logger.warn("skydive.transport.bad_upgrade", {
          error: error instanceof Error ? error.message : String(error),
        });
        conn.closing = true;
        conn.socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        conn.socket.destroy();
        return;
      }
      if (!parsed) {
        return;
      }

      const upgradeHeader = (parsed.headers.upgrade ?? "").toLowerCase();
      const wsKey = parsed.headers["sec-websocket-key"];
      const wsVersion = parsed.headers["sec-websocket-version"];
      if (
        parsed.method !== "GET" ||
        upgradeHeader !== "websocket" ||
        !wsKey ||
        wsVersion !== "13"
      ) {
        conn.closing = true;
        conn.socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        conn.socket.destroy();
        return;
      }

      const accept = computeAcceptKey(wsKey);
      conn.socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          "\r\n",
      );
      conn.upgraded = true;
      conn.httpBuffer = Buffer.alloc(0);

      if (parsed.remainder.byteLength > 0) {
        this.#processWsBytes(conn, parsed.remainder);
      }
      return;
    }

    this.#processWsBytes(conn, chunk);
  }

  #processWsBytes(conn: ClientConnection, chunk: Buffer): void {
    if (this.#closed || conn.closing || conn.socket.destroyed) return;
    let frames;
    try {
      frames = conn.decoder.push(chunk);
    } catch (error) {
      const code =
        error instanceof WebSocketProtocolError ? error.closeCode : 1002;
      this.#closeConnection(conn, code, "protocol_error");
      return;
    }

    for (const frame of frames) {
      if (this.#closed || conn.closing || conn.socket.destroyed) {
        return;
      }
      if (frame.opcode === OPCODE_CLOSE) {
        this.#closeConnection(conn, 1000, "normal_closure");
        return;
      }
      if (frame.opcode === OPCODE_PING) {
        if (!conn.socket.destroyed) {
          conn.socket.write(
            encodeWebSocketFrame(OPCODE_PONG, frame.payload, false),
          );
        }
        continue;
      }
      if (frame.opcode === OPCODE_PONG) {
        continue;
      }
      if (frame.opcode === OPCODE_TEXT) {
        let text: string;
        try {
          text = this.#utf8Decoder.decode(frame.payload);
        } catch {
          this.#logger.warn("skydive.transport.invalid_utf8");
          this.#closeConnection(conn, 1007, "invalid_utf8");
          this.emit("clientRejected", { reason: "invalid_utf8" });
          return;
        }
        this.#handleTextFrame(conn, text);
        continue;
      }
      if (frame.opcode === OPCODE_BINARY) {
        if (!conn.authenticated) {
          this.#logger.warn("skydive.transport.binary_before_auth");
          this.#closeConnection(conn, 4003, "unauthenticated");
          this.emit("clientRejected", { reason: "binary_before_auth" });
          return;
        }
        try {
          const decoded: SkydiveBinaryFrame = decodeBinaryFrame(frame.payload);
          this.emit("binary", decoded);
        } catch (error) {
          this.#logger.warn("skydive.transport.invalid_binary_frame", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  #handleTextFrame(conn: ClientConnection, text: string): void {
    let message: CompanionToHostMessage;
    try {
      const envelope = parseEnvelopeJson(text);
      message = validateCompanionMessage(envelope);
    } catch (error) {
      this.#logger.warn("skydive.transport.invalid_message", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!conn.authenticated) {
        if (
          error instanceof ProtocolValidationError &&
          error.code === "UNSUPPORTED_PROTOCOL_VERSION"
        ) {
          this.#closeConnection(conn, 4005, "unsupported_protocol_version");
          this.emit("clientRejected", {
            reason: "unsupported_protocol_version",
          });
          return;
        }
        this.#closeConnection(conn, 4002, "invalid_auth_frame");
        this.emit("clientRejected", { reason: "invalid_auth_frame" });
      }
      return;
    }

    if (!conn.authenticated) {
      if (message.type !== "auth") {
        this.#logger.warn("skydive.transport.first_frame_not_auth", {
          type: message.type,
        });
        this.#closeConnection(conn, 4003, "auth_required");
        this.emit("clientRejected", { reason: "auth_required" });
        return;
      }
      const auth: AuthData = message.data;
      if (auth.protocol_version !== SKYDIVE_PROTOCOL_VERSION) {
        this.#logger.warn("skydive.transport.unsupported_protocol_version", {
          protocol_version: auth.protocol_version,
        });
        this.#closeConnection(conn, 4005, "unsupported_protocol_version");
        this.emit("clientRejected", { reason: "unsupported_protocol_version" });
        return;
      }
      if (!verifyAuthToken(this.#authToken, auth.token)) {
        this.#logger.warn("skydive.transport.invalid_auth_token");
        this.#closeConnection(conn, 4003, "invalid_token");
        this.emit("clientRejected", { reason: "invalid_token" });
        return;
      }
      if (this.#activeClient && this.#activeClient !== conn) {
        this.#logger.warn("skydive.transport.rejected_concurrent_client");
        this.#closeConnection(conn, 4009, "concurrent_client");
        this.emit("clientRejected", { reason: "concurrent_client" });
        return;
      }

      if (conn.authTimer) {
        clearTimeout(conn.authTimer);
        conn.authTimer = undefined;
      }
      conn.authenticated = true;
      this.#pendingClients.delete(conn);
      this.#activeClient = conn;
      this.#negotiatedEnvelopeVersion =
        (auth.protocol_minor ?? 0) >= 1
          ? SKYDIVE_PROTOCOL_VERSION_STRING
          : "1.0";
      this.#logger.info("skydive.transport.authenticated", {
        app_version: auth.app_version,
        pid: auth.pid,
        protocol_version: auth.protocol_version,
      });
      this.emit("authenticated", auth);
      return;
    }

    this.emit("message", message);
  }

  #closeConnection(conn: ClientConnection, code: number, reason: string): void {
    conn.closing = true;
    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = undefined;
    }
    this.#pendingClients.delete(conn);
    if (!conn.socket.destroyed) {
      if (conn.upgraded && conn.socket.writable && !conn.socket.writableEnded) {
        try {
          conn.socket.write(encodeCloseFrame(code, reason, false), () => {
            if (!conn.socket.destroyed) conn.socket.destroy();
          });
          return;
        } catch {
          // Ignore write errors during socket teardown.
        }
      }
      conn.socket.destroy();
    }
  }
}
