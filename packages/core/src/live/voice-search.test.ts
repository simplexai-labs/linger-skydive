import { LiveSkydiveHost } from "./host.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import type { VoiceSessionControllerOptions } from "../voice/voice-session.js";
import { describe, expect, it, vi } from "vitest";
import { LiveTriggerRouter } from "./triggers.js";

function fixture() {
  let now = 0;
  const router = new LiveTriggerRouter({ clock: () => now });
  const finish = (text: string, scope = "sessionA:610:1") =>
    router.resolveSpokenSearch(text, scope);
  const start = (ms: number) => {
    now = ms;
    router.onUtteranceStart();
  };
  return {
    router,
    finish,
    start,
    advance(ms: number) {
      now = ms;
    },
  };
}

describe("hands-free search continuation", () => {
  it.each([
    "继续玩",
    "恢复自动",
    "继续自己玩",
    "上上下下",
    "往上走",
    "点击新闻",
    "搜索新内容",
    "让我来",
    "我接管",
    "停",
  ])("never splices control %s or requests scores for it", (text) => {
    const { router, start } = fixture();
    const score = vi.fn(),
      commit = vi.fn(),
      scope = () => "a";
    router.routeFinal("帮我搜索一下", scope, score, commit);
    expect(commit).toHaveBeenCalledWith({ kind: "WAIT", pending: "query" });
    start(160);
    router.routeFinal(text, scope, score, commit);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls[1]?.[0]).toEqual(
      /让我来|我接管|停/u.test(text)
        ? { kind: "STOP", takeover: text !== "停" }
        : { kind: "ACT", text },
    );
    expect(score).not.toHaveBeenCalled();
  });

  it("counts RMS and VAD only once and keeps the private query on device", () => {
    const { router, start, advance } = fixture();
    const score = vi.fn(),
      commit = vi.fn(),
      scope = () => "private window";
    router.routeFinal("帮我搜索一下", scope, score, commit);
    router.onSpeechHold();
    start(160);
    router.onSpeechHold();
    advance(730);
    router.routeFinal("皮卡丘的新闻", scope, score, commit);
    expect(score).not.toHaveBeenCalled();
    expect(commit.mock.calls.map((c) => c[0])).toEqual([
      { kind: "WAIT", pending: "query" },
      { kind: "ACT", text: "搜索皮卡丘的新闻" },
    ]);
  });

  it.each([
    "onset",
    "hold",
    "stop",
    "scope",
    "typed",
    "timeout",
    "score",
    "weak",
    "resume",
  ])(
    "handles %s during an ambiguous continuation exactly once",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const { router, start } = fixture();
        let scope = "private window";
        const commit = vi.fn();
        interface Scores {
          choice: string;
          probabilities: Record<string, number>;
        }
        let resolve!: (value: Scores) => void;
        const late = new Promise<Scores>((done) => {
          resolve = done;
        });
        const score = vi.fn(() => late);
        router.routeFinal("帮我搜索一下", () => scope, score, commit);
        start(160);
        router.routeFinal(
          kind === "resume" ? "继续" : "下一页",
          () => scope,
          score,
          commit,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(score).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(score.mock.calls)).not.toContain(
          "private window",
        );
        if (kind === "onset") start(700);
        if (kind === "hold") router.onSpeechHold();
        if (kind === "stop") router.onStop();
        if (kind === "scope") scope = "other";
        if (kind === "typed") await router.onTypedText("打开日历");
        if (kind === "timeout") await vi.advanceTimersByTimeAsync(241);
        resolve({
          choice: "ACT",
          probabilities:
            kind === "weak"
              ? { WAIT: 0.45, ACT: 0.55, STOP: 0 }
              : { WAIT: 0, ACT: 1, STOP: 0 },
        });
        await vi.advanceTimersByTimeAsync(500);
        expect(commit.mock.calls.slice(1).map((c) => c[0])).toEqual(
          kind === "score"
            ? [{ kind: "ACT", text: "下一页" }]
            : ["weak", "resume", "timeout", "scope"].includes(kind)
              ? [{ kind: "WAIT", pending: "clarify" }]
              : [],
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not dispatch a stray query on a different window", () => {
    const { router, start } = fixture();
    const commit = vi.fn(),
      score = vi.fn();
    router.routeFinal("帮我搜索一下", () => "window-1", score, commit);
    start(160);
    router.routeFinal("寂寞克", () => "window-2", score, commit);
    expect(commit.mock.calls.map((c) => c[0].kind)).toEqual(["WAIT", "WAIT"]);
    expect(score).not.toHaveBeenCalled();
  });
  it("joins the two actual finals, even when the second STT result arrives late", async () => {
    const { router, finish, start, advance } = fixture();
    expect(finish("然后你帮我搜索一下。")).toBeUndefined();
    start(105);
    expect((await router.onPartialTranscript("吉母。")).action).toBe(
      "blocked_partial",
    );
    advance(863);
    expect(finish("吉摩克。")).toBe("搜索吉摩克。");
    expect(finish("下一句。")).toBe("下一句。");
    expect(finish("请搜索一下。")).toBeUndefined();
    start(1760);
    advance(3720);
    expect(finish("Anthropic。")).toBe("搜索Anthropic。");
  });

  it("keeps explicit browser scope and does not splice new controls into the query", async () => {
    const { start, finish, router } = fixture();
    expect(
      await router.onPartialTranscript("打开网页搜一下新闻"),
    ).toMatchObject({ action: "blocked_partial" });
    expect(finish("你帮我打开网页搜一下。")).toBeUndefined();
    start(100);
    expect(finish("Open AI 的最新新闻。")).toBe(
      "在浏览器里搜索Open AI 的最新新闻。",
    );
    expect(finish("打开浏览器，然后搜索。")).toBeUndefined();
    start(200);
    expect(finish("上海新闻。")).toBe("在浏览器里搜索上海新闻。");
  });

  it.each([
    "取消。",
    "往上走。",
    "自己玩吧。",
    "往下走往下走。",
    "上上下下。",
    "不要了。",
    "等一下。",
    "点击新闻。",
    "换成日历。",
    "打开浏览器。",
    "帮我搜索别的。",
    "这是什么？",
    "验证码123456。",
    "123456。",
    "stop",
    "click Videos",
  ])("never treats %s as a missing query", (text) => {
    const { start, finish } = fixture();
    expect(finish("你现在帮我重新搜索一下。")).toBeUndefined();
    start(100);
    expect(finish(text)).toBe(text);
    expect(finish("后续")).toBe("后续");
  });

  it("does not carry the request across pauses, stop, a second onset, or a changed surface", () => {
    for (const reason of [
      "stop",
      "late",
      "slow",
      "second",
      "changed",
      "unavailable",
    ]) {
      const { router, start, finish, advance } = fixture();
      expect(finish("搜索一下")).toBeUndefined();
      if (reason === "stop") router.onStop();
      start(reason === "late" ? 1500 : 100);
      if (reason === "second") start(200);
      if (reason === "slow") advance(5500);
      const surface =
        reason === "changed"
          ? "sessionA:777:1"
          : reason === "unavailable"
            ? ""
            : undefined;
      expect(finish("寂寞克。", surface)).toBe("寂寞克。");
    }
  });

  it("passes complete searches, dictation, and questions through immediately", () => {
    const { finish } = fixture();
    for (const text of [
      "搜索皮卡丘。",
      "搜索框",
      "输入搜索一下",
      "你能搜索一下吗？",
      "搜索一下？",
      "不要搜索。",
    ])
      expect(finish(text)).toBe(text);
    expect(finish("搜索一下。", "")).toBe("搜索一下。");
  });
});

