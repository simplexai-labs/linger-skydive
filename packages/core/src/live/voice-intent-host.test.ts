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
import { askForControl, goalRequirement } from "./task-policy.js";
import { VoiceProgress } from "./voice-progress.js";

const score = (choice: VoiceIntent): IntentScore => ({
  choice,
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
  voiceIntent?: VoiceIntentClassifier | false,
  spokenRepliesEnabled = false,
  pending?: Promise<void>,
  fail = false,
  onStream?: () => void,
  modelConfigResolver?: LiveSkydiveHostOptions["modelConfigResolver"],
) {
  const synthesized: string[] = [];
  const pair = createInMemoryCompanionTransportPair();
  const host = (cleanup = new LiveSkydiveHost({
    transport: pair.hostTransport,
    voiceIntent,
    modelConfigResolver,
    settings: { mode: "drive", voiceMode: "local-live", spokenRepliesEnabled },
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
      async prefill() {},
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
    capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
  });
  client.sendEnvelope("permissions.status", {
    screen_recording: "granted",
    accessibility: "granted",
    microphone: "granted",
    relaunch_required: false,
  });
  const send = (text: string) =>
    client.sendEnvelope("input.text", { source: "voice", text });
  const counters = () => host.getFullDuplexRuntimeSnapshot().voiceTriage;
  return { host, client, send, counters, says, synthesized, pair };
}

describe("voice final intent routing", () => {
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
  it("keeps an ASK with no evidence silent even when speech is enabled", async () => {
    const { send, says, synthesized, counters } = await fixture(
      async () => score("ASK"),
      true,
    );
    send("现在呢？");
    await vi.waitFor(() => expect(counters().progress_query).toBe(1));
    expect(says).toHaveLength(0);
    expect(synthesized).toHaveLength(0);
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
    expect(says.map((x) => x.text)).toEqual(["结束"]);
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
      start: () =>
        fixture(
          enabled ? undefined : false,
          false,
          undefined,
          false,
          undefined,
          () => config,
        ),
    };
  }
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
  it.each(["missing", "uncalibrated", "network", "disabled"])(
    "keeps main triage without sending user text when discovery is %s",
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

describe("Paused click clarification", () => {
  async function setup(
    voiceIntent: VoiceIntentClassifier | false = false,
    nowMs = Date.now,
    labels?: readonly string[],
    question = "你是指 Login 吗？",
    goal = "点击页面上loin。",
  ) {
    const pair = createInMemoryCompanionTransportPair();
    const issued: string[] = [];
    const decisions: unknown[] = [];
    const prompts: string[] = [];
    let fast = 0;
    let slow = 0;
    const host = (cleanup = new LiveSkydiveHost({
      transport: pair.hostTransport,
      nowMs,
      settings: { mode: "drive", spokenRepliesEnabled: false },
      storagePath: ":memory:",
      logger: {
        info(event, data) {
          if (event === "skydive.voice.triage") decisions.push(data);
        },
        warn() {},
        error() {},
      },
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      voiceIntent,
      params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 1 },
      liveModel: {
        async *streamFast(messages) {
          const content = messages.at(-1)?.content;
          const text =
            typeof content === "string"
              ? content
              : (content
                  ?.map((p) => (p.type === "text" ? p.text : ""))
                  .join(" ") ?? "");
          prompts.push(text);
          fast++;
          if (fast === 1)
            yield `say ${JSON.stringify(question)}\ndone "asked for clarification"\n`;
          else if (text.includes("Live user updates:"))
            yield 'click 40 40\ndone "clicked"\n';
          else yield 'say "answer"\ndone "answered"\n';
        },
        async completeSlow() {
          slow++;
          return {
            content: JSON.stringify(
              slow === 1
                ? {
                    goal_met: false,
                    keep_running: false,
                    reason: "needs_clarification",
                    user_reply: question,
                    candidate_labels: labels,
                  }
                : { goal_met: true, keep_running: false },
            ),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 16000;
        },
      },
    }));
    const frame = (seq: number) =>
      host.frameStore.ingestCompanionFrame(
        {
          seq,
          frame_gen: 1,
          display_id: 1,
          width: 1280,
          height: 720,
          scale: 1,
          active_display_rect: [0, 0, 1280, 720],
          displays: [],
          cursor: { x: 1, y: 2 },
          capture_monotonic_ms: seq * 10,
        },
        new Uint8Array([255, 216, seq, 255, 217]),
      );
    await host.start();
    const client = pair.createCompanionClient();
    // Use the real executor so replies populate the host's echo state.
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "say" && msg.data.text === question) issued.push("say");
      if (msg.type !== "computer.commands") return;
      issued.push(...msg.data.cmds.map((cmd) => cmd.verb));
      queueMicrotask(() => {
        client.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
        });
      });
    });
    client.connect();
    client.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "test",
      pid: 1234,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    client.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    frame(1);
    const result = await host.runTurn(goal, {
      fromSpeech: !!voiceIntent,
    });
    expect(result).toMatchObject({
      status: "paused",
      reason: "needs_clarification",
      ok: false,
    });
    expect(issued).toEqual(["say"]);
    return { host, frame, issued, prompts, client, decisions };
  }

  it.each([
    [false, "Login", 500],
    [true, "Login", 500],
    [false, "OK", 9500],
    [false, "X", 9500],
    ["fallback", "OK", 9500],
  ] as const)(
    "accepts a spoken label after a real reply (classifier=%s, %s after %d ms)",
    async (intent, label, delay) => {
      let now = Date.now();
      const { frame, client, issued, prompts } = await setup(
        intent
          ? async () => {
              if (intent === "fallback") throw new Error("intent unavailable");
              return score("CORRECT");
            }
          : false,
        () => now,
        [label],
        "Did you mean " + label + "?",
      );
      now += delay;
      frame(2);
      client.sendEnvelope("input.text", { source: "voice", text: label });
      await vi.waitFor(() => expect(issued).toEqual(["say", "click"]));
      expect(prompts[1]).toContain(
        "Live user updates: " + JSON.stringify(label),
      );
    },
  );

  it.each([
    ["Did you mean Login?", 500, "tts_echo"],
    ["Logi", 500, "tts_echo"],
    ["OK", 30001, "ambient_backchannel"],
  ] as const)(
    "keeps the voice filter for %s after %d ms",
    async (text, delay, reason) => {
      let now = Date.now();
      const { frame, client, issued, decisions } = await setup(
        false,
        () => now,
        ["Login", "OK"],
        "Did you mean Login?",
      );
      now += delay;
      frame(2);
      client.sendEnvelope("input.text", { source: "voice", text });
      await vi.waitFor(() =>
        expect(decisions).toContainEqual({ decision: "drop", reason }),
      );
      expect(issued).toEqual(["say"]);
    },
  );

  it("accepts a single-letter name after an open question but filters filler and echo", async () => {
    let now = Date.now();
    const { frame, client, issued, decisions } = await setup(
      false,
      () => now,
      [],
      askForControl.en,
    );
    now += 500;
    frame(2);
    for (const [text, reason] of [
      ["Please", "tts_echo"],
      ["um", "ambient_backchannel"],
    ] as const) {
      client.sendEnvelope("input.text", { source: "voice", text });
      await vi.waitFor(() =>
        expect(decisions).toContainEqual({ decision: "drop", reason }),
      );
    }
    client.sendEnvelope("input.text", { source: "voice", text: "X" });
    await vi.waitFor(() => expect(issued).toEqual(["say", "click"]));
  });

  it("resumes the confirmed control while preserving a separate exclusion", async () => {
    const goal = "Click Sav, do not click Cancel";
    const { host, frame, issued, prompts } = await setup(
      false,
      Date.now,
      ["Save"],
      "Did you mean Save?",
      goal,
    );
    frame(2);
    expect((await host.runTurn("Save", { fromSpeech: true })).status).toBe(
      "completed",
    );
    expect(prompts[1]).toContain(goal + ' | Live user updates: "Save"');
    expect(issued).toEqual(["say", "click"]);
  });

  it.each([
    "Read-Only Mode",
    "Check for Updates",
    "Highlight",
    "Save Changes",
    "Close Tab",
    "Open Settings",
    "保存草稿",
  ])(
    "keeps the click requirement when the confirmed label is %s",
    async (label) => {
      const goal = "Click Sav, do not click Cancel";
      const { host, frame, issued, prompts } = await setup(
        false,
        Date.now,
        [label],
        "Did you mean " + label + "?",
        goal,
      );
      frame(2);
      const answer = await host.runTurn(label, { fromSpeech: true });
      const resumed = goal + " | Live user updates: " + JSON.stringify(label);
      expect(prompts[1]).toContain(resumed);
      expect(goalRequirement(resumed)).toBe("click");
      expect(answer.status).toBe("completed");
      expect(issued).toEqual(["say", "click"]);
    },
  );

  it("routes a spoken correction through intent triage while the task is waiting", async () => {
    const classify = vi
      .fn<VoiceIntentClassifier>()
      .mockResolvedValue(score("CORRECT"));
    const { frame, issued, client } = await setup(classify);
    frame(2);
    client.sendEnvelope("input.text", {
      source: "voice",
      text: "对，就是 Login",
    });
    await vi.waitFor(() => expect(classify).toHaveBeenCalled());
    expect(classify.mock.calls[0]?.[0]).toMatchObject({ status: "waiting" });
    await vi.waitFor(() => expect(issued).toEqual(["say", "click"]));
  });
  it.each([false, true])(
    "resumes a named correction only against a newer frame (speech=%s)",
    async (fromSpeech) => {
      const { host, issued, prompts, frame } = await setup();
      frame(2);
      const result = await host.runTurn("对，就是 Login", { fromSpeech });
      expect(prompts[1]).toContain(
        '点击页面上loin。 | Live user updates: "对，就是 Login"',
      );
      expect(result.status).toBe("completed");
      expect(issued).toEqual(["say", "click"]);
    },
  );
  it("does not act on a named confirmation after the question expires", async () => {
    let now = Date.now();
    const { host, issued, frame, prompts } = await setup(false, () => now);
    now += 30_001;
    frame(2);
    await host.runTurn("对，就是 Login");
    expect(prompts.at(-1)).not.toContain("Live user updates:");
    expect(issued).not.toContain("click");
  });
  it("does not treat yes as permission, and cancellation clears the question", async () => {
    const { host, issued, frame, prompts } = await setup();
    frame(2);
    expect((await host.runTurn("对")).status).toBe("paused");
    expect((await host.runTurn("算了")).status).toBe("cancelled");
    await host.runTurn("对，就是 Login");
    expect(prompts.at(-1)).not.toContain("Live user updates:");
    expect(issued).not.toContain("click");
  });
  it("requests a fresh frame for an immediate reply and matches the supplied control label", async () => {
    const { host, client, frame, issued } = await setup(false, Date.now, [
      "Save",
    ]);
    let requests = 0;
    client.on("message", (msg) => {
      if (msg.type === "computer.inspect.request") {
        requests++;
        frame(2);
      }
    });
    expect((await host.runTurn("Save")).status).toBe("completed");
    expect(requests).toBe(1);
    expect(issued).toEqual(["say", "click"]);
  });

  it("clears waiting progress and appends the cancellation notice", async () => {
    const spy = vi.spyOn(VoiceProgress.prototype, "observe");
    try {
      const { host } = await setup(
        vi.fn<VoiceIntentClassifier>().mockResolvedValue(score("CORRECT")),
      );
      const tracker = spy.mock.contexts.at(-1);
      if (!(tracker instanceof VoiceProgress))
        throw new Error("Expected voice progress");
      expect(tracker?.status).toBe("waiting");
      expect((await host.runTurn("取消")).status).toBe("cancelled");
      expect(tracker?.status).toBe("idle");
      expect(host.loop.ledger.turns.at(-1)?.tag).toBe("cancel_ack");
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the pending question on a capture timeout without reusing the pre-question image", async () => {
    const { host, issued, frame } = await setup();
    expect(await host.runTurn("对，就是 Login")).toMatchObject({
      status: "paused",
      reason: "stale_context",
    });
    expect(issued).toEqual(["say"]);
    frame(2);
    expect((await host.runTurn("Login")).status).toBe("completed");
    expect(issued).toEqual(["say", "click"]);
  });
  it("does not bind an unrelated request to the previous goal", async () => {
    const { host, issued, prompts, frame } = await setup();
    frame(2);
    await host.runTurn("今天天气如何？");
    await host.runTurn("对，就是 Login");
    expect(prompts.slice(1).join(" ")).not.toContain("Live user updates:");
    expect(issued).not.toContain("click");
  });
});
