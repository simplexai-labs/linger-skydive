import { once } from "node:events";
import { describe, expect, it } from "vitest";

import {
  BINARY_KIND_MIC_PCM16,
  EnergyVAD,
  FakeModelAdapter,
  LineParser,
  SafetyGate,
  SkydiveControlClient,
  SkydiveEngine,
  TurnExecutionQueue,
  VoiceIntentRouter,
  VoiceSessionController,
  parseVoiceRouteResponse,
  isSpokenContinue,
  isSpokenStop,
  type HostToCompanionMessage,
  type SttAdapter,
  type VoiceRouterModel,
} from "../packages/core/src/index.js";

function makePcm16Tone(
  durationMs: number,
  amplitude = 20_000,
  rate = 24_000,
): Uint8Array {
  const samples = Math.floor((rate * durationMs) / 1000);
  const buf = new Uint8Array(samples * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / rate) * amplitude,
    );
    view.setInt16(i * 2, val, true);
  }
  return buf;
}

function makePcm16Silence(durationMs: number, rate = 24_000): Uint8Array {
  const samples = Math.floor((rate * durationMs) / 1000);
  return new Uint8Array(samples * 2);
}

function slice40ms(pcm: Uint8Array, rate = 24_000): Uint8Array[] {
  const chunkBytes = Math.floor((rate * 40) / 1000) * 2;
  const out: Uint8Array[] = [];
  for (let i = 0; i < pcm.byteLength; i += chunkBytes) {
    const slice = pcm.subarray(i, Math.min(i + chunkBytes, pcm.byteLength));
    if (slice.byteLength >= 2) out.push(slice);
  }
  return out;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Pillar 1: Language-Agnostic Text-Only VoiceIntentRouter", () => {
  it("uses only complete, standalone commands to resume a paused turn", () => {
    for (const phrase of [
      "don't stop",
      "Don't stop, keep going!",
      "Continue.",
      "Resume",
      "\u4e0d\u8981\u505c\uff0c\u7ee7\u7eed",
      "\u522b\u505c",
      "\u7ee7\u7eed\u6267\u884c",
    ])
      expect(isSpokenContinue(phrase)).toBe(true);
    for (const phrase of [
      "stop",
      "please resume?",
      "don't continue",
      "resume payment",
      "\u4e0d\u8981\u7ee7\u7eed",
      "\u7ee7\u7eed\u4ed8\u6b3e",
      "continue, stop",
      "continue typing",
    ])
      expect(isSpokenContinue(phrase)).toBe(false);
  });

  it("accepts repeated stops but never matches quoted, negated or compound requests", () => {
    expect(isSpokenStop("请停止当前任务。请停止当前任务。", true)).toBe(true);
    expect(isSpokenStop("请停止当前任幕。", true)).toBe(true);
    expect(isSpokenStop("请停止当前任幕。", false)).toBe(false);
    for (const text of [
      "请不要停止当前任务。",
      "请停止当前任意的进程",
      "请停止，然后点确定",
      "type stop",
      "Don't stop",
      "Stop. Delete it.",
    ]) {
      expect(isSpokenStop(text, true)).toBe(false);
    }
  });

  it.each([
    "stop",
    "cancel",
    "\u505c",
    "\u505c\u6b62",
    "\u505c\u4e0b",
    "\u53d6\u6d88",
    "effect_unknown",
    "release_failed",
  ])(
    "stops on a live partial or uncertain release before endpointing: %s",
    async (text) => {
      const engine = new SkydiveEngine({
        settings: {
          mode: "drive",
          provider: "fake",
          speculativeVoicePrefetch: false,
        },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: ["move 15 12", "move 22 38", "done"],
        }),
        awaitCommandResults: true,
      });
      const client = new SkydiveControlClient({
        authToken: engine.authToken,
        socketPath: await engine.start(),
        capabilities: [
          "speech_hold_v2",
          "hold_epoch",
          "turn_cancel",
          "voice.partial_stop_v1",
        ],
      });
      const messages: HostToCompanionMessage[] = [];
      client.on("message", (msg: HostToCompanionMessage) => {
        messages.push(msg);
        if (
          msg.type === "computer.commands" &&
          msg.data.cmds[0]?.verb === "release"
        )
          client.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
          });
      });
      try {
        const ready = once(engine, "companionAuthenticated");
        await client.connect(true);
        await ready;
        const turn = engine.runTurn("move twice", {
          requiresVision: false,
          maxTurns: 1,
        });
        await waitFor(() =>
          messages.some((m) => m.type === "computer.commands"),
        );
        if (text === "effect_unknown" || text === "release_failed") {
          client.sendJson("voice.speech_onset", {
            seq: 5,
            release_status: text,
          });
          expect((await turn).cancelledReason).toBe(text);
          await waitFor(() => messages.some((m) => m.type === "turn.cancel"));
          expect(engine.planner.isHeld).toBe(false);
          expect(
            messages
              .filter((m) => m.type === "computer.commands")
              .flatMap((m) => m.data.cmds)
              .filter((c) => c.verb !== "release"),
          ).toHaveLength(1);
          return;
        }
        client.sendJson("voice.speech_onset", { seq: 5 });
        await waitFor(() => engine.planner.isHeld);
        client.sendJson("voice.partial_transcript", {
          seq: 4,
          partial_text: "stop",
        });
        client.sendJson("voice.partial_transcript", {
          seq: 5,
          partial_text: "don't stop",
        });
        client.sendJson("voice.partial_transcript", {
          seq: 5,
          partial_text: "\u4e0d\u8981\u505c",
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(engine.planner.isHeld).toBe(true);
        const before = performance.now();
        client.sendJson("voice.partial_transcript", {
          seq: 5,
          partial_text: text,
        });
        await waitFor(
          () => messages.some((m) => m.type === "turn.cancel"),
          320,
        );
        expect(performance.now() - before).toBeLessThan(350);
        expect((await turn).ok).toBe(false);
        expect(engine.planner.isHeld).toBe(false);
        expect(
          messages
            .filter((m) => m.type === "computer.commands")
            .flatMap((m) => m.data.cmds)
            .filter((c) => c.verb !== "release"),
        ).toHaveLength(1);
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it.each(["stop", "resume", "stalled"])(
    "keeps an interrupted timed key attached to the speech decision: %s",
    async (decision) => {
      const engine = new SkydiveEngine({
        settings: {
          mode: "drive",
          provider: "fake",
          speculativeVoicePrefetch: false,
        },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: ["hold space", "done"],
        }),
        ...(decision === "stalled"
          ? {
              speechHoldTimeoutMs: 1000,
              voiceRouterTimeoutMs: 5000,
              voiceRouterModel: {
                classify: () => new Promise<string>(() => {}),
              },
            }
          : {}),
        awaitCommandResults: true,
      });
      const client = new SkydiveControlClient({
        authToken: engine.authToken,
        socketPath: await engine.start(),
        capabilities: [
          "timed_key_hold",
          "speech_hold_v2",
          "hold_epoch",
          "turn_cancel",
          "voice.partial_stop_v1",
        ],
      });
      const messages: HostToCompanionMessage[] = [];
      client.on("message", (msg: HostToCompanionMessage) => {
        messages.push(msg);
        if (
          msg.type === "computer.commands" &&
          msg.data.cmds[0]?.verb === "release"
        )
          client.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
          });
      });
      try {
        const ready = once(engine, "companionAuthenticated");
        await client.connect(true);
        await ready;
        const turn = engine.runTurn("Hold space for 5 seconds", {
          requiresVision: false,
          maxTurns: 1,
          scriptedInstantLines: ["hold space"],
        });
        await waitFor(() =>
          messages.some((m) => m.type === "computer.commands"),
        );
        const press = messages.find((m) => m.type === "computer.commands");
        if (press?.type !== "computer.commands")
          throw new Error("missing hold");
        expect(press.data.cmds[0]?.args).toEqual(["space", 5000]);
        client.sendJson("voice.speech_onset", { seq: 8 });
        await waitFor(() => engine.planner.isHeld);
        client.sendJson("computer.command.results", {
          cmd_id: press.data.cmd_id,
          ok: false,
          code: "effect_unknown",
        });
        await new Promise((r) => setTimeout(r, 40));
        expect(engine.planner.isRunning).toBe(true);
        expect(engine.planner.isHeld).toBe(true);
        if (decision === "stop") {
          client.sendJson("voice.partial_transcript", {
            seq: 8,
            partial_text: "\u505c",
          });
        } else if (decision === "stalled") {
          client.sendJson("input.text", {
            text: "I was wondering",
            source: "voice",
          });
          await waitFor(() => !engine.planner.isHeld, 1800);
        } else engine.planner.releaseHold(true);
        const result = await turn;
        expect(result.ok).toBe(false);
        if (decision !== "resume")
          expect(result.cancelledReason).toBe("user_stop");
        else expect(result.error).toContain("effect_unknown");
        expect(engine.planner.isHeld).toBe(false);
        expect(
          messages.filter(
            (m) =>
              m.type === "computer.commands" &&
              m.data.cmds[0]?.verb !== "release",
          ),
        ).toHaveLength(1);
      } finally {
        engine.stopSession("user_stop");
        await client.close();
        await engine.stop();
      }
    },
  );

  it.each([10, 20, 40, 60])(
    "holds at 120 ms of sustained verified speech with %i ms packets",
    (ms) => {
      const onsets: number[] = [],
        clears: string[] = [];
      let gated = true;
      const voice = new VoiceSessionController({
        isAgentBusy: () => true,
        isAgentSpeaking: () => true,
        isSpeakerEchoGated: () => gated,
        onSendAudioClear: (reason) => clears.push(reason),
        onTranscript: () => {},
        onStopRequested: () => {
          throw new Error("not a stop");
        },
        onSpeechOnset: (seq) => onsets.push(seq),
        voiceMode: "local-live",
        sttAdapter: {
          id: "hold-only",
          async transcribe() {
            throw new Error("no transcript");
          },
        },
      });
      voice.handleAudioStart(24_000);
      const tone = makePcm16Tone(ms);
      for (let i = 0; i < 240 / ms; i++) voice.handleMicPcm16(tone, i);
      expect(onsets).toEqual([]);
      gated = false;
      for (let i = 1; i < 120 / ms; i++) voice.handleMicPcm16(tone, i);
      voice.handleMicPcm16(makePcm16Silence(ms), 0);
      for (let i = 1; i < 120 / ms; i++) voice.handleMicPcm16(tone, i);
      expect(clears).toEqual([]);
      voice.handleMicPcm16(tone, 99);
      voice.handleMicPcm16(tone, 100);
      expect(onsets).toEqual([99]);
      expect(clears).toEqual(["user_barge_in"]);
      voice.dispose();
    },
  );

  it("recognizes a speculative stop with prefetch disabled even while waiting for release", () => {
    let stops = 0;
    let suppressed = true;
    const session = new VoiceSessionController({
      isAgentBusy: () => true,
      isSpeakerEchoGated: () => suppressed,
      speculativePrefetchEnabled: false,
      onSendAudioClear: () => {},
      onTranscript: () => {},
      onStopRequested: () => {
        stops += 1;
      },
      voiceMode: "push-to-talk",
    });
    session.handleAudioStart(24000, true);
    session.handleSpeculativePause(1, 360, "cancel");
    suppressed = false;
    session.handleSpeculativePause(2, 360, "do not cancel");
    expect(stops).toBe(0);
    session.handleSpeculativePause(3, 360, "\u505c\u4e0b");
    expect(stops).toBe(1);
    session.dispose();
  });

  it("preserves the native utterance across PCM detection and long mid-phrase silence", async () => {
    const recordings: number[] = [];
    const engine = new SkydiveEngine({
      settings: {
        mode: "drive",
        provider: "fake",
        voiceMode: "local-live",
        instantCommandsEnabled: false,
      },
      sttAdapter: {
        id: "hold-test",
        async transcribe(wav) {
          await new Promise((r) => setTimeout(r, 280));
          recordings.push(wav.byteLength);
          return { text: "请停止当前任务。", durationMs: 1 };
        },
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["move 20 20", "move 30 30", "done"],
      }),
      awaitCommandResults: true,
      speechHoldTimeoutMs: 1000,
    });
    const client = new SkydiveControlClient({
      authToken: engine.authToken,
      socketPath: await engine.start(),
      capabilities: ["speech_hold_v2", "hold_epoch", "turn_cancel"],
    });
    const holds: unknown[] = [],
      ids: string[] = [];
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.hold") holds.push(msg.data);
      if (msg.type === "computer.commands") ids.push(msg.data.cmd_id);
    });
    try {
      const active = once(engine, "companionAuthenticated");
      await client.connect(true);
      await active;
      const pending = engine.runTurn("Move twice", {
        requiresVision: false,
        maxTurns: 1,
      });
      await waitFor(() => ids.length === 1);
      const opts = { sample_rate: 24000, commit: true };
      client.sendJson("input.audio.start", { ...opts, until_release: true });
      client.sendJson("voice.speech_onset", { seq: 7 });
      await waitFor(() => holds.length === 1);
      client.sendJson("computer.command.results", {
        cmd_id: ids[0]!,
        ok: true,
      });
      let seq = 350;
      const feed = (pcm: Uint8Array) => {
        for (const chunk of slice40ms(pcm))
          client.sendBinary(
            BINARY_KIND_MIC_PCM16,
            Date.now() / 1000,
            seq++,
            chunk,
          );
      };
      feed(makePcm16Tone(320));
      feed(makePcm16Silence(1040));
      // The release-to-result interval crosses the old onset deadline.
      await new Promise((r) => setTimeout(r, 850));
      expect(recordings).toEqual([]);
      expect(engine.voice.waitsForRelease).toBe(true);
      feed(makePcm16Tone(320));
      client.sendJson("input.audio.end", opts);
      expect((await pending).ok).toBe(false);
      await waitFor(() => holds.length === 2);
      expect(holds).toEqual([
        { held: true, hold_epoch: 1, speech_seq: 7 },
        { held: false, hold_epoch: 1, speech_seq: 7 },
      ]);
      expect(recordings).toEqual([44 + 1680 * 48]);
      expect(ids).toHaveLength(1);
      expect(engine.voice.waitsForRelease).toBe(false);
      expect(engine.voice.isHandsFree).toBe(true);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("cancels overlong held audio without running a truncated transcript", async () => {
    let calls = 0;
    const engine = new SkydiveEngine({
      settings: { voiceMode: "local-live", provider: "fake" },
      sttAdapter: {
        id: "hold-limit",
        async transcribe() {
          calls++;
          return { text: "press enter", durationMs: 1 };
        },
      },
    });
    try {
      engine.voice.handleAudioStart(24000, true);
      engine.voice.handleMicPcm16(new Uint8Array(24000 * 120 * 2 + 2), 45);
      await engine.voice.handleAudioEnd(true);
      expect(engine.voice.bufferedBytes).toBe(0);
      expect(calls).toBe(0);
      expect(engine.voice.isRecording).toBe(false);
    } finally {
      await engine.stop();
    }
  });

  it("never restarts a released microphone during a voice provider switch", async () => {
    let transcriptions = 0;
    const engine = new SkydiveEngine({
      settings: { provider: "fake", voiceMode: "local-live" },
      sttAdapter: {
        id: "local-before-switch",
        isLocalOnly: true,
        async transcribe() {
          transcriptions++;
          return { text: "", durationMs: 0 };
        },
      },
    });
    const client = new SkydiveControlClient({
      authToken: engine.authToken,
      socketPath: await engine.start(),
      capabilities: ["mic_control"],
    });
    const actions: string[] = [];
    client.on("message", (m: HostToCompanionMessage) => {
      if (m.type === "mic.control") actions.push(m.data.action);
    });
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      client.sendJson("input.audio.start", {
        sample_rate: 24000,
        commit: true,
        until_release: true,
      });
      await waitFor(() => engine.voice.waitsForRelease);
      await engine.reconfigureVoice({ voiceMode: "push-to-talk" });
      await waitFor(() => actions.includes("stop"));
      expect(actions).not.toContain("start");
      expect(transcriptions).toBe(0);
      expect(engine.voice.isRecording).toBe(false);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("parses all structured JSON intents, strips skip_prefix, tracks continuous dictation, and fails safe to look", async () => {
    expect(
      parseVoiceRouteResponse(
        '```json\n{"intent":"open_app","app":"Calculator"}\n```',
      ),
    ).toEqual({ intent: "open_app", app: "Calculator" });
    expect(
      parseVoiceRouteResponse(
        JSON.stringify({
          intent: "dictate",
          text: "dictate: \u4f60\u597d\u4e16\u754c",
          skip_prefix: "dictate",
        }),
      ),
    ).toEqual({ intent: "dictate", text: "\u4f60\u597d\u4e16\u754c" });
    expect(
      parseVoiceRouteResponse(
        '{"intent":"press_key","key":"Command + Shift + P"}',
      ),
    ).toEqual({ intent: "press_key", key: "cmd+shift+p" });
    expect(
      parseVoiceRouteResponse('{"intent":"press_key","key":"bad++key"}'),
    ).toEqual({
      intent: "look",
    });
    expect(parseVoiceRouteResponse("not json at all")).toEqual({
      intent: "look",
    });

    const seenContexts: Array<{
      dictation_active?: boolean;
      transcript?: string;
    }> = [];
    const responses = [
      '{"intent":"dictate","text":"\u7b2c\u4e00\u53e5"}',
      '{"intent":"ignore"}',
      '{"intent":"dictate","text":"\u7b2c\u4e8c\u53e5"}',
      '{"intent":"open_app","app":"Notes"}',
    ];
    let idx = 0;
    const router = new VoiceIntentRouter({
      model: {
        async classify(userPrompt) {
          seenContexts.push(
            JSON.parse(userPrompt) as {
              dictation_active?: boolean;
              transcript?: string;
            },
          );
          return responses[idx++] ?? '{"intent":"look"}';
        },
      },
    });

    expect(router.isDictationActive).toBe(false);
    const d1 = await router.routeAndCommit("\u7b2c\u4e00\u53e5");
    expect(d1).toEqual({ intent: "dictate", text: "\u7b2c\u4e00\u53e5" });
    expect(router.isDictationActive).toBe(true);

    // Backchannel ignore preserves dictation mode.
    const d2 = await router.routeAndCommit("uh huh");
    expect(d2).toEqual({ intent: "ignore" });
    expect(seenContexts[1]?.dictation_active).toBe(true);
    expect(router.isDictationActive).toBe(true);

    // Consecutive dictation stays active.
    const d3 = await router.routeAndCommit("\u7b2c\u4e8c\u53e5");
    expect(d3).toEqual({ intent: "dictate", text: "\u7b2c\u4e8c\u53e5" });
    expect(seenContexts[2]?.dictation_active).toBe(true);
    expect(router.isDictationActive).toBe(true);

    // Non-dictate intent exits continuous dictation mode.
    const d4 = await router.routeAndCommit("\u6253\u5f00\u5907\u5fd8\u5f55");
    expect(d4).toEqual({ intent: "open_app", app: "Notes" });
    expect(router.isDictationActive).toBe(false);

    // Timeout / error falls back fail-safe to look.
    const slowRouter = new VoiceIntentRouter({
      timeoutMs: 150,
      model: {
        async classify(_u, _s, signal) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 1_000);
            signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            });
          });
          return '{"intent":"open_app","app":"Safari"}';
        },
      },
    });
    expect(await slowRouter.routeAndCommit("open something")).toEqual({
      intent: "look",
    });
  });

  it.each([true, false])(
    "locates a named field before dictating (prefetch=%s)",
    async (prefetch) => {
      const text = "Type abc into the search field";
      let calls = 0;
      const engine = new SkydiveEngine({
        settings: {
          mode: "drive",
          provider: "fake",
          speculativeVoicePrefetch: prefetch,
        },
        voiceRouterModel: {
          async classify() {
            calls++;
            return '{"intent":"dictate","text":"abc"}';
          },
        },
        modelAdapter: new FakeModelAdapter({ scriptedLines: ["done"] }),
      });
      const client = new SkydiveControlClient({
        socketPath: await engine.start(),
        authToken: engine.authToken,
      });
      try {
        const connected = once(engine, "companionAuthenticated");
        await client.connect(true);
        await connected;
        engine.voiceRouter.setDictationActive(true);
        if (prefetch) {
          client.sendJson("voice.speculative_pause", {
            seq: 1,
            pause_ms: 400,
            partial_text: text,
          });
          await waitFor(() => calls > 0);
        }
        const routed = once(engine, "voiceRouteDecision");
        client.sendJson("input.text", { text, source: "voice" });
        expect((await routed)[0]).toEqual({ intent: "look" });
        expect(engine.voiceRouter.isDictationActive).toBe(false);
        expect(calls).toBe(1);
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it("enforces SafetyGate on routed commands (blocks protected open_app targets)", async () => {
    const dispatched: HostToCompanionMessage[] = [];
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      voiceRouterModel: {
        async classify() {
          return '{"intent":"open_app","app":"System Settings"}';
        },
      },
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    client.on("message", (m) => dispatched.push(m));
    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));
      const donePromise = new Promise<void>((resolve) => {
        engine.once("turnCompleted", () => resolve());
      });
      client.sendJson("input.text", {
        text: "open system settings please",
        source: "voice",
      });
      await donePromise;

      // SafetyGate rule2_protected_app MUST block the routed `open "System Settings"`.
      const openCmds = dispatched.filter(
        (m) =>
          m.type === "computer.commands" &&
          m.data.cmds.some((c) => c.verb === "open"),
      );
      expect(openCmds).toHaveLength(0);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });
});