// Drive the same VAD and final transcript callbacks as the local speech adapter.
let voice: VoiceSessionControllerOptions;
vi.mock("../voice/voice-session.js", async (load) => {
  const source = await load<typeof import("../voice/voice-session.js")>();
  return {
    ...source,
    VoiceSessionController: class extends source.VoiceSessionController {
      constructor(opts: VoiceSessionControllerOptions) {
        super(opts);
        voice = opts;
      }
    },
  };
});

it("dispatches just one host search for two consecutive local speech segments", async () => {
  const decisions: unknown[] = [];
  const host = new LiveSkydiveHost({
    logger: {
      info(event, fields) {
        if (event === "skydive.live.submission") decisions.push(fields?.kind);
      },
      warn() {},
      error() {},
    },
    dbPath: ":memory:",
    transport: createInMemoryCompanionTransportPair().hostTransport,
    navigation: {},
    targetOs: "macos",
    enableHostDirectOpen: false,
    enableLocalScreenCaptureFallback: false,
    settings: { mode: "drive", voiceMode: "local-live" },
    liveModel: {
      async *streamFast() {
        yield 'say "received"\ndone "ok"\n';
      },
      async completeSlow() {
        throw new Error("unexpected slow call");
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 8192;
      },
    },
  });
  const submit = vi.spyOn(host.loop, "submitTask");
  try {
    host.executor.onFrameMeta({
      seq: 359,
      frame_gen: 1,
      width: 1148,
      height: 672,
      scale: 1,
      display_id: 1,
      active_display_rect: [0, 0, 1148, 672],
      displays: [],
      cursor: { x: 2, y: 3 },
      capture_pid: 42,
      frontmost_bundle_id: "com.google.Chrome",
    });
    voice.onUtteranceStart?.(1);
    voice.onTranscript("然后你帮我搜索一下。");
    expect(submit).not.toHaveBeenCalled();
    voice.onUtteranceStart?.(2);
    voice.onSpeculativeTranscript?.("吉母。", 2);
    voice.onTranscript("吉摩克。");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]?.slice(0, 2)).toEqual([
      "搜索吉摩克。",
      "voice",
    ]);
    await submit.mock.results[0]!.value;
    voice.onUtteranceStart?.(3);
    voice.onTranscript("我来");
    expect(host.loop.manualOverride).toBe(true);
    expect(decisions).toEqual(["WAIT", "ACT", "STOP"]);
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    await host.stop();
  }
});

