import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import {
  SKYDIVE_PROTOCOL_VERSION,
  type HostToCompanionMessage,
  type SkydiveBinaryFrame,
  type SkydiveBinaryKind,
  type SkydiveEnvelope,
} from "../protocol/index.js";
import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  parseEnvelopeJson,
  validateHostMessage,
} from "../protocol/codec.js";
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

export interface SkydiveControlClientOptions {
  readonly socketPath: string;
  readonly authToken?: string;
  readonly appVersion?: string;
  readonly pid?: number;
  readonly protocolVersion?: number;
  readonly capabilities?: readonly string[];
}

export class SkydiveControlClient extends EventEmitter {
  readonly #socketPath: string;
  readonly #authToken: string | undefined;
  readonly #appVersion: string;
  readonly #pid: number;
  readonly #protocolVersion: number;
  readonly #capabilities: readonly string[] | undefined;

  #socket: net.Socket | undefined;
  #decoder = new WebSocketFrameDecoder({ requireMasked: false });
  #upgraded = false;
  #closing = false;
  #remoteClosed = false;
  #httpBuffer: Buffer = Buffer.alloc(0);
  #seq = 0;

  constructor(options: SkydiveControlClientOptions) {
    super();
    this.#socketPath = options.socketPath;
    this.#authToken = options.authToken;
    this.#appVersion = options.appVersion ?? "0.1.0";
    this.#pid = options.pid ?? process.pid;
    this.#protocolVersion = options.protocolVersion ?? SKYDIVE_PROTOCOL_VERSION;
    this.#capabilities = options.capabilities;
  }

  get isConnected(): boolean {
    return Boolean(
      this.#socket &&
      !this.#socket.destroyed &&
      this.#upgraded &&
      !this.#closing,
    );
  }

