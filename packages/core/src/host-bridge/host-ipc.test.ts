import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LiveSkydiveHost } from "../live/host.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { StdioCompanionTransport } from "../transport/stdio-companion-transport.js";
import { SLIDING_WINDOW_PARTIAL_STT_MS } from "../voice/voice-session.js";
import {
  buildProvisionVoiceConfig,
  parseHostProvisionPayload,
  startHostIpcServer,
  type HostIpcStatusSnapshot,
} from "./host-ipc.js";

function sendHostRpc(
  socketPath: string,
  token: string,
  requests: readonly { id: string; method: string; params?: Record<string, unknown> }[],
): Promise<{
  responses: Array<{ id: string | null; ok: boolean; result?: unknown; error?: string }>;
  events: Array<{ event: string; data: unknown }>;
}> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    const responses: Array<{
      id: string | null;
      ok: boolean;
      result?: unknown;
      error?: string;
    }> = [];
    const events: Array<{ event: string; data: unknown }> = [];
    let buf = "";

    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("Host IPC RPC timed out"));
    }, 3_000);

    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    sock.on("connect", () => {
      sock.write(`${token}\n`);
      for (const req of requests) {
        sock.write(`${JSON.stringify(req)}\n`);
      }
    });

    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      while (true) {
        const idx = buf.indexOf("\n");
        if (idx < 0) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.event === "string") {
          events.push({ event: parsed.event, data: parsed.data });
        } else {
          responses.push(
            parsed as {
              id: string | null;
              ok: boolean;
              result?: unknown;
              error?: string;
            },
          );
          if (responses.length >= requests.length) {
            clearTimeout(timer);
            sock.destroy();
            resolve({ responses, events });
            return;
          }
        }
      }
    });
  });
}

