import { retractsSpokenLaunch } from "../packages/core/src/voice/voice-intent-router.js";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkydiveEngine } from "../packages/core/src/engine/skydive-engine.js";
import type {
  MediaFrameMetaData,
  SkydiveMode,
} from "../packages/core/src/protocol/types.js";
import { TlsWebSocketClient } from "../packages/core/src/transport/tls-ws-client.js";
import {
  createRealtimeVoiceProvider,
  type CloudRealtimeProviderId,
} from "../packages/core/src/voice/realtime-provider.js";
import { isSpokenStop } from "../packages/core/src/voice/voice-intent-router.js";

class Socket extends EventEmitter {
  isOpen = true;
  readonly truncated: string[] = [];
  readonly resultCallIds: string[] = [];
  push(type: string, fields: Record<string, unknown> = {}) {
    this.emit("text", JSON.stringify({ type, ...fields }));
  }
  sendText(text: string) {
    this.sendJson(JSON.parse(text));
  }
  sendJson({
    type,
    item_id,
    item,
  }: {
    type: string;
    item_id?: string;
    item?: { call_id?: string };
  }) {
    if (type === "conversation.item.create" && item?.call_id)
      this.resultCallIds.push(item.call_id);
    if (type === "conversation.item.truncate" && item_id)
      this.truncated.push(item_id);
    if (type === "session.update") {
      queueMicrotask(() => this.push("session.updated"));
    }
  }
  sendBinary() {}
  abort() {
    this.isOpen = false;
  }
  async close() {
    this.abort();
  }
}

async function connect(kind: CloudRealtimeProviderId) {
  let socket = new Socket();
  vi.spyOn(TlsWebSocketClient, "connect").mockImplementation(
    async () => socket as unknown as TlsWebSocketClient,
  );
  const transcripts: [string, boolean][] = [];
  const stop = vi.fn();
  const audio = vi.fn();
  const assistant = vi.fn();
  const execute = vi.fn(async () => ({
    turnId: "turn",
    ok: true,
    records: [],
    parseErrors: [],
  }));
  let mode: SkydiveMode = "drive";
  let suppressed = false;
  let abortOnStop = false;
  let interrupts = 0;
  const provider = createRealtimeVoiceProvider(
    { provider: kind, apiKey: kind },
    {
      sessionId: "fixture",
      generation: 1,
      getUserMode: () => mode,
      isInputSuppressed: () => suppressed,
      onTranscript: (text, final) => {
        transcripts.push([text, final]);
        if (abortOnStop && isSpokenStop(text, true)) provider.abort();
      },
      onSpeechStarted: () => {
        interrupts += 1;
        provider.bargeIn({ localSpeech: true });
      },
      onAudioDelta: audio,
      onAssistantText: assistant,
      getPlayedMs: () => 20,
      onExecuteTurn: execute,
      onStopRequested: stop,
      onError: vi.fn(),
    },
  );
  await provider.connect();
  const prefix = "conversation.item.input_audio_transcription.";
  const start = (item_id: string) =>
    socket.push("input_audio_buffer.speech_started", { item_id });
  const fragment = (item_id: string, text: string, event_id?: string) =>
    kind === "openai"
      ? socket.push(prefix + "delta", { item_id, delta: text, event_id })
      : socket.push(prefix + "updated", {
          item_id,
          transcript: text,
          event_id,
        });
  const final = (item_id: string, transcript: string, status = "completed") =>
    socket.push(prefix + "completed", { item_id, transcript, status });
  const call = (name: string, call_id: string, response_id?: string) =>
    socket.push("response.function_call_arguments.done", {
      response_id,
      call_id,
      name,
      arguments: JSON.stringify({
        instruction: "Open Calculator",
        user_requested_action: true,
      }),
    });
  const tool = (name: string, call_id: string) => {
    socket.push("response.created", { response: { id: call_id } });
    call(name, call_id, call_id);
  };
  return {
    get socket() {
      return socket;
    },
    async reconnect() {
      socket.isOpen = false;
      socket.emit("close", { code: 1000 });
      socket = new Socket();
      await provider.connect();
    },
    provider,
    transcripts,
    start,
    fragment,
    final,
    call,
    tool,
    stop,
    audio,
    assistant,
    render(response_id?: string) {
      const item_id = "item-" + response_id;
      socket.push("response.output_item.added", {
        response_id,
        item: { type: "message", id: item_id },
      });
      socket.push("response.output_audio.delta", {
        response_id,
        item_id,
        delta: Buffer.alloc(1920, 1).toString("base64"),
      });
      if (kind === "openai") {
        socket.push("response.text.done", { response_id, text: "reply" });
      } else {
        socket.push("response.text.delta", { response_id, delta: "reply" });
      }
    },
    execute,
    interrupts: () => interrupts,
    setMode(next: SkydiveMode) {
      mode = next;
    },
    suppress: (value: boolean) => {
      suppressed = value;
    },
    abortOnStop: () => {
      abortOnStop = true;
    },
  };
}

