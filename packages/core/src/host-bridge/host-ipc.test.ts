import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LiveSkydiveHost } from "../live/host.js";
import { LiveModelClient } from "../live/model-client.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { StdioCompanionTransport } from "../transport/stdio-companion-transport.js";
import { SLIDING_WINDOW_PARTIAL_STT_MS } from "../voice/voice-session.js";
import {
  buildProvisionModelConfig,
  buildProvisionVoiceConfig,
  parseHostProvisionPayload,
  startHostIpcServer,
  type HostIpcStatusSnapshot,
} from "./host-ipc.js";

function sendHostRpc(
  socketPath: string,
  token: string,
  requests: readonly {
    id: string;
    method: string;
    params?: Record<string, unknown>;
  }[],
): Promise<{
  responses: Array<{
    id: string | null;
    ok: boolean;
    result?: unknown;
    error?: string;
  }>;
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

  it("parses SkydiveHostProvisionPayload with 15s idle hibernation and proactiveWatch=false by default (WHI-2014)", () => {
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

    expect(parsed.preferences.idleCaptureHibernateMs).toBe(15_000);
    expect(parsed.preferences.proactiveWatch).toBeUndefined();
    expect(parsed.visionModel?.source).toBe("byok");
    const explicitZero = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: "/tmp/skydive-test-store",
      speech: { enabled: false },
      preferences: {
        mode: "drive",
        launcherShortcut: "CommandOrControl+Shift+Space",
        idleCaptureHibernateMs: 0,
        proactiveWatch: true,
      },
    });
    expect(explicitZero.preferences.idleCaptureHibernateMs).toBe(0);
    expect(explicitZero.preferences.proactiveWatch).toBe(true);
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
      "  const hello = JSON.parse(line);",
      '  process.stdout.write(JSON.stringify({ id: "h-1", seq: 1, ts: Date.now(), type: "auth", data: { token: hello.token, pid: process.pid, protocol_version: 1, app_version: "0.1.0", platform: process.platform, capabilities: ["private_stdio"] } }) + "\\n");',
      "  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);",
      "  const hdr = Buffer.alloc(4 + 13);",
      "  hdr.writeUInt32BE(13 + jpeg.length, 0);",
      "  hdr.writeUInt8(1, 4);",
      "  hdr.writeDoubleBE(Date.now(), 5);",
      "  hdr.writeUInt32BE(7, 13);",
      "  process.stdout.write(Buffer.concat([hdr, jpeg]));",
      "});",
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

  it("streams custom-baseUrl Anthropic /messages and BYOK openai-responses /responses natively", async () => {
    const seenRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];

    // 1. Custom baseUrl with provider: "anthropic" -> POST /messages (SSE + prefill)
    const anthropicProvision = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      visionModel: {
        source: "byok",
        provider: "anthropic",
        protocol: "anthropic",
        baseUrl: "https://anthropic-proxy.example.com/custom-v1",
        endpoint: "/messages",
        model: "claude-sonnet-4-20250514",
        apiKey: "sk-ant-custom",
        supportsVision: true,
      },
      speech: { enabled: false },
      preferences: { mode: "drive", launcherShortcut: "Ctrl+Shift+Space" },
    });

    const anthropicClient = new LiveModelClient({
      adapterConfig: buildProvisionModelConfig(anthropicProvision),
      fetchFn: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        seenRequests.push({ url, headers, body });
        const sse = [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":80}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"click 500 500"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":6}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const ac = new AbortController();
    await anthropicClient.prefill(
      [{ role: "system", content: "Sys" }],
      ac.signal,
    );
    let fastOut = "";
    for await (const delta of anthropicClient.streamFast(
      [
        { role: "system", content: "Sys" },
        {
          role: "user",
          content: [
            { type: "text", text: "Click center" },
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" },
            },
          ],
        },
      ],
      ac.signal,
    )) {
      fastOut += delta;
    }
    expect(fastOut).toBe("click 500 500");
    expect(seenRequests[1]?.url).toBe(
      "https://anthropic-proxy.example.com/custom-v1/messages",
    );
    expect(seenRequests[1]?.headers["x-api-key"]).toBe("sk-ant-custom");
    expect(seenRequests[1]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(anthropicClient.lastUsage).toEqual({
      promptTokens: 200,
      completionTokens: 6,
      cachedTokens: 80,
    });

    // 2. BYOK protocol: "openai-responses" -> POST /responses (SSE Fast + Slow JSON)
    const responsesProvision = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      visionModel: {
        source: "byok",
        provider: "openai-compatible",
        protocol: "openai-responses",
        baseUrl: "https://responses-gw.example.com/v1",
        endpoint: "/responses",
        model: "gpt-5.2",
        apiKey: "sk-resp-key",
        supportsVision: true,
      },
      speech: { enabled: false },
      preferences: { mode: "drive", launcherShortcut: "Ctrl+Shift+Space" },
    });

    const responsesClient = new LiveModelClient({
      adapterConfig: buildProvisionModelConfig(responsesProvision),
      fetchFn: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        seenRequests.push({ url, headers, body });
        const sse = [
          'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Checking screen"}\n\n',
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"{\\"goal_met\\":true,\\"keep_running\\":false,\\"next_plan\\":\\"\\",\\"user_reply\\":\\"Done\\"}"}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":300,"output_tokens":24,"input_tokens_details":{"cached_tokens":192}}}}\n\n',
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const slowRes = await responsesClient.completeSlow(
      [
        { role: "system", content: "Arbiter sys" },
        {
          role: "user",
          content: [
            { type: "text", text: "Verify done" },
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" },
            },
          ],
        },
      ],
      ac.signal,
    );
    const lastReq = seenRequests[seenRequests.length - 1]!;
    expect(lastReq.url).toBe("https://responses-gw.example.com/v1/responses");
    expect(lastReq.body.instructions).toBe("Arbiter sys");
    expect(JSON.parse(slowRes.content).goal_met).toBe(true);
    expect(slowRes.reasoning).toContain("Checking screen");
    expect(slowRes.usage).toEqual({
      promptTokens: 300,
      completionTokens: 24,
      cachedTokens: 192,
    });
  });

  it("exposes companion capabilities and triggers graceful onShutdownRequested on host.shutdown", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const initialProvision = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      speech: { enabled: false },
      preferences: { mode: "drive", launcherShortcut: "Ctrl+Shift+Space" },
    });
    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: pair.hostTransport,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
    });
    await engine.start();
    const companion = pair.createCompanionClient();
    companion.connect();
    companion.sendEnvelope("auth", {
      token: engine.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "0.3.0",
      pid: 1234,
      capabilities: ["capture", "input", "mic", "hotkey", "native_capsule"],
    });

    let shutdownCount = 0;
    const ipc = await startHostIpcServer(engine, {
      initialProvision,
      onShutdownRequested: () => {
        shutdownCount += 1;
      },
    });

    try {
      const { responses } = await sendHostRpc(ipc.socketPath, ipc.authToken, [
        { id: "s1", method: "host.get_status" },
        { id: "s2", method: "host.shutdown" },
      ]);
      const snap = responses[0]?.result as HostIpcStatusSnapshot;
      expect(snap.capabilities).toContain("hotkey");
      expect(snap.capabilities).toContain("native_capsule");
      expect(responses[1]?.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(shutdownCount).toBe(1);
    } finally {
      await ipc.close();
      await engine.stop("shutdown");
    }
  });

  it("propagates customInstructions, pointerSpeedMode, disabled hotkey ('none'), and session.clear_memory over Host IPC", async () => {
    const initialProvision = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      speech: { enabled: false },
      preferences: {
        mode: "drive",
        launcherShortcut: "",
        pointerSpeedMode: "fast",
        customInstructions: "Always confirm before sending email.",
      },
    });
    expect(initialProvision.preferences.launcherShortcut).toBe("none");
    expect(initialProvision.preferences.pointerSpeedMode).toBe("fast");
    expect(initialProvision.preferences.customInstructions).toBe(
      "Always confirm before sending email.",
    );

    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      settings: {
        mode: "drive",
        provider: "fake",
        modelName: "fake-v1",
        launcherShortcut: initialProvision.preferences.launcherShortcut,
        pointerSpeedMode: initialProvision.preferences.pointerSpeedMode,
        systemPrompt: initialProvision.preferences.customInstructions,
      },
    });
    await engine.start();

    // Seed a task memory entry so we can verify session.clear_memory wipes it while preserving settings.
    const turn = engine.memory?.beginTurn("Seeded task");
    if (turn !== undefined) engine.memory?.endTurn(turn, "completed");

    const ipc = await startHostIpcServer(engine, { initialProvision });
    try {
      const updatedProvision = parseHostProvisionPayload({
        schemaVersion: 1,
        storageDir: ":memory:",
        speech: { enabled: false },
        preferences: {
          mode: "drive",
          launcherShortcut: "none",
          pointerSpeedMode: "deliberate",
          customInstructions: "Prefer keyboard shortcuts whenever available.",
        },
      });

      const { responses } = await sendHostRpc(ipc.socketPath, ipc.authToken, [
        {
          id: "u1",
          method: "host.update_provision",
          params: { provision: updatedProvision },
        },
        { id: "c1", method: "session.clear_memory" },
      ]);

      const afterUpdate = responses[0]?.result as HostIpcStatusSnapshot;
      expect(responses[0]?.ok).toBe(true);
      expect(afterUpdate.launcherShortcut).toBe("none");
      expect(afterUpdate.pointerSpeedMode).toBe("deliberate");
      expect(afterUpdate.customInstructions).toBe(
        "Prefer keyboard shortcuts whenever available.",
      );
      expect(engine.getSettingsState().systemPrompt).toBe(
        "Prefer keyboard shortcuts whenever available.",
      );
      expect(engine.getSettingsState().pointerSpeedMode).toBe("deliberate");

      expect(responses[1]?.ok).toBe(true);
      const afterClear = responses[1]?.result as HostIpcStatusSnapshot;
      // Clear task memory must preserve user settings while wiping task history!
      expect(afterClear.customInstructions).toBe(
        "Prefer keyboard shortcuts whenever available.",
      );
      expect(afterClear.pointerSpeedMode).toBe("deliberate");
      expect(engine.listTasks()).toHaveLength(0);
    } finally {
      await ipc.close();
      await engine.stop("shutdown");
    }
  });
});
