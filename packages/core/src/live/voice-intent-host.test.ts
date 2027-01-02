import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import type { HostToCompanionMessage } from "../protocol/types.js";
import type {
  IntentScore,
  VoiceIntent,
  VoiceIntentClassifier,
} from "../voice/jev-intent.js";
import { LiveSkydiveHost } from "./host.js";
import type { LiveSkydiveHostOptions } from "./host/types.js";
import { VoiceProgress } from "./voice-progress.js";

const score = (choice: VoiceIntent): IntentScore => ({
  choice,
  calibrated: true,
  confidence: 0.96,
  margin: 0.95,
  reusedTokens: 100,
  promptTokens: 140,
  prefixTokens: 100,
});
let cleanup: LiveSkydiveHost | undefined;
afterEach(async () => {
  await cleanup?.stop();
  cleanup = undefined;
  vi.restoreAllMocks();
});

async function fixture(
  voiceIntent?: LiveSkydiveHostOptions["voiceIntent"],
  spokenRepliesEnabled = false,
  pending?: Promise<void>,
  fail = false,
  onStream?: () => void,
  modelConfigResolver?: LiveSkydiveHostOptions["modelConfigResolver"],
  mode: "guide" | "drive" | "dry-run" = "drive",
  screen: "granted" | "denied" = "granted",
) {
  const synthesized: string[] = [];
  const prefill = vi.fn(async (_messages: unknown, _signal: AbortSignal) => {});
  const pair = createInMemoryCompanionTransportPair();
  const host = (cleanup = new LiveSkydiveHost({
    transport: pair.hostTransport,
    voiceIntent,
    modelConfigResolver,
    settings: { mode, voiceMode: "local-live", spokenRepliesEnabled },
    ttsAdapter: {
      id: "fixture",
      async *synthesizeStream(text) {
        synthesized.push(text);
        yield new Uint8Array(640);
      },
    },
    sttAdapter: {
      id: "fixture",
      async transcribe() {
        throw Error("unexpected STT");
      },
    },
    liveModel: {
      async *streamFast() {
        onStream?.();
        await pending;
        if (fail) throw Error("test stream failed");
        yield 'done "结束"\n';
      },
      async completeSlow() {
        return {
          content:
            '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
          elapsedMs: 1,
        };
      },
      prefill,
      async detectMaxModelLen() {
        return 8192;
      },
    },
    enableHostDirectOpen: false,
    enableLocalScreenCaptureFallback: false,
  }));
  await host.start();
  const client = pair.createCompanionClient();
  const says: Array<{ text: string; speak?: boolean }> = [];
  client.on("message", (msg: HostToCompanionMessage) => {
    if (msg.type === "say") says.push(msg.data);
  });
  client.connect();
  client.sendEnvelope("auth", {
    token: host.authToken,
    protocol_version: 1,
    protocol_minor: 1,
    app_version: "test",
    pid: 1234,
    capabilities: [
      "protocol.v1.1",
      "lease.actuator_epoch",
      "mic_control",
      "turn_cancel",
    ],
  });
  client.sendEnvelope("permissions.status", {
    screen_recording: screen,
    accessibility: "granted",
    microphone: "granted",
    relaunch_required: false,
  });
  const send = (text: string) =>
    client.sendEnvelope("input.text", { source: "voice", text });
  const counters = () => host.getFullDuplexRuntimeSnapshot().voiceTriage;
  const listen = () => {
    client.sendEnvelope("mic.state", { state: "listening" });
    client.sendEnvelope("input.audio.start", {
      sample_rate: 24000,
      until_release: false,
    });
  };
  return {
    host,
    client,
    send,
    counters,
    says,
    synthesized,
    pair,
    prefill,
    listen,
  };
}

