import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  SkydiveControlClient,
  SkydiveControlServer,
  WebSocketFrameDecoder,
  assertValidSocketPathLength,
  computeAcceptKey,
  createSecureSocketDir,
  encodeWebSocketFrame,
  generateAuthToken,
  verifySecureSocketDir,
  OPCODE_TEXT,
} from "../packages/core/src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("RFC6455 UDS transport & socket security", () => {
  it("creates 0700 non-symlink socket dirs under 104 bytes and rejects insecure dirs/symlinks", () => {
    const loc = createSecureSocketDir();
    tempDirs.push(loc.dirPath);

    const stat = lstatSync(loc.dirPath);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.mode & 0o777).toBe(0o700);
    expect(Buffer.byteLength(loc.socketPath, "utf8")).toBeLessThan(104);
    expect(() => verifySecureSocketDir(loc.dirPath)).not.toThrow();

    const parent = mkdtempSync("/tmp/skydive-test-");
    tempDirs.push(parent);
    const realDir = path.join(parent, "real");
    const linkDir = path.join(parent, "link");
    chmodSync(parent, 0o700);
    symlinkSync(parent, linkDir);
    expect(() => verifySecureSocketDir(linkDir)).toThrow(/symlink/);

    chmodSync(parent, 0o755);
    expect(() => verifySecureSocketDir(parent)).toThrow(/insecure mode/);
    expect(realDir.length).toBeGreaterThan(0);

    expect(() =>
      assertValidSocketPathLength("/tmp/" + "a".repeat(100)),
    ).toThrow(/103 bytes/);
  });

  it("authenticates 32-byte hex token, transfers JSON + >BdI binary, and rejects 2nd concurrent client", async () => {
    const token = generateAuthToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const server = new SkydiveControlServer({ authToken: token });
    const socketPath = await server.start();

    try {
      const receivedByServer: string[] = [];
      const binaryByServer: number[] = [];
      server.on("message", (msg) => {
        receivedByServer.push(msg.type);
      });
      server.on("binary", (frame) => {
        binaryByServer.push(frame.kind);
      });

      const client1 = new SkydiveControlClient({
        socketPath,
        authToken: token,
      });
      const client1Messages: string[] = [];
      const client1Binary: number[] = [];
      client1.on("message", (msg) => client1Messages.push(msg.type));
      client1.on("binary", (frame) => client1Binary.push(frame.kind));

      await client1.connect(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(server.isClientConnected).toBe(true);

      // Second concurrent client must be rejected immediately
      const rejectedEvent = new Promise<string>((resolve) => {
        server.once("clientRejected", (evt: { reason: string }) => {
          resolve(evt.reason);
        });
      });
      const client2 = new SkydiveControlClient({
        socketPath,
        authToken: token,
      });
      await expect(client2.connect(true)).rejects.toThrow();
      expect(await rejectedEvent).toBe("concurrent_client");

      // Bidirectional JSON + binary
      client1.sendJson("launcher.state", {
        visible: true,
        working: false,
        state: "idle",
        settings_ready: true,
      });
      client1.sendBinary(
        BINARY_KIND_JPEG,
        100.5,
        7,
        new Uint8Array([0xff, 0xd8]),
      );
      server.sendJson("say", { text: "Hello", speak: false });
      server.sendBinary(
        BINARY_KIND_MIC_PCM16,
        200.5,
        8,
        new Uint8Array([1, 2, 3, 4]),
      );

      await new Promise((r) => setTimeout(r, 30));
      expect(receivedByServer).toEqual(["launcher.state"]);
      expect(binaryByServer).toEqual([BINARY_KIND_JPEG]);
      expect(client1Messages).toEqual(["say"]);
      expect(client1Binary).toEqual([BINARY_KIND_MIC_PCM16]);

      await client1.close();
    } finally {
      await server.close();
    }
  });

  it("rejects wrong token and unauthenticated timeout", async () => {
    const server = new SkydiveControlServer({ authTimeoutMs: 80 });
    const socketPath = await server.start();
    try {
      const badTokenClient = new SkydiveControlClient({
        socketPath,
        authToken: "0".repeat(64),
      });
      const closedPromise = new Promise<number>((resolve) => {
        badTokenClient.once("serverClose", resolve);
        badTokenClient.once("close", () => resolve(0));
      });
      await badTokenClient.connect(true);
      await closedPromise;
      expect(server.isClientConnected).toBe(false);

      const silentClient = new SkydiveControlClient({ socketPath });
      const timeoutClosed = new Promise<string>((resolve) => {
        server.once("clientRejected", (evt: { reason: string }) =>
          resolve(evt.reason),
        );
      });
      await silentClient.connect(false);
      expect(await timeoutClosed).toBe("auth_timeout");
      await silentClient.close();
    } finally {
      await server.close();
    }
  });

  it("decodes fragmented and chunked RFC6455 frames", () => {
    const decoder = new WebSocketFrameDecoder({ requireMasked: true });
    const f1 = encodeWebSocketFrame(
      OPCODE_TEXT,
      Buffer.from("hello ", "utf8"),
      true,
    );
    const f2 = encodeWebSocketFrame(
      OPCODE_TEXT,
      Buffer.from("world", "utf8"),
      true,
    );
    // Split f1 across byte boundaries
    expect(decoder.push(f1.subarray(0, 3))).toEqual([]);
    const out1 = decoder.push(Buffer.concat([f1.subarray(3), f2]));
    expect(out1.map((f) => f.payload.toString("utf8"))).toEqual([
      "hello ",
      "world",
    ]);
  });

  it("rejects pipelined invalid+valid auth frames, oversized upgrade headers, invalid UTF-8, and symlink baseDir", async () => {
    const parent = mkdtempSync("/tmp/skydive-base-");
    tempDirs.push(parent);
    const linkBase = path.join(parent, "link");
    symlinkSync(parent, linkBase);
    expect(() => createSecureSocketDir({ baseDir: linkBase })).toThrow(
      /symlink/,
    );

    const token = generateAuthToken();
    const server = new SkydiveControlServer({ authToken: token });
    const socketPath = await server.start();
    try {
      // 1. Oversized >16KiB upgrade header in a single chunk
      const bigHeaderResp = await new Promise<string>((resolve) => {
        const sock = net.createConnection(socketPath, () => {
          sock.write(
            `GET /control HTTP/1.1\r\nHost: localhost\r\nX-Pad: ${"a".repeat(17 * 1024)}\r\n\r\n`,
          );
        });
        let buf = "";
        sock.on("data", (d) => {
          buf += d.toString("latin1");
        });
        sock.on("close", () => resolve(buf));
      });
      expect(bigHeaderResp).toContain("431");

      // 2. Pipelined [bad auth, valid auth] in one TCP/UDS packet
      let authenticatedCount = 0;
      server.on("authenticated", () => {
        authenticatedCount += 1;
      });
      await new Promise<void>((resolve) => {
        const key = randomBytes(16).toString("base64");
        const badAuth = encodeWebSocketFrame(
          OPCODE_TEXT,
          Buffer.from(
            JSON.stringify({
              type: "auth",
              id: "1",
              seq: 1,
              ts: 1,
              data: {
                token: "0".repeat(64),
                protocol_version: 1,
                app_version: "1.0",
                pid: 1,
              },
            }),
          ),
          true,
        );
        const goodAuth = encodeWebSocketFrame(
          OPCODE_TEXT,
          Buffer.from(
            JSON.stringify({
              type: "auth",
              id: "2",
              seq: 2,
              ts: 2,
              data: {
                token,
                protocol_version: 1,
                app_version: "1.0",
                pid: 1,
              },
            }),
          ),
          true,
        );
        const sock = net.createConnection(socketPath, () => {
          sock.write(
            "GET /control HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
              `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        sock.once("data", (d) => {
          expect(d.toString("latin1")).toContain(computeAcceptKey(key));
          sock.write(Buffer.concat([badAuth, goodAuth]));
        });
        sock.on("close", () => resolve());
      });
      expect(authenticatedCount).toBe(0);
      expect(server.isClientConnected).toBe(false);

      // 3. Invalid UTF-8 text frame closes with RFC6455 1007
      const rejectedReason = new Promise<string>((resolve) => {
        server.once("clientRejected", (evt: { reason: string }) =>
          resolve(evt.reason),
        );
      });
      await new Promise<void>((resolve) => {
        const key = randomBytes(16).toString("base64");
        const invalidUtf8 = encodeWebSocketFrame(
          OPCODE_TEXT,
          Buffer.from([0xff, 0xfe, 0xfd]),
          true,
        );
        const sock = net.createConnection(socketPath, () => {
          sock.write(
            "GET /control HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
              `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        sock.once("data", () => {
          sock.write(invalidUtf8);
        });
        sock.on("close", () => resolve());
      });
      expect(await rejectedReason).toBe("invalid_utf8");
    } finally {
      await server.close();
    }
  });
});
