import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  BINARY_KIND_MIC_PCM16,
  ClauseTracker,
  LineParser,
  FakeModelAdapter,
  SafetyGate,
  ModelFastDecider,
  FrameRing,
  OpenAICompatibleModelAdapter,
  SkydiveEngine,
  SkydiveControlClient,
  type HostToCompanionMessage,
  VoiceIntentRouter,
  readVoiceClause,
  finalVoiceClause,
  reviseWeekday,
  validateCompanionMessage,
  type ComputerCommandsData,
  type SkydiveEngineOptions,
  type LocalThinkingControl,
} from "../packages/core/src/index.js";

import { prepareVoiceStep } from "../packages/core/src/engine/voice-step.js";

const sync = async () => {
  await tick();
  await tick();
};
const calendar = "com.apple.iCal";
const notes = "com.apple.Notes";

function setup(
  options: SkydiveEngineOptions = {},
  capabilities = ["voice_partial_v1", "turn_cancel", "hold_epoch"],
  receipt = true,
) {
  const e = new SkydiveEngine({
    awaitCommandResults: true,
    enableModelFastDecider: false,
    ...options,
    settings: {
      mode: "drive",
      voiceMode: "local-live",
      instantCommandsEnabled: false,
      ...options.settings,
    },
  });
  const commands: ComputerCommandsData[] = [];
  const messages: string[] = [];
  const emit = (type: string, data: unknown) =>
    e.server.emit(
      "message",
      validateCompanionMessage({ type, id: "test", seq: 1, ts: 1, data }),
    );
  const ack = (i: number, bundle?: string) => {
    const d = commands[i]!;
    emit("computer.command.results", {
      cmd_id: d.cmd_id,
      ok: true,
      status: "succeeded",
      post_state:
        d.cmds[0]!.verb === "focus"
          ? { focus_changed: true }
          : { app_activated: bundle ?? d.cmds[0]!.args[0] },
    });
  };
  Object.defineProperty(e.server, "isClientConnected", { get: () => true });
  e.server.sendJson = (type, data) => {
    messages.push(type);
    if (type === "computer.commands") {
      const index = commands.push(data as ComputerCommandsData) - 1;
      if (receipt) queueMicrotask(() => ack(index));
    }
    return true;
  };
  e.server.emit("authenticated", { capabilities });
  const partial = (text: string, revision: number, ms: number, id = 1) =>
    emit("voice.partial", {
      text,
      revision,
      audio_end_ms: ms,
      utterance_id: id,
    });
  const final = (text: string, id = 1) =>
    emit("input.text", { source: "voice", text, utterance_id: id });
  const targets = () => commands.map((d) => d.cmds[0]?.args[0]);
  const stable = (text = "打开日历") => {
    partial(text, 1, 320);
    partial(text, 2, 600);
  };
  return { e, emit, commands, messages, partial, final, ack, targets, stable };
}

