import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  AUTH_TIMEOUT_MS,
  BINARY_HEADER_BYTES,
  MAX_JPEG_BYTES,
  SKYDIVE_PROTOCOL_VERSION,
  SKYDIVE_PROTOCOL_VERSION_STRING,
  createNoopLogger,
  type AuthData,
  type CompanionToHostMessage,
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
import type {
  SkydiveCompanionTransport,
  SkydiveTransportKind,
} from "./companion-transport.js";
import { generateAuthToken, verifyAuthToken } from "./socket-dir.js";

const MAX_JSON_LINE_BYTES = 1_048_576;
const MAX_BINARY_RECORD_BYTES = BINARY_HEADER_BYTES + MAX_JPEG_BYTES;

export interface StdioCompanionTransportOptions {
  readonly executablePath: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
  readonly logger?: SkydiveLogger;
  readonly spawnFn?: typeof spawn;
  readonly platform?: NodeJS.Platform;
}

/**
 * Companion transport bridging `LiveSkydiveHost` to a child helper communicating
 * over private stdio (e.g. Windows `skydive-helper.exe --stdio` or `--headless`).
 *
 * Wire framing on child stdout:
 * - JSON envelopes start with `{` (0x7b) and end with `\n` (0x0a).
 * - Binary frames start with a 4-byte big-endian length `u32` (never 0x7b for
 *   payloads <= 16 MiB) followed by `[kind: u8][ts: f64 BE][seq: u32 BE][data]`.
 */
