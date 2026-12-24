import { describe, expect, it, vi } from "vitest";
import { FrameRing } from "../packages/core/src/index.js";
import {
  LiveTriggerRouter,
  isBackgroundMusicHallucinationPartial,
  isIncompletePartialLeadIn,
  matchInstantLiveCommand,
} from "../packages/core/src/live/triggers.js";
import type { LiveCommand } from "../packages/core/src/live/types.js";
import {
  DEFAULT_SYSTEM_AUDIO_CAPTURE_POLICY,
  OnsetFrameAnchorTracker,
  attachOnsetAnchorToUtterance,
  createSystemAudioCapturePolicy,
} from "../packages/core/src/voice/onset-frame-anchor.js";
import {
  ProactiveWatchController,
  type WatchMemoryCommit,
  type WatchPatch,
} from "../packages/core/src/voice/proactive-watch.js";
import {
  SPECULATIVE_DEFERRED_VERBS,
  SPECULATIVE_SAFE_VERBS,
  SpeculativePartialController,
  filterSpeculativeActions,
  isDestructiveOrIrreversibleUtterance,
  isNoiseOrIncompletePartial,
  isSpeculativeVerbAllowed,
  matchSpeculativeTier0,
  type SpeculativeAction,
} from "../packages/core/src/voice/speculative-preact.js";

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SpeculativePartialController", () => {
  it("filters bare filler words and incomplete lead-in prefixes without wasting probes", async () => {
    const noiseSamples = [
      "",
      "   ",
      "...",
      "a",
      "um",
      "uh",
      "uhh...",
      "hmm",
      "嗯",
      "呃",
      "帮我",
      "你好帮我",
      "嗯，你好帮我",
      "um, help me open",
      "请帮我打开",
      "can you",
      "open",
      "打开",
    ];

    for (const sample of noiseSamples) {
      expect(
        isNoiseOrIncompletePartial(sample),
        `expected noise: ${sample}`,
      ).toBe(true);
    }
    expect(isNoiseOrIncompletePartial("open safari")).toBe(false);
    expect(isNoiseOrIncompletePartial("帮我打开浏览器")).toBe(false);

    const probe = vi.fn(async (): Promise<readonly SpeculativeAction[]> => []);
    const dispatched: SpeculativeAction[] = [];
    const controller = new SpeculativePartialController({
      platform: "macos",
      runSpeculativeProbe: probe,
      dispatchAction: (action) => {
        dispatched.push(action);
      },
    });

    for (const sample of noiseSamples) {
      const outcome = await controller.onPartial(sample);
      expect(outcome.status).toBe("filtered_noise");
    }
    expect(probe).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
  });

  it("blocks destructive utterances in EN and ZH while allowing overlay clear", async () => {
    const destructiveSamples = [
      "delete this file",
      "remove the user",
      "send the message",
      "pay $50 now",
      "submit the form",
      "quit safari",
      "close all tabs",
      "uninstall docker",
      "shutdown the machine",
      "帮我删除这个文件",
      "发送这封邮件",
      "确认付款",
      "提交订单",
      "关闭窗口",
      "卸载这个应用",
      "帮我关机",
    ];

    for (const sample of destructiveSamples) {
      expect(
        isDestructiveOrIrreversibleUtterance(sample),
        `expected destructive: ${sample}`,
      ).toBe(true);
    }

    // Reversible overlay clear must NOT be misclassified as destructive.
    expect(isDestructiveOrIrreversibleUtterance("clear overlay")).toBe(false);
    expect(isDestructiveOrIrreversibleUtterance("清除标注")).toBe(false);
    expect(isDestructiveOrIrreversibleUtterance("清屏")).toBe(false);

    const probe = vi.fn(
      async (): Promise<readonly SpeculativeAction[]> => [
        { verb: "click", args: ["100", "200"] },
      ],
    );
    const dispatched: SpeculativeAction[] = [];
    const controller = new SpeculativePartialController({
      platform: "macos",
      runSpeculativeProbe: probe,
      dispatchAction: (action) => {
        dispatched.push(action);
      },
    });

    const outcome = await controller.onPartial("open mail and delete spam");
    expect(outcome.status).toBe("blocked_destructive");
    expect(probe).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
  });

  it("enforces the safe reversible verb allowlist and defers mutating/final verbs", async () => {
    const expectedSafe = [
      "say",
      "open_app",
      "open_url",
      "move",
      "click",
      "double_click",
      "scroll",
      "wait",
      "noop",
      "pen",
      "marker",
      "label",
      "caption",
      "clear",
    ];
    for (const verb of expectedSafe) {
      expect(SPECULATIVE_SAFE_VERBS.has(verb)).toBe(true);
      expect(isSpeculativeVerbAllowed(verb)).toBe(true);
    }

    const expectedDeferred = ["done", "type", "press", "hotkey", "drag"];
    for (const verb of expectedDeferred) {
      expect(SPECULATIVE_DEFERRED_VERBS.has(verb)).toBe(true);
      expect(isSpeculativeVerbAllowed(verb)).toBe(false);
    }

    const filtered = filterSpeculativeActions([
      { verb: "scroll", args: ["down"] },
      { verb: "open_url", target: "https://github.com" },
      { verb: "open_url", target: "javascript:alert(1)" },
      { verb: "open_app", target: "Keychain Access" },
      { verb: "type", args: ["hello"] },
      { verb: "press", args: ["Return"] },
      { verb: "hotkey", args: ["cmd+q"] },
      { verb: "drag", args: ["10", "10", "50", "50"] },
      { verb: "done", args: ["finished"] },
    ]);

    expect(filtered.allowed.map((a) => a.verb)).toEqual(["scroll", "open_url"]);
    expect(filtered.deferred.map((a) => a.verb)).toEqual([
      "open_url",
      "open_app",
      "type",
      "press",
      "hotkey",
      "drag",
      "done",
    ]);

    const dispatched: SpeculativeAction[] = [];
    const deferredSeen: SpeculativeAction[] = [];
    const controller = new SpeculativePartialController({
      platform: "macos",
      runSpeculativeProbe: async () => [
        { verb: "move", args: ["200", "300"] },
        { verb: "type", args: ["secret"] },
        { verb: "done", args: ["ok"] },
      ],
      dispatchAction: (action) => {
        dispatched.push(action);
      },
      onDeferredActions: (deferred) => {
        deferredSeen.push(...deferred);
      },
    });

    const outcome = await controller.onPartial("scroll down the page");
    expect(outcome.status).toBe("probed");
    expect(dispatched).toEqual([{ verb: "move", args: ["200", "300"] }]);
    expect(deferredSeen.map((a) => a.verb)).toEqual(["type", "done"]);
  });

  it("performs OS-aware Tier-0 matching for macOS vs Windows and deduplicates per utterance", async () => {
    expect(matchSpeculativeTier0("open Safari", "macos")?.action).toEqual({
      verb: "open_app",
      target: "Safari",
      args: ["Safari"],
    });
    expect(matchSpeculativeTier0("open Safari", "windows")).toBeUndefined();

    expect(matchSpeculativeTier0("open Notepad", "windows")?.action).toEqual({
      verb: "open_app",
      target: "notepad.exe",
      args: ["notepad.exe"],
    });
    expect(matchSpeculativeTier0("open Notepad", "macos")).toBeUndefined();

    expect(matchSpeculativeTier0("open Chrome", "macos")?.action.target).toBe(
      "Google Chrome",
    );
    expect(matchSpeculativeTier0("open Chrome", "windows")?.action.target).toBe(
      "chrome.exe",
    );

    expect(matchSpeculativeTier0("打开 GitHub", "windows")?.action).toEqual({
      verb: "open_url",
      target: "https://github.com",
      args: ["https://github.com"],
    });

    expect(matchSpeculativeTier0("清除标注", "macos")?.action).toEqual({
      verb: "clear",
    });

    const dispatched: Array<{ action: SpeculativeAction; source: string }> = [];
    const probe = vi.fn(async (): Promise<readonly SpeculativeAction[]> => []);
    const controller = new SpeculativePartialController({
      platform: "macos",
      runSpeculativeProbe: probe,
      dispatchAction: (action, source) => {
        dispatched.push({ action, source });
      },
    });

    const first = await controller.onPartial("open safari");
    const second = await controller.onPartial("please open safari");
    expect(first.status).toBe("executed_tier0");
    expect(second.status).toBe("deduplicated");
    expect(dispatched).toHaveLength(1);
    expect(probe).not.toHaveBeenCalled();

    // Finalizing utterance starts a fresh utterance generation, allowing Tier-0 again.
    controller.onFinalSpeech("open safari");
    const nextUtterance = await controller.onPartial("open safari");
    expect(nextUtterance.status).toBe("executed_tier0");
    expect(dispatched).toHaveLength(2);
  });

  it("coalesces queued partials while a probe is in flight and supersedes on final speech", async () => {
    const firstProbe = createDeferred<readonly SpeculativeAction[]>();
    const secondProbe = createDeferred<readonly SpeculativeAction[]>();
    const seenPartials: string[] = [];
    const dispatched: SpeculativeAction[] = [];

    const controller = new SpeculativePartialController({
      platform: "macos",
      runSpeculativeProbe: async (partial) => {
        seenPartials.push(partial);
        if (seenPartials.length === 1) return firstProbe.promise;
        return secondProbe.promise;
      },
      dispatchAction: (action) => {
        dispatched.push(action);
      },
    });

    const p1 = controller.onPartial("look at the left sidebar");
    expect(controller.isProbeInFlight).toBe(true);

    const q2 = await controller.onPartial("look at the left sidebar settings");
    const q3 = await controller.onPartial(
      "look at the left sidebar settings panel",
    );
    expect(q2.status).toBe("queued_pending");
    expect(q3.status).toBe("queued_pending");
    expect(controller.pendingPartial).toBe(
      "look at the left sidebar settings panel",
    );

    firstProbe.resolve([{ verb: "move", args: ["100", "200"] }]);
    // Allow microtasks to kick off the coalesced probe for partial 3.
    await Promise.resolve();
    await Promise.resolve();

    secondProbe.resolve([{ verb: "label", args: ["100", "200", "Settings"] }]);
    const res = await p1;
    expect(res.status).toBe("probed");

    // Partial 2 was replaced by partial 3 and never invoked a probe.
    expect(seenPartials).toEqual([
      "look at the left sidebar",
      "look at the left sidebar settings panel",
    ]);
    expect(dispatched).toEqual([
      { verb: "move", args: ["100", "200"] },
      { verb: "label", args: ["100", "200", "Settings"] },
    ]);

    // Verify final speech supersedes an in-flight probe and clears pending partials.
    const slowProbe = createDeferred<readonly SpeculativeAction[]>();
    const lateDispatched: SpeculativeAction[] = [];
    let abortedSignal = false;
    const cancelController = new SpeculativePartialController({
      platform: "macos",
      runSpeculativeProbe: async (_partial, signal) => {
        signal.addEventListener("abort", () => {
          abortedSignal = true;
        });
        return slowProbe.promise;
      },
      dispatchAction: (action) => {
        lateDispatched.push(action);
      },
    });

    const inflight = cancelController.onPartial("scroll down the news feed");
    await cancelController.onPartial("scroll down the news feed slowly");
    cancelController.onFinalSpeech("scroll down the news feed slowly");
    slowProbe.resolve([{ verb: "scroll", args: ["down"] }]);

    expect((await inflight).status).toBe("superseded");
    expect(abortedSignal).toBe(true);
    expect(lateDispatched).toHaveLength(0);
    expect(cancelController.conversationHistory).toEqual([
      "scroll down the news feed slowly",
    ]);
  });

  it("supports soft pause during human barge-in without losing conversation history", async () => {
    const dispatched: SpeculativeAction[] = [];
    const controller = new SpeculativePartialController({
      platform: "macos",
      dispatchAction: (action) => {
        dispatched.push(action);
      },
    });

    controller.onFinalSpeech("check my calendar");
    controller.setSoftPaused(true);
    expect(controller.isSoftPaused).toBe(true);

    const pausedOutcome = await controller.onPartial("open Safari");
    expect(pausedOutcome.status).toBe("paused");
    expect(dispatched).toHaveLength(0);
    expect(controller.pausedActionCount).toBe(1);
    expect(controller.conversationHistory).toEqual(["check my calendar"]);

    // Unpausing flushes the buffered reversible action.
    controller.setSoftPaused(false);
    await controller.waitForIdle();
    expect(dispatched).toEqual([
      { verb: "open_app", target: "Safari", args: ["Safari"] },
    ]);
    expect(controller.conversationHistory).toEqual(["check my calendar"]);

    // Cancelling while soft-paused discards buffered dispatch but keeps history.
    controller.beginUtterance();
    controller.setSoftPaused(true);
    await controller.onPartial("clear overlay");
    expect(controller.pausedActionCount).toBe(1);
    controller.cancel();
    controller.setSoftPaused(false);
    await controller.waitForIdle();
    expect(dispatched).toHaveLength(1);
    expect(controller.conversationHistory).toEqual(["check my calendar"]);
  });
});

