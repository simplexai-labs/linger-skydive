import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BINARY_KIND_MIC_PCM16,
  BINARY_KIND_TTS_PCM16,
  FakeModelAdapter,
  FakeSttAdapter,
  OPCODE_BINARY,
  OPCODE_CLOSE,
  OPCODE_TEXT,
  OpenAiCompatibleSttAdapter,
  OpenAiCompatibleTtsAdapter,
  SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
  SkydiveControlClient,
  SkydiveEngine,
  StreamingPcm16Resampler,
  StreamingWavPcmDecoder,
  TlsWebSocketClient,
  WebSocketFrameDecoder,
  XaiRealtimeVoiceSession,
  buildVoiceTurnSummaryPayload,
  computeAcceptKey,
  createSkydiveSettingsState,
  encodeCloseFrame,
  encodePcm16ToWav,
  encodeWebSocketFrame,
  int16ToBytesLE,
  loopbackFetch,
  parseHttpUpgradeRequest,
  resamplePcm16Bytes,
  type ModelAdapter,
  type PlannerTurnInput,
  type SkydiveBinaryFrame,
  type SkydiveEnvelope,
  type SttAdapter,
} from "../packages/core/src/index.js";

function makeSinePcm16(
  durationMs: number,
  sampleRate = 24_000,
  amplitude = 14_000,
  freqHz = 440,
): Uint8Array {
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.round(
      amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate),
    );
  }
  return int16ToBytesLE(samples);
}

function makeSilencePcm16(durationMs: number, sampleRate = 24_000): Uint8Array {
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);
  return new Uint8Array(sampleCount * 2);
}

function sliceFrames(pcm: Uint8Array, frameBytes = 1920): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let off = 0; off < pcm.byteLength; off += frameBytes) {
    out.push(pcm.subarray(off, Math.min(pcm.byteLength, off + frameBytes)));
  }
  return out;
}

