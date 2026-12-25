import { describe, expect, it, vi } from "vitest";
import { LiveSkydiveHost } from "../live/host.js";
import { LiveLoop } from "../live/loop.js";
import { parseLiveCommand } from "../live/grammar.js";
import {
  BINARY_KIND_JPEG,
  type ComputerCommandsData,
  type HostToCompanionMessage,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import type { TlsWebSocketClient } from "../transport/tls-ws-client.js";
import {
  SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
  createRealtimeVoiceProvider,
} from "./realtime-provider.js";
import { triageUtterance } from "./utterance-triage.js";
import {
  isAmbientBackchannelOrNonCommand,
  isSpokenStop,
} from "./voice-intent-router.js";

describe("UtteranceTriage v2 & Track 6 voice/live parity (WHI-1903)", () => {
  it("classifies cancel phrases as stop (not backchannel) while keeping multi-clause pivots as steer", () => {
    for (const phrase of ["算了", "不用了", "never mind", "nevermind", "forget it"]) {
      expect(isAmbientBackchannelOrNonCommand(phrase, true)).toBe(false);
      expect(isSpokenStop(phrase, true)).toBe(true);
      expect(
        triageUtterance(phrase, {
          activeTaskRunning: true,
          mode: "drive",
          nowMs: 10_000,
        }),
      ).toEqual({ decision: "stop", reason: "spoken_stop" });
    }

    // Mid-sentence pause partial checks (`busy = false`) must not prematurely abort a pivot clause.
    expect(isSpokenStop("算了", false)).toBe(false);
    expect(isSpokenStop("never mind", false)).toBe(false);

    // Multi-clause self-correction steers the active task rather than stopping.
    expect(
      triageUtterance("算了，点右边那个", {
        activeTaskRunning: true,
        mode: "drive",
        nowMs: 10_000,
      }),
    ).toEqual({ decision: "steer", reason: "active_task_steer" });
    expect(
      triageUtterance("never mind, click the right one", {
        activeTaskRunning: true,
        mode: "drive",
        nowMs: 10_000,
      }),
    ).toEqual({ decision: "steer", reason: "active_task_steer" });
  });

  it("enforces echo drop (<=3s), awaiting-answer steer (<=8s ?/？ or confirm), backchannel drop, idle new_task, and dictation passthrough", () => {
    // 1. Mid-task ambient filler -> drop
    for (const filler of ["嗯", "哈哈", "yeah", "okay", "谢谢"]) {
      expect(
        triageUtterance(filler, {
          activeTaskRunning: true,
          mode: "drive",
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "drop", reason: "ambient_backchannel" });
    }

    // 2. After `say "要发送吗？"` within 8s -> short reply "可以" / "好的" / "对" steers!
    for (const reply of ["可以", "好的", "对", "okay"]) {
      expect(
        triageUtterance(reply, {
          activeTaskRunning: true,
          mode: "drive",
          lastSayText: "要发送吗？",
          lastSayAtMs: 15_000,
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "steer", reason: "awaiting_user_answer" });
    }
    expect(
      triageUtterance("可以", {
        activeTaskRunning: true,
        mode: "drive",
        pendingConfirm: true,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "steer", reason: "awaiting_user_answer" });

    // 3. Speaker echo within 3s -> drop; outside 3s -> steer
    expect(
      triageUtterance("我帮你点一下", {
        activeTaskRunning: true,
        mode: "drive",
        lastSayText: "我帮你点一下。",
        lastSayAtMs: 18_200,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "drop", reason: "tts_echo" });
    expect(
      triageUtterance("我帮你点一下", {
        activeTaskRunning: true,
        mode: "drive",
        lastSayText: "我帮你点一下。",
        lastSayAtMs: 15_000,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "steer", reason: "active_task_steer" });

    // 4. Mid-task steering instruction -> steer
    expect(
      triageUtterance("不对，点右边", {
        activeTaskRunning: true,
        mode: "drive",
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "steer", reason: "active_task_steer" });

    // 5. No active task or Guide mode -> new_task
    expect(
      triageUtterance("嗯", {
        activeTaskRunning: false,
        mode: "drive",
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "new_task", reason: "inactive_or_non_drive" });
    expect(
      triageUtterance("帮我看看这个按钮", {
        activeTaskRunning: true,
        mode: "guide",
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "new_task", reason: "inactive_or_non_drive" });

    // 6. Dictation mode -> never drops backchannel
    expect(
      triageUtterance("好的", {
        activeTaskRunning: true,
        mode: "drive",
        dictationActive: true,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "steer", reason: "dictation_passthrough" });
    expect(
      triageUtterance("好的", {
        activeTaskRunning: false,
        mode: "drive",
        dictationActive: true,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "new_task", reason: "dictation_passthrough" });
  });

  it.each([false, true])("integrates with LiveSkydiveHost + in-memory companion (navigation=%s): drops backchannel without superseding or persisting, preempts stale click on steer, stops on '算了', and enters adaptive hold bypass after 3 drops", async (navigation) => {
    const dispatchedBatches: ComputerCommandsData[] = [];
    const holdMessages: Array<{
      readonly hold_epoch: number;
      readonly held: boolean;
      readonly speech_seq?: number;
    }> = [];
    const seenFastUserPrompts: string[] = [];

    const callBarriers = new Map<number, Promise<void>>();
    const callResolvers = new Map<number, () => void>();
    for (const idx of [1, 2, 4]) {
      callBarriers.set(
        idx,
        new Promise<void>((r) => {
          callResolvers.set(idx, r);
        }),
      );
    }

    const pair2 = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://track6-triage-deterministic",
    });
    let stepNum = 0;
    const stepEntered = new Map<number, () => void>();
    const waitStepEntered = (n: number): Promise<void> =>
      new Promise<void>((r) => {
        stepEntered.set(n, r);
      });

    const host2 = new LiveSkydiveHost({
      transport: pair2.hostTransport,
      ...(navigation ? { navigation: {}, targetOs: "macos" as const } : {}),
      storagePath: ":memory:",
      settings: { mode: "drive" },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        fastBurstMaxSteps: 3,
      },
      liveModel: {
        async *streamFast(messages) {
          stepNum += 1;
          const lastUser = [...messages]
            .reverse()
            .find((m) => m.role === "user");
          const promptStr =
            typeof lastUser?.content === "string"
              ? lastUser.content
              : JSON.stringify(lastUser?.content ?? "");
          seenFastUserPrompts.push(promptStr);
          stepEntered.get(stepNum)?.();
          const barrier = callBarriers.get(stepNum);
          if (barrier) await barrier;

          if (stepNum === 1) {
            yield "click 200 200 left\n";
          } else if (stepNum === 2) {
            // Streamed BEFORE user steers "不对，点右边" -> must be preempted!
            yield "click 150 150 left\n";
          } else if (stepNum === 3) {
            yield 'click 820 200 left\ndone "clicked right"\n';
          } else {
            yield "wait 2000\n";
          }
        },
        async completeSlow() {
          const done = stepNum >= 3;
          return {
            content: JSON.stringify({
              goal_met: done,
              keep_running: !done,
              next_plan: done ? "" : "click 820 200 left",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
    });
    await host2.start();

    const comp2 = pair2.createCompanionClient();
    dispatchedBatches.length = 0;
    holdMessages.length = 0;
    seenFastUserPrompts.length = 0;
    let seq2 = 1;
    const pushFrame2 = (): void => {
      const s = seq2++;
      comp2.sendEnvelope("media.frame.meta", {
        seq: s,
        frame_gen: 1,
        display_id: 1,
        width: 1000,
        height: 800,
        scale: 1,
        active_display_rect: [0, 0, 1000, 800],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1000, 800],
            scale: 1,
            is_active: true,
          },
        ],
        frontmost_bundle_id: "com.apple.Safari",
        frontmost_app: "Safari",
        capture_pid: 5252,
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: s * 100,
      });
      comp2.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        s,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
    };

    comp2.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        dispatchedBatches.push(msg.data);
        queueMicrotask(() => {
          comp2.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            lease_epoch: msg.data.lease_epoch,
          });
          pushFrame2();
        });
      } else if (msg.type === "computer.hold") {
        holdMessages.push(msg.data);
      }
    });

    comp2.connect();
    comp2.sendEnvelope("auth", {
      token: host2.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 5252,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
        "speech_hold_v2",
      ],
    });
    comp2.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    pushFrame2();

    const step1P = waitStepEntered(1);
    const step2P = waitStepEntered(2);
    const step3P = waitStepEntered(3);
    const turnPromise = host2.runTurn("点击页面上的按钮");
    await step1P;
    const originalTaskId = host2.loop.activeTaskId;
    expect(originalTaskId).toBeTruthy();

    // 1. Test F7 first (before 3-drop adaptive bypass):
    // Hold speech during Step 1, let model emit stale `click 200 200 left` into softPaused queue,
    // then steer "不对，点右边" -> stale click MUST be preempted via `preempted:live_speech_interrupt`!
    comp2.sendEnvelope("voice.speech_onset", { seq: 1 });
    callResolvers.get(1)?.();
    await new Promise((r) => setTimeout(r, 15));
    comp2.sendEnvelope("input.text", {
      text: "不对，点右边",
      source: "voice",
    });

    await step2P;
    expect(host2.loop.activeTaskId).toBe(originalTaskId);
    expect(host2.loop.activeGoalAmendments).toEqual(["不对，点右边"]);
    // Step 1's stale `click 200 200` was preempted and NEVER sent to the companion!
    expect(dispatchedBatches).toHaveLength(0);

    // 2. Test F6 + F9 during Step 2:
    // 3 ambient backchannel drops ("嗯", "哈哈", "好的") -> 4th `voice.speech_onset` enters adaptive hold bypass!
    for (let i = 2; i <= 4; i += 1) {
      comp2.sendEnvelope("voice.speech_onset", { seq: i });
      comp2.sendEnvelope("input.text", {
        text: i === 2 ? "嗯" : i === 3 ? "哈哈" : "好的",
        source: "voice",
      });
    }
    comp2.sendEnvelope("voice.speech_onset", { seq: 5 });
    const snapAfterDrops = host2.getFullDuplexRuntimeSnapshot();
    expect(snapAfterDrops.voiceTriage.drop).toBe(3);
    expect(snapAfterDrops.voiceTriage.steer).toBe(1);
    expect(snapAfterDrops.voiceTriage.holdBypassCount).toBe(1);
    expect(
      holdMessages.some((m) => m.speech_seq === 5 && m.held === false),
    ).toBe(true);

    // Release Step 2 (`click 150 150`) and Step 3 (`click 820 200` + `done`) -> task completes cleanly!
    callResolvers.get(2)?.();
    await step3P;

    const turnResult = await turnPromise;
    expect(turnResult.ok).toBe(true);
    expect(turnResult.status).toBe("completed");
    expect(
      turnResult.records.some(
        (r) => r.verdict.reason === "preempted:live_speech_interrupt",
      ),
    ).toBe(true);
    expect(dispatchedBatches).toHaveLength(2);
    // Step 2 prompt received both the amended goal AND the unverified-speaker live note, and ZERO dropped filler words!
    expect(seenFastUserPrompts[1]).toContain("Live user updates: 不对，点右边");
    expect(seenFastUserPrompts[1]).toContain("[Live mic, speaker unverified]");
    expect(seenFastUserPrompts.join("\n")).not.toContain("哈哈");

    // Case B: Spoken cancel phrase "算了" cancels an active running task
    const step4P = waitStepEntered(4);
    const turn2Promise = host2.runTurn("一直等待结果");
    await step4P;
    callResolvers.get(4)?.();
    await new Promise((r) => setTimeout(r, 20));
    comp2.sendEnvelope("input.text", {
      text: "算了",
      source: "voice",
    });
    const turn2Result = await turn2Promise;
    expect(turn2Result.ok).toBe(false);
    expect(turn2Result.status).toBe("cancelled");
    expect(host2.getFullDuplexRuntimeSnapshot().voiceTriage.stop).toBeGreaterThanOrEqual(
      1,
    );

    await host2.stop();
  });

  it("executes SafetyGate-approved low-risk speculative clicks immediately while pre-hovering and deferring high-risk clicks", async () => {
    const executedVerbs: string[] = [];
    const deferredReasons: string[] = [];
    let allowSafeClick = true;

    const modelScripts = [
      "click 320 240 left\n",
      "click 640 480 left\n",
    ];
    let idx = 0;

    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          const next = modelScripts[idx++] ?? "noop\n";
          yield next;
        },
        async completeSlow() {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd) {
          executedVerbs.push(`${cmd.verb}:${String(cmd.args.x ?? "")},${String(cmd.args.y ?? "")}`);
          return {
            command: cmd,
            ok: true,
            startedAt: 100,
            finishedAt: 105,
          };
        },
      },
      frames: {
        latest: () => ({
          seq: 1,
          companionSeq: 1,
          frameGen: 1,
          ts: Date.now(),
          width: 1280,
          height: 800,
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        }),
        capture: async () => undefined,
        waitFresh: async () => ({ fresh: true }),
      },
      assessSpeculativeClick: (cmd) => {
        expect(parseLiveCommand(cmd.raw)?.verb).toBe("click");
        return allowSafeClick;
      },
    });
    loop.on((ev) => {
      if (ev.type === "command.deferred") {
        deferredReasons.push(ev.reason);
      }
    });

    // 1. Safe click allowed -> executes click immediately during partial speech!
    const safeRes = await loop.submitPartial("click the neutral tab");
    expect(safeRes.status).toBe("completed");
    expect(executedVerbs).toEqual(["click:320,240"]);
    expect(deferredReasons).toHaveLength(0);

    // 2. Destructive / confirm-gated click -> pre-hovers `move 640 480` and defers `click`!
    executedVerbs.length = 0;
    allowSafeClick = false;
    const riskyRes = await loop.submitPartial("click delete account");
    expect(riskyRes.status).toBe("noop");
    expect(executedVerbs).toEqual(["move:640,480"]);
    expect(deferredReasons).toEqual(["deferred_until_final_speech"]);

    await loop.close();
  });

  it("routes GeminiLiveVoiceProvider DSL action lines in 1 hop via onExecuteDirectActionLine without invoking a 2nd VLM turn", async () => {
    const sentFrames: string[] = [];
    let inboundTextHandler: ((raw: string) => void) | undefined;

    let wsOpen = true;
    const fakeWs = {
      get isOpen() {
        return wsOpen;
      },
      sendText(text: string) {
        sentFrames.push(text);
      },
      on(event: string, listener: (raw: string) => void) {
        if (event === "text") {
          inboundTextHandler = listener;
        }
        return fakeWs;
      },
      abort() {
        wsOpen = false;
      },
      async close() {
        wsOpen = false;
      },
    } as unknown as TlsWebSocketClient;

    const onExecuteTurn = vi.fn();
    const directExecuted: string[] = [];

    const provider = createRealtimeVoiceProvider(
      {
        provider: "gemini",
        apiKey: "test-gemini-key",
        webSocketUrl: "ws://127.0.0.1:19999/gemini",
        loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        socketFactory: async () => fakeWs,
      },
      {
        sessionId: "gem-1",
        generation: 1,
        getUserMode: () => "drive",
        onAudioDelta: () => {},
        onSpeechStarted: () => {},
        onTranscript: () => {},
        onAssistantText: () => {},
        onExecuteTurn,
        onExecuteDirectActionLine: async (event) => {
          directExecuted.push(event.rawLine);
        },
        onStopRequested: () => {},
        onError: () => {},
      },
    );

    const connectP = provider.connect();
    await Promise.resolve();
    inboundTextHandler?.(JSON.stringify({ setupComplete: {} }));
    await connectP;

    // 1fps video frame forwarding works directly on RealtimeVoiceProvider
    expect(
      provider.sendVideoFrame?.(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        lumaDiffRatio: 0.2,
      }),
    ).toBe(true);
    expect(
      sentFrames.some((payload) => payload.includes('"mimeType":"image/jpeg"')),
    ).toBe(true);

    // Model streams a DSL action line -> routed directly to onExecuteDirectActionLine (ZERO onExecuteTurn calls!)
    inboundTextHandler?.(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ text: "click 420 310 left\n" }],
          },
          turnComplete: true,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(directExecuted).toEqual(["click 420 310 left"]);
    expect(onExecuteTurn).not.toHaveBeenCalled();

    await provider.close();
  });
});
