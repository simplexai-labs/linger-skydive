import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { LiveSkydiveHost } from "./host.js";
import { LiveTriggerRouter } from "./triggers.js";
import type { LiveCommand } from "./types.js";

describe("voice launch revisions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const calls: string[] = [];
    let allowed = true;
    const router = new LiveTriggerRouter({
      platform: "macos",
      canDispatchVoice: () => allowed,
      instantExecutor: (cmd) => {
        calls.push(String(cmd.args.app ?? cmd.verb));
        return true;
      },
    });
    return {
      router,
      calls,
      revoke: () => {
        allowed = false;
      },
    };
  }

  it.each([
    "不要打开日历",
    "输入“打开日历”",
    "如果打开日历会怎么样",
    "日历打开了吗",
    "打开日历？",
    "他说打开计算器",
    "打开日历算了",
    "打开日历，停",
    "don't open Calendar",
    "打开日历，然后删除文件",
    "请把日历或备忘录打开",
    "打开日历还是备忘录",
    "请打开密码",
    "打开日历，不对",
    "打开日历，然后查看周五，不对，改成周四",
  ])("does not speculate on %s", async (text) => {
    const { calls, router } = setup();
    const outcome = router.onPartialTranscript(text);
    await vi.advanceTimersByTimeAsync(500);
    await outcome;
    expect(calls).toEqual([]);
  });

  it.each([
    ["打开日历", "打开备忘录", "Notes"],
    ["麻烦你把日历打开", "麻烦你把日历打开，不对，改成备忘录", "Notes"],
    ["打开日历，然后按", "打开日历，然后打开备忘录", "Calendar"],
  ])("tracks revisions after %s", async (initial, revision, expected) => {
    const { calls, router } = setup();
    const first = router.onPartialTranscript(initial);
    await vi.advanceTimersByTimeAsync(290);
    const next = router.onPartialTranscript(revision);
    await vi.advanceTimersByTimeAsync(400);
    await Promise.all([first, next]);
    expect(calls).toEqual([expected]);
  });

  it("advancing the same app shortens the deadline without restarting it", async () => {
    const { calls, router } = setup();
    const first = router.onPartialTranscript("打开日历");
    await vi.advanceTimersByTimeAsync(90);
    const next = router.onPartialTranscript("打开日历查看周五的会议");
    await vi.advanceTimersByTimeAsync(29);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, next]);
    expect(calls).toEqual(["Calendar"]);
  });

  it.each(["stop", "esc", "new", "typed", "withdraw", "final", "permission"])(
    "cancels an uncommitted launch on %s",
    async (end) => {
      const { calls, router, revoke } = setup();
      const pending = router.onPartialTranscript("打开日历");
      if (end === "stop") router.onStop();
      if (end === "esc") {
        router.setEscPaused(true);
        router.setEscPaused(false);
      }
      if (end === "new") router.onUtteranceStart();
      if (end === "typed") await router.onTypedText("hello");
      if (end === "withdraw") await router.onPartialTranscript("停");
      if (end === "final") await router.onFinalTranscript("打开日历算了");
      if (end === "permission") revoke();
      await vi.advanceTimersByTimeAsync(500);
      await pending;
      expect(calls).toEqual([]);
    },
  );
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function hostFixture(receipt: Promise<boolean>, busy = false) {
  const calls: LiveCommand[] = [];
  const goals: string[] = [];
  let fast = 0;
  const started = deferred<void>();
  const dispatch = deferred<AbortSignal>();
  const host = new LiveSkydiveHost({
    transport: createInMemoryCompanionTransportPair().hostTransport,
    targetOs: "macos",
    settings: { mode: "drive", speculativeVoicePrefetch: true },
    liveModel: {
      async *streamFast(_messages, signal) {
        fast++;
        if (busy) {
          started.resolve();
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          yield "press escape\n";
          return;
        }
        yield 'say "ok"\ndone "ok"\n';
      },
      async completeSlow() {
        throw new Error("unexpected reflection");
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
      async execute(command, _frame, signal) {
        calls.push(command);
        if (command.verb === "open_app") dispatch.resolve(signal);
        const ok = command.verb !== "open_app" || (await receipt);
        return { command, ok, startedAt: Date.now(), finishedAt: Date.now() };
      },
    },
  });
  host.loop.on((e) => {
    if (e.type === "task.started" && e.kind === "task") goals.push(e.text);
  });
  return {
    host,
    router: host.triggerRouter,
    calls,
    goals,
    started,
    dispatch,
    fast: () => fast,
  };
}

describe("voice launch receipts with LiveLoop", () => {
  it.each([true, false])(
    "trims a polite compound goal only after success (ok=%s)",
    async (ok) => {
      const receipt = deferred<boolean>();
      const s = hostFixture(receipt.promise);
      try {
        const head = "嗯，你可以帮我打开一下我的日历";
        const full = head + "，然后查看明天的安排吗？";
        const part = s.router.onPartialTranscript(head);
        const final = s.router.onFinalTranscript(full);
        await s.dispatch.promise;
        expect(s.goals).toEqual([]);
        receipt.resolve(ok);
        await Promise.all([part, final]);
        expect(s.goals).toEqual([ok ? "查看明天的安排吗" : full]);
        expect(s.calls.map((c) => c.verb)).toEqual(["open_app", "say"]);
      } finally {
        await s.host.stop();
      }
    },
  );

  it("rejects a stale final while a non-cooperative executor finishes", async () => {
    const receipt = deferred<boolean>();
    const s = hostFixture(receipt.promise);
    try {
      const part = s.router.onPartialTranscript("打开日历");
      const final = s.router.onFinalTranscript("打开日历，然后看明天");
      const signal = await s.dispatch.promise;
      s.router.onUtteranceStart();
      expect(signal.aborted).toBe(true);
      receipt.resolve(true);
      await part;
      expect((await final)?.status).toBe("superseded");
      expect(s.goals).toEqual([]);
      expect(s.fast()).toBe(0);
    } finally {
      await s.host.stop();
    }
  });

  it("aborts an old stream before launching the replacement, even if the provider emits stale input", async () => {
    const s = hostFixture(Promise.resolve(true), true);
    try {
      const old = s.host.loop.submitTask("previous task");
      await s.started.promise;
      await s.router.onPartialTranscript("等等");
      expect((await old).status).toBe("superseded");
      const replacement = "等等，先打开备忘录";
      const part = s.router.onPartialTranscript(replacement);
      const final = s.router.onFinalTranscript(replacement);
      await part;
      expect((await final)?.steps).toBe(0);
      expect(s.calls.map((c) => c.args.app)).toEqual(["Notes"]);
      expect(s.fast()).toBe(1);
    } finally {
      await s.host.stop();
    }
  });
});