describe("voice final intent routing", () => {
  it("resolves a single named app without guessing intent from the phrasing", async () => {
    const { host } = await fixture();
    for (const text of [
      "你可以呃在我的浏览器里面去搜索NBA",
      "呃，你可以帮我呃打开我的浏览器",
      "浏览器帮我调到前面来",
      "不要打开浏览器",
    ]) {
      expect(host.triggerRouter.earlyAppCandidate(text)).toBe("Google Chrome");
    }
    expect(host.triggerRouter.earlyAppCandidate("Chromebook in Chrome")).toBe(
      "Google Chrome",
    );
    for (const text of [
      "帮我搜一下天气",
      "在浏览器里搜索然后发送",
      "open_app Chrome",
      "打开浏览器还是计算器",
      "open Chrome or Calculator",
      "打开终端",
      "open Terminal",
      "打开github",
      "open Gmail",
      "knowledge",
    ]) {
      expect(host.triggerRouter.earlyAppCandidate(text)).toBeUndefined();
    }
  });

  function pendingAppDecision() {
    let resolve!: (open: boolean) => void;
    const shouldOpenApp = vi.fn<
      NonNullable<VoiceIntentClassifier["shouldOpenApp"]>
    >(
      () =>
        new Promise<boolean>((r) => {
          resolve = r;
        }),
    );
    const classify = Object.assign(
      vi.fn<VoiceIntentClassifier>(async () => score("NEW")),
      { shouldOpenApp },
    );
    return { classify, shouldOpenApp, approve: () => resolve(true) };
  }

  it("opens a stable requested app once before the final, only after JEV approval", async () => {
    const { classify, shouldOpenApp, approve } = pendingAppDecision();
    const { client, host } = await fixture(classify);
    const sent: string[] = [];
    client.on("message", (m: HostToCompanionMessage) => {
      if (m.type !== "computer.commands") return;
      sent.push(JSON.stringify(m.data));
      client.sendEnvelope("computer.command.results", {
        cmd_id: m.data.cmd_id,
        ok: true,
        status: "executed",
        lease_epoch: m.data.lease_epoch,
      });
    });
    const partial = (text: string) =>
      client.sendEnvelope("voice.partial_transcript", {
        seq: 1,
        partial_text: text,
      });
    client.sendEnvelope("voice.speech_onset", { seq: 1 });
    const request = "呃，你现在可以帮我打开我的那个呃浏览器";
    partial(request);
    partial(request);
    await vi.waitFor(() => expect(shouldOpenApp).toHaveBeenCalledOnce());
    expect(shouldOpenApp.mock.calls[0]?.slice(0, 2)).toEqual([
      request,
      "Google Chrome",
    ]);
    expect(sent).toEqual([]);
    vi.useFakeTimers();
    try {
      approve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent[0]).toContain('"verb":"open"');
      expect(sent[0]).toContain("Chrome");
      partial(request + "然后搜索一下天气");
      await vi.advanceTimersByTimeAsync(250);
      expect(shouldOpenApp).toHaveBeenCalledOnce();
      expect(classify).not.toHaveBeenCalled();
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
    expect(host.loop.hasActiveTask).toBe(false);
    const finish = vi.fn();
    host.once("turnCompleted", finish);
    client.sendEnvelope("input.text", { source: "voice", text: "打开浏览器" });
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    expect(sent).toHaveLength(1);
  });
  it.each(["revoked", "cancelled", "revised", "stop", "final"] as const)(
    "holds back partial opens on a late approval (%s)",
    async (reason) => {
      const { classify, shouldOpenApp, approve } = pendingAppDecision();
      classify.mockResolvedValue(score("IGNORE"));
      const { client, send } = await fixture(classify);
      const commands: string[] = [];
      client.on("message", (m: HostToCompanionMessage) => {
        if (m.type === "computer.commands") commands.push(m.type);
      });
      const partial = (partial_text: string) =>
        client.sendEnvelope("voice.partial_transcript", {
          seq: 1,
          partial_text,
        });
      partial("打开浏览器");
      await vi.waitFor(() => expect(shouldOpenApp).toHaveBeenCalledOnce());
      if (reason === "revoked")
        client.sendEnvelope("permissions.status", {
          screen_recording: "denied",
          accessibility: "granted",
          microphone: "granted",
          relaunch_required: false,
        });
      if (reason === "cancelled")
        client.sendEnvelope("input.audio.end", {
          sample_rate: 16000,
          commit: false,
        });
      if (reason === "revised") partial("打开浏览器，呃，算了");
      if (reason === "stop") partial("停止");
      if (reason === "final") send("不用了");
      approve();
      await new Promise((r) => setImmediate(r));
      expect(commands).toEqual([]);
    },
  );

  it("cannot use a generic task classifier for an early launch", async () => {
    const classify = vi.fn<VoiceIntentClassifier>(async () => score("NEW"));
    const { client } = await fixture(classify);
    vi.useFakeTimers();
    try {
      client.sendEnvelope("voice.partial_transcript", {
        seq: 1,
        partial_text: "打开浏览器",
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(classify).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("honours model corrections and supplements independently of the keyword rules", async () => {
    const classify = vi
      .fn<VoiceIntentClassifier>()
      .mockResolvedValueOnce(score("CORRECT"))
      .mockResolvedValueOnce(score("SUPPLEMENT"));
    const { host, send } = await fixture(classify);
    vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
    const amend = vi.spyOn(host.loop, "amendActiveTask").mockReturnValue(true);
    const note = vi.spyOn(host.loop, "pushLive").mockImplementation(() => {});
    send("右边绿色那个");
    await vi.waitFor(() => expect(amend).toHaveBeenCalledOnce());
    send("记得写上‘不是我的’");
    await vi.waitFor(() => expect(note).toHaveBeenCalledOnce());
    expect(amend).toHaveBeenCalledOnce();
    expect(note.mock.calls[0]?.[0]).toMatchObject({ wakeWait: false });
  });
  it.each(["isVadActive", "hasInFlightStt"] as const)(
    "defers idle prefill while %s and cancels it before a direct JEV final",
    async (state) => {
      const classify = vi.fn<VoiceIntentClassifier>(async () => score("ASK"));
      const { host, send, prefill } = await fixture(classify);
      host.loop.ledger.appendUser("First request");
      host.loop.ledger.appendAssistant("done");
      host.loop.setCustomInstructions("Be concise");
      const busy = vi.spyOn(host.voice, state, "get").mockReturnValue(true);
      await host.runTurn("Inspect the menu");
      expect(prefill).not.toHaveBeenCalled();
      expect(host.loop.ledger.needsPrefill).toBe(true);
      busy.mockReturnValue(false);
      prefill.mockImplementationOnce(
        (_, signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          ),
      );
      await host.runTurn("Next request");
      expect(prefill).toHaveBeenCalledOnce();
      const signal = prefill.mock.calls[0]![1];
      expect(signal.aborted).toBe(false);
      send("进展怎么样？");
      await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce());
      expect(signal.aborted).toBe(true);
    },
  );

  it("answers repeated ASK in text without steering, resubmitting or synthesizing speech", async () => {
    vi.spyOn(VoiceProgress.prototype, "answer").mockReturnValue(
      "已点击「日历」。",
    );
    const { host, send, says, counters } = await fixture(async () =>
      score("ASK"),
    );
    vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
    const submit = vi.spyOn(host.loop, "submitTask");
    const note = vi.spyOn(host.loop, "pushLive");
    const amend = vi.spyOn(host.loop, "amendActiveTask");
    send("找到了吗？");
    await vi.waitFor(() => expect(says).toHaveLength(1));
    send("现在呢？");
    await vi.waitFor(() => expect(says).toHaveLength(2));
    expect(says.every((x) => x.text && x.speak === false)).toBe(true);
    expect(counters().progress_query).toBe(2);
    expect(submit).not.toHaveBeenCalled();
    expect(amend).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
  });
  it("acknowledges missing evidence on ASK without inventing a result", async () => {
    const { send, says, synthesized, counters } = await fixture(
      async () => score("ASK"),
      true,
    );
    send("现在呢？");
    await vi.waitFor(() => expect(counters().progress_query).toBe(1));
    expect(says.map((s) => s.text)).toEqual([
      "当前没有进行中的任务，需要帮忙直接说就好。",
    ]);
    expect(synthesized).toEqual([says[0]?.text]);
  });
  it("does not announce completion or restart a task when ASK has no receipt", async () => {
    const classify = vi
      .fn<VoiceIntentClassifier>()
      .mockResolvedValue(score("ASK"));
    const { host, send, says, counters } = await fixture(classify);
    await host.runTurn("查找日历", { fromSpeech: true });
    await vi.waitFor(() => expect(says).toHaveLength(1));
    const submit = vi.spyOn(host.loop, "submitTask");
    send("查完了吗？");
    await vi.waitFor(() => expect(counters().progress_query).toBe(1));
    expect(classify.mock.calls[0]?.[0]).toMatchObject({
      goal: "查找日历",
      status: "completed",
    });
    expect(says.map((x) => x.text)).toEqual([
      "结束",
      "上一轮已经结束了，需要继续可以告诉我。",
    ]);
    expect(submit).not.toHaveBeenCalled();
  });
  it("honours spoken replies and filters its own echo before classification", async () => {
    const classifier = vi
      .fn<VoiceIntentClassifier>()
      .mockResolvedValue(score("ASK"));
    vi.spyOn(VoiceProgress.prototype, "answer").mockReturnValue(
      "已找到「日历」，点击没有成功。",
    );
    const { send, says, synthesized } = await fixture(classifier, true);
    send("进展如何");
    await vi.waitFor(() => expect(synthesized).toHaveLength(1));
    expect(says[0]?.text).toBe(synthesized[0]);
    send(synthesized[0]!);
    await new Promise((resolve) => setImmediate(resolve));
    expect(classifier).toHaveBeenCalledOnce();
  });
  it("keeps NEW independent while an active task is running", async () => {
    const { host, send } = await fixture(async () => score("NEW"));
    vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
    const submit = vi.spyOn(host.loop, "submitTask");
    send("帮我看汇率");
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("帮我看汇率", "voice"),
    );
    expect(submit).toHaveBeenCalledOnce();
  });
  it.each(["absent", "unavailable", "timeout"])(
    "uses main's triage when %s",
    async (kind) => {
      const { host, send, counters } = await fixture(
        kind === "absent"
          ? undefined
          : kind === "unavailable"
            ? async () => {
                throw Error("offline");
              }
            : () => new Promise(() => {}),
      );
      vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
      const submit = vi.spyOn(host.loop, "submitTask");
      send("找到了吗？");
      await vi.waitFor(
        () => expect(submit).toHaveBeenCalledWith("找到了吗？", "voice"),
        {
          timeout: 1500,
        },
      );
      expect(counters().new_task).toBe(1);
      expect(counters().progress_query).toBe(0);
    },
  );
  it.each(["disconnect", "screen revocation"])(
    "clears speaking state when %s interrupts classification",
    async (reason) => {
      const pending = vi.fn<VoiceIntentClassifier>(() => new Promise(() => {}));
      const { host, client, send, pair } = await fixture(pending);
      await host.reconfigureVoice({ voiceMode: "push-to-talk" });
      const frame = {
        seq: 1,
        companionSeq: 1,
        frameGen: 1,
        ts: Date.now(),
        jpeg: Uint8Array.of(1),
        width: 100,
        height: 80,
      };
      const route = () => host.triggerRouter.onFrame(frame, 0).action;
      client.sendEnvelope("voice.speech_onset", { seq: 1, monotonic_ms: 1000 });
      expect(route()).toBe("skipped_speaking");
      send("往下滑");
      expect(pending).toHaveBeenCalledOnce();
      if (reason === "screen revocation") {
        client.sendEnvelope("permissions.status", {
          screen_recording: "denied",
          accessibility: "granted",
          microphone: "granted",
          relaunch_required: false,
        });
      } else {
        client.close();
        const next = pair.createCompanionClient();
        next.connect();
        next.sendEnvelope("auth", {
          token: host.authToken,
          protocol_version: 1,
          protocol_minor: 1,
          app_version: "test",
          pid: 1234,
          capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
        });
      }
      expect(host.loop.isSoftPaused).toBe(false);
      await new Promise((resolve) => setImmediate(resolve));
      expect(pending.mock.calls[0]?.[1].aborted).toBe(true);
      expect(route()).toBe("skipped_threshold");
    },
  );
  it.each(["stop", "privacy", "newer final", "disconnect"])(
    "discards a late decision after %s",
    async (reason) => {
      let finish!: (x: IntentScore) => void;
      const classify = vi
        .fn<VoiceIntentClassifier>()
        .mockImplementationOnce(
          () =>
            new Promise((r) => {
              finish = r;
            }),
        )
        .mockResolvedValue(score("IGNORE"));
      const { send, says, client, counters } = await fixture(classify);
      send("现在进度怎么样");
      await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce());
      if (reason === "stop") send("停");
      if (reason === "privacy") {
        client.sendEnvelope("privacy.suppressed", { active: true });
        send("这条不能外发");
      }
      if (reason === "newer final") send("嗯");
      if (reason === "disconnect") client.close();
      await vi.waitFor(() =>
        expect(classify.mock.calls[0]?.[1].aborted).toBe(true),
      );
      finish(score("ASK"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(classify).toHaveBeenCalledTimes(reason === "newer final" ? 2 : 1);
      expect(says).toHaveLength(0);
      expect(counters().progress_query).toBe(0);
    },
  );
  it.each(["NEW", "SUPPLEMENT"] as const)(
    "submits the next goal exactly once after completion (%s)",
    async (intent) => {
      const classify: VoiceIntentClassifier = async () => score(intent);
      const transition = vi
        .fn<NonNullable<VoiceIntentClassifier["transition"]>>()
        .mockResolvedValue({ ...score("NEW"), choice: "AFTER" });
      classify.transition = transition;
      const { host, send } = await fixture(classify);
      await host.runTurn("打开一个应用");
      const submit = vi.spyOn(host.loop, "submitTask");
      send("然后查阅今天的新闻");
      await vi.waitFor(() =>
        expect(submit).toHaveBeenCalledWith("然后查阅今天的新闻", "voice"),
      );
      expect(transition).toHaveBeenCalledTimes(intent === "NEW" ? 0 : 1);
      expect(submit).toHaveBeenCalledOnce();
    },
  );
  it("does not launch an orphan hint or a stale correction when scheduling is unavailable", async () => {
    const classify: VoiceIntentClassifier = async () => score("SUPPLEMENT");
    classify.transition = async () => {
      throw Error("offline");
    };
    const { host, send, says, counters } = await fixture(classify);
    await host.runTurn("打开首页");
    const submit = vi.spyOn(host.loop, "submitTask");
    send("页面角落的小字");
    await vi.waitFor(() => expect(counters().clarify).toBe(1));
    expect(says).toHaveLength(0);
    expect(submit).not.toHaveBeenCalled();
  });
  it.each([
    ["SUPPLEMENT", "NOW", true],
    ["CORRECT", "NOW", true],
    ["NEW", "AFTER", false],
    ["SUPPLEMENT", "CLARIFY", false],
  ] as const)(
    "after a stop, only schedules a fresh actionable final (%s, %s)",
    async (intent, scheduling, start) => {
      let release!: () => void;
      const pending = new Promise<void>((r) => {
        release = r;
      });
      const classify: VoiceIntentClassifier = async () => score(intent);
      const transition = vi
        .fn<NonNullable<VoiceIntentClassifier["transition"]>>()
        .mockResolvedValue({ ...score("NEW"), choice: scheduling });
      classify.transition = transition;
      const { host, send, says, counters } = await fixture(
        classify,
        false,
        pending,
      );
      const original = host.runTurn("打开文件");
      try {
        await vi.waitFor(() => expect(host.loop.hasActiveTask).toBe(true));
        host.stopSession("user_stop");
      } finally {
        release();
      }
      await original;
      const submit = vi.spyOn(host.loop, "submitTask");
      send("重新打开当前文件");
      await vi.waitFor(() =>
        expect(counters()[start ? "new_task" : "clarify"]).toBe(1),
      );
      expect(transition.mock.calls[0]?.[0]).toMatchObject({
        status: "stopped",
        task_ended: true,
      });
      if (start) {
        await vi.waitFor(() =>
          expect(submit).toHaveBeenCalledWith("重新打开当前文件", "voice"),
        );
        expect(submit).toHaveBeenCalledOnce();
      } else {
        expect(submit).not.toHaveBeenCalled();
        expect(says).toHaveLength(0);
      }
    },
  );
  it.each(["complete", "stop", "privacy", "correct", "fail", "joint"] as const)(
    "schedules dependent work only after successful completion (%s)",
    async (action) => {
      let release!: () => void;
      const pending = new Promise<void>((r) => {
        release = r;
      });
      const classify = vi
        .fn<VoiceIntentClassifier>()
        .mockResolvedValueOnce(
          action === "joint"
            ? { ...score("NEW"), transition: "AFTER" }
            : score("NEW"),
        )
        .mockResolvedValueOnce(score("CORRECT"));
      const classifier: VoiceIntentClassifier = classify;
      const transition = vi
        .fn<NonNullable<VoiceIntentClassifier["transition"]>>()
        .mockResolvedValue({ ...score("NEW"), choice: "AFTER" });
      classifier.transition = transition;
      const { host, send, counters, client, says } = await fixture(
        classifier,
        false,
        pending,
        action === "fail",
      );
      const submit = vi.spyOn(host.loop, "submitTask");
      const original = host.runTurn("找到一份报告");
      try {
        await vi.waitFor(() => expect(host.loop.hasActiveTask).toBe(true));
        send("接着把它转成 PDF");
        await vi.waitFor(() => expect(counters().queue_task).toBe(1));
        expect(says).toHaveLength(0);
        expect(submit).toHaveBeenCalledTimes(1);
        expect(host.loop.activeGoalAmendments).toHaveLength(0);
        if (action === "privacy")
          client.sendEnvelope("privacy.suppressed", { active: true });
        if (action === "stop") host.stopSession("user_stop");
        if (action === "correct") {
          send("换一个文件");
          await vi.waitFor(() => expect(counters().hard_steer).toBe(1));
        }
        await new Promise((r) => setImmediate(r));
      } finally {
        release();
      }
      const result = await original;
      expect(transition).toHaveBeenCalledTimes(action === "joint" ? 0 : 1);
      if (action === "complete" || action === "joint") {
        expect(result.ok).toBe(true);
        await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
        expect(submit).toHaveBeenLastCalledWith("接着把它转成 PDF", "voice");
      } else {
        await new Promise((r) => setImmediate(r));
        expect(submit).toHaveBeenCalledTimes(1);
        expect(says).toHaveLength(0);
      }
    },
  );
  it("reconciles a task finishing during the transition decision", async () => {
    let release!: () => void;
    let decide!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const decision = new Promise<void>((r) => {
      decide = r;
    });
    const classify: VoiceIntentClassifier = async () => score("NEW");
    const secondary = vi.fn<NonNullable<VoiceIntentClassifier["transition"]>>(
      async () => {
        await decision;
        return { ...score("NEW"), choice: "AFTER" as const };
      },
    );
    classify.transition = secondary;
    let started!: () => void;
    const streaming = new Promise<void>((r) => {
      started = r;
    });
    const { host, send } = await fixture(
      classify,
      false,
      pending,
      false,
      started,
    );
    const original = host.runTurn("打开编辑器");
    await streaming;
    const submit = vi.spyOn(host.loop, "submitTask");
    send("写一份周报");
    await vi.waitFor(() => expect(secondary).toHaveBeenCalledOnce());
    release();
    await original;
    decide();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith("写一份周报", "voice");
  });
  it.each([
    ["停止", "final"],
    ["别动！", "final"],
    ["取消任务", "final"],
    ["停", "partial"],
    ["停", "companion"],
    ["啊，不是，赶紧把道具吃了。", "jev"],
    ["不要关闭麦克风", "jev"],
  ] as const)(
    "stops work but keeps listening after %s (%s)",
    async (text, source) => {
      const classify = vi.fn<VoiceIntentClassifier>(async ({ utterance }) =>
        utterance === text
          ? {
              ...score("STOP"),
              calibrated: false,
              confidence: 0.61,
              margin: 0.38,
            }
          : { ...score("NEW"), transition: "NOW" as const },
      );
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { host, send, counters, client, listen } = await fixture(
        classify,
        false,
        pending,
      );
      listen();
      const messages: string[] = [];
      client.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "turn.cancel") messages.push("cancel");
        if (msg.type === "mic.control") messages.push(msg.data.action);
      });
      const original = host.runTurn("打开日历");
      try {
        await vi.waitFor(() => expect(host.loop.hasActiveTask).toBe(true));
        if (source === "partial") {
          host.voice.handleStopPartial(text);
          host.voice.handleStopPartial(text);
        } else if (source === "companion") {
          for (const partial_text of [text, text + "。"])
            client.sendEnvelope("voice.partial_transcript", {
              seq: 1,
              partial_text,
            });
        } else {
          send(text);
        }
        await vi.waitFor(() => expect(counters().stop).toBe(1));
      } finally {
        release();
      }
      expect((await original).status).toBe("cancelled");
      expect(classify).toHaveBeenCalledTimes(source === "jev" ? 1 : 0);
      expect(messages).toEqual(["cancel"]);
      expect(host.voice.isRecording).toBe(true);
      expect(counters().new_task).toBe(0);
      send("打开计算器");
      await vi.waitFor(() => expect(counters().new_task).toBe(1));
    },
  );

  it.each(["退出语音模式", "关闭麦克风。", "结束语音", "stop listening"])(
    "ends listening only on an explicit voice exit such as %s",
    async (text) => {
      const classify = vi.fn<VoiceIntentClassifier>(async () => score("NEW"));
      const { host, send, client, listen } = await fixture(classify);
      listen();
      const actions: string[] = [];
      client.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "mic.control") actions.push(msg.data.action);
      });
      send(text);
      expect(actions).toEqual(["stop"]);
      expect(host.voice.isRecording).toBe(false);
      expect(classify).not.toHaveBeenCalled();
    },
  );

  it("guards uncalibrated low-confidence IGNORE and post-complete CLARIFY without breaking confident drops", async () => {
    const classify = vi
      .fn<VoiceIntentClassifier>()
      .mockResolvedValueOnce({
        ...score("IGNORE"),
        calibrated: false,
        confidence: 0.54,
        margin: 0.3,
      })
      .mockResolvedValueOnce({
        ...score("IGNORE"),
        calibrated: false,
        confidence: 0.54,
        margin: 0.3,
      })
      .mockResolvedValueOnce({
        ...score("IGNORE"),
        calibrated: false,
        confidence: 0.96,
        margin: 0.9,
      })
      .mockResolvedValueOnce({
        ...score("SUPPLEMENT"),
        calibrated: false,
        confidence: 0.72,
        margin: 0.44,
        transition: "CLARIFY",
      });
    const { host, send, counters } = await fixture(classify);
    await host.runTurn("开始玩");
    const submit = vi.spyOn(host.loop, "submitTask");

    // Low-confidence uncalibrated IGNORE on an explicit desktop action recovers instead of dropping.
    send("帮我打开浏览器搜索新闻");
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("帮我打开浏览器搜索新闻", "voice"),
    );
    await vi.waitFor(() => expect(host.loop.hasActiveTask).toBe(false));

    // Low-confidence uncalibrated IGNORE on ambient chatter stays dropped (never escalates to GUI).
    send("今天中午吃什么呀");
    await vi.waitFor(() => expect(counters().drop).toBe(1));
    expect(submit).toHaveBeenCalledTimes(1);

    // High-confidence uncalibrated IGNORE still drops background chatter.
    send("旁边人在聊别的事");
    await vi.waitFor(() => expect(counters().drop).toBe(2));
    expect(submit).toHaveBeenCalledTimes(1);

    // Post-completion uncalibrated low-confidence SUPPLEMENT/CLARIFY on an actionable utterance runs.
    send("去顶问号方块");
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("去顶问号方块", "voice"),
    );
    expect(submit).toHaveBeenCalledTimes(2);
  });
  it("routes idle uncalibrated JEV ASK on conversational questions to new_task while dropping fillers and preserving bare progress queries", async () => {
    const classify = vi
      .fn<VoiceIntentClassifier>()
      .mockResolvedValueOnce({
        ...score("ASK"),
        calibrated: false,
        confidence: 0.45,
        margin: 0.12,
      })
      .mockResolvedValueOnce({
        ...score("ASK"),
        calibrated: false,
        confidence: 0.5,
        margin: 0.2,
      })
      .mockResolvedValueOnce({
        ...score("ASK"),
        calibrated: false,
        confidence: 0.47,
        margin: 0.15,
      })
      .mockResolvedValueOnce({
        ...score("ASK"),
        calibrated: false,
        confidence: 0.56,
        margin: 0.29,
      });
    const { host, send, counters } = await fixture(classify);
    const submit = vi.spyOn(host.loop, "submitTask");

    // 1. Ambient filler misclassified as low-confidence uncalibrated ASK drops silently.
    send("好的");
    await vi.waitFor(() => expect(counters().drop).toBe(1));
    expect(submit).not.toHaveBeenCalled();

    // 2. Explicit bare idle progress query stays on progress_query (no spurious VLM turn).
    send("现在呢？");
    await vi.waitFor(() => expect(counters().progress_query).toBe(1));
    expect(submit).not.toHaveBeenCalled();

    // 3. Conversational question while idle goes to new_task.
    send("你还在听我说话吗？");
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("你还在听我说话吗？", "voice"),
    );
    await vi.waitFor(() => expect(host.loop.hasActiveTask).toBe(false));

    // 4. Low-confidence uncalibrated ASK right after completion on a conversational question also goes to new_task.
    send("什么叫没有能确认的操作结果？");
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("什么叫没有能确认的操作结果？", "voice"),
    );
    expect(counters().progress_query).toBe(1);
  });
  it("promotes a mid-speech steer to a new task when the previous task finishes during classification", async () => {
    let releaseTask!: () => void;
    let releaseClassify!: (value: IntentScore) => void;
    const pendingTask = new Promise<void>((r) => {
      releaseTask = r;
    });
    const classify: VoiceIntentClassifier = () =>
      new Promise<IntentScore>((r) => {
        releaseClassify = r;
      });
    let started!: () => void;
    const streaming = new Promise<void>((r) => {
      started = r;
    });
    const { host, send } = await fixture(
      classify,
      false,
      pendingTask,
      false,
      started,
    );
    const original = host.runTurn("先向右走");
    await streaming;
    const submit = vi.spyOn(host.loop, "submitTask");
    send("然后跳起来顶方块");
    await vi.waitFor(() => expect(releaseClassify).toBeDefined());
    releaseTask();
    await original;
    releaseClassify(score("SUPPLEMENT"));
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("然后跳起来顶方块", "voice"),
    );
  });
});

