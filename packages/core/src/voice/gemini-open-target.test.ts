import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { GeminiLiveVoiceProvider } from "./gemini-live-provider.js";
import { createRealtimeVoiceProvider } from "./realtime-provider.js";
import { VoiceSessionController } from "./voice-session.js";

function mockConnection() {
  const socket = Object.assign(new EventEmitter(), {
    isOpen: true,
    sendText() {},
    async close() {},
    abort() {},
  });
  const turn = (request: string, response: string) => {
    socket.emit(
      "text",
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: request, finished: true },
          modelTurn: { parts: [{ text: response }] },
          turnComplete: true,
        },
      }),
    );
  };
  return {
    config: {
      provider: "gemini" as const,
      apiKey: "mock",
      socketFactory: async () => socket,
    },
    turn,
  };
}

async function connect(options: { delegated?: boolean } = {}) {
  const { config, turn } = mockConnection();
  const executed: string[] = [];
  const approved: string[] = [];
  const onExecuteTurn = vi.fn();
  const onError = vi.fn();
  const provider = createRealtimeVoiceProvider(config, {
    sessionId: "gemini-target",
    generation: 1,
    targetOs: "macos",
    getUserMode: () => "drive",
    onAudioDelta() {},
    onSpeechStarted() {},
    onTranscript() {},
    onAssistantText() {},
    onStopRequested() {},
    onError,
    onExecuteTurn,
    onExecuteDirectActionLine: options.delegated
      ? undefined
      : async ({ rawLine }) => {
          executed.push(rawLine);
          return { ok: true, isOpenCurrent: () => true };
        },
    onApprovedActionLine: (command) => {
      approved.push(command.line);
    },
  });
  if (!(provider instanceof GeminiLiveVoiceProvider))
    throw new Error("Expected Gemini");
  await provider.connect();
  const finish = async () => {
    await provider.waitForActionQueue();
    await provider.close();
    expect(onError).not.toHaveBeenCalled();
  };
  const drain = () => provider.waitForActionQueue();
  return { turn, drain, finish, executed, approved, onExecuteTurn };
}