describe("Pillar 2: Speech Hold (TurnExecutionQueue Pause/Resume & Seamless Voice Control)", () => {
  it("holds queued commands on TurnExecutionQueue, resumes on releaseHold, and drops with zero dispatch on cancelAll", async () => {
    const queue = new TurnExecutionQueue();
    const gate = new SafetyGate();
    const parser = new LineParser();
    const executed: string[] = [];
    const cmd1 = parser.parseLine("move 100 100");
    const cmd2 = parser.parseLine("move 200 200");
    const cmd3 = parser.parseLine("move 300 300");
    if (!cmd1.ok || !cmd2.ok || !cmd3.ok) throw new Error("parse failed");

    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = queue.enqueue({
      cmdId: "c1",
      command: cmd1.command,
      assess: (sig) => gate.assess(cmd1.command, { mode: "drive" }, sig),
      requestConfirm: async () => ({ approved: true }),
      execute: async () => {
        executed.push("c1");
        queue.hold();
        await firstDone;
      },
    });
    const p2 = queue.enqueue({
      cmdId: "c2",
      command: cmd2.command,
      assess: (sig) => gate.assess(cmd2.command, { mode: "drive" }, sig),
      requestConfirm: async () => ({ approved: true }),
      execute: async () => {
        executed.push("c2");
      },
    });

    await waitFor(() => executed.includes("c1"));
    releaseFirst();
    expect(await p1).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    // While held, c2 MUST NOT execute.
    expect(executed).toEqual(["c1"]);
    expect(queue.isHeld).toBe(true);

    // Releasing hold resumes c2 cleanly.
    queue.releaseHold();
    expect(await p2).toBe(true);
    expect(executed).toEqual(["c1", "c2"]);

    // Hold followed by cancelAll drops c3 with zero dispatch.
    queue.hold();
    const p3 = queue.enqueue({
      cmdId: "c3",
      command: cmd3.command,
      assess: (sig) => gate.assess(cmd3.command, { mode: "drive" }, sig),
      requestConfirm: async () => ({ approved: true }),
      execute: async () => {
        executed.push("c3");
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(executed).toEqual(["c1", "c2"]);
    queue.cancelAll("user_stop");
    expect(await p3).toBe(false);
    expect(executed).toEqual(["c1", "c2"]);
  });

  it("holds active turn on voice.speech_onset, resumes seamlessly on ignore, and hard-stops on stop intent", async () => {
    let modelCalls = 0;
    let routeReply = '{"intent":"ignore"}';
    const routerModel: VoiceRouterModel = {
      async classify() {
        return routeReply;
      },
    };
    const engine = new SkydiveEngine({
      awaitCommandResults: true,
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      voiceRouterModel: routerModel,
      modelAdapter: new FakeModelAdapter({
        scriptedLines: () => {
          modelCalls += 1;
          return ["move 100 100", "move 200 200", 'done "Completed task"'];
        },
      }),
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["turn_cancel"],
    });
    const dispatchedCmds: Array<{ cmdId: string; verb: string }> = [];
    const hostMsgs: HostToCompanionMessage[] = [];
    let holdFirstReceipt: (() => void) | undefined;
    const releaseFirstReceipt = () => {
      if (!holdFirstReceipt) throw new Error("Expected a held first receipt");
      holdFirstReceipt();
      holdFirstReceipt = undefined;
    };

    client.on("message", (msg) => {
      hostMsgs.push(msg);
      if (msg.type === "computer.commands") {
        const verb = msg.data.cmds[0]?.verb ?? "unknown";
        dispatchedCmds.push({ cmdId: msg.data.cmd_id, verb });
        const reply = () =>
          client.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
          });
        if (dispatchedCmds.length === 1) {
          holdFirstReceipt = reply;
        } else if (verb === "release") {
          reply();
        } else {
          setTimeout(reply, 5);
        }
      }
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));

      // 1. Start active turn -> cmd 1 dispatches -> speech_onset engages Speech Hold.
      const turn1 = engine.runTurn("Move twice", {
        requiresVision: false,
        maxTurns: 1,
      });
      await waitFor(() => dispatchedCmds.length === 1);

      client.sendJson("voice.speech_onset", { seq: 1, monotonic_ms: 100 });
      await waitFor(() => engine.planner.isHeld);
      expect(engine.planner.isTurnTimeoutPaused).toBe(true);

      // Finish cmd 1 while Speech Hold is active -> cmd 2 MUST stay held.
      releaseFirstReceipt();
      await new Promise((r) => setTimeout(r, 50));
      expect(dispatchedCmds).toHaveLength(1);

      // Backchannel "ignore" releases Speech Hold -> cmd 2 resumes and completes with 0 extra VLM calls!
      routeReply = '{"intent":"ignore"}';
      client.sendJson("input.text", { text: "mmhmm", source: "voice" });
      const res1 = await turn1;
      expect(res1.ok).toBe(true);
      expect(dispatchedCmds).toHaveLength(2);
      expect(modelCalls).toBe(1);

      // 2. Stop while the first receipt is pending. Only release-all cleanup
      // may follow that move so the actuator can drain before handoff.
      dispatchedCmds.length = 0;
      const turn2 = engine.runTurn("Move twice again", {
        requiresVision: false,
        maxTurns: 1,
      });
      await waitFor(() => dispatchedCmds.length === 1);
      client.sendJson("voice.speech_onset", { seq: 2, monotonic_ms: 200 });
      await waitFor(() => engine.planner.isHeld);

      routeReply = '{"intent":"ignore"}';
      client.sendJson("input.text", {
        text: "请停止当前任务。",
        source: "voice",
      });
      releaseFirstReceipt();
      const res2 = await turn2;
      expect(res2.ok).toBe(false);
      await waitFor(() => hostMsgs.some((m) => m.type === "turn.cancel"));
      expect(dispatchedCmds.map((cmd) => cmd.verb)).toEqual([
        "move",
        "release",
      ]);
      const cleanup = hostMsgs
        .filter((msg) => msg.type === "computer.commands")
        .at(-1);
      expect(cleanup?.data.cmds).toEqual([
        { verb: "release", line: "release all", args: ["all"] },
      ]);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });
});

describe("Local recognition lifecycle", () => {
  it.each([true, false])(
    "counts speech per utterance and rejects a truncated spoken instruction (prefetch=%s)",
    async (prefetch) => {
      const transcripts: string[] = [];
      const errors: string[] = [];
      const calls: number[] = [];
      const voice = new VoiceSessionController({
        voiceMode: "local-live",
        speculativePrefetchEnabled: prefetch,
        sttAdapter: {
          id: "vad-boundaries",
          async transcribe(wav) {
            calls.push(wav.byteLength);
            return { text: "test", durationMs: 1 };
          },
        },
        isAgentBusy: () => false,
        onSendAudioClear: () => undefined,
        onTranscript: (text) => transcripts.push(text),
        onStopRequested: () => undefined,
        onVoiceError: (code) => errors.push(code),
      });
      let seq = 0;
      const feed = (pcm: Uint8Array) => {
        for (const chunk of slice40ms(pcm)) voice.handleMicPcm16(chunk, ++seq);
      };
      const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
      try {
        voice.handleAudioStart(24_000, true);
        feed(makePcm16Silence(560));
        await voice.handleAudioEnd(true);
        expect(calls).toEqual([]);
        voice.handleAudioStart(24_000);
        feed(makePcm16Tone(120));
        feed(makePcm16Silence(1200));
        await flush();
        expect(calls).toEqual([]);
        feed(makePcm16Tone(21_200));
        await flush();
        expect(calls).toEqual([]);
        feed(makePcm16Silence(1_200));
        await flush();
        expect(transcripts).toEqual(["test"]);
        feed(makePcm16Tone(120));
        feed(makePcm16Silence(440));
        await voice.handleAudioEnd(true);
        expect(calls).toHaveLength(1);
        voice.handleAudioStart(24_000);
        feed(makePcm16Tone(26_000));
        feed(makePcm16Silence(1_200));
        await voice.handleAudioEnd(true);
        expect(calls).toHaveLength(1);
        expect(errors).toEqual(["voice_request_too_long"]);
        expect(voice.isRecording).toBe(false);
        voice.handleAudioStart(24_000);
        feed(makePcm16Tone(320));
        await voice.handleAudioEnd(true);
        expect(transcripts).toEqual(["test", "test"]);
      } finally {
        voice.dispose();
      }
    },
  );

  it("does not submit text or audio to the old provider during a cold start", async () => {
    const planned: string[] = [];
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          planned.push(input.userText);
          return ["done"];
        },
      }),
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    let audio = 0;
    engine.on("micAudio", () => audio++);
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      await expect(
        engine.withBackendChange(async () => {
          await expect(
            engine.withBackendChange(async () => {}),
          ).rejects.toThrow("backend_busy");
          const rejected = once(engine, "turnCompleted");
          client.sendJson("input.audio.start", { sample_rate: 24000 });
          client.sendBinary(
            BINARY_KIND_MIC_PCM16,
            Date.now() / 1000,
            1,
            makePcm16Tone(40),
          );
          client.sendJson("input.text", {
            mode: "drive",
            text: "private draft",
          });
          expect((await rejected)[0]).toMatchObject({
            ok: false,
            error: "backend_busy",
          });
          expect(await engine.runTurn("also private")).toMatchObject({
            ok: false,
            error: "backend_busy",
          });
          throw Error("service unavailable");
        }),
      ).rejects.toThrow("service unavailable");
      expect(audio).toBe(0);
      expect(planned).toEqual([]);
      expect(engine.getStatus().enabled).toBe(true);
      const done = once(engine, "turnCompleted");
      client.sendJson("input.text", { mode: "drive", text: "a new request" });
      expect((await done)[0]).toMatchObject({ ok: true });
      expect(planned).toEqual(["a new request"]);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it.each([false, true])(
    "keeps a spoken qualifier across a mid-sentence pause (prefetch=%s)",
    async (prefetch) => {
      const transcripts: string[] = [];
      const lengths: number[] = [];
      const voice = new VoiceSessionController({
        voiceMode: "local-live",
        speculativePrefetchEnabled: prefetch,
        sttAdapter: {
          id: "two-clauses",
          async transcribe(wav) {
            lengths.push(wav.byteLength);
            return {
              text:
                wav.byteLength > 48_000 ? "read only, do not click" : "read",
              durationMs: 1,
            };
          },
        },
        isAgentBusy: () => false,
        onSendAudioClear: () => undefined,
        onTranscript: (text) => transcripts.push(text),
        onStopRequested: () => undefined,
      });
      let seq = 0;
      const feed = (pcm: Uint8Array) => {
        for (const chunk of slice40ms(pcm)) voice.handleMicPcm16(chunk, ++seq);
      };
      try {
        voice.handleAudioStart(24_000);
        feed(makePcm16Tone(320));
        feed(makePcm16Silence(760));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(transcripts).toEqual([]);
        feed(makePcm16Tone(320));
        feed(makePcm16Silence(1_160));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(transcripts).toEqual([]);
        feed(makePcm16Silence(40));
        await waitFor(() => transcripts.length > 0);
        await voice.handleAudioEnd(true);
        expect(transcripts).toEqual(["read only, do not click"]);
        expect(lengths).toHaveLength(prefetch ? 2 : 1);
      } finally {
        voice.dispose();
      }
    },
  );

  function delayedRecognition(prefetch: boolean) {
    const requests: { signal?: AbortSignal; finish(text: string): void }[] = [];
    const transcripts: string[] = [];
    const speculative: string[] = [];
    const stops: string[] = [];
    const voice = new VoiceSessionController({
      voiceMode: "local-live",
      speculativePrefetchEnabled: prefetch,
      vadOptions: { startMs: 80, speculativePauseMs: 200, hangoverMs: 480 },
      sttAdapter: {
        id: "delayed-local",
        transcribe(_wav, options) {
          // Return even after abort, as a recognizer already finishing a job can.
          return new Promise((resolve) => {
            requests.push({
              signal: options?.signal,
              finish: (text) => resolve({ text, durationMs: 320 }),
            });
          });
        },
      },
      isAgentBusy: () => false,
      onSendAudioClear: () => undefined,
      onTranscript: (text) => transcripts.push(text),
      onSpeculativeTranscript: (text) => speculative.push(text),
      onStopRequested: (reason) => stops.push(reason),
    });
    let seq = 0;
    const feed = (pcm: Uint8Array) => {
      for (const chunk of slice40ms(pcm)) voice.handleMicPcm16(chunk, ++seq);
    };
    const record = (held = false) => {
      voice.handleAudioStart(24_000, held);
      feed(makePcm16Tone(320));
    };
    const pause = (ms: number) => feed(makePcm16Silence(ms));
    return { voice, requests, transcripts, speculative, stops, record, pause };
  }

  it.each([
    { action: "cancel", prefetch: false },
    { action: "clear", prefetch: false },
    { action: "cancel", prefetch: true },
    { action: "clear", prefetch: true },
  ])(
    "discards late VAD results after $action with prefetch=$prefetch and accepts the next recording",
    async ({ action, prefetch }) => {
      const {
        voice,
        requests,
        record,
        pause,
        transcripts,
        speculative,
        stops,
      } = delayedRecognition(prefetch);
      try {
        record();
        pause(480); // VAD has dispatched a final request or is awaiting the prefetch.
        expect(requests).toHaveLength(1);
        if (action === "cancel") await voice.handleAudioEnd(false);
        else voice.handleAudioClear("voice_reconfigure");
        const aborted = requests[0]!.signal?.aborted;
        expect(voice.isRecording).toBe(false);
        record(true);
        requests[0]!.finish("stop");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(stops).toEqual([]);
        expect(speculative).toEqual([]);
        expect(transcripts).toEqual([]);
        expect(requests).toHaveLength(1); // A cancelled prefetch cannot retry its old PCM.
        expect(aborted).toBe(true);
        const next = voice.handleAudioEnd(true);
        expect(requests).toHaveLength(2);
        requests[1]!.finish("new recording");
        expect(await next).toBe("new recording");
        expect(transcripts).toEqual(["new recording"]);
      } finally {
        voice.dispose();
      }
    },
  );

  it.each(["resumed", "next recording"] as const)(
    "invalidates late non-prefetched recognition on %s without losing the next audio",
    async (event) => {
      const { voice, requests, record, transcripts, stops } =
        delayedRecognition(false);
      try {
        record();
        const earlier = voice.handleAudioEnd(true);
        expect(requests).toHaveLength(1);
        if (event === "resumed") voice.handleSpeechResumed();
        else record(true);
        requests[0]!.finish("open Notes");
        expect(await earlier).toBeUndefined();
        expect(requests[0]!.signal?.aborted).toBe(true);
        if (event === "resumed") record(true);
        const next = voice.handleAudioEnd(true);
        requests[1]!.finish("do not open it");
        await next;
        expect(transcripts).toEqual(["do not open it"]);
        expect(stops).toEqual([]);
      } finally {
        voice.dispose();
      }
    },
  );

  it.each([false, true])(
    "never submits or retries the first clause after resumed speech with completed=%s",
    async (completed) => {
      const {
        voice,
        requests,
        record,
        pause,
        transcripts,
        stops,
        speculative,
      } = delayedRecognition(true);
      try {
        record();
        pause(200);
        expect(requests).toHaveLength(1);
        const first = "\u6253\u5f00";
        if (completed) {
          requests[0]!.finish(first);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(speculative).toEqual([first]);
        }
        const pending = voice.handleAudioEnd(true);
        voice.handleSpeechResumed();
        if (!completed) requests[0]!.finish(first);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(requests).toHaveLength(1);
        expect(transcripts).toEqual([]);
        expect(stops).toEqual([]);
        expect(await pending).toBeUndefined();
        record(true);
        const next = voice.handleAudioEnd(true);
        const edited = first + "\u2026\u4e0d\uff0c\u522b\u6253\u5f00";
        requests[1]!.finish(edited);
        expect(await next).toBe(edited);
        expect(transcripts).toEqual([edited]);
      } finally {
        voice.dispose();
      }
    },
  );

  it.each([
    ["Stop?", false],
    ["Cancel that?", false],
    ["Don't stop!", false],
    ["\u4e0d\u8981\u505c\u6b62", false],
    ["Stop Skydive!", true],
    ["Cancel that.", true],
    ["\u505c\u4e0b", true],
    ["\u53d6\u6d88", true],
  ] as const)(
    "checks final and prefetched stops consistently for %s",
    async (phrase, expected) => {
      for (const prefetch of [false, true]) {
        const { voice, requests, record, pause, transcripts, stops } =
          delayedRecognition(prefetch);
        try {
          record();
          if (prefetch) pause(200);
          const final = voice.handleAudioEnd(true);
          requests[0]!.finish(phrase);
          await final;
          expect(stops).toEqual(expected ? ["user_stop"] : []);
          expect(transcripts).toEqual(expected ? [] : [phrase]);
        } finally {
          voice.dispose();
        }
      }
    },
  );

  it("drops a completed prefetch cleared between the VAD endpoint and dispatch", async () => {
    const { voice, requests, record, pause, transcripts, speculative } =
      delayedRecognition(true);
    try {
      record();
      pause(200);
      requests[0]!.finish("old recording");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(speculative).toEqual(["old recording"]);
      pause(280);
      voice.handleAudioClear("escape");
      record();
      pause(200);
      const next = voice.handleAudioEnd(true);
      requests[1]!.finish("new recording");
      expect(await next).toBe("new recording");
      expect(requests).toHaveLength(2);
      expect(transcripts).toEqual(["new recording"]);
    } finally {
      voice.dispose();
    }
  });

  it.each([false, true])(
    "keeps a pending VAD result exactly once on commit with prefetch=%s",
    async (prefetch) => {
      const { voice, requests, record, pause, transcripts } =
        delayedRecognition(prefetch);
      try {
        record();
        pause(480);
        await voice.handleAudioEnd(true);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.signal?.aborted).toBe(false);
        requests[0]!.finish("committed");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(transcripts).toEqual(["committed"]);
        expect(requests).toHaveLength(1);
      } finally {
        voice.dispose();
      }
    },
  );

  it("keeps the realtime session generation when cancelling or clearing input", async () => {
    const voice = new VoiceSessionController({
      voiceMode: "xai-live",
      isAgentBusy: () => false,
      onSendAudioClear: () => undefined,
      onTranscript: () => undefined,
      onStopRequested: () => undefined,
    });
    try {
      const generation = voice.generation;
      await voice.handleAudioEnd(false);
      voice.handleAudioClear("escape");
      voice.handleAudioClear("user_barge_in");
      expect(voice.generation).toBe(generation);
    } finally {
      voice.dispose();
    }
  });
});

