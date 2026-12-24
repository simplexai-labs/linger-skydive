import { EventEmitter } from "node:events";
import {
  AUTH_TIMEOUT_MS,
  SKYDIVE_PROTOCOL_VERSION,
  SKYDIVE_PROTOCOL_VERSION_STRING,
  createNoopLogger,
  type AuthData,
  type CompanionToHostMessage,
  type HostToCompanionMessage,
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
  validateHostMessage,
} from "../protocol/codec.js";
import { generateAuthToken, verifyAuthToken } from "./socket-dir.js";

export type SkydiveTransportKind =
  | "uds"
  | "named-pipe"
  | "stdio"
  | "loopback-ws"
  | "in-memory";

export interface SkydiveTransportClientRejection {
  readonly reason: string;
}

export interface SkydiveCompanionTransportEvents {
  readonly authenticated: (auth: AuthData) => void;
  readonly disconnected: () => void;
  readonly message: (message: CompanionToHostMessage) => void;
  readonly binary: (frame: SkydiveBinaryFrame) => void;
  readonly clientRejected: (info: SkydiveTransportClientRejection) => void;
  readonly error: (error: Error) => void;
}

/**
 * Minimal backward-compatible transport boundary decoupling `LiveSkydiveHost` from
 * POSIX UDS (`net.Server`) specifics while keeping future Windows Named Pipe and
 * Linux Portal companions cleanly out of the macOS Canary critical path [D4-08].
 */
export interface SkydiveCompanionTransport {
  readonly kind: SkydiveTransportKind;
  readonly endpoint: string;
  readonly authToken: string;
  readonly isClientConnected: boolean;
  start(): Promise<string>;
  close(timeoutMs?: number): Promise<void>;
  sendJson<TData extends object>(
    type: string,
    data: TData,
    id?: string,
  ): boolean;
  sendBinary(
    kind: SkydiveBinaryKind,
    ts: number,
    seq: number,
    payload: Uint8Array,
  ): boolean;
  on<K extends keyof SkydiveCompanionTransportEvents>(
    event: K,
    listener: SkydiveCompanionTransportEvents[K],
  ): this;
  once<K extends keyof SkydiveCompanionTransportEvents>(
    event: K,
    listener: SkydiveCompanionTransportEvents[K],
  ): this;
  off<K extends keyof SkydiveCompanionTransportEvents>(
    event: K,
    listener: SkydiveCompanionTransportEvents[K],
  ): this;
}

export interface InMemoryCompanionTransportOptions {
  readonly endpoint?: string;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
  readonly emitEnvelopeVersion?: boolean;
  readonly logger?: SkydiveLogger;
}

interface InMemoryConnection {
  readonly peer: InMemoryCompanionEndpoint;
  authenticated: boolean;
  closed: boolean;
  authTimer: NodeJS.Timeout | undefined;
}

export class InMemoryCompanionEndpoint extends EventEmitter {
  readonly #host: InMemoryHostTransport;
  #conn: InMemoryConnection | undefined;
  #seq = 0;
  #closed = false;

  constructor(host: InMemoryHostTransport) {
    super();
    this.#host = host;
  }

  get isConnected(): boolean {
    return this.#conn !== undefined && !this.#conn.closed;
  }

  connect(): void {
    if (this.#closed) {
      throw new Error("InMemoryCompanionEndpoint is closed");
    }
    this.#conn = this.#host._acceptEndpoint(this);
  }