describe("thin-host provision, host-ipc, and latency tuning", () => {
  it("tightens SLIDING_WINDOW_PARTIAL_STT_MS to 300ms for earlier speculative pre-execution", () => {
    expect(SLIDING_WINDOW_PARTIAL_STT_MS).toBe(300);
  });

  it("parses SkydiveHostProvisionPayload with zero idle hibernation by default", () => {
    const parsed = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: "/tmp/skydive-test-store",
      visionModel: {
        source: "byok",
        provider: "openai-compatible",
        baseUrl: "http://192.168.10.118:3425/v1",
        model: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        apiKey: "secret-key",
        supportsVision: true,
      },
      speech: {
        enabled: true,
        stt: {
          baseUrl: "http://127.0.0.1:18101/v1",
          model: "sensevoice-small",
        },
      },
      preferences: {
        mode: "drive",
        launcherShortcut: "CommandOrControl+Shift+Space",
      },
    });

    expect(parsed.preferences.idleCaptureHibernateMs).toBe(0);
    expect(parsed.visionModel?.source).toBe("byok");
    const voiceCfg = buildProvisionVoiceConfig(parsed);
    expect(voiceCfg.voiceMode).toBe("local-live");
    expect(voiceCfg.sttAdapter?.isLocalOnly).toBe(true);
  });

  it("serves host.get_status, host.update_provision, and permissions.query over host-ipc", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const initialProvision = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      visionModel: {
        source: "byok",
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:11435/v1",
        model: "qwen4-35b",
        supportsVision: true,
      },
      speech: { enabled: false },
      preferences: {
        mode: "drive",
        launcherShortcut: "CommandOrControl+Shift+Space",
      },
    });

    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: hostTransport,
      idleCaptureHibernateMs: 0,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
    });
    await engine.start();
    const ipc = await startHostIpcServer(engine, { initialProvision });

    try {
      const { responses, events } = await sendHostRpc(
        ipc.socketPath,
        ipc.authToken,
        [
          { id: "1", method: "host.get_status" },
          {
            id: "2",
            method: "host.update_provision",
            params: {
              provision: {
                ...initialProvision,
                speech: {
                  enabled: true,
                  stt: {
                    baseUrl: "http://127.0.0.1:18101/v1",
                    model: "sensevoice-small",
                  },
                },
                preferences: {
                  mode: "guide",
                  launcherShortcut: "Alt+Shift+Space",
                },
              },
            },
          },
          { id: "3", method: "permissions.query" },
        ],
      );

      expect(responses).toHaveLength(3);
      expect(responses[0]?.ok).toBe(true);
      const firstStatus = responses[0]?.result as HostIpcStatusSnapshot;
      expect(firstStatus.mode).toBe("drive");
      expect(firstStatus.speechReady).toBe(false);

      expect(responses[1]?.ok).toBe(true);
      const updatedStatus = responses[1]?.result as HostIpcStatusSnapshot;
      expect(updatedStatus.mode).toBe("guide");
      expect(updatedStatus.speechEnabled).toBe(true);
      expect(updatedStatus.speechReady).toBe(true);
      expect(events.some((e) => e.event === "event.status_changed")).toBe(true);

      expect(responses[2]?.ok).toBe(true);
    } finally {
      await ipc.close();
      await engine.stop("shutdown");
    }
  });

  it("bridges StdioCompanionTransport mixed NDJSON and binary JPEG frames over stdio", async () => {
    const script = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.once("line", (line) => {',
      '  const hello = JSON.parse(line);',
      '  process.stdout.write(JSON.stringify({ id: "h-1", seq: 1, ts: Date.now(), type: "auth", data: { token: hello.token, pid: process.pid, protocol_version: 1, app_version: "0.1.0", platform: process.platform, capabilities: ["private_stdio"] } }) + "\\n");',
      '  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);',
      '  const hdr = Buffer.alloc(4 + 13);',
      '  hdr.writeUInt32BE(13 + jpeg.length, 0);',
      '  hdr.writeUInt8(1, 4);',
      '  hdr.writeDoubleBE(Date.now(), 5);',
      '  hdr.writeUInt32BE(7, 13);',
      '  process.stdout.write(Buffer.concat([hdr, jpeg]));',
      '});',
    ].join("\n");

    const transport = new StdioCompanionTransport({
      executablePath: process.execPath,
      args: ["-e", script],
    });

    const authed = new Promise<void>((resolve, reject) => {
      transport.once("authenticated", () => resolve());
      transport.once("clientRejected", (r) =>
        reject(new Error(`rejected: ${r.reason}`)),
      );
    });
    const frame = new Promise<{ seq: number; len: number }>((resolve) => {
      transport.once("binary", (bin) =>
        resolve({ seq: bin.seq, len: bin.payload.byteLength }),
      );
    });

    try {
      await transport.start();
      await authed;
      expect(transport.isClientConnected).toBe(true);
      const bin = await frame;
      expect(bin.seq).toBe(7);
      expect(bin.len).toBe(4);
    } finally {
      await transport.close(500);
    }
  });

  it("filters .onnx model paths out of tryLoadSileroVadBinding extraPaths in buildProvisionVoiceConfig", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "skydive-onnx-path-"));
    const onnxPath = path.join(tmpDir, "silero_vad.onnx");
    writeFileSync(onnxPath, "not-valid-javascript-{{{", "utf8");
    try {
      const parsed = parseHostProvisionPayload({
        schemaVersion: 1,
        storageDir: tmpDir,
        speech: {
          enabled: true,
          sileroVadOnnxPath: onnxPath,
          stt: {
            baseUrl: "http://127.0.0.1:18101/v1",
            model: "sensevoice-small",
          },
        },
        preferences: {
          mode: "drive",
          launcherShortcut: "CommandOrControl+Shift+Space",
        },
      });
      const cfg = buildProvisionVoiceConfig(parsed);
      expect(typeof cfg.neuralVadFactory).toBe("function");
      // Invoking neuralVadFactory must never attempt CJS require() on `.onnx` or throw SyntaxError
      expect(() => {
        if (typeof cfg.neuralVadFactory === "function") {
          const maybeModel = cfg.neuralVadFactory();
          if (maybeModel && "close" in maybeModel) {
            maybeModel.close?.();
          }
        }
      }).not.toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