describe("voice handoff", () => {
  const request =
    "Hold on - before you do anything else, please save a backup copy of this file";
  function preview(options: SkydiveEngineOptions = {}, fail = false) {
    const calls: { goal: string; signal?: AbortSignal }[] = [];
    const rig = setup({
      maxTurns: 1,
      modelAdapter: {
        id: "local",
        model: "test",
        provider: "openai-compatible",
        supportsVision: true,
        supportsVoiceStep: true,
        async *planStream(input, signal) {
          calls.push({ goal: input.userText, signal });
          if (fail && calls.length === 1) throw Error("draft unavailable");
          yield "press down\n";
          yield "done\n";
        },
      },
      ...options,
    });
    function frame(seq = 1, pixel = 1) {
      rig.emit("media.frame.meta", {
        seq,
        frame_gen: 1,
        display_id: 2,
        width: 1600,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 800, 450],
        displays: [],
        cursor: { x: 20, y: 30 },
        capture_pid: 10,
        capture_bundle_id: "test",
        frontmost_bundle_id: "test",
        capture_monotonic_ms: 100 * seq,
      });
      rig.e.server.emit("binary", {
        kind: 1,
        seq,
        ts: 100 * seq,
        payload: new Uint8Array([pixel]),
      });
    }
    frame();
    return { ...rig, calls, frame };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));
  it.each([
    "Hold on - before you do anything else",
    "Hold on, please save a backup",
    "等等，先把文件备份到桌面",
    "先停一下我们改个方案",
    "等一下，先备份",
    "Wait, I meant the last slide",
  ])("cancels the active task with a coalesced prefix: %s", async (text) => {
    const r = preview();
    const prior = r.e.runTurn("old", {
      scriptedInstantLines: ["wait 750", "done"],
    });
    expect(r.e.planner.isRunning).toBe(true);
    r.emit("voice.speech_onset", { seq: 1 });
    r.partial(text, 1, 300);
    expect(r.messages).toContain("turn.cancel");
    expect((await prior).cancelledReason).toBe("voice_correction");
    r.e.stopSession();
  });
  it.each([
    "wait for the upload",
    "hold on to the receipt",
    "Type Hold on before the next line",
    "输入“等等，先停一下”",
    "播放 Hold on by Wilson Phillips",
    "等等看",
    "waiter please",
    "不对劲",
  ])("leaves unrelated speech alone: %s", (text) => {
    expect(readVoiceClause(text).corrected).toBe(false);
  });
  it("starts a local plan from the replacement, never dispatches speculative output and reuses it across identical fresh pixels", async () => {
    const r = preview();
    r.partial(request, 1, 540);
    await settle();
    expect(r.calls.map((x) => x.goal)).toEqual([request]);
    expect(r.commands).toHaveLength(0);
    expect(r.messages).not.toContain("confirm.request");
    r.frame(2);
    r.final(request);
    await sync();
    expect(r.calls).toHaveLength(1);
    expect(r.targets()).toEqual(["down"]);
    r.e.stopSession();
  });
  it("discards an old answer on revision and consumes only the latest proposal", async () => {
    const r = preview();
    const updated = "Hold on, please save a copy in another folder";
    r.partial(request, 1, 520);
    await settle();
    r.partial(updated, 2, 700);
    r.partial(request, 1, 520);
    await settle();
    expect(r.calls[0]?.signal?.aborted).toBe(true);
    expect(r.commands).toHaveLength(0);
    r.final(updated);
    r.final(updated);
    await sync();
    expect(r.calls.map((x) => x.goal)).toEqual([request, updated]);
    expect(r.targets()).toEqual(["down"]);
    r.e.stopSession();
  });
  it.each(["pixels", "rewrite", "failure"])(
    "falls back to fresh inference after %s",
    async (change) => {
      const r = preview({}, change === "failure");
      r.partial(request, 1, 520);
      await settle();
      if (change === "pixels") r.frame(2, 2);
      r.final(change === "rewrite" ? "Save a different copy" : request);
      await sync();
      expect(r.calls).toHaveLength(2);
      expect(r.calls[0]?.signal?.aborted).toBe(true);
      expect(r.targets()).toEqual(["down"]);
      r.e.stopSession();
    },
  );
  it("revokes a pending draft on cancel and does not revive it on late final", async () => {
    const r = preview();
    r.partial(request, 1, 540);
    await settle();
    r.emit("voice.cancel", { utterance_id: 1 });
    r.final(request);
    await sync();
    expect(r.calls[0]?.signal?.aborted).toBe(true);
    expect(r.commands).toHaveLength(0);
    r.e.stopSession();
  });
  it("prepares a substantial held-task update even without a known command prefix", async () => {
    const r = preview();
    const prior = r.e.runTurn("old", {
      scriptedInstantLines: ["wait 750", "done"],
    });
    r.emit("voice.speech_onset", { seq: 1 });
    const update =
      "The customer has just requested a dark background with lighter text";
    r.partial(update, 1, 640);
    await settle();
    expect(r.calls.map((x) => x.goal)).toEqual([update]);
    expect(r.commands).toHaveLength(0);
    r.e.stopSession();
    await prior;
    expect(r.calls[0]?.signal?.aborted).toBe(true);
  });
  it("does not draft through a remote endpoint or a dedicated classifier", async () => {
    const a = preview({ isPlannerEndpointRemote: () => true });
    const b = preview({
      voiceRouterModel: {
        async classify() {
          return '{"intent":"look"}';
        },
      },
    });
    for (const r of [a, b]) r.partial(request, 1, 500);
    await settle();
    for (const r of [a, b]) {
      expect(r.calls).toHaveLength(0);
      r.e.stopSession();
    }
  });
  it("does not draft when prefetch is off", async () => {
    const r = preview({ settings: { speculativeVoicePrefetch: false } });
    r.partial(request, 1, 450);
    await settle();
    expect(r.calls).toHaveLength(0);
    r.e.stopSession();
  });
});

