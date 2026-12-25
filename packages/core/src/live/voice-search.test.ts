import { LiveSkydiveHost } from "./host.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import type { VoiceSessionControllerOptions } from "../voice/voice-session.js";
import { describe, expect, it, vi } from "vitest";
import { LiveTriggerRouter } from "./triggers.js";

function fixture() {
  let now = 0;
  const router = new LiveTriggerRouter({ clock: () => now });
  const finish = (text: string, scope = "sessionA:610:1") =>
    router.resolveSpokenPhrase(text, scope);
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
  it("retains an incomplete possessive without pre-launching or correcting the destination", async () => {
    const { router, start, advance } = fixture();
    const commit = vi.fn();
    const first = "帮我打开我的。";
    expect(await router.onPartialTranscript(first)).toEqual({
      action: "blocked_partial",
    });
    router.routeFinal(first, () => "window", undefined, commit);
    start(1220);
    advance(2683);
    router.routeFinal("safri浏览器。", () => "window", undefined, commit);
    expect(commit.mock.calls.flat()).toEqual([
      { kind: "WAIT", pending: "query" },
      { kind: "ACT", text: "打开safri浏览器。" },
    ]);
  });
  it("does not splice a late, replaced or cross-window launch", () => {
    for (const kind of ["late", "changed", "new"]) {
      const { finish, start } = fixture();
      expect(finish("帮我打开我的。")).toBeUndefined();
      start(kind === "late" ? 1900 : 1220);
      const next = kind === "new" ? "打开日历。" : "工具。";
      expect(finish(next, kind === "changed" ? "other" : undefined)).toBe(next);
    }
  });
  it("joins an utterance already in progress when the preceding result arrived", async () => {
    const { router, start, advance } = fixture();
    const commit = vi.fn();
    const first = "呃，帮我点开我的浏览器，然后然后搜索一下。";
    expect(await router.onPartialTranscript(first)).toEqual({
      action: "blocked_partial",
    });
    start(100);
    advance(149);
    router.routeFinal(
      first,
      () => "window",
      undefined,
      commit,
      false,
      undefined,
      true,
    );
    advance(1479);
    router.routeFinal("嗯，皮卡丘。", () => "window", undefined, commit);
    expect(commit.mock.calls.flat()).toEqual([
      { kind: "WAIT", pending: "query" },
      { kind: "ACT", text: "在浏览器里搜索皮卡丘。" },
    ]);
  });
  it.each([
    ["哦，然后在里面搜索卡比兽的。", "照片。", "在里面搜索卡比兽的照片。"],
    ["请在这里查找去年的。", "预算。", "在这里查找去年的预算。"],
    ["筛选华东地区的。", "记录。", "筛选华东地区的记录。"],
    ["在浏览器里搜索珊瑚的。", "分类。", "在浏览器里搜索珊瑚的分类。"],
  ])(
    "waits for an adjacent noun on the same surface: %s",
    async (first, next, expected) => {
      const { router, start, advance } = fixture();
      const commit = vi.fn(),
        score = vi.fn();
      const run = (t: string) =>
        router.routeFinal(t, () => "window", score, commit);
      expect(await router.onPartialTranscript(first)).toEqual({
        action: "blocked_partial",
      });
      run(first);
      start(189);
      expect(await router.onPartialTranscript(next)).toEqual({
        action: "blocked_partial",
      });
      advance(896);
      run(next);
      expect(commit.mock.calls.flat()).toEqual([
        { kind: "WAIT", pending: "query" },
        { kind: "ACT", text: expected },
      ]);
      expect(score).not.toHaveBeenCalled();
      run(expected);
      expect(commit).toHaveBeenLastCalledWith({ kind: "ACT", text: expected });
    },
  );
  it.each([
    "改成别的。",
    "停",
    "重新搜索星星。",
    "往右走",
    "点击页面",
    "打开日历",
    "在这里筛选新记录",
    "密码123456。",
  ])(
    "never appends a correction, new request or sensitive text: %s",
    (next) => {
      const { router, start } = fixture();
      const commit = vi.fn();
      router.routeFinal(
        "在里面搜索夜晚的。",
        () => "window",
        undefined,
        commit,
      );
      start(189);
      router.routeFinal(next, () => "window", undefined, commit);
      expect(commit.mock.calls[1]?.[0]).toEqual(
        next === "停"
          ? { kind: "STOP", takeover: false }
          : { kind: "ACT", text: next },
      );
      expect(router.resolveSpokenPhrase("照片。", "window")).toBe("照片。");
    },
  );
  it("does not dispatch an incomplete web request when its scope is unavailable", () => {
    const { router } = fixture();
    const commit = vi.fn();
    router.routeFinal(
      "帮我点开我的浏览器，然后然后搜索一下。",
      () => "",
      undefined,
      commit,
    );
    expect(commit).toHaveBeenCalledWith({ kind: "WAIT", pending: "clarify" });
  });
  it("does not start a partial task when the local owner cannot be identified", () => {
    const { router } = fixture();
    const commit = vi.fn();
    router.routeFinal("在里面查找上周的。", () => "", undefined, commit);
    expect(commit.mock.calls.flat()).toEqual([
      { kind: "WAIT", pending: "clarify" },
    ]);
  });
  it("discards a local object on a window change, even if the next noun arrives on time", () => {
    const { router, start } = fixture();
    const commit = vi.fn();
    router.routeFinal("在里面搜索夜晚的。", () => "A", undefined, commit);
    start(189);
    router.routeFinal("照片。", () => "B", undefined, commit);
    expect(commit).toHaveBeenLastCalledWith({
      kind: "WAIT",
      pending: "clarify",
    });
  });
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

  it.each([
    "before",
    "after",
    "correction",
    "stop",
    "scope",
    "expiry",
    "cosmetic",
    "replaced",
  ])("keeps a final isolated through a tentative onset (%s)", async (kind) => {
    vi.useFakeTimers();
    try {
      const { router, start, advance } = fixture();
      const out: unknown[] = [];
      let window = "window",
        binding = "owner";
      const score = vi.fn(async () => ({
        choice: "ACT",
        probabilities: { ACT: 1, WAIT: 0, STOP: 0 },
      }));
      const run = (text: string) =>
        router.routeFinal(
          text,
          () => window,
          score,
          (d) => out.push(d),
          undefined,
          () => binding,
        );
      run("搜索一下");
      start(100);
      run("下一页");
      router.onSpeechHold();
      router.onUtteranceStart();
      if (kind === "before") router.resolveNoise();
      await vi.advanceTimersByTimeAsync(100);
      if (kind !== "before") expect(out).toHaveLength(1);
      if (kind === "scope" || kind === "cosmetic") window = "renamed";
      if (kind === "scope") binding = "another owner";
      if (kind === "correction") run("往左走");
      if (kind === "stop") run("停");
      if (kind === "expiry") {
        advance(3000);
        await vi.advanceTimersByTimeAsync(2600);
      }
      if (kind === "replaced") await router.onTypedText("打开日历");
      router.resolveNoise();
      router.resolveNoise();
      await vi.advanceTimersByTimeAsync(3000);
      const next =
        kind === "correction"
          ? { kind: "ACT", text: "往左走" }
          : kind === "stop"
            ? { kind: "STOP", takeover: false }
            : kind === "scope"
              ? { kind: "WAIT", pending: "clarify" }
              : { kind: "ACT", text: "下一页" };
      expect(out.slice(1)).toEqual(
        ["expiry", "replaced"].includes(kind) ? [] : [next],
      );
      expect(score).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps the original deadline while a short sound precedes the query", () => {
    const { router, start, finish } = fixture();
    expect(finish("搜索一下")).toBeUndefined();
    start(120);
    router.resolveNoise();
    start(680);
    expect(finish("新闻")).toBe("搜索新闻");
    expect(finish("搜索一下")).toBeUndefined();
    start(800);
    router.resolveNoise();
    start(3000);
    expect(finish("新闻")).toBe("新闻");
  });
  it.each(["jev", "fast", "slow", "refuse", "timeout"])(
    "limits all L0 fallbacks to three labels (%s)",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const calls: string[] = [];
        const model = {
          async *streamFast() {
            calls.push("fast");
            yield kind === "fast" ? "ACT" : "press enter";
          },
          async completeSlow() {
            calls.push("slow");
            return {
              content: kind === "slow" ? "ACT" : "click 1 2",
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 8192;
          },
        };
        const router = new LiveTriggerRouter({ fallbackModel: () => model });
        const choices: unknown[] = [];
        const run = (text: string) =>
          router.routeFinal(
            text,
            () => "private",
            async (q) => {
              calls.push("jev");
              expect(Object.keys(q.criteria)).toEqual(["WAIT", "ACT", "STOP"]);
              if (kind === "timeout")
                await new Promise((resolve) => setTimeout(resolve, 400));
              if (kind === "jev" || kind === "timeout")
                return {
                  choice: "ACT",
                  probabilities: { ACT: 1, WAIT: 0, STOP: 0 },
                };
              throw Error("offline");
            },
            (d) => choices.push(d),
          );
        run("搜索一下");
        router.onUtteranceStart();
        run("下一页");
        await vi.advanceTimersByTimeAsync(2500);
        expect(calls).toEqual(
          kind === "jev"
            ? ["jev"]
            : kind === "fast"
              ? ["jev", "fast"]
              : ["jev", "fast", "slow"],
        );
        expect(choices.slice(1)).toEqual(
          ["refuse", "timeout"].includes(kind)
            ? [{ kind: "WAIT", pending: "clarify" }]
            : [{ kind: "ACT", text: "下一页" }],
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

it.each([
  [
    "然后那个你现在打开那个。",
    "呃，晨风这个练习。",
    "打开晨风这个练习。",
    true,
  ],
  ["帮我在计算器里面。", "计算12加12。", "帮我在计算器里面计算12加12。", true],
  ["然后你帮我搜索一下。", "吉摩克。", "搜索吉摩克。", false],
  ["哦，然后在里面搜索卡比兽的。", "照片。", "在里面搜索卡比兽的照片。", true],
] as const)(
  "dispatches just one host task across two local speech segments: %s",
  async (first, second, expected, truncated) => {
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
      if (truncated)
        host.executor.onAxElements({
          table_id: "current",
          frame_seq: 359,
          target_pid: 42,
          target_bundle_id: "com.google.Chrome",
          truncated: true,
          elements: [
            {
              n: 1,
              role: "AXWindow",
              name: "Current",
              bounds: [0, 0, 1148, 672],
              actions: [],
            },
          ],
        });
      voice.onUtteranceStart?.(1);
      voice.onTranscript(first);
      expect(submit).not.toHaveBeenCalled();
      voice.onUtteranceStart?.(2);
      voice.onSpeculativeTranscript?.("吉母。", 2);
      voice.onTranscript(second);
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(submit.mock.calls[0]?.slice(0, 2)).toEqual([expected, "voice"]);
      await submit.mock.results[0]!.value;
      voice.onUtteranceStart?.(3);
      voice.onTranscript("我来");
      expect(host.loop.manualOverride).toBe(true);
      expect(decisions).toEqual(["WAIT", "ACT", "STOP"]);
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      await host.stop();
    }
  },
);

it.each([
  "帮我直接开始打晨风游戏。",
  "不是不是，开始玩游戏，你直接帮我。",
  "点击back呀。",
  "帮我退出现在页面。",
  "你帮我直接点开始。",
  "回到另一个页面。",
  "然后帮我在计算器里面计算12加12等于多少？",
])(
  "replaces an active answer with a new positive voice directive: %s",
  async (text) => {
    const host = new LiveSkydiveHost({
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
    const amend = vi.spyOn(host.loop, "amendActiveTask").mockReturnValue(true);
    const interrupt = vi.spyOn(host.loop, "interruptForVoice");
    const submit = vi
      .spyOn(host.loop, "submitTask")
      .mockImplementation(async () => host.loop.supersededVoice());
    try {
      voice.onUtteranceStart?.(1);
      voice.onTranscript(text);
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(interrupt).toHaveBeenCalled();
      expect(amend).not.toHaveBeenCalled();
      expect(submit.mock.calls[0]?.slice(0, 2)).toEqual([text, "voice"]);
    } finally {
      for (const spy of [amend, submit, interrupt, active]) spy.mockRestore();
      await host.stop();
    }
  },
);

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
  const released = vi.spyOn(host.metrics, "recordSpeechHoldDuration");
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
    // Server hands-free mode takes holds from Silero. Legacy companion
    // RMS events must neither acquire a second hold nor pause the next task.
    onset(3);
    voice.onSpeechOnset?.(3);
    silence(4);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(processed).not.toHaveBeenCalled();
    // With the TS speech gate, RMS cannot freeze the whole live loop.
    expect(host.loop.isSoftPaused).toBe(false);
    voice.onNoSpeech?.("too_short");
    expect(released).toHaveBeenCalledTimes(1);
    expect(host.loop.isSoftPaused).toBe(false);
    onset(5);
    voice.onSpeechOnset?.(5);
    await new Promise<void>((resolve) => setImmediate(resolve));
    voice.onSpeculativeTranscript?.("往上走往上走。", 1);
    expect(submit).not.toHaveBeenCalled();
    voice.onTranscript("往上走往上走。");
    pause.mockClear();
    silence(6);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(processed).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalledWith(true);
    onset(7);
    voice.onSpeechOnset?.(7);
    silence(8);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(processed).not.toHaveBeenCalled();
    expect(host.loop.isSoftPaused).toBe(false);
    expect(released).toHaveBeenCalledTimes(2);
    voice.onNoSpeech?.("too_short");
    expect(released).toHaveBeenCalledTimes(3);
  } finally {
    await host.stop();
  }
});

it("filters idle backchannels locally but lets a confirmation answer and takeover reach L0", async () => {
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
  const submit = vi
    .spyOn(host.loop, "submitTask")
    .mockImplementation(async () => host.loop.supersededVoice());
  const confirmation = vi
    .spyOn(host.executor, "hasPendingConfirmation", "get")
    .mockReturnValue(false);
  try {
    for (const word of ["好", "好的。", "Yeah.", "谢谢", "嗯。"])
      voice.onTranscript(word);
    expect(decisions).toEqual([]);
    confirmation.mockReturnValue(true);
    voice.onTranscript("好的。");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    voice.onTranscript("我接管");
    expect(decisions).toEqual(["ACT", "STOP"]);
    expect(host.loop.manualOverride).toBe(true);
  } finally {
    submit.mockRestore();
    confirmation.mockRestore();
    await host.stop();
  }
});

it.each([true, false])(
  "filters an idle echo only for audible replies (spoken=%s)",
  async (spoken) => {
    const pair = createInMemoryCompanionTransportPair();
    const decisions: unknown[] = [];
    const host = new LiveSkydiveHost({
      logger: {
        info(k, data) {
          if (k === "skydive.live.submission") decisions.push(data?.kind);
        },
        warn() {},
        error() {},
      },
      dbPath: ":memory:",
      transport: pair.hostTransport,
      navigation: {},
      targetOs: "macos",
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      settings: {
        mode: "drive",
        voiceMode: "local-live",
        spokenRepliesEnabled: spoken,
      },
      liveModel: {
        async *streamFast() {
          yield 'say "已经完成操作"\ndone "ok"\n';
        },
        async completeSlow() {
          throw Error("unexpected");
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 8192;
        },
      },
    });
    const submit = vi.spyOn(host.loop, "submitTask");
    const send = vi.spyOn(pair.hostTransport, "sendJson").mockReturnValue(true);
    try {
      voice.onTranscript("检查当前进度");
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      await submit.mock.results[0]!.value;
      expect(send).toHaveBeenCalledWith("say", {
        text: "已经完成操作",
        speak: spoken,
      });
      voice.onTranscript("已经完成操作。");
      expect(decisions).toEqual(spoken ? ["ACT"] : ["ACT", "ACT"]);
    } finally {
      submit.mockRestore();
      send.mockRestore();
      await host.stop();
    }
  },
);