it("keeps a one-character direction only while a controller owns the active task", async () => {
  const decisions: unknown[] = [];
  const host = new LiveSkydiveHost({
    logger: {
      info(event, data) {
        if (event === "skydive.live.submission") decisions.push(data?.kind);
      },
      warn() {},
      error() {},
    },
    dbPath: ":memory:",
    transport: createInMemoryCompanionTransportPair().hostTransport,
    navigation: {},
    targetOs: "macos",
    enableHostDirectOpen: false,
    enableLocalScreenCaptureFallback: false,
    settings: { mode: "drive", voiceMode: "local-live" },
  });
  const active = vi
    .spyOn(host.loop, "hasActiveTask", "get")
    .mockReturnValue(true);
  const control = vi
    .spyOn(host.loop, "controlActive", "get")
    .mockReturnValue(false);
  const submit = vi
    .spyOn(host.loop, "submitTask")
    .mockImplementation(async () => host.loop.supersededVoice());
  try {
    voice.onTranscript("左");
    expect(decisions).toEqual([]);
    control.mockReturnValue(true);
    voice.onTranscript("好的");
    expect(decisions).toEqual([]);
    voice.onTranscript("左");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(decisions).toEqual(["ACT"]);
  } finally {
    submit.mockRestore();
    active.mockRestore();
    control.mockRestore();
    await host.stop();
  }
});

it("does not let a late RMS pause freeze the next task after a hands-free final", async () => {
  const pair = createInMemoryCompanionTransportPair();
  const host = new LiveSkydiveHost({
    dbPath: ":memory:",
    transport: pair.hostTransport,
    navigation: {},
    targetOs: "macos",
    enableHostDirectOpen: false,
    enableLocalScreenCaptureFallback: false,
    settings: { mode: "drive", voiceMode: "local-live" },
    sttAdapter: {
      id: "stub",
      async transcribe() {
        return { text: "", durationMs: 1 };
      },
    },
    liveModel: {
      async *streamFast() {
        yield 'done "ok"\n';
      },
      async completeSlow() {
        throw new Error("unexpected slow call");
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 8192;
      },
    },
  });
  await host.start();
  const companion = pair.createCompanionClient();
  const submit = vi.spyOn(host.loop, "submitPartial");
  const pause = vi.spyOn(host.loop, "softPause");
  const processed = vi.spyOn(host.voice, "handleSpeculativePause");
  try {
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0-test",
      pid: 99,
      capabilities: ["protocol.v1.1", "speech_hold_v2", "mic_control"],
    });
    const onset = (seq: number) =>
      companion.sendEnvelope("voice.speech_onset", {
        seq,
        monotonic_ms: 1000 + seq,
      });
    const silence = (seq: number) =>
      companion.sendEnvelope("voice.speculative_pause", {
        seq,
        onset_seq: seq - 1,
        monotonic_ms: 1500 + seq,
        pause_ms: 400,
      });
    onset(3);
    silence(4);
    await vi.waitFor(() => expect(host.loop.isSoftPaused).toBe(true));
    voice.onNoSpeech?.("too_short");
    expect(host.loop.isSoftPaused).toBe(false);
    onset(5);
    await new Promise<void>((resolve) => setImmediate(resolve));
    voice.onSpeculativeTranscript?.("往上走往上走。", 1);
    expect(submit).not.toHaveBeenCalled();
    voice.onTranscript("往上走往上走。");
    pause.mockClear();
    silence(6);
    await vi.waitFor(() => expect(processed).toHaveBeenCalledTimes(2));
    expect(pause).not.toHaveBeenCalledWith(true);
    onset(7);
    silence(8);
    await vi.waitFor(() => expect(host.loop.isSoftPaused).toBe(true));
    expect(processed).toHaveBeenCalledTimes(3);
  } finally {
    await host.stop();
  }
});