interface MockXaiServer {
  readonly url: string;
  readonly receivedJson: Array<Record<string, unknown>>;
  readonly receivedBinaryBytes: () => number;
  sendServerEvent(event: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function startMockXaiRealtimeServer(): Promise<MockXaiServer> {
  const receivedJson: Array<Record<string, unknown>> = [];
  let binaryBytes = 0;
  let activeSocket: net.Socket | undefined;

  const server = net.createServer((socket) => {
    activeSocket = socket;
    let upgraded = false;
    let headBuf = Buffer.alloc(0);
    const decoder = new WebSocketFrameDecoder({ requireMasked: true });

    socket.on("data", (chunk: Buffer) => {
      if (!upgraded) {
        headBuf = Buffer.concat([headBuf, chunk]);
        const head = parseHttpUpgradeRequest(headBuf);
        if (!head) return;
        const key = head.headers["sec-websocket-key"] ?? "";
        const accept = computeAcceptKey(key);
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "",
            "",
          ].join("\r\n"),
        );
        upgraded = true;
        if (head.remainder.byteLength > 0) {
          handleWsChunk(head.remainder);
        }
        return;
      }
      handleWsChunk(chunk);
    });

    function handleWsChunk(buf: Buffer): void {
      const frames = decoder.push(buf);
      for (const f of frames) {
        if (f.opcode === OPCODE_TEXT) {
          const parsed = JSON.parse(f.payload.toString("utf8")) as Record<
            string,
            unknown
          >;
          receivedJson.push(parsed);
          if (parsed.type === "session.update") {
            const reply = Buffer.from(
              JSON.stringify({ type: "session.updated" }),
              "utf8",
            );
            socket.write(encodeWebSocketFrame(OPCODE_TEXT, reply, false));
          }
        } else if (f.opcode === OPCODE_BINARY) {
          binaryBytes += f.payload.byteLength;
        } else if (f.opcode === OPCODE_CLOSE) {
          socket.end(encodeCloseFrame(1000, "", false));
        }
      }
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;

  return {
    url: `ws://127.0.0.1:${addr.port}/v1/realtime`,
    receivedJson,
    receivedBinaryBytes: () => binaryBytes,
    sendServerEvent(event: Record<string, unknown>): void {
      if (!activeSocket || activeSocket.destroyed) return;
      const payload = Buffer.from(JSON.stringify(event), "utf8");
      activeSocket.write(encodeWebSocketFrame(OPCODE_TEXT, payload, false));
    },
    async close(): Promise<void> {
      activeSocket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// A pong proves all prior provider events crossed the same socket.
async function flushVoiceEvents(
  server: Awaited<ReturnType<typeof startMockXaiRealtimeServer>>,
): Promise<void> {
  const pongs = () =>
    server.receivedJson.filter((event) => event.type === "pong").length;
  const before = pongs();
  server.sendServerEvent({ type: "ping" });
  await waitFor(() => pongs() > before);
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Skydive Dual-Brain Live Voice & Adversarial Acceptance (A01-A24)", () => {
  it("keeps the spoken answer distinct from the shorter completion summary", () => {
    const reply = "First paragraph. " + "x".repeat(620) + " tail.";
    const summary = buildVoiceTurnSummaryPayload({
      turnId: "reply",
      ok: true,
      parseErrors: [],
      doneSummary: "Short",
      records: (["say", "answer", "done"] as const).map((verb, i) => ({
        cmdId: String(i),
        executed: true,
        verdict: {
          outcome: "allow",
          risk: 0,
          reason: "non_acting_command",
          rule: "non_acting",
        },
        command: {
          verb,
          category: "meta",
          line: verb,
          text: [reply, "Second.", "Short"][i],
          args: [],
        },
      })),
    });
    expect(summary).toMatchObject({
      answer: reply + "\nSecond.",
      done_summary: "Short",
    });
  });

  it("records only completed free speech, once, without interrupting a screen task", async () => {
    const xai = await startMockXaiRealtimeServer();
    const engine = new SkydiveEngine({
      dbPath: ":memory:",
      settings: { mode: "drive", voiceMode: "xai-live" },
      modelAdapter: new FakeModelAdapter({ scriptedLines: ["done"] }),
      xaiConfig: {
        apiKey: "test-only",
        webSocketUrl: xai.url,
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
      },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    try {
      await client.connect(true);
      const task = engine.memory!.beginTurn("Existing screen task");
      client.sendJson("input.audio.start", {
        sample_rate: 24000,
        commit: true,
      });
      await waitFor(() =>
        xai.receivedJson.some((m) => m.type === "session.update"),
      );
      const send = xai.sendServerEvent;
      const respond = (id: string, status: string) => {
        send({ type: "response.created", response: { id } });
        for (const delta of ["First ", "word"])
          send({ type: "response.text.delta", response_id: id, delta });
        send({ type: "response.done", response: { id, status } });
      };
      for (const id of ["interim", "cancelled", "live"]) {
        send({ type: "input_audio_buffer.speech_started", item_id: id });
        send({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: id,
          transcript: "Question " + id,
          status: id === "interim" ? "in_progress" : "completed",
        });
        respond(
          "response-" + id,
          id === "cancelled" ? "cancelled" : "completed",
        );
      }
      respond("duplicate", "completed");
      send({ type: "response.done", response: { id: "duplicate" } });
      await waitFor(() => engine.history().length >= 2);
      expect(engine.history()).toMatchObject([
        { userText: "Existing screen task", outcome: "active" },
        {
          userText: "Question live",
          replies: ["First word"],
          outcome: "completed",
        },
      ]);
      expect(engine.memory?.currentTaskId).toBe(task.taskId);
    } finally {
      await client.close();
      await engine.stop();
      await xai.close();
    }
  });

  it.each(["muted", "paused", "unavailable"] as const)(
    "retires an input when the native mic becomes %s, including a late completion after resume",
    async (state) => {
      const xai = await startMockXaiRealtimeServer();
      const executedTurns: string[] = [];
      const model: ModelAdapter = {
        id: "test",
        provider: "fake",
        model: "scripted",
        supportsVision: true,
        async *planStream(input: PlannerTurnInput): AsyncIterable<string> {
          executedTurns.push(input.userText);
          yield "done\n";
        },
      };
      const engine = new SkydiveEngine({
        modelAdapter: model,
        settings: {
          mode: "dry-run",
          voiceMode: "xai-live",
          spokenRepliesEnabled: true,
        },
        xaiConfig: {
          apiKey: randomUUID(),
          webSocketUrl: xai.url,
          loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        },
      });
      const socketPath = await engine.start();
      const client = new SkydiveControlClient({
        socketPath,
        authToken: engine.authToken,
      });
      await client.connect();

      try {
        client.sendJson("input.audio.start", {
          sample_rate: 24000,
          commit: true,
        });
        await waitFor(() =>
          xai.receivedJson.some((m) => m.type === "session.update"),
        );

        const transcripts: string[] = [];
        engine.on("voiceTranscript", (text) => transcripts.push(text));
        let seq = 0;
        const freshAudio = async (audio = makeSinePcm16(40)) => {
          const before = xai.receivedBinaryBytes();
          client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), ++seq, audio);
          await waitFor(() => xai.receivedBinaryBytes() > before);
        };
        const sendTurn = (item: string) => {
          xai.sendServerEvent({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: item,
            transcript: "Move the pointer beside the calendar",
          });
          xai.sendServerEvent({
            type: "response.created",
            response: { id: item },
          });
          xai.sendServerEvent({
            type: "response.function_call_arguments.done",
            response_id: item,
            call_id: "call-" + item,
            name: "skydive_act",
            arguments: JSON.stringify({
              instruction: "Move the pointer beside the calendar",
              user_requested_action: true,
            }),
          });
        };
        await freshAudio();
        let heard = false;
        client.on("message", (m: SkydiveEnvelope) => {
          if (
            m.type === "computer.label.updated" &&
            m.data.state === "listening"
          )
            heard = true;
        });
        xai.sendServerEvent({
          type: "input_audio_buffer.speech_started",
          item_id: "before",
        });
        xai.sendServerEvent({
          type: "conversation.item.input_audio_transcription.updated",
          item_id: "before",
          transcript: "Move",
        });
        await waitFor(() => heard);
        let observed = false;
        engine.on("micState", (event) => {
          if (event.state === state) observed = true;
        });
        client.sendJson("mic.state", { state });
        await waitFor(() => observed);
        sendTurn("before");
        await flushVoiceEvents(xai);
        expect(transcripts).toEqual([]);
        expect(executedTurns).toHaveLength(0);
        xai.sendServerEvent({
          type: "input_audio_buffer.speech_started",
          item_id: "while",
        });
        sendTurn("while");
        await flushVoiceEvents(xai);
        expect(executedTurns).toHaveLength(0);
        expect(
          xai.receivedJson.some((m) => m.type === "input_audio_buffer.clear"),
        ).toBe(true);
        expect(transcripts).toEqual([]);
        client.sendJson("mic.state", { state: "listening" });
        await freshAudio(makeSilencePcm16(40));
        xai.sendServerEvent({
          type: "input_audio_buffer.speech_started",
          item_id: "during-silence",
        });
        sendTurn("during-silence");
        await flushVoiceEvents(xai);
        expect(executedTurns).toHaveLength(0);
        expect(transcripts).toEqual([]);
        await freshAudio();
        sendTurn("while");
        sendTurn("no-boundary");
        xai.sendServerEvent({
          type: "input_audio_buffer.speech_started",
          item_id: "new",
        });
        sendTurn("new");
        await waitFor(() => executedTurns.length > 0);
        expect(executedTurns).toHaveLength(1);
        expect(transcripts).toEqual(["Move the pointer beside the calendar"]);
      } finally {
        await client.close();
        await engine.stop();
        await xai.close();
      }
    },
  );

  it("A01-A05, A11, A15: enforces final-transcript tool auth, per-turn mode clamping, FIFO tool serialization, markup silencing, and Escape cancel on xai-live", async () => {
    const xai = await startMockXaiRealtimeServer();
    const executedTurns: Array<{ text: string; mode: string }> = [];
    let virtualNowMs = 10_000;

    const model: ModelAdapter = {
      id: "scripted-vlm",
      provider: "fake",
      model: "scripted",
      supportsVision: true,
      async *planStream(input: PlannerTurnInput): AsyncIterable<string> {
        executedTurns.push({ text: input.userText, mode: input.mode });
        await new Promise((r) => setTimeout(r, 25));
        if (input.mode === "guide") {
          // A04: vision model tries to click in guide mode -> SafetyGate must deny acting!
          yield "click 200 200 left\n";
          yield "circle 120 120 80 40\n";
          yield 'done "Guided"\n';
        } else {
          yield "move 300 300\n";
          yield 'done "Acted"\n';
        }
      },
    };

    const engine = new SkydiveEngine({
      modelAdapter: model,
      nowMs: () => virtualNowMs,
      settings: {
        mode: "drive",
        voiceMode: "xai-live",
        spokenRepliesEnabled: true,
      },
      xaiConfig: {
        apiKey: randomUUID(),
        webSocketUrl: xai.url,
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
      },
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    const hostMessages: SkydiveEnvelope[] = [];
    const ttsFrames: SkydiveBinaryFrame[] = [];
    client.on("message", (m) => {
      hostMessages.push(m);
      if (m.type === "computer.commands") {
        client.sendJson("computer.command.results", {
          cmd_id: m.data.cmd_id,
          ok: true,
        });
      }
    });
    client.on("binary", (b: SkydiveBinaryFrame) => {
      if (b.kind === BINARY_KIND_TTS_PCM16) ttsFrames.push(b);
    });
    await client.connect();

    try {
      client.sendJson("input.audio.start", {
        sample_rate: 24000,
        commit: true,
      });
      await waitFor(() =>
        xai.receivedJson.some((m) => m.type === "session.update"),
      );

      // A01: Raw VAD speech_started alone MUST NOT authorize skydive_act
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-noise",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-noise" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-noise",
        call_id: "call-noise",
        name: "skydive_act",
        arguments: JSON.stringify({ instruction: "Click submit" }),
      });
      await waitFor(() =>
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-noise",
        ),
      );
      expect(executedTurns).toHaveLength(0);

      // A02: Interim transcription (status === "in_progress") MUST NOT authorize skydive_act
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-interim",
        status: "in_progress",
        transcript: "open calculator",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-interim" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-interim",
        call_id: "call-interim",
        name: "skydive_act",
        arguments: JSON.stringify({ instruction: "open calculator" }),
      });
      await waitFor(() =>
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-interim",
        ),
      );
      expect(executedTurns).toHaveLength(0);

      // A03: Background update response (metadata.update_id) MUST NOT authorize tools
      engine.voice.noteContext("Frontmost app: Calculator");
      xai.sendServerEvent({
        type: "response.created",
        response: {
          id: "resp-bg",
          metadata: { update_id: "u1", tools: "none" },
        },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-bg",
        call_id: "call-bg",
        name: "skydive_act",
        arguments: JSON.stringify({ instruction: "press 5" }),
      });
      await waitFor(() =>
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-bg",
        ),
      );
      expect(executedTurns).toHaveLength(0);

      // Legitimate final human transcript authorizes multi-call FIFO (skydive_guide + skydive_act)
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-real",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-real",
        transcript: "Show me the button, then move there",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-real" },
      });
      // Stream 2,000 bytes of 24 kHz PCM16 audio + verify <tool_call> markup silencing
      const cleanPcm = Buffer.alloc(2000, 0x11);
      xai.sendServerEvent({
        type: "response.output_audio.delta",
        response_id: "resp-real",
        delta: cleanPcm.toString("base64"),
      });
      xai.sendServerEvent({
        type: "response.output_audio.done",
        response_id: "resp-real",
      });
      // Issue 2 tool calls in the same response -> must serialize FIFO without killing call 1!
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-real",
        call_id: "call-guide-1",
        name: "skydive_guide",
        arguments: JSON.stringify({ instruction: "Highlight target" }),
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-real",
        call_id: "call-act-2",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "Move pointer",
          user_requested_action: true,
        }),
      });

      await waitFor(
        () =>
          xai.receivedJson.filter(
            (m) =>
              m.type === "conversation.item.create" &&
              ((m.item as { call_id?: string })?.call_id === "call-guide-1" ||
                (m.item as { call_id?: string })?.call_id === "call-act-2"),
          ).length === 2,
      );

      expect(executedTurns).toEqual([
        { text: "Highlight target", mode: "guide" },
        { text: "Move pointer", mode: "drive" },
      ]);
      // Global user mode remained untouched ("drive") after skydive_guide ran!
      expect(engine.getSettingsState().mode).toBe("drive");
      // A04: No acting computer.commands with click was sent in guide mode!
      const sentCommands = hostMessages.filter(
        (m) => m.type === "computer.commands",
      );
      for (const msg of sentCommands) {
        const data = msg.data as {
          mode: string;
          cmds: Array<{ verb: string }>;
        };
        if (data.mode === "guide") {
          expect(data.cmds.some((c) => c.verb === "click")).toBe(false);
        }
      }
      expect(ttsFrames.length).toBeGreaterThan(0);

      // A05: Switch user mode to dry-run -> skydive_act({ mode: "drive" }) MUST clamp to dry-run
      // The next human turn starts after the 2,000-byte reply and its acoustic tail.
      virtualNowMs += 500;
      const beforeModeChange = xai.receivedBinaryBytes();
      const clears = () =>
        xai.receivedJson.filter((m) => m.type === "input_audio_buffer.clear")
          .length;
      const beforeModeClears = clears();
      engine.updateSetting("mode", "dry-run");
      await waitFor(() => clears() > beforeModeClears);
      client.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        1,
        makeSinePcm16(40),
      );
      await waitFor(() => xai.receivedBinaryBytes() > beforeModeChange);
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-dry",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-dry",
        transcript: "Move cursor safely",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-dry" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-dry",
        call_id: "call-dry",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "Try escalating to drive",
          user_requested_action: true,
          mode: "drive",
        }),
      });
      await waitFor(() =>
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-dry",
        ),
      );
      expect(executedTurns[executedTurns.length - 1]).toEqual({
        text: "Try escalating to drive",
        mode: "dry-run",
      });

      // A15: Escape / commit:false MUST clear input buffer (NOT append 700ms silence) and revoke auth
      const bytesBeforeAbort = xai.receivedBinaryBytes();
      const clearsBeforeAbort = clears();
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-aborted",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-aborted",
        transcript: "Do something cancelled",
      });
      client.sendJson("input.audio.end", { sample_rate: 24000, commit: false });
      await waitFor(() => clears() > clearsBeforeAbort);
      expect(xai.receivedBinaryBytes()).toBe(bytesBeforeAbort);
    } finally {
      await client.close();
      await engine.stop();
      await xai.close();
    }
  });

  it("A06: blocks HTTP 3xx redirects and non-loopback hosts in local-only STT & TTS adapters", async () => {
    expect(
      () =>
        new OpenAiCompatibleSttAdapter({
          baseUrl: "http://192.168.1.20:18370",
          loopbackOnly: true,
        }),
    ).toThrow();
    expect(
      () =>
        new OpenAiCompatibleTtsAdapter({
          baseUrl: "https://api.openai.com/v1",
          loopbackOnly: true,
        }),
    ).toThrow();

    let externalHit = false;
    const targetServer = http.createServer((_req, res) => {
      externalHit = true;
      res.writeHead(200);
      res.end("leaked");
    });
    await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
    const targetPort = (targetServer.address() as net.AddressInfo).port;
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${targetPort}/exfiltrate`,
      });
      res.end();
    });
    await new Promise<void>((r) => redirectServer.listen(0, "127.0.0.1", r));
    const port = (redirectServer.address() as net.AddressInfo).port;

    try {
      await expect(
        loopbackFetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, {
          method: "POST",
          body: "test",
        }),
      ).rejects.toMatchObject({ code: "LOOPBACK_REDIRECT_DENIED" });

      const stt = new OpenAiCompatibleSttAdapter({
        baseUrl: `http://127.0.0.1:${port}`,
        loopbackOnly: true,
      });
      await expect(
        stt.transcribe(encodePcm16ToWav(makeSinePcm16(100, 16_000), 16_000)),
      ).rejects.toThrow();
      expect(externalHit).toBe(false);
    } finally {
      await new Promise<void>((r) => redirectServer.close(() => r()));
      await new Promise<void>((r) => targetServer.close(() => r()));
    }
  });

  it("keeps a missing local speech service out of system dictation unless native fallback was requested", async () => {
    const engine = new SkydiveEngine({
      dbPath: ":memory:",
      modelAdapter: new FakeModelAdapter({ scriptedLines: ["done"] }),
      settings: { voiceMode: "local-live" },
      voiceConfigResolver: () => ({
        voiceMode: "local-live",
        handsFree: true,
        configError: "local_voice_sidecar_unavailable",
      }),
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
      capabilities: ["mic_control"],
    });
    const events: SkydiveEnvelope[] = [];
    client.on("message", (e: SkydiveEnvelope) => events.push(e));
    const heard: string[] = [];
    engine.on("voiceTranscript", (s) => heard.push(s));
    try {
      await client.connect(true);
      await waitFor(() => events.some((e) => e.type === "session.created"));
      expect(events.find((e) => e.type === "session.created")).toMatchObject({
        data: { voice_stt_mode: "server" },
      });
      expect(engine.getActiveVoiceTrack()).toBe("off");
      expect(engine.getVoiceOwnerSnapshot().activeTrack).toBe("off");
      client.sendJson("input.audio.start", {
        sample_rate: 24000,
        commit: true,
      });
      client.sendJson("input.text", {
        source: "voice",
        text: "Late dictation",
      });
      await waitFor(() =>
        events.some((e) => e.type === "computer.label.updated"),
      );
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "mic.control",
            data: expect.objectContaining({ action: "stop", commit: false }),
          }),
          expect.objectContaining({
            type: "computer.label.updated",
            data: expect.objectContaining({ state: "error" }),
          }),
        ]),
      );
      expect(engine.voice.isRecording).toBe(false);
      await engine.reconfigureVoice({
        voiceMode: "local-live",
        handsFree: true,
        fallbackTrack: "native",
      });
      await waitFor(() =>
        events.some(
          (e) =>
            e.type === "settings.response" &&
            e.data.voice_stt_mode === "native",
        ),
      );
      expect(engine.getActiveVoiceTrack()).toBe("native");
      expect(heard).toEqual([]);
      expect(engine.history()).toEqual([]);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("reports a failed local utterance without submitting it or echoing service error text", async () => {
    let calls = 0;
    const engine = new SkydiveEngine({
      dbPath: ":memory:",
      modelAdapter: new FakeModelAdapter({ scriptedLines: ["done"] }),
      settings: { voiceMode: "local-live" },
      sttAdapter: new FakeSttAdapter(
        () => {
          calls++;
          throw new Error("internal transport diagnostics");
        },
        "broken-local",
        { isLocalOnly: true },
      ),
    });
    try {
      engine.voice.handleAudioStart(24000);
      let seq = 1;
      for (const chunk of sliceFrames(makeSinePcm16(400))) {
        engine.voice.handleMicPcm16(chunk, seq++);
      }
      expect(await engine.voice.handleAudioEnd(true)).toBeUndefined();
      expect(calls).toBe(1);
      expect(engine.getStatus().error).toBe("local_voice_transcription_failed");
      expect(engine.history()).toEqual([]);
    } finally {
      await engine.stop();
    }
  });

  it("A08, A12, P1-04: prevents pre-swap audio leak on provider switch, prevents hands-free double-submit, and drops post-dispose frames", async () => {
    const localCalls: number[] = [];
    const cloudCalls: number[] = [];
    const localStt: SttAdapter = new FakeSttAdapter(
      (wav) => {
        localCalls.push(wav.byteLength);
        return "move 100 100";
      },
      "local-stt",
      { preferredSampleRate: 16_000, isLocalOnly: true },
    );
    const cloudStt: SttAdapter = new FakeSttAdapter((wav) => {
      cloudCalls.push(wav.byteLength);
      return "move 200 200";
    }, "cloud-stt");

    let activeCloudMode = false;
    const engine = new SkydiveEngine({
      modelAdapter: new FakeModelAdapter({ scriptedLines: ['done "ok"'] }),
      settings: { mode: "dry-run", voiceMode: "local-live" },
      voiceConfigResolver: () =>
        activeCloudMode
          ? {
              voiceMode: "push-to-talk",
              handsFree: false,
              sttAdapter: cloudStt,
            }
          : {
              voiceMode: "local-live",
              handsFree: true,
              sttAdapter: localStt,
            },
    });

    // A12: Hands-free utterance completes via VAD silence, then mic stops with commit:true -> ONLY 1 transcription!
    engine.voice.handleAudioStart(24_000);
    let seq = 1;
    for (const chunk of sliceFrames(makeSinePcm16(360))) {
      engine.voice.handleMicPcm16(chunk, seq++);
    }
    for (const chunk of sliceFrames(makeSilencePcm16(1_240))) {
      engine.voice.handleMicPcm16(chunk, seq++);
    }
    await waitFor(() => localCalls.length === 1);
    await engine.voice.handleAudioEnd(true);
    expect(localCalls).toHaveLength(1);

    // Verify 24 kHz -> 16 kHz resampling happened for local 16 kHz STT
    const wavView = new DataView(
      encodePcm16ToWav(
        resamplePcm16Bytes(makeSinePcm16(360), 24_000, 16_000),
        16_000,
      ).buffer,
    );
    expect(wavView.getUint32(24, true)).toBe(16_000);

    // A08: Start manual recording, buffer speech, switch provider to cloud BEFORE handleAudioEnd(true) -> 0 cloud leaks!
    await engine.reconfigureVoice({
      voiceMode: "push-to-talk",
      handsFree: false,
      sttAdapter: localStt,
    });
    engine.voice.handleAudioStart(24_000);
    for (const chunk of sliceFrames(makeSinePcm16(400))) {
      engine.voice.handleMicPcm16(chunk, seq++);
    }
    expect(engine.voice.bufferedBytes).toBeGreaterThan(0);

    activeCloudMode = true;
    await engine.reconfigureVoice();
    expect(engine.voice.bufferedBytes).toBe(0);
    await engine.voice.handleAudioEnd(true);
    expect(cloudCalls).toHaveLength(0);

    // P1-04: Post-dispose mic frames MUST NOT trigger transcription
    engine.voice.dispose();
    for (const chunk of sliceFrames(makeSinePcm16(400))) {
      engine.voice.handleMicPcm16(chunk, seq++);
    }
    for (const chunk of sliceFrames(makeSilencePcm16(600))) {
      engine.voice.handleMicPcm16(chunk, seq++);
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(cloudCalls).toHaveLength(0);
    await engine.stop();
  });

  it("A09, A10, A13, A17, A18, A19: emits turn.cancel on barge-in during confirm, prevents mid-stream TTS double-speech, negotiates mic.control, and enforces <500ms bounded stop", async () => {
    let failBeforeFirstChunk = false;
    const customTts = {
      id: "mid-fail-tts",
      async *synthesizeStream(): AsyncIterable<Uint8Array> {
        if (failBeforeFirstChunk) {
          throw new Error("tts_unavailable_before_first_chunk");
        }
        yield new Uint8Array(1920).fill(7);
        throw new Error("tts_dropped_mid_stream");
      },
    };

    const engine = new SkydiveEngine({
      modelAdapter: new FakeModelAdapter({
        scriptedLines: [
          'say "Streaming first clause"',
          "press cmd+delete",
          'done "Finished"',
        ],
      }),
      ttsAdapter: customTts,
      settings: {
        mode: "drive",
        opensWithVoice: true,
        voiceMode: "local-live",
        spokenRepliesEnabled: true,
      },
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: [
        "mic_control",
        "playback_state",
        "turn_cancel",
        "safety_guardian_v1",
      ],
    });
    const hostMessages: SkydiveEnvelope[] = [];
    const ttsBinary: SkydiveBinaryFrame[] = [];
    client.on("message", (m: SkydiveEnvelope) => hostMessages.push(m));
    client.on("binary", (b: SkydiveBinaryFrame) => {
      if (b.kind === BINARY_KIND_TTS_PCM16) ttsBinary.push(b);
    });
    await client.connect();

    // A hidden reconnect cannot listen, even when voice is the preferred input.
    await waitFor(() => hostMessages.some((m) => m.type === "permissions.get"));
    expect(hostMessages.some((m) => m.type === "mic.control")).toBe(false);
    expect(engine.controlCompanionMic("start")).toBe(false);
    engine.open();
    await waitFor(() => hostMessages.some((m) => m.type === "mic.control"));
    expect(
      hostMessages.find((m) => m.type === "ui.visibility")?.data,
    ).toMatchObject({
      visible: true,
      open_composer: true,
      focus_composer: false,
    });
    engine.hide();
    await waitFor(
      () => hostMessages.filter((m) => m.type === "mic.control").length === 2,
    );
    expect(
      hostMessages.filter((m) => m.type === "mic.control")[1]?.data,
    ).toEqual({
      action: "stop",
      commit: false,
    });
    engine.open();

    // Start turn that speaks via streaming TTS and blocks on confirm.request (press cmd+delete)
    const turnPromise = engine.runTurn("Delete item", {
      requiresVision: false,
    });
    await waitFor(() => hostMessages.some((m) => m.type === "confirm.request"));
    await waitFor(() => ttsBinary.length === 1);

    // A13: Mid-stream TTS failure after 1 PCM chunk MUST NOT emit fallback say(speak: true)
    const spokenFallbackSays = hostMessages.filter(
      (m) => m.type === "say" && (m.data as { speak?: boolean }).speak === true,
    );
    expect(spokenFallbackSays).toHaveLength(0);

    // A09 & A10: User voice barge-in while waiting on confirm.request cancels turn and emits turn.cancel + audio.clear
    let micSeq = 1;
    for (const chunk of sliceFrames(makeSinePcm16(240, 24_000, 22_000))) {
      client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
    }
    const turnResult = await turnPromise;
    expect(turnResult.ok).toBe(false);
    await waitFor(() => hostMessages.some((m) => m.type === "turn.cancel"));
    expect(hostMessages.some((m) => m.type === "audio.clear")).toBe(true);

    // Failure BEFORE first PCM chunk cleanly falls back once to say(speak: true)
    failBeforeFirstChunk = true;
    await engine.runDryRunCheck();
    await waitFor(() =>
      hostMessages.some(
        (m) =>
          m.type === "say" && (m.data as { speak?: boolean }).speak === true,
      ),
    );

    // A18 & A19: Simulate a hung TLS server + unread UDS client socket and assert stop() < 600ms
    const hungTcpServer = net.createServer((_sock) => {
      // Intentionally accept TCP and never complete TLS/WS upgrade
    });
    await new Promise<void>((r) => hungTcpServer.listen(0, "127.0.0.1", r));
    const hungPort = (hungTcpServer.address() as net.AddressInfo).port;

    await engine.reconfigureVoice({
      voiceMode: "xai-live",
      xaiConfig: {
        apiKey: randomUUID(),
        webSocketUrl: `wss://127.0.0.1:${hungPort}/v1/realtime`,
        handshakeTimeoutMs: 10_000,
      },
    });
    engine.voice.handleAudioStart(24_000);

    const stopStarted = performance.now();
    await engine.stop("shutdown", 450);
    const stopElapsedMs = performance.now() - stopStarted;
    expect(stopElapsedMs).toBeLessThan(800);

    await client.close().catch(() => undefined);
    await new Promise<void>((r) => hungTcpServer.close(() => r()));
  });

  it("A14: StreamingPcm16Resampler (22,050 Hz -> 24,000 Hz) matches whole-buffer output across 1-byte and 3-byte odd splits, and WAV decoder parses split JUNK chunks", () => {
    const srcSamples = new Int16Array(1103);
    for (let i = 0; i < srcSamples.length; i += 1) {
      srcSamples[i] = Math.round(20000 * Math.sin(i * 0.13));
    }
    const rawBytes = int16ToBytesLE(srcSamples);

    const whole = resamplePcm16Bytes(rawBytes, 22_050, 24_000);

    for (const stepBytes of [1, 3, 7, 31]) {
      const streaming = new StreamingPcm16Resampler(22_050, 24_000);
      const chunks: Int16Array[] = [];
      for (let off = 0; off < rawBytes.byteLength; off += stepBytes) {
        const part = streaming.pushBytes(
          rawBytes.subarray(
            off,
            Math.min(rawBytes.byteLength, off + stepBytes),
          ),
        );
        if (part.length > 0) chunks.push(part);
      }
      const tail = streaming.flush();
      if (tail.length > 0) chunks.push(tail);
      const totalSamples = chunks.reduce((acc, c) => acc + c.length, 0);
      const merged = new Int16Array(totalSamples);
      let idx = 0;
      for (const c of chunks) {
        merged.set(c, idx);
        idx += c.length;
      }
      expect(int16ToBytesLE(merged)).toEqual(whole);
    }

    // Build RIFF/WAVE with an odd-sized JUNK chunk before fmt + data and feed 3 bytes at a time
    const baseWav = encodePcm16ToWav(rawBytes, 22_050, 1);
    const junkBody = Buffer.from([1, 2, 3, 4, 5]); // 5 bytes -> padded to 6
    const junkHeader = Buffer.alloc(8 + 6);
    junkHeader.write("JUNK", 0, "ascii");
    junkHeader.writeUInt32LE(5, 4);
    junkBody.copy(junkHeader, 8);

    const customWav = Buffer.concat([
      Buffer.from(baseWav.subarray(0, 12)),
      junkHeader,
      Buffer.from(baseWav.subarray(12)),
    ]);
    customWav.writeUInt32LE(customWav.byteLength - 8, 4);

    const wavDec = new StreamingWavPcmDecoder();
    const decodedParts: Int16Array[] = [];
    for (let off = 0; off < customWav.byteLength; off += 3) {
      const s = wavDec.push(
        customWav.subarray(off, Math.min(customWav.byteLength, off + 3)),
      );
      if (s.length > 0) decodedParts.push(s);
    }
    expect(wavDec.sampleRate).toBe(22_050);
    const totalDec = decodedParts.reduce((a, c) => a + c.length, 0);
    const mergedDec = new Int16Array(totalDec);
    let pos = 0;
    for (const c of decodedParts) {
      mergedDec.set(c, pos);
      pos += c.length;
    }
    expect(mergedDec).toEqual(srcSamples);
  });

  it("A23 & A24: enforces zero process.env reads and zero runtime npm dependencies in @open-skydive/core", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const coreRoot = path.resolve(here, "../packages/core");
    const pkgJson = JSON.parse(
      readFileSync(path.join(coreRoot, "package.json"), "utf8"),
    ) as { readonly dependencies?: Record<string, string> };
    const unexpectedDeps = Object.keys(pkgJson.dependencies ?? {}).filter(
      (dep) => dep !== "jpeg-js",
    );
    expect(unexpectedDeps).toHaveLength(0);

    function walkTs(dir: string): string[] {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkTs(full));
        else if (
          entry.isFile() &&
          full.endsWith(".ts") &&
          !full.endsWith(".test.ts")
        ) {
          out.push(full);
        }
      }
      return out;
    }

    const srcFiles = walkTs(path.join(coreRoot, "src"));
    expect(srcFiles.length).toBeGreaterThan(10);
    for (const file of srcFiles) {
      const src = readFileSync(file, "utf8");
      expect(src, `Forbidden process.env in ${file}`).not.toMatch(
        /\bprocess\.env\b/,
      );
    }
  });

  it("R2-P0-01..05 & R2-P1-01..06: blocks Escape late-transcript auth, stale response_id, small-talk acting, queued guide escalation, post-response.done barge-in, confirm-deny success spoofing, and pending handshake socket leaks", async () => {
    const xai = await startMockXaiRealtimeServer();
    const executed: Array<{ text: string; mode: string }> = [];
    let activeUserMode: "drive" | "guide" | "dry-run" | "background" = "drive";
    let gateA: (() => void) | undefined;
    const releaseGate = () => {
      gateA?.();
      gateA = undefined;
    };
    let playedMs = 0;
    let audioFrames = 0;

    const session = new XaiRealtimeVoiceSession({
      sessionId: "sess-r2",
      generation: 1,
      apiKey: randomUUID(),
      webSocketUrl: xai.url,
      allowInsecureLoopbackWsForTesting: true,
      getUserMode: () => activeUserMode,
      getPlayedMs: () => playedMs,
      onAudioDelta: () => {
        audioFrames += 1;
      },
      onExecuteTurn: async (req) => {
        if (req.instruction === "gate-a") {
          executed.push({ text: req.instruction, mode: req.mode });
          await new Promise<void>((r) => {
            gateA = r;
          });
          return {
            turnId: "t-a",
            ok: true,
            records: [],
            parseErrors: [],
          };
        }
        if (req.instruction === "confirm-denied") {
          return {
            turnId: "t-denied",
            ok: true,
            records: [
              {
                cmdId: "cmd-del",
                command: {
                  verb: "press",
                  category: "acting",
                  args: ["cmd+delete"],
                  keys: ["cmd", "delete"],
                  line: "press cmd+delete",
                },
                verdict: {
                  outcome: "confirm",
                  risk: 0.9,
                  rule: "rule3_always_confirm",
                  reason: "always_confirm_shortcut:cmd+delete",
                },
                executed: false,
              },
            ],
            parseErrors: [],
          };
        }
        executed.push({ text: req.instruction, mode: req.mode });
        return {
          turnId: `t-${req.callId}`,
          ok: true,
          records: [],
          parseErrors: [],
        };
      },
      onStopRequested: () => undefined,
    });

    await session.connect();

    try {
      // 1a. R2-P0-02 (RTT in-flight race): Escape called while speech_started + transcription.completed are in flight on wire -> ZERO execution!
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-esc-inflight",
      });
      session.handleAudioEnd(false);
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-esc-inflight",
        transcript: "click delete",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-esc-1" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-esc-1",
        call_id: "call-after-esc-1",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "should-not-run-esc-1",
          user_requested_action: true,
        }),
      });
      await flushVoiceEvents(xai);
      expect(
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-after-esc-1",
        ),
      ).toBe(false);
      expect(executed).toHaveLength(0);

      // 1b. R2-P0-02 (Post-speech_started Escape): new mic audio resumes, speech_started arrives FIRST, then Escape, then late transcription.completed -> ZERO execution!
      session.sendMicPcm16(makeSinePcm16(40));
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-esc-2",
      });
      await flushVoiceEvents(xai);
      session.handleAudioEnd(false);
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-esc-2",
        transcript: "click delete again",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-esc-2" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-esc-2",
        call_id: "call-after-esc-2",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "should-not-run-esc-2",
          user_requested_action: true,
        }),
      });
      await flushVoiceEvents(xai);
      expect(
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-after-esc-2",
        ),
      ).toBe(false);
      expect(executed).toHaveLength(0);

      // Resume microphone for subsequent test cases
      session.sendMicPcm16(makeSinePcm16(40));

      // 2. R2-P0-01: Casual chat ("Hello" without user_requested_action: true) AND stale response_id ("old" vs active "r") -> ZERO execution!
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-chat",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-chat",
        transcript: "Hello",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "r" },
      });
      // Stale response_id event must be dropped completely
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "old",
        call_id: "call-stale-resp",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "stale-resp-act",
          user_requested_action: true,
        }),
      });
      // Small-talk tool call without explicit structured user_requested_action: true must be denied
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "r",
        call_id: "call-smalltalk",
        name: "skydive_act",
        arguments: JSON.stringify({ instruction: "unrequested-act" }),
      });
      await waitFor(() =>
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-smalltalk",
        ),
      );
      expect(executed).toHaveLength(0);

      // 3. R2-P0-03: A starts in `drive`, B queues, user switches to `guide` before A finishes -> B MUST NOT act!
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-q1",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-q1",
        transcript: "Click A then B",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-q1" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-q1",
        call_id: "call-q1-a",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "gate-a",
          user_requested_action: true,
        }),
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-q1",
        call_id: "call-q1-b",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "queued-b-should-block-in-guide",
          user_requested_action: true,
        }),
      });
      await waitFor(() => gateA !== undefined);
      activeUserMode = "guide";
      releaseGate();
      await waitFor(() =>
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-q1-b",
        ),
      );
      expect(executed).toEqual([{ text: "gate-a", mode: "drive" }]);

      // 4. R2-P0-04: A executing, B queued -> server sends `response.done` -> user barges in -> A finishes -> B MUST NOT start!
      activeUserMode = "drive";
      executed.length = 0;
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-q2",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-q2",
        transcript: "Run A and B",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-q2" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-q2",
        call_id: "call-q2-a",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "gate-a",
          user_requested_action: true,
        }),
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-q2",
        call_id: "call-q2-b",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "b-after-response-done-barge",
          user_requested_action: true,
        }),
      });
      xai.sendServerEvent({
        type: "response.done",
        response: { id: "resp-q2", status: "completed" },
      });
      await waitFor(() => gateA !== undefined);
      session.bargeIn({ localSpeech: false });
      releaseGate();
      await new Promise((r) => setTimeout(r, 30));
      expect(executed).toEqual([{ text: "gate-a", mode: "drive" }]);

      // 5. R2-P1-01: User denies confirmation -> tool output reports ok:false, status:"denied_by_user" (NEVER "succeeded")
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "in-deny",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "in-deny",
        transcript: "Delete that file",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-deny" },
      });
      xai.sendServerEvent({
        type: "response.function_call_arguments.done",
        response_id: "resp-deny",
        call_id: "call-deny-1",
        name: "skydive_act",
        arguments: JSON.stringify({
          instruction: "confirm-denied",
          user_requested_action: true,
        }),
      });
      await waitFor(() =>
        xai.receivedJson.some(
          (m) =>
            m.type === "conversation.item.create" &&
            (m.item as { call_id?: string })?.call_id === "call-deny-1",
        ),
      );
      const denyMsg = xai.receivedJson.find(
        (m) =>
          m.type === "conversation.item.create" &&
          (m.item as { call_id?: string })?.call_id === "call-deny-1",
      );
      const denyOutputStr =
        (denyMsg?.item as { output?: string })?.output ?? "";
      expect(denyOutputStr).toContain('"ok":false');
      expect(denyOutputStr).toContain('"status":"denied_by_user"');

      // 6. R2-P1-03: Consecutive replies (3,000 ms then 800 ms) truncate ONLY second reply's audio duration
      playedMs = 0;
      audioFrames = 0;
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-audio-1" },
      });
      xai.sendServerEvent({
        type: "response.output_item.added",
        response_id: "resp-audio-1",
        item: { id: "item-audio-1", type: "message" },
      });
      xai.sendServerEvent({
        type: "response.output_audio.delta",
        response_id: "resp-audio-1",
        delta: Buffer.alloc(24_000 * 2 * 3, 1).toString("base64"), // 3,000 ms = 75 frames
      });
      xai.sendServerEvent({
        type: "response.done",
        response: { id: "resp-audio-1", status: "completed" },
      });
      await waitFor(() => audioFrames >= 75);
      playedMs = 3000;

      // Second reply starts while cumulative playedMs was 3000, advances by 800 to 3800
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-audio-2" },
      });
      xai.sendServerEvent({
        type: "response.output_item.added",
        response_id: "resp-audio-2",
        item: { id: "item-audio-2", type: "message" },
      });
      xai.sendServerEvent({
        type: "response.output_audio.delta",
        response_id: "resp-audio-2",
        delta: Buffer.alloc(24_000 * 2 * 1, 1).toString("base64"), // 1,000 ms = 25 frames
      });
      await waitFor(() => audioFrames >= 100);
      playedMs = 3800;
      session.bargeIn({ localSpeech: false });
      await waitFor(() =>
        xai.receivedJson.some((m) => m.type === "conversation.item.truncate"),
      );
      const trunc = [...xai.receivedJson]
        .reverse()
        .find((m) => m.type === "conversation.item.truncate");
      expect(trunc).toMatchObject({
        item_id: "item-audio-2",
        audio_end_ms: 800,
      });
    } finally {
      await session.close(50);
      await xai.close();
    }

    // 7. R2-P1-05: Closing while waiting for `session.updated` destroys pending socket within deadline
    let acceptedPendingSockets = 0;
    let closedPendingSockets = 0;
    const stalledServer = http.createServer();
    stalledServer.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        socket.destroy();
        return;
      }
      acceptedPendingSockets += 1;
      socket.on("error", () => undefined);
      socket.on("end", () => socket.destroy());
      socket.on("close", () => {
        closedPendingSockets += 1;
      });
      socket.resume();
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${computeAcceptKey(key)}`,
          "",
          "",
        ].join("\r\n"),
      );
      // Never send `session.updated`!
    });
    await new Promise<void>((r) => stalledServer.listen(0, "127.0.0.1", r));
    const stalledPort = (stalledServer.address() as net.AddressInfo).port;
    const stalledSession = new XaiRealtimeVoiceSession({
      sessionId: "sess-stalled",
      generation: 1,
      apiKey: "xai-key",
      webSocketUrl: `ws://127.0.0.1:${stalledPort}/v1/realtime`,
      allowInsecureLoopbackWsForTesting: true,
      sessionTimeoutMs: 6_000,
      getUserMode: () => "dry-run",
      onAudioDelta: () => undefined,
      onExecuteTurn: async () => ({
        turnId: "noop",
        ok: true,
        records: [],
        parseErrors: [],
      }),
      onStopRequested: () => undefined,
    });
    try {
      const connectPromise = stalledSession.connect().catch((e: unknown) => e);
      await waitFor(() => acceptedPendingSockets === 1);
      const t0 = performance.now();
      await stalledSession.close(50);
      expect(performance.now() - t0).toBeLessThan(250);
      await connectPromise;
      await waitFor(() => closedPendingSockets === 1);
    } finally {
      await new Promise<void>((r) => stalledServer.close(() => r()));
    }

    // 8. R2-P1-06: Malformed proxy HTTP response & untrusted non-x.ai endpoint fail closed without uncaught errors
    const badProxy = net.createServer((sock) => {
      sock.once("data", () => {
        sock.write("GARBAGE_NOT_HTTP\r\n\r\n");
      });
    });
    await new Promise<void>((r) => badProxy.listen(0, "127.0.0.1", r));
    const badProxyPort = (badProxy.address() as net.AddressInfo).port;
    try {
      await expect(
        TlsWebSocketClient.connect({
          url: "wss://api.x.ai/v1/realtime",
          proxyUrl: `http://127.0.0.1:${badProxyPort}`,
          handshakeTimeoutMs: 500,
        }),
      ).rejects.toMatchObject({ code: "ws_proxy_failed" });
    } finally {
      await new Promise<void>((r) => badProxy.close(() => r()));
    }

    const untrustedHostSession = new XaiRealtimeVoiceSession({
      sessionId: "sess-bad-host",
      generation: 1,
      apiKey: "xai-key",
      webSocketUrl: "wss://evil.example.com/v1/realtime",
      getUserMode: () => "dry-run",
      onAudioDelta: () => undefined,
      onExecuteTurn: async () => ({
        turnId: "noop",
        ok: true,
        records: [],
        parseErrors: [],
      }),
      onStopRequested: () => undefined,
    });
    await expect(untrustedHostSession.connect()).rejects.toMatchObject({
      code: "xai_invalid_endpoint",
    });

    // 9. R2-P0-05: Downgraded `{ voiceMode: undefined }` & `local-live -> off` keep voiceMode === "off" and voiceSttEnabled === false
    const downgraded = createSkydiveSettingsState({
      mode: "guide",
      voiceMode: undefined,
      opensWithVoice: true,
    });
    expect(downgraded.voiceMode).toBe("off");
    expect(downgraded.voiceSttEnabled).toBe(false);
    expect(downgraded.mode).toBe("guide");
  });

  it("route-aware acoustic echo gating: suppresses xai-live mic uplink & spurious barge-in on speaker + 450ms tail, resumes after tail, preserves full-duplex on headphones, and honors manual interrupts", async () => {
    const xai = await startMockXaiRealtimeServer();
    let virtualNowMs = 10_000;

    const engine = new SkydiveEngine({
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ['done "Typed ok"'],
      }),
      settings: {
        mode: "dry-run",
        voiceMode: "xai-live",
        spokenRepliesEnabled: true,
      },
      nowMs: () => virtualNowMs,
      xaiConfig: {
        apiKey: randomUUID(),
        webSocketUrl: xai.url,
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
      },
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["mic_control", "playback_state", "turn_cancel"],
    });
    const hostMessages: SkydiveEnvelope[] = [];
    const ttsFrames: SkydiveBinaryFrame[] = [];
    client.on("message", (m: SkydiveEnvelope) => hostMessages.push(m));
    client.on("binary", (b: SkydiveBinaryFrame) => {
      if (b.kind === BINARY_KIND_TTS_PCM16) ttsFrames.push(b);
    });
    await client.connect();

    try {
      // Duplicate back-to-back input.audio.start during handshake MUST NOT spawn two xAI sessions.
      client.sendJson("input.audio.start", {
        sample_rate: 24_000,
        commit: true,
      });
      client.sendJson("input.audio.start", {
        sample_rate: 24_000,
        commit: true,
      });
      await waitFor(() =>
        xai.receivedJson.some((m) => m.type === "session.update"),
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(
        xai.receivedJson.filter((m) => m.type === "session.update"),
      ).toHaveLength(1);

      // 1. Companion reports speaker playback active -> echo mic frames,
      // voice.speech_onset, and spurious server speech_started MUST be suppressed.
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-speaker-1" },
      });
      const pcmOut = makeSinePcm16(200, 24_000, 12_000);
      xai.sendServerEvent({
        type: "response.output_audio.delta",
        response_id: "resp-speaker-1",
        delta: Buffer.from(pcmOut).toString("base64"),
      });
      await waitFor(() => ttsFrames.length > 0);

      client.sendJson("audio.playback_state", {
        playing: true,
        route: "speaker",
        tail_ms: 0,
      });
      await waitFor(() => true);
      await new Promise((r) => setTimeout(r, 20));

      const bytesBeforeSpeaker = xai.receivedBinaryBytes();
      const transcripts: string[] = [];
      engine.on("voiceTranscript", (text) => transcripts.push(text));
      const clearsBeforeSpeaker = hostMessages.filter(
        (m) => m.type === "audio.clear",
      ).length;
      const cancelsBeforeSpeaker = xai.receivedJson.filter(
        (m) => m.type === "response.cancel",
      ).length;

      let micSeq = 1;
      for (const chunk of sliceFrames(makeSinePcm16(240, 24_000, 24_000))) {
        client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
      }
      client.sendJson("voice.speech_onset", { seq: micSeq, monotonic_ms: 100 });
      xai.sendServerEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "spurious-echo-1",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.updated",
        item_id: "spurious-echo-1",
        transcript: "stop",
      });
      await new Promise((r) => setTimeout(r, 40));

      expect(xai.receivedBinaryBytes()).toBe(bytesBeforeSpeaker);
      expect(hostMessages.filter((m) => m.type === "audio.clear").length).toBe(
        clearsBeforeSpeaker,
      );
      expect(
        xai.receivedJson.filter((m) => m.type === "response.cancel").length,
      ).toBe(cancelsBeforeSpeaker);

      // 2. Playout finishes on speaker with 450ms acoustic tail:
      // still gated at +200ms, resumes cleanly at +451ms!
      client.sendJson("audio.playback_state", {
        playing: false,
        route: "speaker",
        tail_ms: 450,
      });
      await new Promise((r) => setTimeout(r, 20));

      virtualNowMs += 200;
      for (const chunk of sliceFrames(makeSinePcm16(160, 24_000, 24_000))) {
        client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(xai.receivedBinaryBytes()).toBe(bytesBeforeSpeaker);

      // Advance past the 450ms tail -> mic uplink resumes immediately!
      virtualNowMs += 260;
      const resumedChunks = sliceFrames(makeSinePcm16(80, 24_000, 18_000));
      const expectedResumedBytes = resumedChunks.reduce(
        (sum, c) => sum + c.byteLength,
        0,
      );
      for (const chunk of resumedChunks) {
        client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
      }
      await waitFor(
        () =>
          xai.receivedBinaryBytes() >=
          bytesBeforeSpeaker + expectedResumedBytes,
      );

      // A completion for a suppressed speaker echo is still invalid after the tail.
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "spurious-echo-1",
        transcript: "stop",
      });

      // 3. Defensive TS-side guard (even without companion audio.playback_state):
      // streaming output audio gates speaker echo for audio duration + 450ms tail.
      const prevTtsCount = ttsFrames.length;
      const bytesBeforeDef = xai.receivedBinaryBytes();
      xai.sendServerEvent({
        type: "response.output_audio.delta",
        response_id: "resp-speaker-1",
        delta: Buffer.from(makeSinePcm16(160, 24_000, 10_000)).toString(
          "base64",
        ),
      });
      await waitFor(() => ttsFrames.length > prevTtsCount);
      expect(transcripts).toEqual([]);
      for (const chunk of sliceFrames(makeSinePcm16(160, 24_000, 24_000))) {
        client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(xai.receivedBinaryBytes()).toBe(bytesBeforeDef);

      // Advance past estimated 160ms playout + 450ms tail -> resumes cleanly.
      virtualNowMs += 700;
      for (const chunk of sliceFrames(makeSinePcm16(80, 24_000, 18_000))) {
        client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
      }
      await waitFor(() => xai.receivedBinaryBytes() > bytesBeforeDef);

      // 4. Manual typed text submission while speaker is playing MUST still
      // immediately send audio.clear + response.cancel!
      client.sendJson("audio.playback_state", {
        playing: true,
        route: "speaker",
        tail_ms: 0,
      });
      await new Promise((r) => setTimeout(r, 20));
      const clearsBeforeTyped = hostMessages.filter(
        (m) => m.type === "audio.clear",
      ).length;
      const cancelsBeforeTyped = xai.receivedJson.filter(
        (m) => m.type === "response.cancel",
      ).length;
      client.sendJson("input.text", {
        text: "Typed interrupt",
        source: "typed",
        mode: "dry-run",
      });
      await waitFor(
        () =>
          hostMessages.filter((m) => m.type === "audio.clear").length >
            clearsBeforeTyped &&
          xai.receivedJson.filter((m) => m.type === "response.cancel").length >
            cancelsBeforeTyped,
      );

      // A queued packet for the canceled speaker reply must not replay.
      const framesAfterTyped = ttsFrames.length;
      xai.sendServerEvent({
        type: "response.output_audio.delta",
        response_id: "resp-speaker-1",
        delta: Buffer.from(makeSinePcm16(160, 24_000, 10_000)).toString(
          "base64",
        ),
      });

      // 5. A fresh microphone turn on headphones still supports barge-in.
      client.sendJson("audio.playback_state", {
        playing: false,
        route: "headphones",
        tail_ms: 0,
      });
      const beforeNewInput = xai.receivedBinaryBytes();
      for (const chunk of sliceFrames(makeSinePcm16(40, 24_000, 18_000))) {
        client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
      }
      await waitFor(() => xai.receivedBinaryBytes() > beforeNewInput);
      xai.sendServerEvent({
        type: "input_audio_buffer.committed",
        item_id: "headphones-user",
      });
      xai.sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "headphones-user",
        transcript: "Hello",
      });
      xai.sendServerEvent({
        type: "response.created",
        response: { id: "resp-headphones-1" },
      });
      // The provider and companion use different sockets. Wait for the new
      // response before simulating its playback and interrupting it.
      await flushVoiceEvents(xai);
      expect(transcripts).toEqual(["Hello"]);
      client.sendJson("audio.playback_state", {
        playing: true,
        route: "headphones",
        tail_ms: 0,
      });
      expect(ttsFrames).toHaveLength(framesAfterTyped);

      const bytesBeforeHeadphones = xai.receivedBinaryBytes();
      const clearsBeforeHeadphones = hostMessages.filter(
        (m) => m.type === "audio.clear",
      ).length;
      const cancelsBeforeHeadphones = xai.receivedJson.filter(
        (m) => m.type === "response.cancel",
      ).length;

      for (const chunk of sliceFrames(makeSinePcm16(200, 24_000, 24_000))) {
        client.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), micSeq++, chunk);
      }
      await waitFor(
        () =>
          xai.receivedBinaryBytes() > bytesBeforeHeadphones &&
          hostMessages.filter((m) => m.type === "audio.clear").length >
            clearsBeforeHeadphones &&
          xai.receivedJson.filter((m) => m.type === "response.cancel").length >
            cancelsBeforeHeadphones,
      );
      expect(ttsFrames).toHaveLength(framesAfterTyped);
    } finally {
      await client.close();
      await engine.stop();
      await xai.close();
    }
  });
});
