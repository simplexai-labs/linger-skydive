import { createHash, randomBytes } from "node:crypto";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const OPCODE_CONTINUATION = 0x0;
export const OPCODE_TEXT = 0x1;
export const OPCODE_BINARY = 0x2;
export const OPCODE_CLOSE = 0x8;
export const OPCODE_PING = 0x9;
export const OPCODE_PONG = 0xa;

export interface DecodedWebSocketFrame {
  readonly opcode: number;
  readonly payload: Buffer;
}

export interface HttpUpgradeHead {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly remainder: Buffer;
}

export interface HttpUpgradeResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly remainder: Buffer;
}

export class WebSocketProtocolError extends Error {
  readonly closeCode: number;

  constructor(closeCode: number, message: string) {
    super(message);
    this.name = "WebSocketProtocolError";
    this.closeCode = closeCode;
  }
}

export function computeAcceptKey(secWebSocketKey: string): string {
  return createHash("sha1")
    .update(secWebSocketKey + WS_GUID)
    .digest("base64");
}

export function parseHttpUpgradeRequest(
  buffer: Buffer,
): HttpUpgradeHead | undefined {
  const headerEnd = buffer.indexOf("\r\n\r\n");
  if (headerEnd === -1) return undefined;

  const rawHead = buffer.subarray(0, headerEnd).toString("latin1");
  const remainder = buffer.subarray(headerEnd + 4);
  const lines = rawHead.split("\r\n");
  const requestLine = lines[0];
  if (!requestLine) {
    throw new WebSocketProtocolError(1002, "Missing HTTP request line");
  }
  const parts = requestLine.split(" ");
  const method = parts[0] ?? "";
  const reqPath = parts[1] ?? "/";
  const headers: Record<string, string> = {};

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[name] = val;
  }

  return { method, path: reqPath, headers, remainder };
}

export function parseHttpUpgradeResponse(
  buffer: Buffer,
): HttpUpgradeResponse | undefined {
  const headerEnd = buffer.indexOf("\r\n\r\n");
  if (headerEnd === -1) return undefined;

  const rawHead = buffer.subarray(0, headerEnd).toString("latin1");
  const remainder = buffer.subarray(headerEnd + 4);
  const lines = rawHead.split("\r\n");
  const statusLine = lines[0] ?? "";
  const match = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(statusLine);
  if (!match?.[1]) {
    throw new WebSocketProtocolError(1002, "Malformed HTTP upgrade response");
  }
  const statusCode = Number(match[1]);
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[name] = val;
  }
  return { statusCode, headers, remainder };
}

export function encodeWebSocketFrame(
  opcode: number,
  payload: Uint8Array,
  masked: boolean,
): Buffer {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) {
    headerLen += 2;
  } else if (len > 0xffff) {
    headerLen += 8;
  }
  if (masked) {
    headerLen += 4;
  }

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);

  const maskBit = masked ? 0x80 : 0x00;
  let offset = 2;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 0xffff) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const maskKey = randomBytes(4);
    maskKey.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      out[offset + i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
    }
  } else if (len > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(
      out,
      offset,
    );
  }

  return out;
}

export function encodeCloseFrame(
  code: number,
  reason: string,
  masked: boolean,
): Buffer {
  const reasonBytes = Buffer.from(reason, "utf8");
  const payload = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return encodeWebSocketFrame(OPCODE_CLOSE, payload, masked);
}

export interface WebSocketFrameDecoderOptions {
  readonly requireMasked: boolean;
  readonly rejectMasked?: boolean;
  readonly maxPayloadBytes?: number;
}