describe("automatic voice routing", () => {
  function requestBody(init?: RequestInit) {
    if (typeof init?.body !== "string")
      throw Error("expected JSON classifier request");
    return JSON.parse(init.body);
  }
  const result = (choice: string) =>
    Response.json({
      answers: {
        intent: { choice, calibrated: true, confidence: 0.94, margin: 0.89 },
      },
      usage: { completion_tokens: 0 },
    });
  function setup(fetchFn: typeof fetch, enabled = true) {
    const config = {
      provider: "openai-compatible" as const,
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "selected-model",
      apiKey: "fixture",
      supportsVision: true,
      fetchFn,
    };
    return {
      config,
      start: (
        screen: "granted" | "denied" = "granted",
        mode: "drive" | "dry-run" = "drive",
      ) =>
        fixture(
          enabled ? undefined : false,
          false,
          undefined,
          false,
          undefined,
          () => config,
          mode,
          screen,
        ),
    };
  }
  it("shows permission guidance for spoken actions without screen access or JEV", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 404 }),
    );
    const { host, send, says, client } = await setup(fetchFn).start("denied");
    const blocked = vi.fn();
    host.on("permissionBlocked", blocked);
    const submit = vi.spyOn(host.loop, "submitTask");
    const messages: string[] = [];
    client.on("message", (msg: HostToCompanionMessage) =>
      messages.push(msg.type),
    );
    send("Open Calculator");
    await vi.waitFor(() =>
      expect(blocked).toHaveBeenCalledWith(
        expect.objectContaining({
          missing: ["screen_recording"],
          source: "voice",
        }),
      ),
    );
    expect(messages).toContain("user.caption");
    expect(says).toContainEqual({
      text: expect.stringContaining("Screen Recording"),
      speak: false,
    });
    expect(submit).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it.each([
    ["drive", "What is a rainbow?"],
    ["dry-run", "Open Calculator"],
  ] as const)(
    "allows a screenless %s voice turn with local chat fallback",
    async (mode, text) => {
      const fetchFn = vi.fn<typeof fetch>(
        async () => new Response(null, { status: 404 }),
      );
      const { host } = await setup(fetchFn).start("denied", mode);
      const submit = vi.spyOn(host.loop, "submitTask");
      const turn = await host.runTurn(text, { fromSpeech: true });
      expect(turn.cancelledReason).not.toBe("voice_cancelled");
      expect(submit).toHaveBeenCalledOnce();
      expect(fetchFn).toHaveBeenCalledOnce();
    },
  );

  it("probes without a transcript and routes a final with one joint request", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const body = requestBody(init);
      if (body.options.kv_cache.prepare) return Response.json({});
      return result(body.state.utterance ? "ASK" : "IGNORE");
    });
    const { host, send, counters } = await setup(fetchFn).start();
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(5));
    const [url, opts] = fetchFn.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8080/v1/classifier");
    expect(opts?.redirect).toBe("error");
    expect(new Headers(opts?.headers).get("authorization")).toBe(
      "Bearer fixture",
    );
    for (const [, req] of fetchFn.mock.calls) {
      const body = requestBody(req);
      expect(body.model).toBe("selected-model");
      expect(body.state).toMatchObject({ goal: "", utterance: "" });
    }
    vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
    send("进展怎么样？");
    await vi.waitFor(() => expect(counters().progress_query).toBe(1));
    expect(fetchFn).toHaveBeenCalledTimes(6);
    const body = requestBody(fetchFn.mock.calls[5]![1]);
    expect(body.questions.intent.criteria).toHaveProperty("NEW_NOW");
    expect(body.state.utterance).toBe("进展怎么样？");
    send("停");
    await vi.waitFor(() => expect(counters().stop).toBe(1));
    expect(fetchFn).toHaveBeenCalledTimes(6);
  });
  function mockJev(choice: string, confidence = 0.97, calibrated = false) {
    return vi.fn<typeof fetch>(async (_url, init) => {
      const { model, state, options } = requestBody(init);
      if (options.kv_cache.prepare) return Response.json({});
      if (calibrated) return result(state.utterance ? choice : "IGNORE");
      return Response.json({
        model,
        calibration: { calibrated: false, key: "uncalibrated" },
        answers: {
          intent: {
            choice: state.utterance ? choice : "IGNORE",
            calibrated: false,
            confidence,
            margin: 0.7,
          },
        },
        usage: { completion_tokens: 0 },
      });
    });
  }

  const browser = "呃，你可以帮我呃打开我的浏览器，然后去呃帮我搜索";
  it.each([
    ["127.0.0.1", browser, "OPEN", 0.97, "raw", "Google Chrome"],
    ["192.168.1.2", "把浏览器调到前台吧", "OPEN", 0.97, "raw", "Google Chrome"],
    ["192.168.1.2", "帮我打开计算器", "OPEN", 0.97, "raw", null],
    [
      "127.0.0.1",
      "把计算器调到前面来",
      "OPEN",
      0.94,
      "calibrated",
      "Calculator",
    ],
    ["127.0.0.1", browser, "OPEN", 0.6, "raw", null],
    ["127.0.0.1", "打开浏览器", "WAIT", 0.99, "raw", null],
    ["127.0.0.1", "你说打开浏览器", "MENTION", 0.99, "raw", null],
    ["127.0.0.1", "打开浏览器，呃，算了", "CANCEL", 0.99, "raw", null],
    ["127.0.0.1", "打开浏览器", "NEW_NOW", 0.99, "raw", null],
  ] as const)(
    "local JEV on %s for %s scores %s at %s (%s) and opens %s",
    async (address, text, choice, confidence, calibration, expected) => {
      const fetchFn = mockJev(choice, confidence, calibration === "calibrated");
      const { config, start } = setup(fetchFn);
      config.baseUrl = `http://${address}:8080/v1`;
      const { client } = await start();
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(5));
      const commands: string[] = [];
      client.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "computer.commands")
          commands.push(...msg.data.cmds.map((cmd) => cmd.line));
      });
      client.sendEnvelope("voice.partial_transcript", {
        seq: 1,
        partial_text: text,
      });
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(6));
      const body = requestBody(fetchFn.mock.calls[5]![1]);
      expect(body.state.utterance).toBe(text);
      expect(body.state.app).toBeTruthy();
      expect(body.questions.intent.criteria).toHaveProperty("OPEN");
      await new Promise((resolve) => setImmediate(resolve));
      expect(commands).toEqual(
        expected ? [expect.stringContaining(expected)] : [],
      );
    },
  );

  it("uses raw loopback JEV by default without calling chat and honors strict mode", async () => {
    const fetchFn = mockJev("ASK", 0.8);
    const { config, start } = setup(fetchFn);
    const { host, send, counters } = await start();
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(5));
    vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
    send("进度如何？");
    await vi.waitFor(() => expect(counters().progress_query).toBe(1));
    expect(fetchFn).toHaveBeenCalledTimes(6);
    for (const [url] of fetchFn.mock.calls)
      expect(url).toBe(config.baseUrl + "/classifier");
    await host.stop();
    fetchFn.mockClear();
    const strict = await fixture(
      "strict",
      false,
      undefined,
      false,
      undefined,
      () => config,
    );
    await new Promise((resolve) => setImmediate(resolve));
    strict.send("进度如何？");
    await vi.waitFor(() => expect(strict.counters().new_task).toBe(1));
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it.each(["missing", "incomplete raw profile", "network", "disabled"])(
    "keeps unbound turns local when discovery is %s",
    async (kind) => {
      const fetchFn = vi.fn<typeof fetch>(async () => {
        if (kind === "network") throw new Error("offline");
        if (kind === "missing") return new Response(null, { status: 404 });
        return Response.json({
          answers: {
            intent: {
              choice: "ASK",
              calibrated: false,
              confidence: 1,
              margin: 1,
            },
          },
          usage: { completion_tokens: 0 },
        });
      });
      const { host, send, counters } = await setup(
        fetchFn,
        kind !== "disabled",
      ).start();
      vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
      const submit = vi.spyOn(host.loop, "submitTask");
      await new Promise((r) => setImmediate(r));
      send("进度怎么样？");
      await vi.waitFor(() => expect(counters().new_task).toBe(1));
      await vi.waitFor(() =>
        expect(submit).toHaveBeenCalledWith("进度怎么样？", "voice"),
      );
      expect(fetchFn).toHaveBeenCalledTimes(kind === "disabled" ? 0 : 1);
      if (kind !== "disabled")
        expect(requestBody(fetchFn.mock.calls[0]![1]).state.utterance).toBe("");
    },
  );
  it("does not probe a text-only host until voice is enabled", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 404 }),
    );
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const { config } = setup(fetchFn);
    const host = (cleanup = new LiveSkydiveHost({
      transport: hostTransport,
      modelConfigResolver: () => config,
      settings: { voiceMode: "off" },
    }));
    await host.start();
    await new Promise((r) => setImmediate(r));
    expect(fetchFn).not.toHaveBeenCalled();
    await host.reconfigureVoice({ voiceMode: "push-to-talk" });
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
    await host.reconfigureVoice({ voiceMode: "off" });
    await host.reconfigureModelAdapter();
    await new Promise((r) => setImmediate(r));
    expect(fetchFn).toHaveBeenCalledOnce();
  });
  it("does not install a late probe after a model change or forward a final to the old service", async () => {
    let resolve!: (r: Response) => void;
    const slow = new Promise<Response>((r) => {
      resolve = r;
    });
    const fetchFn = vi.fn<typeof fetch>(async () => slow);
    const { config, start } = setup(fetchFn);
    const { host, send, counters } = await start();
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
    config.baseUrl = "https://other.example/v1";
    await host.reconfigureModelAdapter();
    expect(fetchFn.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    resolve(result("ASK"));
    await new Promise((r) => setImmediate(r));
    vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
    const submit = vi.spyOn(host.loop, "submitTask");
    send("现在呢？");
    await vi.waitFor(() => expect(counters().new_task).toBe(1));
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("现在呢？", "voice"),
    );
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});

