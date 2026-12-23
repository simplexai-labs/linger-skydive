import { createHash } from "node:crypto";
import net from "node:net";
import { describe, expect, it } from "vitest";

import {
  SKYFALL_DEFAULT_OPTIMIZATION_FLAGS,
  SkydiveEngine,
} from "../engine/skydive-engine.js";
import { encodeWebSocketFrame, OPCODE_TEXT } from "../transport/rfc6455.js";
import { SonioxRealtimeSttAdapter } from "./soniox-stt-adapter.js";
import { encodePcm16ToWav } from "./stt-adapter.js";
import { isAmbientBackchannelOrNonCommand } from "./voice-intent-router.js";
import { VoiceSessionController } from "./voice-session.js";

function computeAccept(key: string): string {
  return createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
}

describe("Skyfall default-on optimizations & one-click rollback", () => {
  it("enables 01A, 08A, 03, 09, 04, 05 by default on real providers and supports one-click rollback", () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "codex-cli" },
    });
    expect(engine.planner.axCandidateSelectorMode).toBe(
      SKYFALL_DEFAULT_OPTIMIZATION_FLAGS.axCandidateSelectorMode,
    );
    expect(engine.speculativeControlPreselectMode).toBe(
      SKYFALL_DEFAULT_OPTIMIZATION_FLAGS.speculativeControlPreselectMode,
    );
    expect(engine.enableIdlePersistentMotionFilter).toBe(true);
    expect(engine.enable80msSettlerQuietWindow).toBe(true);
    expect(engine.roiGroundingCacheMode).toBe("active");

    engine.setDefaultOptimizationsEnabled(false);
    expect(engine.planner.axCandidateSelectorMode).toBe("off");
    expect(engine.speculativeControlPreselectMode).toBe("off");
    expect(engine.enableIdlePersistentMotionFilter).toBe(false);
    expect(engine.enable80msSettlerQuietWindow).toBe(false);
    expect(engine.roiGroundingCacheMode).toBe("off");

    const rolledBack = new SkydiveEngine({
      settings: { mode: "drive", provider: "codex-cli" },
      disableDefaultOptimizations: true,
    });
    expect(rolledBack.planner.axCandidateSelectorMode).toBe("off");
    expect(rolledBack.speculativeControlPreselectMode).toBe("off");
    expect(rolledBack.enableIdlePersistentMotionFilter).toBe(false);
    expect(rolledBack.enable80msSettlerQuietWindow).toBe(false);
    expect(rolledBack.roiGroundingCacheMode).toBe("off");
  });
});

describe("Ambient backchannel & off-mic chatter filter", () => {
  it.each([
    ["\u55ef", true],
    ["\u55ef\u55ef", true],
    ["\u54e6", true],
    ["\u54c8\u54c8\u54c8", true],
    ["\u597d\u7684\u3002", true],
    ["\u8c22\u8c22", true],
    ["\u6ca1\u4e8b", true],
    ["uh", true],
    ["hmm...", true],
    ["yeah okay", true],
    ["thanks!", true],
    ["...", true],
  ])("ignores ambient/backchannel utterance: %s", (text, active) => {
    expect(isAmbientBackchannelOrNonCommand(text, active)).toBe(true);
  });

  it.each([
    "\u6253\u5f00\u8ba1\u7b97\u5668",
    "\u505c\u6b62",
    "\u5f80\u4e0b\u6ed1",
    "\u628a\u65e5\u5386\u62d6\u5230\u53f3\u8fb9",
    "open Calculator",
    "click Save",
    "stop",
    "scroll down",
  ])("preserves real user command: %s", (text) => {
    expect(isAmbientBackchannelOrNonCommand(text, true)).toBe(false);
    expect(isAmbientBackchannelOrNonCommand(text, false)).toBe(false);
  });
});