afterEach(() => vi.restoreAllMocks());

it.each(["immediate", "at-done"])(
  "xAI realtime written tool calls require the owning response (%s)",
  async (timing) => {
    const f = await connect("xai");
    try {
      const markup =
        "<tool_call>" +
        JSON.stringify({
          name: "skydive_act",
          arguments: {
            instruction: "Open Calculator",
            user_requested_action: true,
          },
        }) +
        (timing === "immediate" ? "</tool_call>" : "");
      f.socket.push("response.created", { response: { id: "prior" } });
      f.final("user", "Open Calculator");
      f.socket.push("response.text.delta", {
        response_id: "prior",
        delta: markup,
      });
      f.socket.push("response.done", { response: { id: "prior" } });
      f.socket.push("response.created", { response: { id: "current" } });
      f.socket.push("response.text.delta", { delta: markup });
      f.socket.push("response.text.delta", {
        response_id: "prior",
        delta: markup,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.execute).not.toHaveBeenCalled();
      f.socket.push("response.text.delta", {
        response_id: "current",
        delta: markup,
      });
      f.socket.push("response.done", { response: { id: "current" } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.execute).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ instruction: "Open Calculator" }),
      );
    } finally {
      f.provider.abort();
    }
  },
);

describe.each(["openai", "xai"] as const)(
  "%s realtime user transcripts",
  (kind) => {
    it.each([
      ["drive", "guide"],
      ["dry-run", "drive"],
      ["background", "drive"],
      ["drive", "background"],
    ] as const)(
      "never executes a queued action across a user mode change from %s to %s",
      async (before, after) => {
        const f = await connect(kind);
        try {
          f.setMode(before);
          f.final("u", "Open Calculator");
          f.socket.push("response.created", { response: { id: "r" } });
          f.call("skydive_act", "active", "r");
          f.call("skydive_act", "queued", "r");
          await Promise.resolve();
          expect(f.execute).toHaveBeenCalledTimes(1);
          f.setMode(after);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(f.execute).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ callId: "active", mode: before }),
          );
        } finally {
          f.provider.abort();
        }
      },
    );

    const withdrawals = {
      retraction:
        "\u6253\u5f00\u90ae\u4ef6\uff0c\u4e0d\uff0c\u522b\u6253\u5f00",
      compact: "\u6253\u5f00\u90ae\u4ef6\u4e0d\u522b\u6253\u5f00",
      repeat:
        "\u6253\u5f00\u90ae\u4ef6\uff0c\u4e0d\uff0c\u522b\u6253\u5f00\u90ae\u4ef6",
      english: "Open Mail, no, don't open Mail.",
    } as const;
    it("does not conflate a different destination with revoking the first", () => {
      for (const instruction of [
        "Open Mail, don't open Calendar",
        "Don't open Mail, open Calendar",
        "Open Notes, no, open Mail",
        "Open Don't Starve",
        "\u6253\u5f00\u90ae\u4ef6\uff0c\u522b\u6253\u5f00\u65e5\u5386",
        "\u522b\u6253\u5f00\u90ae\u4ef6\uff0c\u6253\u5f00\u65e5\u5386",
      ])
        expect(retractsSpokenLaunch(instruction)).toBe(false);
    });
    it.each([
      "continue",
      "mode",
      "retraction",
      "compact",
      "repeat",
      "english",
      "takeover",
    ] as const)(
      "binds delegated work to the active voice decision (%s)",
      async (decision) => {
        const socket = new Socket();
        vi.spyOn(TlsWebSocketClient, "connect").mockResolvedValue(
          socket as unknown as TlsWebSocketClient,
        );
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const seen: number[] = [];
        const engine = new SkydiveEngine({
          settings: {
            voiceMode: "xai-live",
            mode: "drive",
            provider: "fake",
            instantCommandsEnabled: false,
          },
          voiceConfigResolver: () => ({
            voiceMode: "xai-live",
            realtimeConfig: { provider: kind, apiKey: kind },
          }),
          awaitCommandResults: false,
          modelAdapter: {
            id: "voice-fixture",
            provider: "fake",
            model: "fake",
            supportsVision: true,
            async *planStream(input) {
              seen.push(input.frameMeta?.seq ?? 0);
              if (seen.length === 1) {
                await gate;
                yield "move 85 60\n";
              } else yield 'done "resumed"\n';
            },
          },
        });
        const observe = (seq: number) => {
          const meta: MediaFrameMetaData = {
            seq,
            frame_gen: 1,
            display_id: 1,
            width: 640,
            height: 480,
            scale: 1,
            active_display_rect: [0, 0, 640, 480],
            displays: [],
            cursor: { x: 20, y: 20 },
            capture_monotonic_ms: seq * 100,
          };
          engine.composition.updateFromMeta(meta);
          engine.frameRing.pushMeta(meta);
          engine.frameRing.pushJpeg(seq, Date.now(), new Uint8Array([seq]));
        };
        const sent: string[] = [];
        vi.spyOn(engine.server, "sendJson").mockImplementation(
          (type, payload) => {
            if (type === "computer.inspect.request") observe(2);
            if (type === "computer.commands")
              sent.push(
                ...(payload as { cmds: { line: string }[] }).cmds.map(
                  (c) => c.line,
                ),
              );
            return true;
          },
        );
        const run = vi.spyOn(engine, "runTurn");
        const transcript = (item_id: string, text: string) => {
          socket.push("input_audio_buffer.speech_started", { item_id });
          socket.push("conversation.item.input_audio_transcription.completed", {
            item_id,
            transcript: text,
          });
        };
        const call = (call_id: string, response_id = "r") =>
          socket.push("response.function_call_arguments.done", {
            name: "skydive_act",
            call_id,
            response_id,
            arguments: JSON.stringify({
              user_requested_action: true,
              instruction: "Move the pointer by the clock",
            }),
          });
        try {
          observe(1);
          engine.voice.handleAudioStart(24_000);
          await engine.voice.realtimeProvider!.connect();
          if (decision !== "continue" && decision !== "mode") {
            transcript(
              "user",
              decision === "takeover"
                ? "Move the pointer by the clock"
                : withdrawals[decision],
            );
            socket.push("response.created", { response: { id: "r" } });
            if (decision === "takeover")
              engine.voice.supersedeRecognition("user_takeover");
            call("after-" + decision);
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(run).not.toHaveBeenCalled();
            expect(seen).toEqual([]);
            expect(sent).toEqual([]);
            return;
          }
          transcript("user", "Move the pointer by the clock");
          socket.push("response.created", { response: { id: "r" } });
          call("first");
          call("queued");
          await vi.waitFor(() => expect(seen).toEqual([1]));
          const active = run.mock.results[0]!.value;
          if (decision === "continue") {
            socket.push("input_audio_buffer.speech_started", {
              item_id: "continue",
            });
            expect(engine.planner.isHeld).toBe(true);
            socket.push(
              "conversation.item.input_audio_transcription.completed",
              { item_id: "continue", transcript: "continue" },
            );
            expect(engine.planner.isHeld).toBe(false);
          } else {
            expect(engine.updateSetting("mode", "guide").ok).toBe(true);
          }
          socket.push("response.created", { response: { id: "late" } });
          call("late-action", "late");
          release();
          const result = await active;
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(run).toHaveBeenCalledTimes(1);
          expect(sent).toEqual([]);
          expect(socket.resultCallIds).toEqual([]);
          if (decision === "continue") {
            expect(result).toMatchObject({ ok: true, doneSummary: "resumed" });
            expect(seen).toEqual([1, 2]);
          } else {
            expect(result).toMatchObject({
              ok: false,
              cancelledReason: "mode_changed",
            });
            expect(seen).toEqual([1]);
          }
        } finally {
          release();
          await engine.stop();
        }
      },
    );

    it("preserves negations, mid-word splits and per-item boundaries through barge-in", async () => {
      const f = await connect(kind);
      try {
        f.start("a");
        f.fragment("a", "\u4e0d\u8981", "one");
        f.start("a");
        f.fragment("a", "\u4e0d\u8981", "one");
        f.fragment("a", kind === "openai" ? "\u505c" : "\u4e0d\u8981\u505c");
        f.start("b");
        f.fragment("b", "don't ");
        f.fragment("b", kind === "openai" ? "stop" : "don't stop");
        f.start("c");
        f.fragment("a", "stop");
        f.final("b", "stop");
        f.socket.push("input_audio_buffer.committed", { item_id: "a" });
        f.fragment("c", "st");
        f.fragment("c", kind === "openai" ? "op" : "stop");
        f.final("c", "stop");
        f.fragment("c", "stop");
        f.final("c", "cancel");
        expect(f.transcripts).toEqual([
          ["\u4e0d\u8981", false],
          ["\u4e0d\u8981\u505c", false],
          ["don't ", false],
          ["don't stop", false],
          ["st", false],
          ["stop", false],
          ["stop", true],
        ]);
        expect(f.interrupts()).toBe(3);
        expect(
          f.transcripts.filter(
            ([text, final]) => !final && isSpokenStop(text, true),
          ),
        ).toEqual([["stop", false]]);
      } finally {
        f.provider.abort();
      }
    });

    it("tombstones cleared, failed, suppressed and superseded items before callbacks or tools", async () => {
      const f = await connect(kind);
      try {
        f.start("cancelled");
        f.provider.handleAudioEnd(false);
        f.fragment("cancelled", "stop");
        f.final("cancelled", "stop", "in_progress");
        f.start("late");
        f.provider.sendMicPcm16(new Uint8Array(1920).fill(32));
        f.start("late");
        f.fragment("late", "stop");
        f.final("late", "stop");
        f.suppress(true);
        f.start("echo");
        f.fragment("echo", "stop");
        f.suppress(false);
        f.final("echo", "stop");
        f.start("failure");
        f.socket.push("conversation.item.input_audio_transcription.failed", {
          item_id: "failure",
        });
        f.fragment("failure", "stop");
        f.final("failure", "stop");
        f.start("bad");
        f.final("bad", "stop", "cancelled");
        f.final("bad", "stop");
        f.tool("skydive_stop", "noise");
        f.tool("skydive_act", "noise-action");
        await Promise.resolve();
        expect(f.transcripts).toEqual([]);
        expect(f.interrupts()).toBe(3);
        expect(f.stop).not.toHaveBeenCalled();
        expect(f.execute).not.toHaveBeenCalled();
      } finally {
        f.provider.abort();
      }
    });

    it("never borrows an earlier grant for a suppressed utterance", async () => {
      const f = await connect(kind);
      try {
        f.start("prior");
        f.final("prior", "Open Calculator");
        f.suppress(true);
        f.start("echo");
        f.fragment("echo", "stop");
        f.suppress(false);
        f.final("echo", "stop");
        f.tool("skydive_stop", "echo-response");
        expect(f.stop).not.toHaveBeenCalled();
        expect(f.transcripts).toEqual([["Open Calculator", true]]);
        expect(f.interrupts()).toBe(1);
      } finally {
        f.provider.abort();
      }
    });

    it("does not let interim completions authorize tools or resurrect an earlier grant", async () => {
      const f = await connect(kind);
      try {
        f.start("prior");
        f.final("prior", "Open Calculator");
        f.start("current");
        f.final("current", "cancel", "in_progress");
        f.tool("skydive_act", "act");
        f.tool("skydive_stop", "stop");
        await Promise.resolve();
        expect(f.transcripts).toEqual([
          ["Open Calculator", true],
          ["cancel", false],
        ]);
        expect(f.stop).not.toHaveBeenCalled();
        expect(f.execute).not.toHaveBeenCalled();
        f.final("current", "cancel");
        expect(f.transcripts.at(-1)).toEqual(["cancel", true]);
      } finally {
        f.provider.abort();
      }
    });

    it("only lets the response owning a final human utterance request one stop", async () => {
      const f = await connect(kind);
      try {
        f.start("u");
        f.final("u", "stop");
        f.socket.push("response.created", { response: { id: "r" } });
        const request = (response_id: string, call_id: string) =>
          f.socket.push("response.function_call_arguments.done", {
            response_id,
            call_id,
            name: "skydive_stop",
            arguments: "{}",
          });
        request("stale", "c1");
        expect(f.stop).not.toHaveBeenCalled();
        request("r", "c2");
        request("r", "c3");
        expect(f.stop).toHaveBeenCalledTimes(1);
      } finally {
        f.provider.abort();
      }
    });

    it("never associates a response preceding the input with a later final", async () => {
      const f = await connect(kind);
      try {
        f.socket.push("response.created", { response: { id: "earlier" } });
        f.final("new-user-input", "stop");
        f.socket.push("response.function_call_arguments.done", {
          response_id: "earlier",
          call_id: "stale",
          name: "skydive_stop",
          arguments: "{}",
        });
        expect(f.stop).not.toHaveBeenCalled();
        f.tool("skydive_stop", "user-response");
        expect(f.stop).toHaveBeenCalledTimes(1);
      } finally {
        f.provider.abort();
      }
    });

    it.each(["skydive_act", "skydive_guide"])(
      "rejects %s on a response created before its user or for a prior user",
      async (tool) => {
        const f = await connect(kind);
        try {
          f.socket.push("response.created", { response: { id: "earlier" } });
          f.final("new-user-input", "hello");
          f.call(tool, "stale", "earlier");
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(f.execute).not.toHaveBeenCalled();
          f.socket.push("response.created", { response: { id: "previous" } });
          f.final("next-user-input", "Open Calculator");
          f.call(tool, "wrong-user", "previous");
          f.socket.push("response.done", { response: { id: "previous" } });
          f.socket.push("response.created", { response: { id: "earlier" } });
          f.call(tool, "replay", "earlier");
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(f.execute).not.toHaveBeenCalled();
          f.tool(tool, "current");
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(f.execute).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ callId: "current" }),
          );
        } finally {
          f.provider.abort();
        }
      },
    );

    it.each(["skydive_stop", "skydive_act", "skydive_guide"])(
      "requires explicit response IDs on the creation and on the %s call",
      async (tool) => {
        const f = await connect(kind);
        try {
          f.final("input", "Open Calculator");
          f.socket.push("response.created", { response: {} });
          f.call(tool, "no-creation-id");
          f.call(tool, "uncreated", "r");
          f.socket.push("response.created", { response: { id: "r" } });
          f.call(tool, "missing-id");
          f.call(tool, "empty-id", " ");
          f.call(tool, "wrong-id", "other");
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(f.execute).not.toHaveBeenCalled();
          expect(f.stop).not.toHaveBeenCalled();
          f.call(tool, "valid", "r");
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(
            tool === "skydive_stop" ? f.stop : f.execute,
          ).toHaveBeenCalledTimes(1);
        } finally {
          f.provider.abort();
        }
      },
    );

    it("does not replay a denied call after its user's final arrives", async () => {
      const f = await connect(kind);
      try {
        f.start("input");
        f.socket.push("response.created", { response: { id: "r" } });
        f.call("skydive_act", "early", "r");
        f.final("input", "Open Calculator");
        f.call("skydive_act", "early", "r");
        f.call("skydive_act", "valid", "r");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.execute).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ callId: "valid" }),
        );
      } finally {
        f.provider.abort();
      }
    });

    it.each(["response-first", "final-first"])(
      "allows FIFO guide and act calls for one committed user item (%s)",
      async (order) => {
        const f = await connect(kind);
        try {
          f.socket.push("input_audio_buffer.committed", { item_id: "input" });
          const final = () =>
            f.final("input", "Show the icon and open Calculator");
          if (order === "final-first") final();
          f.socket.push("response.created", { response: { id: "r" } });
          if (order === "response-first") final();
          f.call("skydive_guide", "guide", "r");
          f.call("skydive_act", "act", "r");
          f.socket.push("response.done", { response: { id: "r" } });
          f.call("skydive_act", "late", "r");
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(f.execute).toHaveBeenCalledTimes(2);
          expect(f.execute).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ callId: "guide", mode: "guide" }),
          );
          expect(f.execute).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ callId: "act", mode: "drive" }),
          );
        } finally {
          f.provider.abort();
        }
      },
    );

    it("cannot turn an unidentifiable or oversized prefix into an isolated stop", async () => {
      const f = await connect(kind);
      try {
        f.fragment("pre", "don't ");
        f.socket.push("input_audio_buffer.committed", { item_id: "pre" });
        f.fragment("pre", "stop");
        f.start("a");
        f.fragment("", "don't ");
        f.fragment("a", "stop");
        f.start("b");
        f.fragment("b", "x".repeat(4097));
        f.fragment("b", "stop");
        f.start("c");
        f.socket.push("input_audio_buffer.committed", { item_id: "c" });
        f.fragment("c", "\u505c\u4e0b");
        expect(f.transcripts).toEqual([["\u505c\u4e0b", false]]);
      } finally {
        f.provider.abort();
      }
    });

    it("does not play or truncate stale assistant output after barge-in", async () => {
      const f = await connect(kind);
      try {
        f.start("user");
        f.final("user", "hello");
        f.socket.push("response.created", { response: { id: "playing" } });
        f.render("playing");
        f.provider.bargeIn();
        f.render("playing");
        f.socket.push("response.created", { response: { id: "next" } });
        f.render("next");
        f.render();
        f.render("playing");
        f.socket.push("response.output_item.added", {
          response_id: "playing",
          item: { type: "message", id: "stale-target" },
        });
        f.provider.bargeIn();
        expect(f.audio).toHaveBeenCalledTimes(2);
        expect(f.assistant).toHaveBeenCalledTimes(2);
        expect(f.socket.truncated).toEqual(["item-playing", "item-next"]);
      } finally {
        f.provider.abort();
      }
    });

    it("stops emitting audio when the playback callback supersedes its own response", async () => {
      const f = await connect(kind);
      try {
        f.final("input", "hello");
        f.socket.push("response.created", { response: { id: "r" } });
        f.audio.mockImplementationOnce(() =>
          f.provider.invalidatePendingInput(),
        );
        for (const type of [
          "response.output_audio.delta",
          "response.audio.delta",
        ]) {
          f.socket.push(type, {
            response_id: "r",
            item_id: "audio",
            delta: Buffer.alloc(1920 * 3, 1).toString("base64"),
          });
        }
        expect(f.audio).toHaveBeenCalledTimes(1);
        expect(f.provider.hasActiveResponse).toBe(false);
      } finally {
        f.provider.abort();
      }
    });

    it("drops assistant output belonging to an older input even before its response finishes", async () => {
      const f = await connect(kind);
      try {
        f.final("a", "hello");
        f.socket.push("response.created", { response: { id: "old" } });
        f.final("b", "how are you?");
        f.render("old");
        f.socket.push("response.done", { response: { id: "old" } });
        f.socket.push("response.created", { response: { id: "fresh" } });
        f.render("fresh");
        expect(f.audio).toHaveBeenCalledTimes(1);
        expect(f.assistant).toHaveBeenCalledTimes(1);
      } finally {
        f.provider.abort();
      }
    });

    it("never restores a retired input on silence or subthreshold sound after takeover", async () => {
      const f = await connect(kind);
      try {
        f.provider.invalidatePendingInput("user_takeover");
        for (const [name, sample] of [
          ["silence", 0],
          ["noise", 16],
        ] as const) {
          f.provider.sendMicPcm16(
            new Uint8Array(new Int16Array(1920).fill(sample).buffer),
          );
          f.start(name);
          f.final(name, "Open Calculator");
          f.tool("skydive_act", name);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.transcripts).toEqual([]);
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.interrupts()).toBe(0);
        f.provider.sendMicPcm16(new Uint8Array(3840).fill(32));
        f.start("noise");
        f.final("noise", "Open Calculator");
        f.start("new");
        f.final("new", "Open Notes");
        expect(f.transcripts).toEqual([["Open Notes", true]]);
      } finally {
        f.provider.abort();
      }
    });

    it("invalidates speech on typed input and permits a new microphone turn", async () => {
      const f = await connect(kind);
      try {
        f.start("a");
        f.fragment("a", "st");
        f.socket.push("response.created", { response: { id: "old" } });
        f.provider.invalidatePendingInput();
        f.fragment("a", "stop");
        f.final("a", "stop");
        f.render("old");
        f.socket.push("response.created", { response: { id: "late" } });
        f.render("late");
        f.call("skydive_act", "typed-stale", "late");
        f.call("skydive_stop", "late-stop", "late");
        expect(f.provider.hasActiveResponse).toBe(false);
        f.provider.sendMicPcm16(new Uint8Array(1920).fill(32));
        f.socket.push("response.created", { response: { id: "before-start" } });
        f.render("before-start");
        f.start("a");
        f.final("a", "stop");
        f.start("fresh");
        f.fragment("fresh", "open");
        f.final("fresh", "Open Calculator");
        f.socket.push("response.created", { response: { id: "late" } });
        f.render("late");
        f.socket.push("response.created", { response: { id: "current" } });
        f.render("old");
        f.render("current");
        f.call("skydive_act", "legit", "current");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.transcripts).toEqual([
          ["st", false],
          ["open", false],
          ["Open Calculator", true],
        ]);
        expect(f.execute).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ callId: "legit" }),
        );
        expect(f.audio).toHaveBeenCalledTimes(1);
        expect(f.assistant).toHaveBeenCalledTimes(1);
        expect(f.stop).not.toHaveBeenCalled();
      } finally {
        f.provider.abort();
      }
    });

    it("keeps the typed-input boundary across reconnect", async () => {
      const f = await connect(kind);
      try {
        f.start("before-typed");
        f.provider.invalidatePendingInput();
        await f.reconnect();
        f.provider.sendMicPcm16(new Uint8Array(1920).fill(32));
        f.final("orphan", "stop");
        f.start("fresh");
        f.final("fresh", "Hello");
        expect(f.transcripts).toEqual([["Hello", true]]);
      } finally {
        f.provider.abort();
      }
    });

    it("aborts running tools and rejects queued work on typed input", async () => {
      const f = await connect(kind);
      try {
        f.final("a", "Open Calculator");
        f.socket.push("response.created", { response: { id: "r" } });
        f.call("skydive_act", "started", "r");
        f.call("skydive_act", "queued", "r");
        await Promise.resolve();
        expect(f.execute).toHaveBeenCalledTimes(1);
        f.provider.invalidatePendingInput();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.execute).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            callId: "started",
            signal: expect.objectContaining({ aborted: true }),
          }),
        );
      } finally {
        f.provider.abort();
      }
    });

    it("rejects callbacks and active responses from the disconnected socket", async () => {
      const f = await connect(kind);
      try {
        const previous = f.socket;
        f.start("u");
        f.fragment("u", "do not ");
        previous.push("response.created", { response: { id: "old" } });
        expect(f.provider.hasActiveResponse).toBe(true);
        await f.reconnect();
        expect(f.provider.hasActiveResponse).toBe(false);
        previous.push("input_audio_buffer.speech_started", {
          item_id: "stale",
        });
        previous.push("conversation.item.input_audio_transcription.completed", {
          item_id: "stale",
          transcript: "stop",
        });
        f.fragment("u", "stop");
        f.final("u", "stop");
        f.start("new");
        f.fragment("new", "cancel");
        expect(f.interrupts()).toBe(2);
        expect(f.transcripts).toEqual([
          ["do not ", false],
          ["cancel", false],
        ]);
      } finally {
        f.provider.abort();
      }
    });

    it("discards the rest of a stream when a partial synchronously closes the provider", async () => {
      const f = await connect(kind);
      try {
        f.abortOnStop();
        f.start("voice");
        f.fragment("voice", "stop");
        f.final("voice", "open calculator");
        f.start("next");
        f.fragment("next", "stop");
        f.tool("skydive_act", "act");
        await Promise.resolve();
        expect(f.provider.isConnected).toBe(false);
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.transcripts).toEqual([["stop", false]]);
        expect(f.interrupts()).toBe(1);
      } finally {
        f.provider.abort();
      }
    });
  },
);