describe("Pillar 3: Speculative ASR + Route Prefetch (Zero-Action & Generation-Fenced)", () => {
  it("emits speculative_pause and speech_resumed in EnergyVAD and reuses prefetched STT on final silence", async () => {
    const vad = new EnergyVAD({
      sampleRate: 24_000,
      startMs: 80,
      speculativePauseMs: 360,
      hangoverMs: 800,
    });
    const kinds: string[] = [];
    const feed = (pcm: Uint8Array) => {
      for (const chunk of slice40ms(pcm)) {
        for (const evt of vad.push(chunk)) {
          if (evt.kind !== "speech") kinds.push(evt.kind);
        }
      }
    };
    feed(makePcm16Tone(200));
    feed(makePcm16Silence(440)); // crosses 360ms speculative_pause (< 800ms)
    feed(makePcm16Tone(160)); // resumes before 800ms -> speech_resumed
    feed(makePcm16Silence(880)); // hits speculative_pause again then end
    expect(kinds).toEqual([
      "start",
      "speculative_pause",
      "speech_resumed",
      "speculative_pause",
      "end",
    ]);

    // VoiceSessionController reuses prefetched STT transcript when speech does not resume,
    // and aborts speculative STT when speech resumes.
    let sttCalls = 0;
    let abortedSpecCalls = 0;
    const sttAdapter: SttAdapter = {
      id: "spec-stt",
      async transcribe(_wav, opts) {
        sttCalls += 1;
        const callId = sttCalls;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 25);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            abortedSpecCalls += 1;
            reject(new Error("aborted"));
          });
        });
        return {
          text: callId === 1 ? "first attempt" : "open Calculator",
          durationMs: 25,
        };
      },
    };

    const transcripts: string[] = [];
    const speculativeTranscripts: string[] = [];
    const controller = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      speculativePrefetchEnabled: true,
      sttAdapter,
      vadOptions: {
        sampleRate: 24_000,
        startMs: 80,
        speculativePauseMs: 360,
        hangoverMs: 720,
      },
      isAgentBusy: () => false,
      onSendAudioClear: () => undefined,
      onTranscript: (t) => transcripts.push(t),
      onSpeculativeTranscript: (t) => speculativeTranscripts.push(t),
      onStopRequested: () => undefined,
    });

    let seq = 1;
    controller.handleAudioStart(24_000);
    // Speech -> short pause (triggers speculative #1) -> speech resumes immediately (aborts #1) -> pause -> final silence
    for (const chunk of slice40ms(makePcm16Tone(280))) {
      controller.handleMicPcm16(chunk, seq++);
    }
    for (const chunk of slice40ms(makePcm16Silence(400))) {
      controller.handleMicPcm16(chunk, seq++);
    }
    // Resume immediately before the 25ms speculative STT completes -> aborts call #1
    for (const chunk of slice40ms(makePcm16Tone(200))) {
      controller.handleMicPcm16(chunk, seq++);
    }
    // Pause for speculative #2, let it finish, then finish final silence
    for (const chunk of slice40ms(makePcm16Silence(400))) {
      controller.handleMicPcm16(chunk, seq++);
    }
    await waitFor(() => speculativeTranscripts.includes("open Calculator"));
    for (const chunk of slice40ms(makePcm16Silence(400))) {
      controller.handleMicPcm16(chunk, seq++);
    }
    await waitFor(() => transcripts.includes("open Calculator"));

    expect(abortedSpecCalls).toBe(1);
    expect(sttCalls).toBe(2); // Reused call #2 on final silence (zero 3rd STT call!)
    expect(transcripts).toEqual(["open Calculator"]);
    controller.dispose();
  });

  it("discards in-flight speech recognition on physical takeover before classification", async () => {
    const heard: string[] = [];
    let signal: AbortSignal | undefined;
    let finish!: (text: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const engine = new SkydiveEngine({
      settings: {
        mode: "drive",
        provider: "fake",
        voiceMode: "local-live",
        instantCommandsEnabled: false,
        speculativeVoicePrefetch: false,
      },
      sttAdapter: {
        id: "takeover",
        async transcribe(_wav, options) {
          signal = options?.signal;
          return { text: await pending, durationMs: 320 };
        },
      },
      modelAdapter: new FakeModelAdapter({ scriptedLines: ["done"] }),
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    engine.on("voiceTranscript", (t) => heard.push(t));
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      client.sendJson("input.audio.start", {
        sample_rate: 24000,
        until_release: true,
      });
      let seq = 0;
      for (const chunk of slice40ms(makePcm16Tone(320)))
        client.sendBinary(
          BINARY_KIND_MIC_PCM16,
          Date.now() / 1000,
          ++seq,
          chunk,
        );
      client.sendJson("input.audio.end", { sample_rate: 24000, commit: true });
      await waitFor(() => !!signal);
      const took = once(engine, "inputNack");
      client.sendJson("computer.input.nack", {
        reason: "user_takeover",
        held_released: [],
      });
      await took;
      finish("open Notes");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(heard).toEqual([]);
      expect(signal?.aborted).toBe(true);
    } finally {
      finish("");
      await client.close();
      await engine.stop();
    }
  });

  it.each(["retraction", "resumed", "display", "takeover"] as const)(
    "retires the read-only voice candidate on %s without dispatch",
    async (event) => {
      let calls = 0;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const signals: (AbortSignal | undefined)[] = [];
      const engine = new SkydiveEngine({
        awaitCommandResults: false,
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
          speculativeVoicePrefetch: true,
        },
        voiceRouterModel: {
          async classify(_input, _system, signal) {
            calls++;
            signals.push(signal);
            await waiting;
            return JSON.stringify({ intent: "open_app", app: "Notes" });
          },
        },
      });
      const socketPath = await engine.start();
      const client = new SkydiveControlClient({
        socketPath,
        authToken: engine.authToken,
      });
      let dispatched = 0,
        decisions = 0;
      client.on("message", (m) => {
        if (m.type === "computer.commands" && m.data.cmds.length) dispatched++;
      });
      engine.on("voiceRouteDecision", () => {
        decisions++;
      });
      const first = "\u6253\u5f00\u5907\u5fd8\u5f55";
      try {
        await client.connect(true);
        client.sendJson("voice.speculative_pause", {
          seq: 1,
          pause_ms: 360,
          partial_text: first,
        });
        await waitFor(() => calls === 1);
        if (event === "display") {
          client.sendJson("media.frame.meta", {
            seq: 1,
            frame_gen: 2,
            display_id: 2,
            width: 1440,
            height: 900,
            scale: 2,
            active_display_rect: [0, 0, 1440, 900],
            displays: [],
            frontmost_bundle_id: "com.example.target",
            cursor: { x: 1, y: 1 },
          });
        } else if (event === "takeover") {
          client.sendJson("computer.input.nack", {
            reason: "user_takeover",
            held_released: [],
          });
        } else if (event === "retraction") {
          client.sendJson("input.text", {
            source: "voice",
            text: first + "\u2026\u4e0d\uff0c\u522b\u6253\u5f00",
          });
        } else {
          const final = once(engine, "voiceTranscript");
          client.sendJson("input.text", { source: "voice", text: first });
          await final;
          client.sendJson("voice.speech_resumed", { seq: 2 });
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
        const cancelled = signals[0]?.aborted;
        release();
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect({ cancelled, calls, decisions, dispatched }).toEqual({
          cancelled: true,
          calls: 1,
          decisions: 0,
          dispatched: 0,
        });
      } finally {
        release();
        await client.close();
        await engine.stop("shutdown");
      }
    },
  );

  it("prefetches zero-action VoiceIntentRouter on voice.speculative_pause, discards on voice.speech_resumed, and reuses on final voice input.text", async () => {
    let routerCalls = 0;
    let routerAborts = 0;
    const routerModel: VoiceRouterModel = {
      async classify(userPrompt, _sys, signal) {
        routerCalls += 1;
        const parsed = JSON.parse(userPrompt) as { transcript: string };
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 20);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            routerAborts += 1;
            reject(new Error("aborted"));
          });
        });
        return JSON.stringify({
          intent: "open_app",
          app: parsed.transcript.includes("Notes") ? "Notes" : "Calculator",
        });
      },
    };

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
        speculativeVoicePrefetch: true,
      },
      voiceRouterModel: routerModel,
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    const dispatchedCmds: HostToCompanionMessage[] = [];
    client.on("message", (m) => {
      if (m.type === "computer.commands") dispatchedCmds.push(m);
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));

      // 1. Speculative pause starts background route, speech_resumed aborts it, ZERO OS actions dispatched!
      client.sendJson("voice.speculative_pause", {
        seq: 1,
        pause_ms: 400,
        partial_text: "launch Calculator",
      });
      await waitFor(() => routerCalls === 1);
      client.sendJson("voice.speech_resumed", { seq: 2 });
      await waitFor(() => routerAborts === 1);
      expect(dispatchedCmds).toHaveLength(0);

      // 2. Second speculative pause completes -> STILL zero OS actions dispatched until final input.text!
      client.sendJson("voice.speculative_pause", {
        seq: 3,
        pause_ms: 400,
        partial_text: "launch Notes",
      });
      await waitFor(() => routerCalls === 2);
      await new Promise((r) => setTimeout(r, 40));
      expect(dispatchedCmds).toHaveLength(0);

      // 3. Final voice transcript matches speculative pause -> reuses route (routerCalls stays 2!) and executes via SafetyGate!
      const turnDone = new Promise<void>((resolve) => {
        engine.once("turnCompleted", () => resolve());
      });
      client.sendJson("input.text", {
        text: "launch Notes",
        source: "voice",
      });
      await turnDone;

      expect(routerCalls).toBe(2);
      await waitFor(() => dispatchedCmds.length === 1);
      const first = dispatchedCmds[0];
      expect(first?.type).toBe("computer.commands");
      if (first?.type === "computer.commands") {
        expect(first.data.cmds[0]?.verb).toBe("open");
        expect(first.data.cmds[0]?.args[0]).toBe("Notes");
      }

      // 4. Disabling speculativeVoicePrefetch prevents background speculative routing.
      engine.updateSetting("speculativeVoicePrefetch", "false");
      client.sendJson("voice.speculative_pause", {
        seq: 4,
        pause_ms: 400,
        partial_text: "launch Safari",
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(routerCalls).toBe(2);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });
});
