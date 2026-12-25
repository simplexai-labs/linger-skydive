import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hasExplicitDesktopActionIntent,
  VoiceIntentRouter,
  type VoiceRouterModel,
} from "./voice-intent-router.js";
import { VoiceToolAuthorizer } from "./tool-authorizer.js";

function fixture(classify: VoiceRouterModel["classify"]) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const router = new VoiceIntentRouter({
    model: { classify },
    timeoutMs: 150,
    logger,
  });
  return { router, logger };
}

describe("voice routing diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("records an enum without the provider message, app or transcript", async () => {
    const { router, logger } = fixture(async () => {
      throw new Error("voice_router_timeout");
    });
    expect(
      await router.classify("sample utterance", { frontmostApp: "sample app" }),
    ).toEqual({ intent: "look" });
    expect(logger.warn.mock.calls).toEqual([
      [
        "skydive.voice.router_fallback",
        { reason: "provider_error", prefetch: false, active: false },
      ],
    ]);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("identifies the router deadline independently of the adapter error", async () => {
    vi.useFakeTimers();
    const { router, logger } = fixture(
      (_input, _prompt, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new Error("adapter aborted")),
          );
        }),
    );
    const pending = router.classify("sample", { activeTaskRunning: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toEqual({ intent: "ignore" });
    expect(logger.warn.mock.calls).toEqual([
      [
        "skydive.voice.router_fallback",
        { reason: "timeout", prefetch: false, active: true },
      ],
    ]);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "timeout"] as const)(
    "keeps the first cause when an adapter resolves late: %s",
    async (reason) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      let finish!: (text: string) => void;
      const { router, logger } = fixture(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const pending = router.classify(
        "sample",
        { activeTaskRunning: true, prefetch: true },
        controller.signal,
      );
      if (reason === "cancelled")
        controller.abort(new Error("voice_router_timeout"));
      await vi.advanceTimersByTimeAsync(150);
      controller.abort();
      finish('{"intent":"stop"}');
      expect(await pending).toEqual({ intent: "ignore" });
      const [expected, other] =
        reason === "cancelled"
          ? ([logger.info, logger.warn] as const)
          : ([logger.warn, logger.info] as const);
      expect(expected.mock.calls).toEqual([
        [
          "skydive.voice.router_fallback",
          { reason, prefetch: true, active: true },
        ],
      ]);
      expect(other).not.toHaveBeenCalled();
    },
  );

  it("skips a cancelled prefetch without reporting a provider failure", async () => {
    const classify = vi.fn(async () => '{"intent":"stop"}');
    const { router, logger } = fixture(classify);
    expect(
      await router.classify("sample", { prefetch: true }, AbortSignal.abort()),
    ).toEqual({ intent: "look" });
    expect(classify).not.toHaveBeenCalled();
    expect(logger.info.mock.calls).toEqual([
      [
        "skydive.voice.router_fallback",
        { reason: "cancelled", prefetch: true, active: false },
      ],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("does not forward the reason when a final classification is interrupted", async () => {
    const controller = new AbortController();
    const reason = new Error("private cancellation detail");
    const { router, logger } = fixture(
      (_input, _prompt, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(reason));
        }),
    );
    const pending = router.classify("sample", {}, controller.signal);
    controller.abort(reason);
    expect(await pending).toEqual({ intent: "look" });
    expect(logger.info.mock.calls).toEqual([
      [
        "skydive.voice.router_fallback",
        { reason: "cancelled", prefetch: false, active: false },
      ],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("keeps diagnostics out of the prompt and leaves valid decisions alone", async () => {
    const classify = vi.fn(async (_payload: string) => '{"intent":"ignore"}');
    const { router, logger } = fixture(classify);
    expect(await router.classify("sample", { prefetch: true })).toEqual({
      intent: "ignore",
    });
    expect(JSON.parse(classify.mock.calls[0]![0])).not.toHaveProperty(
      "prefetch",
    );
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("enforces timeoutMs even when the router provider ignores AbortSignal", async () => {
    vi.useFakeTimers();
    const { router, logger } = fixture(() => new Promise<string>(() => {}));
    const pending = router.classify("open calculator", {});
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toEqual({ intent: "look" });
    expect(logger.warn).toHaveBeenCalledWith("skydive.voice.router_fallback", {
      reason: "timeout",
      prefetch: false,
      active: false,
    });
  });

  it("skips slow codex-cli fallback adapters when no dedicated router model is set", async () => {
    const planStream = vi.fn();
    const router = new VoiceIntentRouter({
      getFallbackAdapter: () =>
        ({
          id: "codex-cli:gpt-6.3-astra",
          provider: "codex-cli",
          planStream,
        }) as never,
    });
    expect(router.isConfigured).toBe(false);
    expect(await router.classify("open calculator", {})).toEqual({
      intent: "look",
    });
    expect(planStream).not.toHaveBeenCalled();
  });

  it("detects explicit desktop GUI action intent in Chinese and English while rejecting small talk and retractions", () => {
    expect(hasExplicitDesktopActionIntent("打开计算器算 55+55")).toBe(true);
    expect(hasExplicitDesktopActionIntent("帮我打开计算器")).toBe(true);
    expect(hasExplicitDesktopActionIntent("请点击保存按钮")).toBe(true);
    expect(hasExplicitDesktopActionIntent("在搜索框输入 hello")).toBe(true);
    expect(
      hasExplicitDesktopActionIntent("Open Calculator and compute 55+55"),
    ).toBe(true);
    expect(
      hasExplicitDesktopActionIntent("Please click the Submit button"),
    ).toBe(true);

    expect(hasExplicitDesktopActionIntent("你好")).toBe(false);
    expect(hasExplicitDesktopActionIntent("What time is it?")).toBe(false);
    expect(hasExplicitDesktopActionIntent("如何开启屏幕录制权限")).toBe(false);
    expect(hasExplicitDesktopActionIntent("打开计算器，算了别开了")).toBe(
      false,
    );
    expect(hasExplicitDesktopActionIntent("停止")).toBe(false);
  });

  it("authorizes skydive_act when Realtime LLM omits user_requested_action on an explicit action transcript, while still rejecting non-action small talk", () => {
    const auth = new VoiceToolAuthorizer("sess-1", 1);
    expect(
      auth.grantFromFinalHumanTranscript({
        sessionId: "sess-1",
        generation: 1,
        inputItemId: "item-act",
        transcript: "打开计算器算 55+55",
      }),
    ).toBe(true);
    const allowed = auth.authorize({
      sessionId: "sess-1",
      generation: 1,
      responseId: "resp-1",
      callId: "call-1",
      toolName: "skydive_act",
      userMode: "drive",
      userRequestedAction: undefined,
    });
    expect(allowed.authorized).toBe(true);

    const authSmallTalk = new VoiceToolAuthorizer("sess-1", 1);
    expect(
      authSmallTalk.grantFromFinalHumanTranscript({
        sessionId: "sess-1",
        generation: 1,
        inputItemId: "item-chat",
        transcript: "你好",
      }),
    ).toBe(true);
    const denied = authSmallTalk.authorize({
      sessionId: "sess-1",
      generation: 1,
      responseId: "resp-2",
      callId: "call-2",
      toolName: "skydive_act",
      userMode: "drive",
      userRequestedAction: undefined,
    });
    expect(denied).toEqual({
      authorized: false,
      reason: "missing_explicit_action_intent",
    });
  });
});
