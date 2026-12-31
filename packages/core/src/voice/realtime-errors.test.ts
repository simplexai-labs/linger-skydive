import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { TlsWebSocketClient } from "../transport/tls-ws-client.js";
import { createRealtimeVoiceProvider } from "./realtime-provider.js";

it.each(["openai", "xai"] as const)(
  "%s acknowledges failed tools silently and still speaks the next real answer",
  async (provider) => {
    const socket = new EventEmitter();
    const receive = (event: object) =>
      socket.emit("text", JSON.stringify(event));
    const outputs: string[] = [];
    let responses = 0;
    function sendJson(event: { type: string; item?: { output: string } }) {
      if (event.type === "session.update") receive({ type: "session.updated" });
      if (event.type === "conversation.item.create" && event.item?.output)
        outputs.push(event.item.output);
      if (event.type === "response.create") responses++;
    }
    const connect = vi.spyOn(TlsWebSocketClient, "connect").mockResolvedValue(
      Object.assign(socket, {
        isOpen: true,
        sendJson,
        sendText: (raw: string) => sendJson(JSON.parse(raw)),
        async close() {},
      }) as unknown as TlsWebSocketClient,
    );
    const client = createRealtimeVoiceProvider(
      { provider, apiKey: "test" },
      {
        sessionId: "test",
        generation: 1,
        getUserMode: () => "drive",
        onAudioDelta() {},
        onSpeechStarted() {},
        onTranscript() {},
        onAssistantText() {},
        onStopRequested() {},
        onError() {},
        onExecuteTurn: async ({ callId }) => ({
          turnId: callId,
          records: [],
          parseErrors: [],
          ...(callId === "first"
            ? { ok: false, error: "internal_rpc_failed" }
            : {
                ok: true,
                doneSummary: "The page says Internal Server Error.",
              }),
        }),
      },
    );
    function ask(id: string, instruction = "Read the page") {
      receive({ type: "input_audio_buffer.speech_started", item_id: id });
      receive({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: id,
        transcript: "What does the page say?",
      });
      receive({ type: "response.created", response: { id } });
      receive({
        type: "response.function_call_arguments.done",
        name: "skydive_guide",
        response_id: id,
        call_id: id,
        arguments: JSON.stringify({ instruction }),
      });
      receive({ type: "response.done", response: { id, status: "completed" } });
    }
    try {
      await client.connect();
      ask("first");
      await vi.waitFor(() => expect(outputs).toHaveLength(1));
      expect(JSON.parse(outputs[0]!)).toMatchObject({
        ok: false,
        status: "failed",
      });
      expect(outputs[0]).not.toContain("internal_rpc_failed");
      expect(responses).toBe(0);
      ask("empty", "");
      await vi.waitFor(() => expect(outputs).toHaveLength(2));
      expect(responses).toBe(0);
      ask("second");
      await vi.waitFor(() => expect(responses).toBe(1));
      expect(outputs[2]).toContain("The page says Internal Server Error.");
    } finally {
      connect.mockRestore();
      await client.close();
    }
  },
);
