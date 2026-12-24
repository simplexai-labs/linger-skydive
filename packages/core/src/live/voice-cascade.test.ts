import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { reviseWeekday } from "../voice/clause-tracker.js";
import { LiveSkydiveHost } from "./host.js";
import { LiveModelClient } from "./model-client.js";
import { LiveTriggerRouter, type LiveTriggerTarget } from "./triggers.js";
import type { LiveCommand, LiveTaskCompletedEvent } from "./types.js";

function setup(ok = true) {
  const actions: string[] = [];
  const finals: string[] = [];
  const drafts: string[] = [];
  const completed: LiveTaskCompletedEvent = {
    type: "task.completed",
    kind: "task",
    taskId: "t",
    status: "completed",
    totalMs: 1,
    cacheHitRatio: 0,
    steps: 1,
  };
  const loop: LiveTriggerTarget = {
    state: "idle",
    lastActionFinishedAt: 0,
    async submitTask(text) {
      finals.push(text);
      return completed;
    },
    async submitPartial(text) {
      drafts.push(text);
      return completed;
    },
    async submitScreenWatch() {
      return completed;
    },
    pushLive() {},
  };
  const router = new LiveTriggerRouter({
    loop,
    platform: "macos",
    instantExecutor: async (cmd) => {
      actions.push(String(cmd.args.app));
      return ok;
    },
  });
  const part = (text: string, revision: number, audio = revision * 200) =>
    router.onPartialTranscript(text, {
      text,
      utterance_id: 1,
      revision,
      audio_end_ms: audio,
    });
  return { loop, router, actions, finals, drafts, part };
}