  sendRawJsonText(rawJson: string): boolean {
    if (!this.#conn || this.#conn.closed) return false;
    this.#host._receiveTextFromEndpoint(this.#conn, rawJson);
    return true;
  }

  sendEnvelope<TData extends object>(
    type: string,
    data: TData,
    options?: {
      readonly id?: string;
      readonly v?: string;
      readonly correlationId?: string;
    },
  ): boolean {
    if (!this.#conn || this.#conn.closed) return false;
    this.#seq += 1;
    const envelope: Record<string, unknown> = {
      type,
      id: options?.id ?? `cmp-${this.#seq}`,
      seq: this.#seq,
      ts: Date.now(),
      data,
      ...(options?.v !== undefined ? { v: options.v } : {}),
      ...(options?.correlationId !== undefined
        ? { correlation_id: options.correlationId }
        : {}),
    };
    return this.sendRawJsonText(JSON.stringify(envelope));
  }

  sendBinary(
    kind: SkydiveBinaryKind,
    ts: number,
    seq: number,
    payload: Uint8Array,
  ): boolean {
    if (!this.#conn || this.#conn.closed) return false;
    const wire = encodeBinaryFrame(kind, ts, seq, payload);
    this.#host._receiveBinaryFromEndpoint(this.#conn, wire);
    return true;
  }

  close(code = 1000, reason = "normal_closure"): void {
    if (this.#closed) return;
    this.#closed = true;
    const conn = this.#conn;
    this.#conn = undefined;
    if (conn && !conn.closed) {
      this.#host._handleEndpointClosed(conn, code, reason);
    }
  }

  /** @internal */
  _deliverHostText(rawJson: string): void {
    if (this.#closed || !this.#conn || this.#conn.closed) return;
    const parsed: HostToCompanionMessage = validateHostMessage(
      parseEnvelopeJson(rawJson),
    );
    this.emit("message", parsed);
  }

  /** @internal */
  _deliverHostBinary(wireBytes: Uint8Array): void {
    if (this.#closed || !this.#conn || this.#conn.closed) return;
    const decoded = decodeBinaryFrame(wireBytes);
    this.emit("binary", decoded);
  }

  /** @internal */
  _notifyClosedByHost(code: number, reason: string): void {
    if (this.#conn) {
      this.#conn.closed = true;
      this.#conn = undefined;
    }
    this.#closed = true;
    this.emit("close", { code, reason });
  }
}

export class InMemoryHostTransport
  extends EventEmitter
  implements SkydiveCompanionTransport
{
  readonly kind: SkydiveTransportKind = "in-memory";
  readonly #endpoint: string;
  readonly #authToken: string;
  readonly #authTimeoutMs: number;
  readonly #emitEnvelopeVersion: boolean;
  readonly #logger: SkydiveLogger;

  #started = false;
  #closed = false;
  #seq = 0;
  #negotiatedEnvelopeVersion: string = SKYDIVE_PROTOCOL_VERSION_STRING;
  #activeClient: InMemoryConnection | undefined;
  readonly #pendingClients = new Set<InMemoryConnection>();

  constructor(options: InMemoryCompanionTransportOptions = {}) {
    super();
    this.#endpoint = options.endpoint ?? "in-memory://skydive/control";
    this.#authToken = options.authToken ?? generateAuthToken();
    this.#authTimeoutMs = options.authTimeoutMs ?? AUTH_TIMEOUT_MS;
    this.#emitEnvelopeVersion = options.emitEnvelopeVersion ?? true;
    this.#logger = options.logger ?? createNoopLogger();
  }

  get endpoint(): string {
    if (!this.#started) {
      throw new Error("InMemoryHostTransport has not started yet");
    }
    return this.#endpoint;
  }

  get authToken(): string {
    return this.#authToken;
  }

  get isClientConnected(): boolean {
    return this.#activeClient !== undefined && !this.#activeClient.closed;
  }

  async start(): Promise<string> {
    this.#started = true;
    this.#closed = false;
    return this.#endpoint;
  }

  sendJson<TData extends object>(
    type: string,
    data: TData,
    id?: string,
  ): boolean {
    const client = this.#activeClient;
    if (!client || !client.authenticated || client.closed) {
      return false;
    }
    this.#seq += 1;
    const envelope: SkydiveEnvelope<string, TData> = {
      type,
      id: id ?? `srv-${this.#seq}`,
      seq: this.#seq,
      ts: Date.now(),
      ...(this.#emitEnvelopeVersion
        ? { v: this.#negotiatedEnvelopeVersion }
        : {}),
      data,
    };
    const serialized = JSON.stringify(envelope);
    client.peer._deliverHostText(serialized);
    return true;
  }

  sendBinary(
    kind: SkydiveBinaryKind,
    ts: number,
    seq: number,
    payload: Uint8Array,
  ): boolean {
    const client = this.#activeClient;
    if (!client || !client.authenticated || client.closed) {
      return false;
    }
    const wire = encodeBinaryFrame(kind, ts, seq, payload);
    client.peer._deliverHostBinary(wire);
    return true;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of [...this.#pendingClients]) {
      this.#rejectAndClose(pending, 1001, "server_shutdown", false);
    }
    this.#pendingClients.clear();
    let notifyDisconnected = false;
    if (this.#activeClient) {
      const active = this.#activeClient;
      notifyDisconnected = active.authenticated;
      this.#activeClient = undefined;
      this.#negotiatedEnvelopeVersion = SKYDIVE_PROTOCOL_VERSION_STRING;
      this.#rejectAndClose(active, 1001, "server_shutdown", false);
    }
    this.#started = false;
    if (notifyDisconnected) {
      this.emit("disconnected");
    }
  }

  createClientEndpoint(): InMemoryCompanionEndpoint {
    return new InMemoryCompanionEndpoint(this);
  }

  /** @internal */
  _acceptEndpoint(peer: InMemoryCompanionEndpoint): InMemoryConnection {
    if (!this.#started || this.#closed) {
      throw new Error("InMemoryHostTransport is not listening");
    }
    const conn: InMemoryConnection = {
      peer,
      authenticated: false,
      closed: false,
      authTimer: undefined,
    };
    if (this.#activeClient && !this.#activeClient.closed) {
      this.#logger.warn("skydive.transport.rejected_concurrent_client");
      conn.closed = true;
      queueMicrotask(() => {
        peer._notifyClosedByHost(4009, "concurrent_client");
      });
      this.emit("clientRejected", { reason: "concurrent_client" });
      return conn;
    }
    this.#pendingClients.add(conn);
    conn.authTimer = setTimeout(() => {
      if (!conn.authenticated && !conn.closed) {
        this.#rejectAndClose(conn, 4001, "auth_timeout", true);
      }
    }, this.#authTimeoutMs);
    conn.authTimer.unref?.();
    return conn;
  }

  /** @internal */
  _receiveTextFromEndpoint(conn: InMemoryConnection, rawJson: string): void {
    if (this.#closed || conn.closed) return;
    let message: CompanionToHostMessage;
    try {
      const envelope = parseEnvelopeJson(rawJson);
      message = validateCompanionMessage(envelope);
    } catch (error) {
      if (!conn.authenticated) {
        if (
          error instanceof ProtocolValidationError &&
          error.code === "UNSUPPORTED_PROTOCOL_VERSION"
        ) {
          this.#rejectAndClose(
            conn,
            4005,
            "unsupported_protocol_version",
            true,
          );
          return;
        }
        this.#rejectAndClose(conn, 4002, "invalid_auth_frame", true);
      }
      return;
    }

    if (!conn.authenticated) {
      if (message.type !== "auth") {
        this.#rejectAndClose(conn, 4003, "auth_required", true);
        return;
      }
      const auth = message.data;
      if (auth.protocol_version !== SKYDIVE_PROTOCOL_VERSION) {
        this.#rejectAndClose(conn, 4005, "unsupported_protocol_version", true);
        return;
      }
      if (!verifyAuthToken(this.#authToken, auth.token)) {
        this.#rejectAndClose(conn, 4003, "invalid_token", true);
        return;
      }
      if (this.#activeClient && this.#activeClient !== conn) {
        this.#rejectAndClose(conn, 4009, "concurrent_client", true);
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
      this.emit("authenticated", auth);
      return;
    }

    this.emit("message", message);
  }

  /** @internal */
  _receiveBinaryFromEndpoint(
    conn: InMemoryConnection,
    wireBytes: Uint8Array,
  ): void {
    if (this.#closed || conn.closed) return;
    if (!conn.authenticated) {
      this.#rejectAndClose(conn, 4003, "binary_before_auth", true);
      return;
    }
    try {
      const decoded = decodeBinaryFrame(wireBytes);
      this.emit("binary", decoded);
    } catch (error) {
      this.#logger.warn("skydive.transport.invalid_binary_frame", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** @internal */
  _handleEndpointClosed(
    conn: InMemoryConnection,
    _code: number,
    _reason: string,
  ): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = undefined;
    }
    this.#pendingClients.delete(conn);
    if (this.#activeClient === conn) {
      this.#activeClient = undefined;
      this.#negotiatedEnvelopeVersion = SKYDIVE_PROTOCOL_VERSION_STRING;
      this.emit("disconnected");
    }
  }

  #rejectAndClose(
    conn: InMemoryConnection,
    code: number,
    reason: string,
    emitRejected: boolean,
  ): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = undefined;
    }
    this.#pendingClients.delete(conn);
    if (emitRejected) {
      this.emit("clientRejected", { reason });
    }
    conn.peer._notifyClosedByHost(code, reason);
  }
}

export function createInMemoryCompanionTransportPair(
  options: InMemoryCompanionTransportOptions = {},
): {
  readonly hostTransport: InMemoryHostTransport;
  readonly createCompanionClient: () => InMemoryCompanionEndpoint;
} {
  const hostTransport = new InMemoryHostTransport(options);
  return {
    hostTransport,
    createCompanionClient: () => hostTransport.createClientEndpoint(),
  };
}