describe("SonioxRealtimeSttAdapter", () => {
  it("streams PCM16 over WebSocket and returns finalized tokens", async () => {
    let seenAuth = "";
    const server = net.createServer((socket) => {
      let upgraded = false;
      let buf: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const headerEnd = buf.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const headers = buf.subarray(0, headerEnd).toString("utf8");
          const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(headers);
          const authMatch = /authorization:\s*([^\r\n]+)/i.exec(headers);
          seenAuth = authMatch?.[1]?.trim() ?? "";
          upgraded = true;
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\n" +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              `Sec-WebSocket-Accept: ${computeAccept(keyMatch![1]!.trim())}\r\n\r\n`,
          );
          setTimeout(() => {
            const payload = JSON.stringify({
              tokens: [
                { text: "\u6253\u5f00", is_final: true },
                { text: "\u8ba1\u7b97\u5668", is_final: true },
              ],
              finished: true,
            });
            socket.write(
              encodeWebSocketFrame(
                OPCODE_TEXT,
                Buffer.from(payload, "utf8"),
                false,
              ),
            );
          }, 15);
        }
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const adapter = new SonioxRealtimeSttAdapter({
        apiKey: "test-soniox-key",
        webSocketUrl: `ws://127.0.0.1:${port}/transcribe-websocket`,
        allowInsecureLoopbackWsForTesting: true,
      });
      const wav = encodePcm16ToWav(new Uint8Array(640), 16_000, 1);
      const res = await adapter.transcribe(wav);
      expect(seenAuth).toBe("Bearer test-soniox-key");
      expect(res.text).toBe("\u6253\u5f00\u8ba1\u7b97\u5668");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("VoiceSessionController onNoSpeech release guard", () => {
  const makeToneChunk = (amplitude: number, ms = 40, sampleRate = 24_000) => {
    const samples = Math.floor((sampleRate * ms) / 1000);
    const out = new Uint8Array(samples * 2);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < samples; i += 1) {
      dv.setInt16(i * 2, Math.round(amplitude * Math.sin(i * 0.2)), true);
    }
    return out;
  };

  it("fires onNoSpeech('too_short') when a brief noise burst triggers VAD start then ends below minVoicedMs", () => {
    const onsets: number[] = [];
    const noSpeech: string[] = [];
    const transcripts: string[] = [];
    const ctrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      minVoicedMs: 300,
      sttAdapter: {
        id: "test",
        transcribe: async () => ({ text: "should not run", durationMs: 100 }),
      },
      vadOptions: { startMs: 80, hangoverMs: 120, speculativePauseMs: 0 },
      getUserMode: () => "drive",
      isMicSuppressed: () => false,
      isAgentBusy: () => true,
      onSendAudioClear: () => {},
      onTranscript: (t) => transcripts.push(t),
      onSpeechOnset: (seq) => onsets.push(seq),
      onNoSpeech: (reason) => noSpeech.push(reason),
      onStopRequested: () => {},
    });
    ctrl.handleAudioStart(24_000, false);
    let seq = 1;
    // 120ms loud burst (>= 80ms startMs, < 300ms minVoicedMs)
    for (let i = 0; i < 3; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    // 200ms silence (>= 120ms hangoverMs)
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    expect(onsets.length).toBeGreaterThan(0);
    expect(transcripts).toEqual([]);
    expect(noSpeech).toEqual(["too_short"]);
    ctrl.dispose();
  });

  it("fires onNoSpeech('empty_transcript') when STT returns empty or punctuation-only text", async () => {
    const noSpeech: string[] = [];
    const transcripts: string[] = [];
    const ctrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      minVoicedMs: 120,
      sttAdapter: {
        id: "test",
        transcribe: async () => ({ text: "\u3002", durationMs: 100 }),
      },
      vadOptions: { startMs: 80, hangoverMs: 120, speculativePauseMs: 0 },
      getUserMode: () => "drive",
      isMicSuppressed: () => false,
      isAgentBusy: () => true,
      onSendAudioClear: () => {},
      onTranscript: (t) => transcripts.push(t),
      onNoSpeech: (reason) => noSpeech.push(reason),
      onStopRequested: () => {},
    });
    ctrl.handleAudioStart(24_000, false);
    let seq = 1;
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(8000, 40), seq++);
    }
    for (let i = 0; i < 5; i += 1) {
      ctrl.handleMicPcm16(makeToneChunk(0, 40), seq++);
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(transcripts).toEqual([]);
    expect(noSpeech).toEqual(["empty_transcript"]);
    ctrl.dispose();
  });
});