describe("Voice launch timers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["打开日历", 160],
    ["麻烦你把日历打开", 160],
    ["可以把日历打开吗", 160],
    ["请把日历打开，然后查周五的会议", 120],
    ["麻烦你把日历打开查看周五的会议", 120],
    ["Could you pull up Calendar", 160],
    ["打开日历，然后按", 120],
    ["打开日历查看周五的会议", 120],
    ["打开备忘录，改成日历", 160],
  ] as const)(
    "dispatches %s once without waiting for more speech",
    async (text, ms) => {
      const s = setup();
      await s.part(text, 1);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(s.actions).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.actions).toEqual(["Calendar"]);
      await s.part(text, 2);
      await vi.advanceTimersByTimeAsync(500);
      expect(s.actions).toEqual(["Calendar"]);
    },
  );

  it("keeps the original start when a clause advances or repeats", async () => {
    const s = setup();
    await s.part("打开日历", 1, 0);
    await vi.advanceTimersByTimeAsync(80);
    await s.part("打开日历，然后按", 2, 80);
    await vi.advanceTimersByTimeAsync(30);
    await s.part("打开日历，然后按回车", 3, 110);
    await vi.advanceTimersByTimeAsync(9);
    expect(s.actions).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.actions).toEqual(["Calendar"]);
    await s.router.onFinalTranscript("打开日历，然后按回车");
    expect(s.finals).toEqual(["按回车"]);
  });

  it("replaces the timer on a new target and ignores an obsolete revision", async () => {
    const s = setup();
    await s.part("打开日历，然后按", 1, 100);
    await vi.advanceTimersByTimeAsync(105);
    await s.part("打开备忘录", 3, 205);
    await s.part("打开日历，然后按", 2, 180);
    await vi.advanceTimersByTimeAsync(159);
    expect(s.actions).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.actions).toEqual(["Notes"]);
  });

  it("cancels a pending launch when speech is negated, stopped or superseded", async () => {
    for (const text of [
      "停",
      "不要打开日历",
      "打开日历，不对",
      "打开日",
      "输入“打开日历”",
      "打开日历，然后删除文件",
    ]) {
      const s = setup();
      await s.part("打开日历，然后按", 1);
      await vi.advanceTimersByTimeAsync(90);
      await s.part(text, 2);
      await vi.advanceTimersByTimeAsync(400);
      expect(s.actions, text).toEqual([]);
    }
    for (const end of ["onStop", "onUtteranceStart"] as const) {
      const s = setup();
      await s.part("打开日历", 1);
      s.router[end]();
      await vi.advanceTimersByTimeAsync(400);
      expect(s.actions).toEqual([]);
    }
    const s = setup();
    await s.part("打开日历", 1);
    await s.router.onFinalTranscript("取消");
    await vi.advanceTimersByTimeAsync(400);
    expect(s.actions).toEqual([]);
  });

  it("cancels the countdown even if Esc is released before its deadline", async () => {
    const s = setup();
    await s.part("打开日历", 1);
    s.router.setEscPaused(true);
    s.router.setEscPaused(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.actions).toEqual([]);
  });

  it("takes over with an explicit correction after a timed launch", async () => {
    const s = setup();
    await s.part("打开日历", 1, 100);
    await vi.advanceTimersByTimeAsync(160);
    expect(s.actions).toEqual(["Calendar"]);
    await s.part("打开日历，不对，改成备忘录", 2, 330);
    await vi.advanceTimersByTimeAsync(160);
    expect(s.actions).toEqual(["Calendar", "Notes"]);
    await s.router.onFinalTranscript("打开日历，不对，改成备忘录");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.actions).toEqual(["Calendar", "Notes"]);
  });

  it("replaces a pending indirect launch and keeps only the corrected target", async () => {
    const s = setup();
    await s.part("麻烦你把日历打开", 1);
    await vi.advanceTimersByTimeAsync(85);
    const correction = "麻烦你把日历打开，不对，改成备忘录";
    await s.part(correction, 2);
    await vi.advanceTimersByTimeAsync(159);
    expect(s.actions).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await s.router.onFinalTranscript(correction);
    expect(s.actions).toEqual(["Notes"]);
    expect(s.drafts).toEqual([]);
  });
  it("checks dispatch permission and loop ownership again on expiry", async () => {
    let allowed = true;
    const { loop } = setup();
    const run = vi.fn();
    const router = new LiveTriggerRouter({
      loop,
      platform: "macos",
      instantExecutor: run,
      canDispatchVoice: () => allowed,
    });
    await router.onPartialTranscript("打开日历");
    allowed = false;
    await vi.advanceTimersByTimeAsync(200);
    allowed = true;
    router.onUtteranceStart();
    await router.onPartialTranscript("打开日历");
    Object.assign(loop, { state: "running" });
    await vi.advanceTimersByTimeAsync(200);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("Streaming voice ownership", () => {
  it("splits an unpunctuated app prefix and only submits the suffix after acknowledgement", async () => {
    const s = setup();
    await s.part("打开日历", 1);
    expect(s.actions).toEqual([]);
    await s.part("打开日历查看周五的会议", 2);
    await s.part("打开日历查看周五的会议", 3);
    await s.router.onFinalTranscript("打开日历查看周五的会议");
    expect(s.actions).toEqual(["Calendar"]);
    expect(s.finals).toEqual(["查看周五的会议"]);
    expect(s.drafts).toEqual([]);
    expect(reviseWeekday("打开日历查看周五的会议，不对，改成周四")).toBe(
      "打开日历查看周四的会议",
    );
  });
  it.each([true, false])(
    "waits for a pending receipt before cutting the final prefix (ok=%s)",
    async (ok) => {
      const finals: string[] = [];
      let release!: (ok: boolean) => void;
      const receipt = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const router = new LiveTriggerRouter({
        platform: "macos",
        loop: {
          state: "idle",
          lastActionFinishedAt: 0,
          async submitTask(text) {
            finals.push(text);
            return {
              type: "task.completed",
              taskId: "final",
              kind: "task",
              status: "completed",
              steps: 0,
              totalMs: 0,
              cacheHitRatio: 0,
            };
          },
          async submitPartial() {
            throw new Error("unexpected speculative action");
          },
          async submitScreenWatch() {
            throw new Error("unexpected watch");
          },
          pushLive() {},
        },
        instantExecutor: () => receipt,
      });
      const text = "打开日历，然后查周四的会议";
      await router.onPartialTranscript(text, {
        utterance_id: 1,
        revision: 1,
        audio_end_ms: 200,
        text,
      });
      const partial = router.onPartialTranscript(text, {
        utterance_id: 1,
        revision: 2,
        audio_end_ms: 400,
        text,
      });
      const final = router.onFinalTranscript(text);
      expect(finals).toEqual([]);
      release(ok);
      await Promise.all([partial, final]);
      expect(finals).toEqual([ok ? "查周四的会议" : text]);
    },
  );
  it("retains the complete final request on a failed receipt", async () => {
    const s = setup(false);
    await s.part("打开日历", 1);
    await s.part("打开日历，然后找会议", 2);
    await s.router.onFinalTranscript("打开日历，然后找会议");
    expect(s.finals).toEqual(["打开日历，然后找会议"]);
  });
  it("rejects stale revisions, shrinking audio and transient ASR rewrites", async () => {
    const s = setup();
    await s.part("打开日历，然后按", 2, 270);
    await s.part("打开日历", 2, 500);
    await s.part("打开日历", 3, 265);
    await s.part("打开备忘录", 4, 520);
    await s.part("打开备忘录", 5, 650);
    expect(s.actions).toEqual([]);
    await s.part("打开备忘录", 6, 760);
    expect(s.actions).toEqual(["Notes"]);
  });
  it.each([
    "不要打开日历",
    "输入“打开日历”",
    "如果打开日历会怎样",
    "打开日历？",
    "他说打开计算器",
    "打开日历算了",
    "don't open Calendar",
    "请打开密码",
    "open Calendar and then delete the file",
  ])("blocks unsafe or incomplete speculative input %s", async (text) => {
    const s = setup();
    await s.part(text, 1);
    await s.part(text, 2);
    expect(s.actions).toEqual([]);
    expect(s.drafts).toEqual([]);
  });
  it("routes only the leading app, and never opens a late stale replacement", async () => {
    const s = setup();
    await s.part("打开日历，然后打开备忘录", 1);
    await s.part("打开日历，然后打开备忘录", 2);
    await s.part("打开日历，改成计算器", 3);
    await s.part("打开日历，改成备忘录", 4);
    await vi.waitFor(() => expect(s.actions).toEqual(["Calendar", "Notes"]));
    await s.router.onFinalTranscript("打开日历，改成备忘录");
    expect(s.actions).toEqual(["Calendar", "Notes"]);
  });
  it("cancels an indirect request on withdrawal", async () => {
    const s = setup();
    await s.part("请把日历打开", 1);
    await s.part("不用了", 2);
    await sleep(190);
    expect(s.actions).toEqual([]);
    expect(s.drafts).toEqual([]);
  });
  it("cancels guarded launches on stop, new speech, typed input and final", async () => {
    const s = setup();
    for (const cancel of [
      () => s.router.onStop(),
      () => s.router.onUtteranceStart(),
      () => s.router.onTypedText("hello"),
      () => s.router.onFinalTranscript("取消"),
    ]) {
      await s.part("打开日历，改成备忘录", 1);
      await Promise.resolve(cancel());
    }
    await sleep(205);
    expect(s.actions).toEqual([]);
  });
  it("leaves ordinary visual actions with the existing speculative Fast step", async () => {
    const s = setup();
    await s.part("点击右上角的设置按钮", 1);
    expect(s.drafts).toEqual(["点击右上角的设置按钮"]);
    expect(s.actions).toEqual([]);
  });
  it.each([
    "日历打开了吗",
    "不要把日历打开",
    "输入“麻烦你把日历打开”",
    "如果把日历打开会怎样",
    "可以把日历打开吗？",
    "请把日历或备忘录打开",
    "请把日历打开，还是把备忘录打开",
    "帮我把日历打开，然后删除文件",
    "麻烦你把密码打开",
  ])(
    "leaves unresolved or unsafe text intact for LiveLoop: %s",
    async (text) => {
      const s = setup();
      await s.part(text, 1);
      await s.part(text, 2);
      await s.router.onFinalTranscript(text);
      expect(s.actions).toEqual([]);
      expect(s.finals).toEqual([text]);
    },
  );
  it.each([true, false])(
    "cuts an indirect prefix only after a successful receipt (ok=%s)",
    async (ok) => {
      const s = setup(ok);
      const full = "麻烦你把日历打开，然后查明天的安排";
      await s.part("麻烦你把日历打开", 1);
      await s.part(full, 2);
      await s.router.onFinalTranscript(full);
      expect(s.actions).toEqual(["Calendar"]);
      expect(s.drafts).toEqual([]);
      expect(s.finals).toEqual([ok ? "查明天的安排" : full]);
    },
  );
});

function hostFixture(liveModel?: LiveModelClient) {
  const pair = createInMemoryCompanionTransportPair();
  const actions: LiveCommand[] = [];
  const requests: unknown[] = [];
  const host = new LiveSkydiveHost({
    transport: pair.hostTransport,
    targetOs: "macos",
    settings: {
      mode: "drive",
      provider: liveModel ? "openai-compatible" : "codex-cli",
      voiceMode: "local-live",
      speculativeVoicePrefetch: true,
    },
    voiceConfigResolver: () => ({
      voiceMode: "local-live",
      handsFree: true,
      fallbackTrack: "native",
    }),
    liveModel,
    modelAdapter: liveModel
      ? undefined
      : {
          id: "subscription",
          provider: "codex-cli",
          supportsVision: true,
          model: "sub",
          async *planStream(input) {
            requests.push(input);
            yield 'done "unexpected model call"';
          },
        },
    liveExecutor: {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command) {
        actions.push(command);
        return {
          command,
          ok: true,
          startedAt: Date.now(),
          finishedAt: Date.now(),
        };
      },
    },
  });
  return { pair, host, actions, requests };
}

describe("Live host ASR and subscriptions", () => {
  it.each(["local", "subscription"])(
    "opens a known indirect target once with no %s model call",
    async (provider) => {
      const fetchFn = vi.fn(async () => new Response(null, { status: 500 }));
      const client =
        provider === "local"
          ? new LiveModelClient({
              provider: "openai-compatible",
              baseUrl: "http://127.0.0.1:1234/v1",
              model: "local",
              fetchFn,
            })
          : undefined;
      const { host, actions, requests } = hostFixture(client);
      const transcript = "帮我把计算器调出来";
      try {
        await host.start();
        await host.triggerRouter.onPartialTranscript(transcript);
        await vi.waitFor(() =>
          expect(actions.map((x) => x.args.app)).toEqual(["Calculator"]),
        );
        await host.triggerRouter.onPartialTranscript(transcript);
        await host.triggerRouter.onFinalTranscript(transcript);
        expect(actions).toHaveLength(1);
        expect(fetchFn).not.toHaveBeenCalled();
        expect(requests).toEqual([]);
      } finally {
        await host.stop();
      }
    },
  );
  it("negotiates native snapshots and ignores obsolete, cancelled and duplicate packets", async () => {
    const { host, pair, actions, requests } = hostFixture();
    const client = pair.createCompanionClient();
    const created: unknown[] = [];
    client.on("message", (msg) => {
      if (msg.type === "session.created") created.push(msg.data);
    });
    try {
      await host.start();
      client.connect();
      client.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "test",
        pid: 1234,
        capabilities: [
          "protocol.v1.1",
          "voice_partial_v1",
          "voice.partial_stop_v1",
          "turn_cancel",
          "speech_hold_v2",
          "mic_control",
        ],
      });
      await vi.waitFor(() =>
        expect(created[0]).toMatchObject({ voice_partial_enabled: true }),
      );
      const send = (
        utterance_id: number,
        revision: number,
        text = "打开日历",
      ) =>
        client.sendEnvelope("voice.partial", {
          utterance_id,
          revision,
          text,
          audio_end_ms: revision * 250,
        });
      client.sendEnvelope("voice.speech_onset", { seq: 4, monotonic_ms: 0 });
      send(4, 1);
      send(4, 1);
      send(3, 2);
      client.sendEnvelope("voice.cancel", { utterance_id: 4 });
      send(4, 2);
      send(4, 3);
      await sleep(20);
      expect(actions).toEqual([]);
      client.sendEnvelope("voice.speech_onset", { seq: 5, monotonic_ms: 1000 });
      send(5, 1);
      send(5, 2);
      await vi.waitFor(() =>
        expect(actions.map((x) => x.args.app)).toEqual(["Calendar"]),
      );
      client.sendEnvelope("input.text", {
        source: "voice",
        utterance_id: 5,
        text: "打开日历",
      });
      send(5, 3, "打开日历，改成计算器");
      await sleep(220);
      expect(actions).toHaveLength(1);
      expect(requests).toHaveLength(0);
    } finally {
      await host.stop();
    }
  });
  it("aborts the old Fast stream on a short hold and takes over when the new app arrives", async () => {
    const pair = createInMemoryCompanionTransportPair();
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let aborted = false;
    const calls: string[] = [];
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      targetOs: "macos",
      settings: { mode: "drive", speculativeVoicePrefetch: true },
      liveModel: {
        async *streamFast(_messages, signal) {
          started();
          await new Promise<void>((resolve) =>
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                resolve();
              },
              { once: true },
            ),
          );
          // A badly behaved provider can yield a final stale delta after abort.
          yield 'press "escape"\n';
        },
        async completeSlow() {
          throw new Error("unexpected Slow turn");
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 8192;
        },
      },
      liveExecutor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(command) {
          calls.push(command.raw);
          return { command, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
    });
    try {
      const old = host.loop.submitTask("original task");
      await running;
      await host.triggerRouter.onPartialTranscript("等等");
      expect(aborted).toBe(true);
      expect((await old).status).toBe("superseded");
      await host.triggerRouter.onPartialTranscript("等等，先打开日历");
      expect(calls).toEqual(['open_app "Calendar"']);
    } finally {
      await host.stop();
    }
  });
});