describe("ProactiveWatchController", () => {
  it("skips when disabled, busy, speaking, in cooldown, under min interval, or below visual diff threshold", async () => {
    let nowMs = 10_000;
    let idle = true;
    const probe = vi.fn(async () => ({ commands: [{ verb: "noop" }] }));
    const memory: WatchMemoryCommit[] = [];

    const controller = new ProactiveWatchController({
      enabled: false,
      now: () => nowMs,
      isIdle: () => idle,
      runWatchProbe: probe,
      commitToMemory: (entry) => {
        memory.push(entry);
      },
    });

    // Disabled
    expect(
      (
        await controller.onVisualFrame({
          seq: 1,
          capturedAtMs: nowMs,
          visualDiffRatio: 0.2,
        })
      ).skipReason,
    ).toBe("disabled");

    controller.setEnabled(true);

    // Not idle
    idle = false;
    expect(
      (
        await controller.onVisualFrame({
          seq: 2,
          capturedAtMs: nowMs,
          visualDiffRatio: 0.2,
        })
      ).skipReason,
    ).toBe("not_idle");
    idle = true;

    // In speech
    controller.setInSpeech(true);
    expect(
      (
        await controller.onVisualFrame({
          seq: 3,
          capturedAtMs: nowMs,
          visualDiffRatio: 0.2,
        })
      ).skipReason,
    ).toBe("in_speech");
    controller.setInSpeech(false);

    // Post-action cooldown (default 800ms)
    controller.recordAction(nowMs);
    nowMs += 500;
    expect(
      (
        await controller.onVisualFrame({
          seq: 4,
          capturedAtMs: nowMs,
          visualDiffRatio: 0.2,
        })
      ).skipReason,
    ).toBe("post_action_cooldown");

    // Past cooldown, but visual diff below threshold (default 0.03)
    nowMs += 400;
    expect(
      (
        await controller.onVisualFrame({
          seq: 5,
          capturedAtMs: nowMs,
          visualDiffRatio: 0.029,
        })
      ).skipReason,
    ).toBe("below_diff_threshold");

    // Trigger valid noop probe -> leaves memory completely untouched
    const noopRes = await controller.onVisualFrame({
      seq: 6,
      capturedAtMs: nowMs,
      visualDiffRatio: 0.05,
    });
    expect(noopRes.triggered).toBe(true);
    expect(noopRes.acted).toBe(false);
    expect(noopRes.committedToMemory).toBe(false);
    expect(memory).toHaveLength(0);
    expect(probe).toHaveBeenCalledTimes(1);

    // Min interval (default 600ms)
    nowMs += 300;
    expect(
      (
        await controller.onVisualFrame({
          seq: 7,
          capturedAtMs: nowMs,
          visualDiffRatio: 0.1,
        })
      ).skipReason,
    ).toBe("min_interval");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("commits real alerts to memory and preserves outer watches verbatim while dropping resolved inner alerts", async () => {
    let nowMs = 20_000;
    const memory: WatchMemoryCommit[] = [];
    const cleanupCalls: Array<{
      spokenSummary: string;
      activeWatches: readonly string[];
    }> = [];

    const controller = new ProactiveWatchController({
      enabled: true,
      now: () => nowMs,
      isIdle: () => true,
      runWatchProbe: async () => ({
        commands: [
          { verb: "say", text: "The installer download has finished." },
        ],
      }),
      commitToMemory: (entry) => {
        memory.push(entry);
      },
      cleanupWatchState: (spokenSummary, activeWatches): WatchPatch => {
        cleanupCalls.push({ spokenSummary, activeWatches });
        return {
          resolved: ["let me know when the download finishes"],
          active: ["watch the CI build until all checks pass"],
          keepWatching: true,
        };
      },
    });

    controller.addWatch("watch the CI build until all checks pass");
    controller.addWatch("let me know when the download finishes");

    const res = await controller.onVisualFrame({
      seq: 10,
      capturedAtMs: nowMs,
      visualDiffRatio: 0.12,
    });

    expect(res.triggered).toBe(true);
    expect(res.acted).toBe(true);
    expect(res.committedToMemory).toBe(true);
    expect(res.spokenSummary).toBe("The installer download has finished.");
    expect(memory).toHaveLength(1);
    expect(cleanupCalls).toHaveLength(1);
    expect(controller.activeWatches).toEqual([
      "watch the CI build until all checks pass",
    ]);
    expect(controller.enabled).toBe(true);

    // When the outer watch also resolves with keepWatching: false, watch disables cleanly.
    nowMs += 1_000;
    const finalController = new ProactiveWatchController({
      enabled: true,
      now: () => nowMs,
      isIdle: () => true,
      runWatchProbe: async () => ({
        commands: [{ verb: "say", text: "CI build passed." }],
      }),
      commitToMemory: (entry) => {
        memory.push(entry);
      },
      cleanupWatchState: () => ({
        resolved: ["watch the CI build until all checks pass"],
        active: [],
        keepWatching: false,
      }),
    });
    finalController.addWatch("watch the CI build until all checks pass");

    await finalController.onVisualFrame({
      seq: 11,
      capturedAtMs: nowMs,
      visualDiffRatio: 0.25,
    });
    expect(finalController.activeWatches).toEqual([]);
    expect(finalController.enabled).toBe(false);
  });

  it("clearAllWatches() cancels in-flight probes so cancelled watches never resurface", async () => {
    const slowProbe = createDeferred<{
      readonly commands: readonly {
        readonly verb: string;
        readonly text?: string;
      }[];
    }>();
    const memory: WatchMemoryCommit[] = [];
    let aborted = false;

    const controller = new ProactiveWatchController({
      enabled: true,
      now: () => 50_000,
      isIdle: () => true,
      runWatchProbe: async (_frame, _watches, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return slowProbe.promise;
      },
      commitToMemory: (entry) => {
        memory.push(entry);
      },
      cleanupWatchState: () => ({
        resolved: [],
        active: ["should never resurface"],
        keepWatching: true,
      }),
    });

    controller.addWatch("should never resurface");
    const pending = controller.onVisualFrame({
      seq: 20,
      capturedAtMs: 50_000,
      visualDiffRatio: 0.2,
    });

    // User presses Esc / stop mid-probe.
    controller.clearAllWatches();
    expect(aborted).toBe(true);
    expect(controller.enabled).toBe(false);
    expect(controller.activeWatches).toEqual([]);

    slowProbe.resolve({
      commands: [{ verb: "say", text: "Late alert" }],
    });
    const result = await pending;
    expect(result.skipReason).toBe("cancelled");
    expect(result.acted).toBe(false);
    expect(result.committedToMemory).toBe(false);
    expect(memory).toHaveLength(0);
    expect(controller.activeWatches).toEqual([]);
    expect(controller.enabled).toBe(false);
  });
});

describe("OnsetFrameAnchorTracker & SystemAudioCapturePolicy", () => {
  it("locks the exact frame at or immediately before speech_onset_ms even when newer frames arrive", () => {
    const tracker = new OnsetFrameAnchorTracker({ lookbackWindowMs: 1_500 });

    tracker.recordFrame(10, 1_000);
    tracker.recordFrame(11, 1_400);
    tracker.recordFrame(12, 1_850);

    const locked = tracker.markSpeechOnset(1_920);
    expect(locked).toEqual({
      onsetMs: 1_920,
      anchorFrameSeq: 12,
      frameCapturedAtMs: 1_850,
      deltaMs: 70,
      annotation: "[speech_onset_frame=seq#12]",
    });

    // Newer frames arrive while user is still speaking; locked anchor MUST NOT shift!
    tracker.recordFrame(13, 2_100);
    tracker.recordFrame(14, 2_450);
    tracker.recordFrame(15, 2_800);

    expect(tracker.peekCurrentAnchor()?.anchorFrameSeq).toBe(12);

    const consumed = tracker.consumeCurrentAnchor();
    expect(consumed?.anchorFrameSeq).toBe(12);
    expect(attachOnsetAnchorToUtterance("click that button", consumed)).toBe(
      "[speech_onset_frame=seq#12] click that button",
    );
    // Single-use consume clears the current anchor.
    expect(tracker.consumeCurrentAnchor()).toBeUndefined();
  });

  it("respects lookback window, ignores future frames, and syncs from FrameRing", () => {
    const ring = new FrameRing(4);
    ring.pushJpeg(5, 10_000, new Uint8Array([1, 2, 3]), 1);
    ring.pushJpeg(6, 12_000, new Uint8Array([4, 5, 6]), 1);

    const tracker = new OnsetFrameAnchorTracker({ lookbackWindowMs: 1_500 });
    tracker.syncFromFrameRing(ring);

    // Speech onset before earliest frame -> no anchor (never binds to future frame).
    expect(tracker.markSpeechOnset(9_500)).toBeUndefined();

    // Speech onset outside lookback window (12_000 + 2_000 > 1_500ms) -> undefined.
    expect(tracker.markSpeechOnset(14_000)).toBeUndefined();

    // Exact match on seq#6 timestamp -> deltaMs === 0.
    const exact = tracker.markSpeechOnset(12_000);
    expect(exact?.anchorFrameSeq).toBe(6);
    expect(exact?.deltaMs).toBe(0);
  });

  it("defaults SystemAudioCapturePolicy to opt-in disabled with current-process audio exclusion", () => {
    expect(DEFAULT_SYSTEM_AUDIO_CAPTURE_POLICY).toEqual({
      enabled: false,
      excludesCurrentProcessAudio: true,
      requiresPerSessionConsent: true,
      indicatorVisible: false,
    });

    const tracker = new OnsetFrameAnchorTracker();
    expect(tracker.systemAudioPolicy).toEqual({
      enabled: false,
      excludesCurrentProcessAudio: true,
      requiresPerSessionConsent: true,
      indicatorVisible: false,
    });

    const optedIn = tracker.setSystemAudioPolicy({ enabled: true });
    expect(optedIn).toEqual({
      enabled: true,
      excludesCurrentProcessAudio: true,
      requiresPerSessionConsent: true,
      indicatorVisible: true,
    });

    const custom = createSystemAudioCapturePolicy({
      enabled: true,
      indicatorVisible: true,
    });
    expect(custom.excludesCurrentProcessAudio).toBe(true);
    expect(custom.requiresPerSessionConsent).toBe(true);
  });
});

describe("Streaming Partial ASR Lead-In, Music Hallucination & Mid-Sentence Prep Guards", () => {
  it("filters non-CJK/non-Latin background-music ASR hallucinations and incomplete polite lead-ins in LiveTriggerRouter", async () => {
    const musicHallucinations = ["प", "กขคง", "♪ ♫ ♬", "أهلا", "… — …"];
    for (const sample of musicHallucinations) {
      expect(
        isBackgroundMusicHallucinationPartial(sample),
        `expected music hallucination: ${sample}`,
      ).toBe(true);
      expect(
        isNoiseOrIncompletePartial(sample),
        `expected noise: ${sample}`,
      ).toBe(true);
    }

    const incompleteLeadIns = [
      "你好",
      "你好帮",
      "你好帮我",
      "你好帮我把",
      "请帮我",
      "请帮我把",
      "帮我看",
      "帮我看看",
      "请问",
      "我说的是",
      "我想",
      "那个",
      "就是",
    ];
    for (const leadIn of incompleteLeadIns) {
      expect(
        isIncompletePartialLeadIn(leadIn),
        `expected incomplete lead-in: ${leadIn}`,
      ).toBe(true);
    }

    let speculativeCalls = 0;
    const instantCommands: LiveCommand[] = [];
    const router = new LiveTriggerRouter({
      platform: "macos",
      instantExecutor: (cmd) => {
        instantCommands.push(cmd);
      },
      loop: {
        state: "idle",
        lastActionFinishedAt: 0,
        submitTask: () =>
          Promise.resolve({
            type: "task.completed",
            taskId: "t-1",
            kind: "task",
            status: "completed",
            steps: 1,
            totalMs: 1,
            cacheHitRatio: 0,
          }),
        submitPartial: () => {
          speculativeCalls += 1;
          return Promise.resolve({
            type: "task.completed",
            taskId: "p-1",
            kind: "speculative",
            status: "completed",
            steps: 1,
            totalMs: 1,
            cacheHitRatio: 0,
          });
        },
        submitScreenWatch: () =>
          Promise.resolve({
            type: "task.completed",
            taskId: "w-1",
            kind: "watch",
            status: "noop",
            steps: 1,
            totalMs: 1,
            cacheHitRatio: 0,
          }),
        pushLive() {},
      },
    });

    for (const sample of [
      ...musicHallucinations,
      ...incompleteLeadIns,
      "点一下", // 3 chars < 5-char first-attempt threshold
    ]) {
      const res = await router.onPartialTranscript(sample);
      expect(res.action).toBe("ignored_filler_or_short");
    }
    expect(speculativeCalls).toBe(0);
    expect(instantCommands).toHaveLength(0);

    // Mid-sentence safe app/site phrases trigger zero-model instant execution!
    const vsCodeOut = await router.onPartialTranscript(
      "你需要在VS Code打开这个项目",
    );
    expect(vsCodeOut.action).toBe("executed_instant");
    expect(vsCodeOut.command?.args.app).toBe("Visual Studio Code");

    const bilibiliOut = await router.onPartialTranscript("帮我打开B站看个视频");
    expect(bilibiliOut.action).toBe("executed_instant");
    expect(bilibiliOut.command?.args.url).toBe("https://www.bilibili.com");

    // OS-aware catalog parity for Paint/Freeform, Lark, and arXiv.
    expect(matchInstantLiveCommand("打开画板", "macos")?.command.args.app).toBe(
      "Freeform",
    );
    expect(
      matchInstantLiveCommand("打开画板", "windows")?.command.args.app,
    ).toBe("mspaint.exe");
    expect(matchSpeculativeTier0("打开飞书", "macos")?.action.target).toBe(
      "Lark",
    );
    expect(matchSpeculativeTier0("open arXiv", "windows")?.action.target).toBe(
      "https://arxiv.org",
    );

    // Actionable >= 5 char non-instant partial launches speculative fast step.
    router.onUtteranceStart();
    const realPartial = await router.onPartialTranscript("点击右上角的设置按钮");
    expect(realPartial.action).toBe("started_speculative");
    await realPartial.taskPromise;
    expect(speculativeCalls).toBe(1);
  });
});