  async connect(autoAuth = true): Promise<void> {
    if (this.#socket && !this.#socket.destroyed) return;
    this.#decoder = new WebSocketFrameDecoder({ requireMasked: false });
    this.#upgraded = false;
    this.#closing = false;
    this.#remoteClosed = false;
    this.#httpBuffer = Buffer.alloc(0);

    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = computeAcceptKey(wsKey);

    const socket = net.createConnection(this.#socketPath);
    this.#socket = socket;

    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        socket.off("data", onHandshakeData);
        socket.off("error", onHandshakeError);
        socket.off("close", onHandshakeClose);
      };

      const onHandshakeError = (error: Error): void => {
        cleanup();
        reject(error);
      };

      const onHandshakeClose = (): void => {
        cleanup();
        reject(new Error("Socket closed during WebSocket handshake"));
      };

      const onHandshakeData = (chunk: Buffer): void => {
        this.#httpBuffer =
          this.#httpBuffer.byteLength === 0
            ? chunk
            : Buffer.concat([this.#httpBuffer, chunk]);
        try {
          const parsed = parseHttpUpgradeResponse(this.#httpBuffer);
          if (!parsed) return;
          if (parsed.statusCode !== 101) {
            throw new Error(`Unexpected HTTP status: ${parsed.statusCode}`);
          }
          if (parsed.headers["sec-websocket-accept"] !== expectedAccept) {
            throw new Error("Invalid Sec-WebSocket-Accept header");
          }
          this.#upgraded = true;
          this.#httpBuffer = Buffer.alloc(0);
          cleanup();
          this.#attachRuntimeListeners(socket);
          if (parsed.remainder.byteLength > 0) {
            this.#processWsBytes(parsed.remainder);
          }
          resolve();
        } catch (error) {
          cleanup();
          socket.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };

      socket.once("connect", () => {
        socket.write(
          "GET /control HTTP/1.1\r\n" +
            "Host: localhost\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Key: ${wsKey}\r\n` +
            "Sec-WebSocket-Version: 13\r\n" +
            "\r\n",
        );
      });
      socket.on("data", onHandshakeData);
      socket.on("error", onHandshakeError);
      socket.on("close", onHandshakeClose);
    });

    if (autoAuth && this.#authToken !== undefined) {
      this.sendAuth(this.#authToken);
    }
  }

  sendAuth(token: string, protocolVersion = this.#protocolVersion): void {
    this.sendJson("auth", {
      token,
      protocol_version: protocolVersion,
      app_version: this.#appVersion,
      pid: this.#pid,
      ...(this.#capabilities ? { capabilities: this.#capabilities } : {}),
    });
  }

  sendJson<TData extends object>(type: string, data: TData, id?: string): void {
    if (!this.#socket || this.#socket.destroyed || !this.#upgraded) {
      throw new Error("SkydiveControlClient is not connected");
    }
    this.#seq += 1;
    const envelope: SkydiveEnvelope<string, TData> = {
      type,
      id: id ?? `cli-${this.#seq}`,
      seq: this.#seq,
      ts: Date.now(),
      data,
    };
    const payload = Buffer.from(JSON.stringify(envelope), "utf8");
    this.#socket.write(encodeWebSocketFrame(OPCODE_TEXT, payload, true));
  }

  sendBinary(
    kind: SkydiveBinaryKind,
    ts: number,
    seq: number,
    payload: Uint8Array,
  ): void {
    if (!this.#socket || this.#socket.destroyed || !this.#upgraded) {
      throw new Error("SkydiveControlClient is not connected");
    }
    const framePayload = encodeBinaryFrame(kind, ts, seq, payload);
    this.#socket.write(encodeWebSocketFrame(OPCODE_BINARY, framePayload, true));
  }

  async close(): Promise<void> {
    const socket = this.#socket;
    this.#socket = undefined;
    if (!socket || socket.destroyed) return;
    this.#closing = true;
    await new Promise<void>((resolve) => {
      const onDone = (): void => {
        socket.off("close", onDone);
        socket.off("error", onErr);
        resolve();
      };
      const onErr = (): void => {
        // Ignore EPIPE / reset errors during client teardown.
      };
      socket.once("close", onDone);
      socket.on("error", onErr);
      if (!this.#remoteClosed && socket.writable && !socket.writableEnded) {
        try {
          socket.write(encodeCloseFrame(1000, "client_close", true), () => {
            if (!socket.destroyed) socket.end();
          });
        } catch {
          socket.destroy();
        }
      } else {
        socket.destroy();
      }
      setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
        onDone();
      }, 150).unref();
    });
  }

  #attachRuntimeListeners(socket: net.Socket): void {
    socket.on("data", (chunk: Buffer) => {
      this.#processWsBytes(chunk);
    });
    socket.on("close", () => {
      this.#remoteClosed = true;
      this.emit("close");
    });
    socket.on("error", (error) => {
      if (this.#closing) return;
      this.emit("error", error);
    });
  }

  #processWsBytes(chunk: Buffer): void {
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch (error) {
      this.emit("error", error);
      this.#socket?.destroy();
      return;
    }

    for (const frame of frames) {
      if (frame.opcode === OPCODE_CLOSE) {
        this.#remoteClosed = true;
        const closeCode =
          frame.payload.byteLength >= 2 ? frame.payload.readUInt16BE(0) : 1000;
        this.emit("serverClose", closeCode);
        this.#socket?.destroy();
        return;
      }
      if (frame.opcode === OPCODE_PING) {
        this.#socket?.write(
          encodeWebSocketFrame(OPCODE_PONG, frame.payload, true),
        );
        continue;
      }
      if (frame.opcode === OPCODE_PONG) {
        continue;
      }
      if (frame.opcode === OPCODE_TEXT) {
        try {
          const envelope = parseEnvelopeJson(frame.payload.toString("utf8"));
          const msg: HostToCompanionMessage = validateHostMessage(envelope);
          this.emit("message", msg);
        } catch (error) {
          this.emit("error", error);
        }
        continue;
      }
      if (frame.opcode === OPCODE_BINARY) {
        try {
          const binary: SkydiveBinaryFrame = decodeBinaryFrame(frame.payload);
          this.emit("binary", binary);
        } catch (error) {
          this.emit("error", error);
        }
      }
    }
  }
}
