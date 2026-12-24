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

  it.each([
    "取消。",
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
  const host = new LiveSkydiveHost({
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
  } finally {
    await host.stop();
  }
});