const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export class WebSocketFrameDecoder {
  #buffer: Buffer = Buffer.alloc(0);
  #fragmentOpcode: number | undefined;
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  readonly #requireMasked: boolean;
  readonly #rejectMasked: boolean;
  readonly #maxPayloadBytes: number;

  constructor(options: WebSocketFrameDecoderOptions) {
    this.#requireMasked = options.requireMasked;
    this.#rejectMasked = options.rejectMasked ?? false;
    this.#maxPayloadBytes =
      options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  }

  push(chunk: Buffer): DecodedWebSocketFrame[] {
    if (chunk.byteLength > 0) {
      this.#buffer =
        this.#buffer.byteLength === 0
          ? chunk
          : Buffer.concat([this.#buffer, chunk]);
    }
    const frames: DecodedWebSocketFrame[] = [];

    while (this.#buffer.byteLength >= 2) {
      const b0 = this.#buffer[0] ?? 0;
      const b1 = this.#buffer[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;

      if (rsv !== 0) {
        throw new WebSocketProtocolError(
          1002,
          "Unsupported WebSocket RSV bits",
        );
      }
      if (this.#requireMasked && !masked) {
        throw new WebSocketProtocolError(
          1002,
          "Client WebSocket frames must be masked",
        );
      }
      if (this.#rejectMasked && masked) {
        throw new WebSocketProtocolError(
          1002,
          "Server WebSocket frames must not be masked",
        );
      }

      let offset = 2;
      if (len === 126) {
        if (this.#buffer.byteLength < 4) break;
        len = this.#buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.#buffer.byteLength < 10) break;
        const bigLen = this.#buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.#maxPayloadBytes)) {
          throw new WebSocketProtocolError(1009, "WebSocket frame too large");
        }
        len = Number(bigLen);
        offset = 10;
      }

      if (len > this.#maxPayloadBytes) {
        throw new WebSocketProtocolError(1009, "WebSocket frame too large");
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + len;
      if (this.#buffer.byteLength < totalLen) break;

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || len > 125)) {
        throw new WebSocketProtocolError(
          1002,
          "Control frames must not be fragmented or exceed 125 bytes",
        );
      }

      const payload = Buffer.allocUnsafe(len);
      if (masked) {
        const m0 = this.#buffer[offset] ?? 0;
        const m1 = this.#buffer[offset + 1] ?? 0;
        const m2 = this.#buffer[offset + 2] ?? 0;
        const m3 = this.#buffer[offset + 3] ?? 0;
        const mask = [m0, m1, m2, m3];
        const dataStart = offset + 4;
        for (let i = 0; i < len; i += 1) {
          payload[i] = (this.#buffer[dataStart + i] ?? 0) ^ (mask[i & 3] ?? 0);
        }
      } else if (len > 0) {
        this.#buffer.copy(payload, 0, offset, offset + len);
      }

      this.#buffer = this.#buffer.subarray(totalLen);

      if (isControl) {
        frames.push({ opcode, payload });
        continue;
      }

      if (opcode === OPCODE_CONTINUATION) {
        if (this.#fragmentOpcode === undefined) {
          throw new WebSocketProtocolError(
            1002,
            "Unexpected continuation frame",
          );
        }
        this.#fragmentBytes += payload.byteLength;
        if (this.#fragmentBytes > this.#maxPayloadBytes) {
          throw new WebSocketProtocolError(
            1009,
            "Fragmented WebSocket message too large",
          );
        }
        this.#fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.#fragments, this.#fragmentBytes);
          const completeOpcode = this.#fragmentOpcode;
          this.#fragmentOpcode = undefined;
          this.#fragments = [];
          this.#fragmentBytes = 0;
          frames.push({ opcode: completeOpcode, payload: full });
        }
        continue;
      }

      if (this.#fragmentOpcode !== undefined) {
        throw new WebSocketProtocolError(
          1002,
          "Expected continuation frame before new data frame",
        );
      }

      if (fin) {
        frames.push({ opcode, payload });
      } else {
        this.#fragmentOpcode = opcode;
        this.#fragments = [payload];
        this.#fragmentBytes = payload.byteLength;
      }
    }

    return frames;
  }
}