describe("Gemini Live requested open targets", () => {
  it.each([
    ["打开计算器", 'open_app "Notes"'],
    ["打开计算器", 'open_url "https://example.com"'],
    ["打开计算器，然后输入 123", 'type "123"'],
    ["打开计算器，然后输入 123", 'open_app "Notes"\ntype "123"'],
    ["打开计算器或备忘录", 'open_app "Calculator"'],
    ["Open the details panel", 'open_app "Calculator"'],
    ["Open the Settings tab, turn on Auto-Sync", 'open_app "Calculator"'],
    ["打开 https://example.com/A?q=X", 'open_url "https://example.com/A?q=x"'],
  ])("blocks commands outside %s (%s)", async (request, response) => {
    const client = await connect();
    client.turn(request, response);
    await client.finish();
    expect(client.executed).toEqual([]);
    expect(client.approved).toEqual([]);
    expect(client.onExecuteTurn).not.toHaveBeenCalled();
  });

  it("captures the request before the next transcript can replace it", async () => {
    const client = await connect();
    client.turn("打开计算器", 'open_app "Notes"\n');
    client.turn("打开备忘录", 'open_app "Notes"');
    await client.finish();
    expect(client.executed).toEqual(['open_app "Notes"']);
  });

  it.each([true, false, undefined])(
    "checks the Windows alias and launch result (%s) through the voice session",
    async (ok) => {
      const { config, turn } = mockConnection();
      const executed: string[] = [];
      const session = new VoiceSessionController({
        voiceMode: "xai-live",
        realtimeConfig: config,
        targetOs: "windows",
        getUserMode: () => "drive",
        isAgentBusy: () => false,
        onSendAudioClear() {},
        onTranscript() {},
        onStopRequested() {},
        onExecuteDirectActionLine: async (rawLine) => {
          executed.push(rawLine);
          if (ok !== undefined) return { ok, isOpenCurrent: () => true };
        },
      });
      try {
        session.handleAudioStart(24_000);
        const provider = session.realtimeProvider;
        if (!(provider instanceof GeminiLiveVoiceProvider))
          throw new Error("Expected Gemini");
        await provider.connect();
        turn("打开计算器，然后输入 123", 'open_app "calc.exe"\ntype "123"');
        await provider.waitForActionQueue();
        expect(executed).toEqual(
          ok ? ['open_app "calc.exe"', 'type "123"'] : ['open_app "calc.exe"'],
        );
      } finally {
        session.dispose();
      }
    },
  );

  it("blocks an extra write after the last of multiple open-only destinations", async () => {
    const client = await connect();
    client.turn(
      "打开计算器和备忘录",
      'open_app "Calculator"\nopen_app "Notes"\ntype "unexpected"',
    );
    await client.finish();
    expect(client.executed).toEqual([
      'open_app "Calculator"',
      'open_app "Notes"',
    ]);
  });

  it.each(["missing", "switched", "at barrier", "stable"] as const)(
    "does not export a receipt across Gemini windows (%s)",
    async (state) => {
      const { config, turn } = mockConnection();
      const executed: string[] = [];
      let windowId = 456;
      const session = new VoiceSessionController({
        voiceMode: "xai-live",
        realtimeConfig: config,
        targetOs: "windows",
        getUserMode: () => "drive",
        isAgentBusy: () => false,
        onSendAudioClear() {},
        onTranscript() {},
        onStopRequested() {},
        onExecuteDirectActionLine: async (raw, _mode, current) => {
          if (raw.startsWith("open_app")) {
            executed.push(raw);
            if (state === "missing") return { ok: true };
            if (state === "switched") windowId = 457;
            return { ok: true, isOpenCurrent: () => windowId === 456 };
          }
          if (state === "at barrier") {
            await Promise.resolve();
            windowId = 457;
          }
          if (current?.() === false) return { ok: false };
          executed.push(raw);
          return { ok: true };
        },
      });
      try {
        session.handleAudioStart(24_000);
        const provider = session.realtimeProvider;
        if (!(provider instanceof GeminiLiveVoiceProvider))
          throw new Error("Expected Gemini");
        await provider.connect();
        turn("打开计算器，然后输入 123", 'open_app "calc.exe"\ntype "123"');
        await provider.waitForActionQueue();
        expect(executed).toEqual(
          state === "stable"
            ? ['open_app "calc.exe"', 'type "123"']
            : ['open_app "calc.exe"'],
        );
      } finally {
        session.dispose();
      }
    },
  );

  it("cancels a valid but queued launch after a new user request", async () => {
    const client = await connect();
    client.turn(
      "打开计算器，然后输入 123",
      'open_app "Calculator"\ntype "123"',
    );
    client.turn("打开备忘录", 'open_app "Notes"');
    await client.finish();
    expect(client.executed).toEqual(['open_app "Notes"']);
    expect(client.approved).toEqual(['open_app "Notes"']);
  });

  it("requires every leading open in order before dependent input", async () => {
    const client = await connect();
    client.turn(
      "打开计算器，然后打开备忘录，然后输入 123",
      'open_app "Calculator"\ntype "123"',
    );
    await client.drain();
    expect(client.executed).toEqual(['open_app "Calculator"']);
    client.turn(
      "打开计算器，然后打开备忘录，然后输入 123",
      'open_app "Calculator"\nopen_app "Notes"\ntype "123"',
    );
    await client.finish();
    expect(client.executed).toEqual([
      'open_app "Calculator"',
      'open_app "Calculator"',
      'open_app "Notes"',
      'type "123"',
    ]);
  });

  it("accepts the requested site but no extra action on a standalone request", async () => {
    const client = await connect();
    client.turn("打开 GitHub", 'open_url "https://GITHUB.com/"\ntype "123"');
    await client.finish();
    expect(client.executed).toEqual(['open_url "https://GITHUB.com/"']);
  });

  it("blocks a substituted destination before fallback delegation", async () => {
    const client = await connect({ delegated: true });
    client.turn("打开计算器", 'open_app "Notes"');
    await client.finish();
    expect(client.onExecuteTurn).not.toHaveBeenCalled();
  });
});