describe("feedback during a pending foreground request", () => {
  async function blocked(
    classify?: VoiceIntentClassifier,
    fetchFn?: typeof fetch,
    mode: "guide" | "drive" = "drive",
  ) {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = vi.fn();
    const env = await fixture(
      classify,
      true,
      pending,
      false,
      started,
      fetchFn
        ? () => ({
            provider: "openai-compatible",
            baseUrl: "http://127.0.0.1:8080/v1",
            model: "fixture",
            apiKey: "fixture",
            supportsVision: true,
            fetchFn,
          })
        : undefined,
      mode,
    );
    const submit = vi.spyOn(env.host.loop, "submitTask");
    const original = env.host.runTurn("整理报告");
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    return {
      ...env,
      submit,
      finish: async () => {
        release();
        await original;
      },
    };
  }

  it("treats a visible target challenge as a correction and replies immediately", async () => {
    const f = await blocked(async () => score("SUPPLEMENT"));
    try {
      f.send("现在页面上不已经有了吗？");
      await vi.waitFor(() => expect(f.says[0]?.text).toContain("重新核对"));
      expect(f.host.loop.activeGoalAmendments).toEqual([
        "现在页面上不已经有了吗？",
      ]);
      expect(f.submit).toHaveBeenCalledOnce();
      expect(f.counters().hard_steer).toBe(1);
    } finally {
      await f.finish();
    }
  });
  it("retains a newly specified click destination instead of consuming it as a single hint", async () => {
    const f = await blocked(async () => score("SUPPLEMENT"));
    try {
      f.send("说是点击working文件夹下面的LEV eight。");
      await vi.waitFor(() =>
        expect(f.host.loop.activeGoalAmendments).toEqual([
          "说是点击working文件夹下面的LEV eight。",
        ]),
      );
      expect(f.submit).toHaveBeenCalledOnce();
    } finally {
      await f.finish();
    }
  });
  it("answers strategy questions through text only, without steering or dispatching a command", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [
          { message: { content: "我会先核对报告里的数据，再整理结论。" } },
        ],
      }),
    );
    const f = await blocked(async () => score("ASK"), fetchFn);
    try {
      f.send("你现在的策略是什么呀？");
      await vi.waitFor(() => expect(f.says[0]?.text).toContain("核对报告"));
      expect(f.submit).toHaveBeenCalledOnce();
      expect(f.host.loop.activeGoalAmendments).toEqual([]);
      const raw = fetchFn.mock.calls[0]?.[1]?.body;
      if (typeof raw !== "string") throw Error("expected JSON request");
      const body = JSON.parse(raw);
      expect(body.tools).toBeUndefined();
      expect(body.messages[1].content).toContain("整理报告");
      expect(JSON.stringify(body)).not.toContain("image_url");
    } finally {
      await f.finish();
    }
  });

  it("discards a stale explanation when a newer question arrives", async () => {
    let finish!: (res: Response) => void;
    const fetchFn = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const f = await blocked(async () => score("ASK"), fetchFn);
    try {
      f.send("你现在玩游戏的策略是什么呀？");
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
      f.send("现在进度如何？");
      await vi.waitFor(() => expect(f.says).toHaveLength(1));
      expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      finish(
        Response.json({ choices: [{ message: { content: "过期回答" } }] }),
      );
      await new Promise((r) => setImmediate(r));
      expect(f.says).toHaveLength(1);
      expect(f.says[0]?.text).not.toContain("过期");
    } finally {
      await f.finish();
    }
  });

  it("answers a progress query before the first receipt without restarting or claiming success", async () => {
    const f = await blocked(async () => score("ASK"));
    try {
      f.send("进展如何？");
      await vi.waitFor(() => expect(f.counters().progress_query).toBe(1));
      expect(f.says).toHaveLength(1);
      expect(f.says[0]?.text).not.toMatch(/完成|成功|报告/);
      expect(f.synthesized).toHaveLength(1);
      expect(f.submit).toHaveBeenCalledOnce();
      expect(f.host.loop.hasActiveTask).toBe(true);
    } finally {
      await f.finish();
    }
  });

  it("stays quiet during slow inference until the agent actually speaks", async () => {
    const f = await blocked(async () => score("ASK"));
    try {
      await new Promise((resolve) => setTimeout(resolve, 2100));
      expect(f.says).toHaveLength(0);
      expect(f.synthesized).toHaveLength(0);
      expect(f.host.loop.hasActiveTask).toBe(true);
    } finally {
      await f.finish();
    }
    expect(f.says.map((x) => x.text)).toEqual(["结束"]);
  });

  it.each([
    ["ASK", "progress_query", "drive"],
    ["ASK", "progress_query", "guide"],
    ["SUPPLEMENT", "soft_steer", "drive"],
    ["CORRECT", "hard_steer", "drive"],
    ["ASK\nclick 1 1", "hard_steer", "drive"],
  ] as const)(
    "preserves the same task on %s (%s in %s) without JEV",
    async (choice, decision, mode) => {
      const fetchFn = vi.fn<typeof fetch>(async (url) =>
        typeof url === "string" && url.endsWith("/classifier")
          ? new Response(null, { status: 503 })
          : Response.json({ choices: [{ message: { content: choice } }] }),
      );
      const f = await blocked(undefined, fetchFn, mode);
      try {
        f.send("这句话由模型决定用途");
        await vi.waitFor(() =>
          expect(Object.values(f.counters()).some((n) => n > 0)).toBe(true),
        );
        expect(f.counters()[decision]).toBe(1);
        expect(f.submit).toHaveBeenCalledOnce();
        expect(f.host.loop.hasActiveTask).toBe(true);
        expect(f.host.loop.activeGoalAmendments).toHaveLength(
          decision === "hard_steer" ? 1 : 0,
        );
        expect(f.says).toHaveLength(choice === "ASK" ? 1 : 0);
      } finally {
        await f.finish();
      }
    },
  );

  it("routes an active follow-up through chat if a 200 probe lacks the raw model and profile", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (url) =>
      typeof url === "string" && url.endsWith("/classifier")
        ? Response.json({
            answers: {
              intent: {
                choice: "NEW_NOW",
                calibrated: false,
                confidence: 1,
                margin: 1,
              },
            },
            usage: { completion_tokens: 0 },
          })
        : Response.json({ choices: [{ message: { content: "ASK" } }] }),
    );
    const f = await blocked(undefined, fetchFn);
    try {
      f.send("有进展吗？");
      await vi.waitFor(() => expect(f.counters().progress_query).toBe(1));
      expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
        "http://127.0.0.1:8080/v1/classifier",
        "http://127.0.0.1:8080/v1/chat/completions",
      ]);
      expect(f.submit).toHaveBeenCalledOnce();
      expect(f.says).toHaveLength(1);
    } finally {
      await f.finish();
    }
  });

  it.each(["stop", "privacy", "screen revocation", "mic mute", "timeout"])(
    "aborts a local follow-up on %s and rejects a late model answer",
    async (reason) => {
      let release!: (value: Response) => void;
      const pending = new Promise<Response>((r) => {
        release = r;
      });
      const fetchFn = vi.fn<typeof fetch>(async (url) =>
        typeof url === "string" && url.endsWith("/classifier")
          ? new Response(null, { status: 404 })
          : pending,
      );
      const f = await blocked(undefined, fetchFn);
      try {
        f.send("最近的进展呢");
        await vi.waitFor(() =>
          expect(
            fetchFn.mock.calls.some(
              ([url]) =>
                typeof url === "string" && url.endsWith("/chat/completions"),
            ),
          ).toBe(true),
        );
        const init = fetchFn.mock.calls.at(-1)?.[1];
        expect(init?.redirect).toBe("error");
        expect(init?.body).not.toContain("image_url");
        if (reason === "stop") f.send("停");
        if (reason === "screen revocation") {
          f.client.sendEnvelope("permissions.status", {
            screen_recording: "denied",
            accessibility: "granted",
            microphone: "granted",
            relaunch_required: false,
          });
        }
        if (reason === "mic mute") {
          f.client.sendEnvelope("mic.state", { state: "muted" });
          f.send("静音期间不得发送");
        }
        if (reason === "privacy") {
          f.client.sendEnvelope("privacy.suppressed", { active: true });
          f.send("隐私期间不得发送");
        }
        await vi.waitFor(() => expect(init?.signal?.aborted).toBe(true), {
          timeout: 2250,
        });
        release(
          Response.json({ choices: [{ message: { content: "NEW_NOW" } }] }),
        );
        await new Promise((resolve) => setImmediate(resolve));
        expect(f.submit).toHaveBeenCalledOnce();
        expect(f.counters().stop).toBe(reason === "stop" ? 1 : 0);
        expect(f.counters().hard_steer).toBe(reason === "timeout" ? 1 : 0);
        expect(
          fetchFn.mock.calls.filter(
            ([url]) =>
              typeof url === "string" && url.endsWith("/chat/completions"),
          ),
        ).toHaveLength(1);
        expect(f.counters().new_task).toBe(0);
      } finally {
        await f.finish();
      }
    },
  );
});