describe("incremental voice", () => {
  it("negotiates voice_partial_v1 through the actual control socket and joins the final with its receipt", async () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", voiceMode: "local-live" },
      enableModelFastDecider: false,
      awaitCommandResults: true,
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["voice_partial_v1", "hold_epoch", "turn_cancel"],
    });
    const sent: ComputerCommandsData[] = [];
    const finished = vi.fn();
    let enabled = false;
    engine.on("turnCompleted", finished);
    client.on("message", (message: HostToCompanionMessage) => {
      if (message.type === "session.created")
        enabled =
          message.data.capabilities.includes("voice_partial_v1") &&
          !!message.data.voice_partial_enabled;
      if (message.type === "computer.commands") sent.push(message.data);
    });
    try {
      await client.connect(true);
      await vi.waitFor(() => expect(enabled).toBe(true));
      const partial = { utterance_id: 2, text: "打开日历" };
      client.sendJson("voice.partial", {
        ...partial,
        revision: 1,
        audio_end_ms: 320,
      });
      client.sendJson("voice.partial", {
        ...partial,
        revision: 2,
        audio_end_ms: 600,
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]!.cmds[0]?.args[0]).toBe(calendar);
      expect(finished).not.toHaveBeenCalled();
      client.sendJson("input.text", { source: "voice", ...partial });
      client.sendJson("computer.command.results", {
        cmd_id: sent[0]!.cmd_id,
        ok: true,
        status: "succeeded",
        post_state: { app_activated: calendar },
      });
      await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce());
      expect(sent).toHaveLength(1);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("rejects the old revision even when an outstanding safety check resolves late", async () => {
    let resolve!: () => void;
    const first = new Promise<void>((done) => {
      resolve = done;
    });
    let count = 0;
    const { stable, partial, targets, messages } = setup({
      fastDecider: {
        async decide() {
          if (++count === 1) await first;
          return {
            source: "heuristic",
            score0to4: 1,
            risk: 0.25,
            reason: "test",
          };
        },
      },
    });
    stable();
    await sync();
    expect(count).toBe(1);
    partial("打开日历，不对", 3, 700);
    resolve();
    await sync();
    partial("打开日历，不对，改成备忘录", 4, 900);
    partial("打开日历，不对，改成备忘录", 5, 1120);
    await sync();
    expect(messages).toContain("turn.cancel");
    expect(targets()).toEqual([notes]);
  });

  it("defers a confirmation without showing it on a partial", async () => {
    const { stable, messages, targets } = setup({
      fastDecider: {
        async decide() {
          return {
            source: "model",
            score0to4: 3,
            risk: 0.75,
            reason: "confirm",
          };
        },
      },
    });
    stable();
    await sync();
    expect(messages).not.toContain("confirm.request");
    expect(targets()).toEqual([]);
  });

  it("supports a negative correction and preserves a literal about weekdays", () => {
    expect(readVoiceClause("不要打开日历，打开备忘录").prep).toEqual({
      kind: "app",
      app: "Notes",
    });
    expect(reviseWeekday("输入周五改成周四")).toBe("输入周五改成周四");
    expect(reviseWeekday("周五和周四都是周六的备选")).toBe(
      "周五和周四都是周六的备选",
    );
  });

  it("moves to the replacement before a cancelled model stream returns", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { e, emit, partial, targets } = setup({
      modelAdapter: {
        id: "slow",
        model: "slow",
        provider: "fake",
        supportsVision: false,
        async *planStream() {
          await blocked;
          yield 'open "Calendar"\n';
        },
      },
    });
    const old = e.runTurn("old task", { requiresVision: false });
    await sync();
    emit("voice.speech_onset", { seq: 1 });
    partial("不对", 1, 310);
    partial("打开备忘录", 2, 550);
    partial("打开备忘录", 3, 900);
    await sync();
    try {
      expect(targets()).toEqual([notes]);
    } finally {
      release();
      await old;
    }
    expect(targets()).toEqual([notes]);
  });
  it("can revoke a sent step that has not been acknowledged", async () => {
    const { stable, partial, targets, messages } = setup({}, undefined, false);
    stable();
    await sync();
    expect(targets()).toEqual([calendar]);
    partial("打开日历，不对", 3, 710);
    expect(messages).toContain("turn.cancel");
    await sync();
    expect(targets()).toEqual([calendar]);
  });

  it("focuses only an empty search field in the current accessibility table", async () => {
    for (const [seq, value, count] of [
      [1, "", 1],
      [2, "", 0],
      [1, "occupied", 0],
    ] as const) {
      const { e, emit, commands, stable } = setup();
      emit("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 2,
        width: 1600,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 800, 450],
        displays: [],
        cursor: { x: 20, y: 30 },
        capture_pid: 10,
        capture_bundle_id: "test",
        frontmost_bundle_id: "test",
        capture_monotonic_ms: 100,
      });
      e.server.emit("binary", {
        kind: 1,
        seq: 1,
        ts: 100,
        payload: new Uint8Array([1]),
      });
      emit("ax.elements", {
        table_id: "table",
        frame_seq: seq,
        target_bundle_id: "test",
        target_pid: 10,
        truncated: false,
        elements: [
          {
            n: 4,
            role: "AXSearchField",
            name: "Search",
            value,
            bounds: [100, 100, 100, 20],
            enabled: true,
            actions: ["AXPress"],
          },
        ],
      });
      stable("点击搜索框");
      await sync();
      expect(commands).toHaveLength(count);
      if (count) expect(commands[0]?.cmds[0]?.line).toBe("focus #4");
    }
  });

  it("splits a complete target before a new verb without punctuation", () => {
    expect(readVoiceClause("打开日历帮我查周五的会")).toMatchObject({
      prep: { app: "Calendar" },
      rest: "帮我查周五的会",
    });
    expect(readVoiceClause("打开日历的搜索偏好").prep).toBeUndefined();
  });
  it("keeps the previous app context for a second utterance", async () => {
    const { final, targets } = setup();
    final("打开日历", 1);
    await sync();
    final("不对，改成备忘录", 2);
    await sync();
    expect(targets()).toEqual([calendar, notes]);
  });

  it("requires two independent audio snapshots and ignores reordered revisions and closed utterances", () => {
    const t = new ClauseTracker();
    const add = (revision: number, audio_end_ms: number) =>
      t.accept({ utterance_id: 7, text: "打开日历", revision, audio_end_ms });
    expect(add(1, 300)?.stable).toBe(false);
    expect(add(2, 300)?.stable).toBe(false);
    expect(add(1, 900)).toBeUndefined();
    expect(add(3, 460)?.stable).toBe(true);
    t.close(7);
    expect(add(4, 700)).toBeUndefined();
    expect(t.close(7)).toBe(false);
    expect(t.close(6)).toBe(false);
  });
  it.each([
    "打开日",
    "打开日历的设置",
    "不要打开日历",
    "如果打开日历",
    "他说打开日历",
    "输入“打开日历”",
    "把主题改成日历",
    "发送消息",
    "open https://example.org",
    "delete this",
    "打开日历不对",
  ])("does not speculate on %s", (text) => {
    expect(readVoiceClause(text).prep).toBeUndefined();
  });
  it("preserves restrictions and contact on date correction", () => {
    expect(
      reviseWeekday(
        "打开日历，然后查周五和小王的会，不对，改成周四的，只看时间，别改日程",
      ),
    ).toBe("打开日历，然后查周四和小王的会，只看时间，别改日程");
    expect(reviseWeekday("改成周四", "查周五和小王的会")).toBe(
      "查周四和小王的会",
    );
  });
  it("executes on a stable prefix before final, routes only the revised suffix, never replays the opening", async () => {
    const seen: string[] = [];
    const { partial, final, targets } = setup({
      voiceRouterModel: {
        async classify(payload) {
          seen.push(JSON.parse(payload).transcript);
          return '{"intent":"ignore"}';
        },
      },
    });
    partial("打开日历", 1, 360);
    await sync();
    expect(targets()).toEqual([]);
    partial("打开日历然后查周五", 2, 650);
    await sync();
    expect(targets()).toEqual([calendar]);
    partial("打开日历然后查周五和小王的会，不对", 3, 920);
    partial("打开日历然后查周五和小王的会，不对改成周四", 4, 1200);
    final("打开日历然后查周五和小王的会，不对改成周四，只看时间，别改日程");
    final("打开备忘录");
    partial("打开备忘录", 5, 1700);
    await sync();
    expect(seen).toEqual(["查周四和小王的会，只看时间，别改日程"]);
    expect(targets()).toEqual([calendar]);
  });
  it("matches a revised ASR verb only to the same dispatched app", () => {
    const key = JSON.stringify(readVoiceClause("打开日历").prep);
    expect(readVoiceClause("大开日历").prep).toBeUndefined();
    expect(finalVoiceClause("大开日历").prep).toBeUndefined();
    expect(finalVoiceClause("大开备忘录", undefined, key).prep).toBeUndefined();
    expect(finalVoiceClause("大开日历，不对", undefined, key).control).toBe(
      "hold",
    );
  });
  it("keeps the corrected meeting query when ASR rewrites the opening verb", async () => {
    const seen: string[] = [];
    const { stable, partial, final, targets } = setup({
      voiceRouterModel: {
        async classify(payload) {
          seen.push(JSON.parse(payload).transcript);
          return '{"intent":"ignore"}';
        },
      },
    });
    stable();
    await sync();
    partial("大开日历,然后帮我查看周五和小王的会议,不对", 3, 4200);
    final("大开日历,然后帮我查看周五和小王的会议,不对,改成周四的。");
    await sync();
    expect(seen).toEqual(["帮我查看周四和小王的会议"]);
    expect(targets()).toEqual([calendar]);
  });
  it("replaces an unsent command immediately, before the earlier planner is ready", async () => {
    const { partial, stable, targets, final } = setup();
    stable();
    partial("打开日历不对", 3, 610);
    partial("打开日历不对改成备忘录", 4, 800);
    partial("打开日历不对改成备忘录", 5, 1000);
    await sync();
    expect(targets()).toEqual([notes]);
    final("打开日历不对改成备忘录");
    await sync();
    expect(targets()).toEqual([notes]);
  });
  it("changes target after the first action without undoing or repeating it", async () => {
    const { partial, stable, targets, final } = setup();
    stable();
    await sync();
    partial("打开日历，不对", 3, 710);
    final("打开日历，不对，改成备忘录");
    await sync();
    expect(targets()).toEqual([calendar, notes]);
  });
  it("joins an in-flight action and checks its receipt before continuing", async () => {
    const classify = vi.fn(async () => '{"intent":"ignore"}');
    const { stable, final, targets, ack } = setup(
      { voiceRouterModel: { classify } },
      undefined,
      false,
    );
    stable();
    await sync();
    final("打开日历然后找小王");
    await sync();
    expect(classify).not.toHaveBeenCalled();
    expect(targets()).toEqual([calendar]);
    ack(0);
    await sync();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(targets()).toEqual([calendar]);
  });
  it("does not continue from an unverified app", async () => {
    const classify = vi.fn(async () => '{"intent":"ignore"}');
    const { stable, final, targets, ack } = setup(
      { voiceRouterModel: { classify } },
      undefined,
      false,
    );
    stable();
    await sync();
    final("打开日历然后查会议");
    ack(0, notes);
    await sync();
    expect(classify).not.toHaveBeenCalled();
    expect(targets()).toEqual([calendar]);
  });
  it("honors mode, negotiation, dictation, user setting and cancel", async () => {
    for (const x of [
      setup({}, []),
      setup({ settings: { mode: "guide" } }),
      setup({ settings: { mode: "dry-run" } }),
      setup({ settings: { mode: "background" } }),
      setup({ settings: { voiceEarlyActions: false } }),
    ]) {
      x.stable();
      await sync();
      expect(x.targets()).toEqual([]);
    }
    const { e, stable, targets, emit, final } = setup();
    e.voiceRouter.setDictationActive(true);
    stable();
    await sync();
    expect(targets()).toEqual([]);
    e.voiceRouter.setDictationActive(false);
    stable();
    emit("voice.cancel", { utterance_id: 1 });
    final("打开日历");
    await sync();
    expect(targets()).toEqual([]);
  });
  it("rejects a late classification after supersession or stop, even if the model ignores abort", async () => {
    const finish: ((s: string) => void)[] = [];
    const { final, targets, e } = setup({
      voiceRouterModel: {
        classify: () => new Promise<string>((r) => finish.push(r)),
      },
    });
    final("帮我调到日历", 1);
    final("帮我调到备忘录", 2);
    finish[1]!('{"intent":"open_app","app":"Notes"}');
    await sync();
    finish[0]!('{"intent":"dictate","text":"obsolete"}');
    await sync();
    expect(targets()).toEqual(["Notes"]);
    expect(e.voiceRouter.isDictationActive).toBe(false);
    final("稍后打开日历", 3);
    e.stopSession();
    finish[2]!('{"intent":"open_app","app":"Calendar"}');
    await sync();
    expect(targets()).toEqual(["Notes"]);
  });
  it("starts during continuous 24 kHz PCM, without a pause, and submits once after silence", async () => {
    let calls = 0;
    const { e, targets, emit } = setup({
      sttAdapter: {
        id: "loopback",
        isLocalOnly: true,
        async transcribe() {
          calls++;
          return { text: "打开日历", durationMs: 1 };
        },
      },
    });
    const final = vi.fn();
    e.on("voiceTranscript", final);
    emit("input.audio.start", { sample_rate: 24000, commit: false });
    let seq = 0;
    const feed = async (n: number, value: number) => {
      for (let i = 0; i < n; i++) {
        e.server.emit("binary", {
          kind: BINARY_KIND_MIC_PCM16,
          seq: ++seq,
          ts: seq * 40,
          payload: new Uint8Array(new Int16Array(960).fill(value).buffer),
        });
        await sync();
      }
    };
    await feed(30, 8000);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(final).not.toHaveBeenCalled();
    expect(targets()).toEqual([calendar]);
    await feed(13, 0);
    expect(final).toHaveBeenCalledTimes(1);
    expect(targets()).toEqual([calendar]);
    e.voice.dispose();
  });
});