export class StdioCompanionTransport
  extends EventEmitter
  implements SkydiveCompanionTransport
{
  readonly kind: SkydiveTransportKind = "stdio";
  readonly #executablePath: string;
  readonly #args: readonly string[];
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #authToken: string;
  readonly #authTimeoutMs: number;
  readonly #logger: SkydiveLogger;
  readonly #spawnFn: typeof spawn;
  readonly #platform: NodeJS.Platform;

  #child: ChildProcess | undefined;
  #authenticated = false;
  #closed = false;
  #seq = 0;
  #negotiatedEnvelopeVersion: string = SKYDIVE_PROTOCOL_VERSION_STRING;
  #authTimer: NodeJS.Timeout | undefined;
  #buffer: Buffer = Buffer.alloc(0);

  constructor(options: StdioCompanionTransportOptions) {
    super();
    this.#executablePath = options.executablePath;
    this.#args = options.args ?? ["--stdio"];
    this.#env = options.env;
    this.#authToken = options.authToken ?? generateAuthToken();
    this.#authTimeoutMs = options.authTimeoutMs ?? AUTH_TIMEOUT_MS;
    this.#logger = options.logger ?? createNoopLogger();
    this.#spawnFn = options.spawnFn ?? spawn;
    this.#platform = options.platform ?? process.platform;
  }

  get endpoint(): string {
    return `stdio://${this.#executablePath}`;
  }

  get authToken(): string {
    return this.#authToken;
  }

  get isClientConnected(): boolean {
    return (
      this.#authenticated &&
      !this.#closed &&
      this.#child !== undefined &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null
    );
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  async start(): Promise<string> {
    if (this.#child) return this.endpoint;
    this.#closed = false;
    this.#authenticated = false;
    this.#buffer = Buffer.alloc(0);

    const child = this.#spawnFn(this.#executablePath, [...this.#args], {
      env: this.#env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;

    this.#authTimer = setTimeout(() => {
      if (!this.#authenticated && !this.#closed) {
        this.emit("clientRejected", { reason: "auth_timeout" });
        void this.close(500);
      }
    }, this.#authTimeoutMs);
    this.#authTimer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      this.#onStdoutData(chunk);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const trimmed = chunk.trim();
      if (trimmed) {
        this.#logger.warn("skydive.stdio_helper.stderr", { text: trimmed });
      }
    });

    child.stdin?.on("error", () => {
      // Child exit handler reports disconnect.
    });

    child.once("error", (error: Error) => {
      this.#clearAuthTimer();
      this.emit("error", error);
      this.#handleDisconnect();
    });

    child.once("exit", (code, signal) => {
      this.#clearAuthTimer();
      this.#logger.info("skydive.stdio_helper.exited", {
        code: code ?? undefined,
        signal: signal ?? undefined,
      });
      this.#handleDisconnect();
    });

    // Initial hello line delivers the one-time 64-hex token over private stdin.
    child.stdin?.write(`${JSON.stringify({ token: this.#authToken })}\n`);
    return this.endpoint;
  }

  sendJson<TData extends object>(
    type: string,
    data: TData,
    id?: string,
  ): boolean {
    const stdin = this.#child?.stdin;
    if (!stdin || stdin.destroyed || !this.#authenticated || this.#closed) {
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
    try {
      stdin.write(`${JSON.stringify(envelope)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  sendBinary(
    kind: SkydiveBinaryKind,
    ts: number,
    seq: number,
    payload: Uint8Array,
  ): boolean {
    const stdin = this.#child?.stdin;
    if (!stdin || stdin.destroyed || !this.#authenticated || this.#closed) {
      return false;
    }
    try {
      const encoded = encodeBinaryFrame(kind, ts, seq, payload);
      if (encoded.byteLength > MAX_BINARY_RECORD_BYTES) {
        return false;
      }
      const packet = Buffer.allocUnsafe(4 + encoded.byteLength);
      packet.writeUInt32BE(encoded.byteLength, 0);
      packet.set(encoded, 4);
      stdin.write(packet);
      return true;
    } catch {
      return false;
    }
  }

  async close(timeoutMs = 1_500): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearAuthTimer();
    const child = this.#child;
    this.#child = undefined;
    const wasAuthenticated = this.#authenticated;
    this.#authenticated = false;
    this.#buffer = Buffer.alloc(0);

    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          this.#seq += 1;
          child.stdin.end(
            `${JSON.stringify({
              type: "session.stop",
              id: `srv-${this.#seq}`,
              seq: this.#seq,
              ts: Date.now(),
              v: this.#negotiatedEnvelopeVersion,
              data: { reason: "shutdown" },
            })}\n`,
          );
        }
      } catch {
        // Ignore broken pipe during teardown.
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        let killFallbackTimer: NodeJS.Timeout | undefined;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killFallbackTimer) {
            clearTimeout(killFallbackTimer);
            killFallbackTimer = undefined;
          }
          resolve();
        };
        const timer = setTimeout(() => {
          if (this.#platform === "win32" && child.pid !== undefined) {
            try {
              const killer = this.#spawnFn(
                "taskkill.exe",
                ["/F", "/T", "/PID", String(child.pid)],
                { stdio: "ignore", windowsHide: true },
              );
              const onTaskkillDone = () => {
                finish();
              };
              killer.once("close", onTaskkillDone);
              killer.once("exit", onTaskkillDone);
              killer.once("error", () => {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // Process may have exited already.
                }
                finish();
              });
              killFallbackTimer = setTimeout(() => {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // Process may have exited already.
                }
                finish();
              }, 500);
              killFallbackTimer.unref?.();
              return;
            } catch {
              try {
                child.kill("SIGKILL");
              } catch {
                // Process may have exited already.
              }
              finish();
              return;
            }
          }
          try {
            child.kill("SIGTERM");
          } catch {
            // Process may have exited already.
          }
          finish();
        }, timeoutMs);
        timer.unref?.();
        child.once("exit", finish);
      });
    }

    if (wasAuthenticated) {
      this.emit("disconnected");
    }
  }

  #clearAuthTimer(): void {
    if (this.#authTimer) {
      clearTimeout(this.#authTimer);
      this.#authTimer = undefined;
    }
  }

  #handleDisconnect(): void {
    const wasAuthenticated = this.#authenticated;
    this.#authenticated = false;
    this.#child = undefined;
    if (wasAuthenticated) {
      this.emit("disconnected");
    }
  }

  #onStdoutData(chunk: Buffer): void {
    if (this.#closed) return;
    this.#buffer =
      this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

    while (this.#buffer.length > 0 && !this.#closed) {
      // Skip stray whitespace / CR / LF between JSON lines.
      const first = this.#buffer[0]!;
      if (first === 0x0a || first === 0x0d) {
        this.#buffer = this.#buffer.subarray(1);
        continue;
      }

      if (first === 0x7b /* '{' */) {
        const nl = this.#buffer.indexOf(0x0a);
        if (nl < 0) {
          if (this.#buffer.length > MAX_JSON_LINE_BYTES) {
            this.#logger.warn("skydive.stdio_helper.json_line_too_large");
            void this.close(200);
          }
          return;
        }
        const rawLine = this.#buffer.subarray(0, nl).toString("utf8");
        this.#buffer = this.#buffer.subarray(nl + 1);
        this.#handleJsonLine(rawLine);
        continue;
      }

      // Length-prefixed binary frame: [u32 BE length][kind][ts][seq][payload]
      if (this.#buffer.length < 4) return;
      const frameLen = this.#buffer.readUInt32BE(0);
      if (
        frameLen < BINARY_HEADER_BYTES ||
        frameLen > MAX_BINARY_RECORD_BYTES
      ) {
        this.#logger.warn("skydive.stdio_helper.invalid_binary_length", {
          frameLen,
        });
        void this.close(200);
        return;
      }
      if (this.#buffer.length < 4 + frameLen) return;
      const rawFrame = new Uint8Array(this.#buffer.subarray(4, 4 + frameLen));
      this.#buffer = this.#buffer.subarray(4 + frameLen);
      this.#handleBinaryRecord(rawFrame);
    }
  }

  #handleJsonLine(rawJson: string): void {
    let message: CompanionToHostMessage;
    try {
      message = validateCompanionMessage(parseEnvelopeJson(rawJson));
    } catch (error) {
      if (!this.#authenticated) {
        const reason =
          error instanceof ProtocolValidationError &&
          error.code === "UNSUPPORTED_PROTOCOL_VERSION"
            ? "unsupported_protocol_version"
            : "invalid_auth_frame";
        this.emit("clientRejected", { reason });
        void this.close(200);
      }
      return;
    }

    if (!this.#authenticated) {
      if (message.type !== "auth") {
        this.emit("clientRejected", { reason: "auth_required" });
        void this.close(200);
        return;
      }
      const auth: AuthData = message.data;
      if (auth.protocol_version !== SKYDIVE_PROTOCOL_VERSION) {
        this.emit("clientRejected", { reason: "unsupported_protocol_version" });
        void this.close(200);
        return;
      }
      if (!verifyAuthToken(this.#authToken, auth.token)) {
        this.emit("clientRejected", { reason: "invalid_token" });
        void this.close(200);
        return;
      }
      this.#clearAuthTimer();
      this.#authenticated = true;
      this.#negotiatedEnvelopeVersion =
        (auth.protocol_minor ?? 0) >= 1
          ? SKYDIVE_PROTOCOL_VERSION_STRING
          : "1.0";
      this.emit("authenticated", auth);
      return;
    }

    this.emit("message", message);
  }

  #handleBinaryRecord(rawFrame: Uint8Array): void {
    if (!this.#authenticated) {
      this.emit("clientRejected", { reason: "binary_before_auth" });
      void this.close(200);
      return;
    }
    try {
      const decoded = decodeBinaryFrame(rawFrame);
      this.emit("binary", decoded);
    } catch (error) {
      this.#logger.warn("skydive.stdio_helper.invalid_binary_frame", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
