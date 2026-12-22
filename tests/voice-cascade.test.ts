import { describe, expect, it } from "vitest";

import {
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
  type HostToCompanionMessage,
  type SttAdapter,
  type VoiceRouterModel,
} from "../packages/core/src/index.js";

function makePcm16Tone(durationMs: number, amplitude = 20_000, rate = 24_000): Uint8Array {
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
  it("parses all structured JSON intents, strips skip_prefix, tracks continuous dictation, and fails safe to look", async () => {
    expect(
      parseVoiceRouteResponse('```json\n{"intent":"open_app","app":"Calculator"}\n```'),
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
      parseVoiceRouteResponse('{"intent":"press_key","key":"Command + Shift + P"}'),
    ).toEqual({ intent: "press_key", key: "cmd+shift+p" });
    expect(parseVoiceRouteResponse('{"intent":"press_key","key":"bad++key"}')).toEqual({
      intent: "look",
    });
    expect(parseVoiceRouteResponse("not json at all")).toEqual({ intent: "look" });

    const seenContexts: Array<{ dictation_active?: boolean; transcript?: string }> = [];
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
          seenContexts.push(JSON.parse(userPrompt) as { dictation_active?: boolean; transcript?: string });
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

  it("enforces SafetyGate on routed commands (blocks protected open_app targets)", async () => {
    const dispatched: HostToCompanionMessage[] = [];
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake", instantCommandsEnabled: false },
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
      settings: { mode: "drive", provider: "fake", instantCommandsEnabled: false },
      voiceRouterModel: routerModel,
      modelAdapter: new FakeModelAdapter({
        scriptedLines: () => {
          modelCalls += 1;
          return [
            "move 100 100",
            "move 200 200",
            'done "Completed task"',
          ];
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
    const releaseFirstReceipt = () => holdFirstReceipt?.();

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
        } else {
          setTimeout(reply, 5);
        }
      }
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));

      // 1. Start active turn -> cmd 1 dispatches -> speech_onset engages Speech Hold.
      const turn1 = engine.runTurn("Move twice", { requiresVision: false, maxTurns: 1 });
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

      // 2. Start turn 2 -> speech_onset holds -> "stop" intent cancels with 0 subsequent dispatches.
      dispatchedCmds.length = 0;
      holdFirstReceipt = undefined;
      const turn2 = engine.runTurn("Move twice again", {
        requiresVision: false,
        maxTurns: 1,
      });
      await waitFor(() => dispatchedCmds.length === 1);
      client.sendJson("voice.speech_onset", { seq: 2, monotonic_ms: 200 });
      await waitFor(() => engine.planner.isHeld);

      routeReply = '{"intent":"stop"}';
      client.sendJson("input.text", {
        text: "\u505c\u4e00\u4e0b",
        source: "voice",
      });
      releaseFirstReceipt();
      const res2 = await turn2;
      expect(res2.ok).toBe(false);
      expect(dispatchedCmds).toHaveLength(1);
      await waitFor(() => hostMsgs.some((m) => m.type === "turn.cancel"));
    } finally {
      await client.close();
      await engine.stop("shutdown");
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