describe("local live voice latency boundaries", () => {
  function launch(target: string) {
    const parser = new LineParser();
    const [r] = parser.push("open " + JSON.stringify(target) + "\n");
    if (!r?.ok) throw new Error("Invalid launch");
    return r.command;
  }

  it("only skips the model for host-selected fixed bundles, keeping the normal risk score", async () => {
    const scorer = vi.fn(async () => ({ score0to4: 4, reason: "model" }));
    const fastDecider = new ModelFastDecider({ scorer });
    const gate = new SafetyGate({ fastDecider });
    const ctx = { mode: "drive" as const, voiceLaunchBundle: calendar };
    for (const bundle of [
      calendar,
      notes,
      "com.apple.calculator",
      "com.apple.finder",
    ]) {
      expect(
        await gate.assess(launch(bundle), {
          ...ctx,
          voiceLaunchBundle: bundle,
        }),
      ).toMatchObject({
        outcome: "allow",
        reason: "fixed_voice_app_launch",
        risk: 0.5,
      });
    }
    expect(
      (
        await new SafetyGate({ fastDecider, riskConfirmThreshold: 0.4 }).assess(
          launch(calendar),
          ctx,
        )
      ).outcome,
    ).toBe("confirm");
    for (const extra of [
      { secureInput: true },
      { frontmostBundleId: "com.apple.keychainaccess" },
      { targetIsSecureElement: true },
      { mode: "guide" as const },
    ]) {
      expect(
        (await gate.assess(launch(calendar), { ...ctx, ...extra })).outcome,
      ).toBe("block");
    }
    expect(scorer).not.toHaveBeenCalled();
    for (const target of [
      "Calendar",
      "com.apple.iCal.extra",
      "/Applications/Calendar.app",
      "com.apple.mail",
      "https://example.org",
    ]) {
      expect(
        (
          await gate.assess(launch(target), {
            ...ctx,
            voiceLaunchBundle: target,
          })
        ).reason,
      ).toBe("model");
    }
    for (const extra of [
      { voiceLaunchBundle: undefined },
      { voiceLaunchBundle: notes },
      { heldModifiers: ["cmd"] },
      { mode: "background" as const },
    ]) {
      expect(
        (await gate.assess(launch(calendar), { ...ctx, ...extra })).reason,
      ).toBe("model");
    }
    expect(scorer).toHaveBeenCalledTimes(9);
  });

  it("keeps normal planner-generated launches on the model path even after a voice turn", async () => {
    const decide = vi.fn(async () => ({ score0to4: 1, reason: "model" }));
    const modelAdapter = Object.assign(
      new FakeModelAdapter({ scriptedLines: ['open "com.apple.iCal"'] }),
      { decide },
    );
    const { e, emit, stable, final, targets } = setup({
      modelAdapter,
      enableModelFastDecider: true,
    });
    stable();
    await sync();
    emit("voice.speculative_pause", {
      seq: 1,
      pause_ms: 380,
      partial_text: "打开日历",
    });
    final("打开日历");
    await sync();
    final("打开备忘录", 2);
    await sync();
    expect(targets()).toEqual([calendar, notes]);
    expect(decide).not.toHaveBeenCalled();
    await e.runTurn("another task", { requiresVision: false, maxTurns: 1 });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(targets()).toEqual([calendar, notes, calendar]);
    e.voice.dispose();
  });

  it("uses local intent rules only in the enabled, non-dictating context", async () => {
    const classify = vi.fn(async () => '{"intent":"look"}');
    const router = new VoiceIntentRouter({ model: { classify } });
    const live = { localLive: true };
    for (const [text, want] of [
      ["打开日历", { intent: "open_app", app: calendar }],
      ["打开日历，不对，改成备忘录。", { intent: "open_app", app: notes }],
      ["按下回车键。", { intent: "press_key", key: "return" }],
      ["按一下空格键", { intent: "press_key", key: "space" }],
      ["press escape", { intent: "press_key", key: "escape" }],
      ["输入打开日历这四个字。", { intent: "dictate", text: "打开日历" }],
      ["输入“停止操作”", { intent: "dictate", text: "停止操作" }],
      ["停止操作", { intent: "stop" }],
      ["别打开日历", { intent: "ignore" }],
    ] as const)
      expect(await router.classify(text, live)).toEqual(want);
    expect(classify).not.toHaveBeenCalled();
    for (const text of [
      "大开日历",
      "按下",
      "按回车键然后转账",
      "告诉我如何按回车键",
      "输入打开日历这三个字",
      "输入“点击”然后发送",
      "打开日历，然后查找小王",
    ]) {
      expect(await router.classify(text, live)).toEqual({ intent: "look" });
    }
    await router.classify("按下回车键");
    router.setDictationActive(true);
    await router.classify("打开日历", live);
    expect(classify).toHaveBeenCalledTimes(9);
  });

  it("does not prefetch simple actions, and still assesses final key presses", async () => {
    const classify = vi.fn(async () => '{"intent":"look"}');
    const decide = vi.fn(async () => ({ score0to4: 1, reason: "model" }));
    const { emit, partial, final, targets, e } = setup({
      enableModelFastDecider: true,
      modelAdapter: Object.assign(new FakeModelAdapter(), { decide }),
      voiceRouterModel: { classify },
    });
    partial("按下回车键", 1, 400);
    partial("按下回车键", 2, 800);
    emit("voice.speculative_pause", {
      seq: 1,
      pause_ms: 380,
      partial_text: "按下回车键",
    });
    await sync();
    expect(targets()).toEqual([]);
    final("按下回车键");
    await sync();
    expect(targets()).toEqual(["return"]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    e.voice.dispose();
  });

  it("routes an explicit screen task straight to the planner when there is no dedicated router", async () => {
    const plan = vi.fn(async () => new Response("unexpected", { status: 400 }));
    const modelAdapter = new OpenAICompatibleModelAdapter({
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "local",
      fetchFn: plan,
    });
    const router = new VoiceIntentRouter({
      getFallbackAdapter: () => modelAdapter,
    });
    expect(
      await router.classify("帮我查看周四和小王的会议", { localLive: true }),
    ).toEqual({ intent: "look" });
    expect(plan).not.toHaveBeenCalled();
  });

  it("backs off after a receipt, but still uses the final correction", async () => {
    const lengths: number[] = [];
    const { e, emit, targets } = setup({
      sttAdapter: {
        id: "local",
        isLocalOnly: true,
        preferredSampleRate: 24000,
        async transcribe(wav) {
          const ms = (wav.byteLength - 44) / 48;
          lengths.push(ms);
          return {
            durationMs: 1,
            text: ms >= 4000 ? "打开日历，不对，改成备忘录" : "打开日历",
          };
        },
      },
    });
    emit("input.audio.start", { sample_rate: 24000, commit: false });
    for (let i = 1; i <= 113; i++) {
      e.server.emit("binary", {
        kind: BINARY_KIND_MIC_PCM16,
        seq: i,
        ts: i * 40,
        payload: new Uint8Array(
          new Int16Array(960).fill(i <= 100 ? 8000 : 0).buffer,
        ),
      });
      await sync();
      if (i === 30) expect(targets()).toEqual([calendar]);
    }
    expect(lengths.length).toBeLessThanOrEqual(10);
    expect(lengths.at(-1)).toBeGreaterThanOrEqual(4000);
    expect(targets()).toEqual([calendar, notes]);
    e.voice.dispose();
  });
  it("awaits more evidence for bare PCM app names but accepts a continuation", () => {
    const a = new ClauseTracker();
    const partial = (
      text: string,
      revision: number,
      audio_end_ms: number,
      id = 1,
    ) =>
      a.accept({ text, revision, audio_end_ms, utterance_id: id }, "pcm")
        ?.stable;
    expect(partial("打开日历", 1, 760)).toBe(false);
    expect(partial("打开日历", 2, 1080)).toBe(false);
    expect(partial("打开日历", 3, 1080)).toBe(false);
    expect(partial("打开日历不对", 4, 1320)).toBe(false);
    expect(partial("打开日历", 1, 760, 2)).toBe(false);
    expect(partial("打开日历然后查一下", 2, 1080, 2)).toBe(true);
    expect(partial("打开日历", 1, 320, 3)).toBe(false);
    expect(partial("打开日历", 2, 560, 3)).toBe(false);
    expect(partial("打开日历", 3, 800, 3)).toBe(true);
  });
});

describe("local voice inference", () => {
  it("only accepts a single visual choice from the fresh candidate set", async () => {
    const ring = new FrameRing(4);
    ring.pushMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 2,
      width: 1600,
      height: 900,
      scale: 2,
      active_display_rect: [0, 0, 800, 450],
      displays: [],
      cursor: { x: 20, y: 30 },
      capture_pid: 10,
      capture_bundle_id: "test",
      frontmost_bundle_id: "test",
      capture_monotonic_ms: 100,
    });
    ring.pushJpeg(1, 1, new Uint8Array([1]));
    ring.setAxElements({
      table_id: "table",
      frame_seq: 1,
      target_bundle_id: "test",
      target_pid: 10,
      truncated: false,
      elements: [4, 5].map((n) => ({
        n,
        role: "AXSearchField",
        name: "Search",
        value: "",
        bounds: [100 * n, 100, 80, 20] as const,
        enabled: true,
        actions: ["AXPress"],
      })),
    });
    let out = '{"target":4}';
    let invalidate = false;
    const adapter = new OpenAICompatibleModelAdapter({
      model: "qwen4",
      baseUrl: "http://127.0.0.1:18100/v1",
      fetchFn: async (_url, init) => {
        const body = JSON.parse(init!.body as string);
        expect(body.max_tokens).toBe(64);
        expect(body.reasoning_effort).toBe("none");
        expect(body.chat_template_kwargs).toBeUndefined();
        if (invalidate) ring.clearSensitive();
        return new Response(
          "data: " +
            JSON.stringify({ choices: [{ delta: { content: out } }] }) +
            "\n\ndata: [DONE]\n\n",
        );
      },
    });
    const request = () =>
      prepareVoiceStep(
        { kind: "search", label: "点击左边的搜索框" },
        ring,
        adapter,
        "norm1000",
        new AbortController().signal,
      );
    expect((await request())?.line).toBe("focus #4");
    out = '{"target":8}';
    expect(await request()).toBeUndefined();
    out = '{"target":4}\n{"target":5}';
    expect(await request()).toBeUndefined();
    out = '{"target":4}';
    invalidate = true;
    expect(await request()).toBeUndefined();
  });
  function model(control?: LocalThinkingControl, reject = false) {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new OpenAICompatibleModelAdapter({
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "local",
      localThinkingControl: control,
      reasoningEffort: "high",
      enableThinking: true,
      fetchFn: async (_url, init) => {
        bodies.push(JSON.parse(init!.body as string));
        if (reject && bodies.length === 1)
          return new Response("invalid parameter", { status: 422 });
        return new Response(
          "data: " +
            JSON.stringify({
              choices: [{ delta: { content: '{"intent":"ignore"}' } }],
            }) +
            "\n\ndata: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    return {
      bodies,
      adapter,
      router: new VoiceIntentRouter({ getFallbackAdapter: () => adapter }),
    };
  }
  it.each([
    ["qwen_chat_template", undefined],
    ["reasoning_effort_none", "none"],
    ["low", "low"],
  ] as const)(
    "sends only one minimum control for %s",
    async (control, effort) => {
      const { router, bodies } = model(control);
      expect((await router.classify("打开日历")).intent).toBe("ignore");
      expect(bodies[0]?.reasoning_effort).toBe(effort);
      expect(bodies[0]?.chat_template_kwargs).toEqual(
        effort ? undefined : { enable_thinking: false },
      );
      expect(bodies[0]?.max_tokens).toBe(128);
      expect(JSON.stringify(bodies[0]?.messages)).not.toContain("Skydive");
    },
  );
  it("overrides high effort on a voice continuation without mutating an ordinary request", async () => {
    const { adapter, bodies } = model("reasoning_effort_none");
    for (const voicePurpose of ["continue", undefined] as const) {
      for await (const _chunk of adapter.planStream({
        voicePurpose,
        mode: "drive",
        coordinateSpace: "norm1000",
        turnId: "fixture",
        userText: "check meeting",
      })) {
        // Consume the mock stream.
      }
    }
    expect(bodies[0]?.reasoning_effort).toBe("none");
    expect(bodies[0]?.chat_template_kwargs).toBeUndefined();
    expect(bodies[1]?.chat_template_kwargs).toEqual({ enable_thinking: true });
  });
  it("retries without unsupported controls once per endpoint", async () => {
    const { router, bodies } = model(undefined, true);
    await router.classify("你好");
    await router.classify("你好");
    expect(bodies).toHaveLength(3);
    expect(bodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    for (const body of bodies.slice(1)) {
      expect(body.chat_template_kwargs).toBeUndefined();
      expect(body.reasoning_effort).toBeUndefined();
    }
  });
});
