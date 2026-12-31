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
  it("classifies standalone cancel phrases as stop while routing multi-clause pivots to new_task", () => {
    for (const phrase of [
      "算了",
      "不用了",
      "never mind",
      "nevermind",
      "forget it",
    ]) {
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

    // Multi-clause self-correction supersedes the active task cleanly via new_task.
    expect(
      triageUtterance("算了，点右边那个", {
        activeTaskRunning: true,
        mode: "drive",
        nowMs: 10_000,
      }),
    ).toEqual({ decision: "new_task", reason: "active_task_supersede" });
    expect(
      triageUtterance("never mind, click the right one", {
        activeTaskRunning: true,
        mode: "drive",
        nowMs: 10_000,
      }),
    ).toEqual({ decision: "new_task", reason: "active_task_supersede" });
  });

  it("enforces echo drop (<=3s), awaiting-answer preservation (<=8s ?/？ or confirm), minimal filler/1-char drop, dictation passthrough, and model-first new_task supersede", () => {
    // 0. Active-drive non-filler utterances (both explicit corrections and implicit follow-ups/new tasks)
    //    uniformly supersede into the main VLM without brittle keyword splitting or weak soft_steer downgrade.
    for (const utterance of [
      "不对，圈 25 号",
      "不是那个",
      "改成 18 乘 19",
      "no, click the right one",
      "点一下搜索",
      "打开淘宝",
      "右边绿色那个",
      "帮我打开飞书发个消息",
      "找到了吗？",
    ]) {
      expect(
        triageUtterance(utterance, {
          activeTaskRunning: true,
          mode: "drive",
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "new_task", reason: "active_task_supersede" });
    }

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

    // 2. After `say "要发送吗？"` within 8s -> short reply "可以" / "好的" / "对" is preserved
    //    (hard_steer during active Drive, new_task when idle so filler drop never swallows answers).
    for (const reply of ["可以", "好的", "对", "okay"]) {
      expect(
        triageUtterance(reply, {
          activeTaskRunning: true,
          mode: "drive",
          lastSayText: "要发送吗？",
          lastSayAtMs: 15_000,
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "hard_steer", reason: "awaiting_user_answer" });
      expect(
        triageUtterance(reply, {
          activeTaskRunning: false,
          mode: "drive",
          lastSayText: "要发送吗？",
          lastSayAtMs: 15_000,
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "new_task", reason: "awaiting_user_answer" });
    }
    expect(
      triageUtterance("可以", {
        activeTaskRunning: true,
        mode: "drive",
        pendingConfirm: true,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "hard_steer", reason: "awaiting_user_answer" });
    // Punctuation-only ASR noise drops even inside the 8s awaiting-answer window.
    for (const punct of ["。", "...", "！？"]) {
      expect(
        triageUtterance(punct, {
          activeTaskRunning: false,
          mode: "drive",
          lastSayText: "要发送吗？",
          lastSayAtMs: 15_000,
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "drop", reason: "empty_utterance" });
    }

    // 3. Speaker echo within 3s -> drop (both active and idle!); outside 3s -> new_task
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
      triageUtterance("计算结果是 324", {
        activeTaskRunning: false,
        mode: "drive",
        lastSayText: "计算结果是 324。",
        lastSayAtMs: 19_000,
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
    ).toEqual({ decision: "new_task", reason: "active_task_supersede" });

    // 4. Idle or Guide mode: filters only minimal filler & 1-char ASR hallucinations before new_task
    for (const idleNoise of ["嗯", "嗯.", "什。", "I.", "好的", "哈哈"]) {
      expect(
        triageUtterance(idleNoise, {
          activeTaskRunning: false,
          mode: "drive",
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "drop", reason: "ambient_backchannel" });
    }
    for (const validIdleCmd of [
      "帮我查一下很多人喜欢用的开源笔记软件",
      "search for where people browse vintage keyboards",
      "打开淘宝搜索无线鼠标",
    ]) {
      expect(
        triageUtterance(validIdleCmd, {
          activeTaskRunning: false,
          mode: "drive",
          nowMs: 20_000,
        }),
      ).toEqual({ decision: "new_task", reason: "inactive_or_non_drive" });
    }
    expect(
      triageUtterance("打开计算器", {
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

    // 5. Dictation mode -> never drops backchannel
    expect(
      triageUtterance("好的", {
        activeTaskRunning: true,
        mode: "drive",
        dictationActive: true,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "hard_steer", reason: "dictation_passthrough" });
    expect(
      triageUtterance("好的", {
        activeTaskRunning: false,
        mode: "drive",
        dictationActive: true,
        nowMs: 20_000,
      }),
    ).toEqual({ decision: "new_task", reason: "dictation_passthrough" });
  });

  it("integrates with LiveSkydiveHost + in-memory companion: drops backchannel without superseding or persisting, preempts stale click and supersedes on mid-task voice, stops on '算了', and enters adaptive hold bypass after 3 drops", async () => {
    const dispatchedBatches: ComputerCommandsData[] = [];
    const holdMessages: Array<{
      readonly hold_epoch: number;
      readonly held: boolean;
      readonly speech_seq?: number;
    }> = [];
    const seenFastUserPrompts: string[] = [];
    const seenFastHistories: string[] = [];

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
          seenFastHistories.push(
            messages
              .map((m) =>
                typeof m.content === "string"
                  ? m.content
                  : JSON.stringify(m.content),
              )
              .join("\n"),
          );
          stepEntered.get(stepNum)?.();
          const barrier = callBarriers.get(stepNum);
          if (barrier) await barrier;

          if (stepNum === 1) {
            yield "click 200 200 left\n";
          } else if (stepNum === 2) {
            // Superseding task runs after mid-task voice "点右边那个"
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
      capabilities: ["protocol.v1.1", "lease.actuator_epoch", "speech_hold_v2"],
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
    const turnCompletedP = new Promise<void>((resolve) => {
      host2.once("turnCompleted", () => resolve());
    });
    const turnPromise = host2.runTurn("点击页面上的按钮");
    await step1P;

    // 1. Hold speech during Step 1, let model emit stale `click 200 200 left` into speech gate,
    //    then speak "点右边那个" (no correction keyword needed!) -> stale click MUST be preempted
    //    via `preempted:live_speech_interrupt` and superseded by the new voice turn!
    comp2.sendEnvelope("voice.speech_onset", { seq: 1 });
    callResolvers.get(1)?.();
    // A stale frame can trigger a preflight capture before the click reaches
    // the speech gate. Interrupt only once the click is actually queued.
    await vi.waitFor(() => {
      expect(host2.getFullDuplexRuntimeSnapshot().speechGateQueuedCount).toBe(
        1,
      );
    });
    comp2.sendEnvelope("input.text", {
      text: "点右边那个",
      source: "voice",
    });

    const firstTurnResult = await turnPromise;
    expect(firstTurnResult.status).toBe("superseded");
    expect(
      firstTurnResult.records.some(
        (r) => r.verdict.reason === "preempted:live_speech_interrupt",
      ),
    ).toBe(true);

    await step2P;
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
    expect(snapAfterDrops.voiceTriage.new_task).toBe(1);
    expect(snapAfterDrops.speechGateQueuedCount).toBe(1);
    expect(snapAfterDrops.voiceTriage.holdBypassCount).toBe(1);
    // Track U3: Speech onset never sends `held: true` (immediately acknowledges `held: false`).
    expect(holdMessages.every((m) => m.held === false)).toBe(true);
    expect(
      holdMessages.some((m) => m.speech_seq === 5 && m.held === false),
    ).toBe(true);

    // Release Step 2 (`click 150 150`) and Step 3 (`click 820 200` + `done`) -> superseding turn completes cleanly!
    callResolvers.get(2)?.();
    await step3P;
    await turnCompletedP;

    expect(dispatchedBatches).toHaveLength(2);
    // Step 2 prompt received the superseding voice request in the shared ledger while retaining Turn 1 history,
    // and ZERO dropped filler words!
    expect(seenFastUserPrompts[1]).toContain(
      "New user request (voice): 点右边那个",
    );
    expect(seenFastHistories[1]).toContain("点击页面上的按钮");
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
    expect(
      host2.getFullDuplexRuntimeSnapshot().voiceTriage.stop,
    ).toBeGreaterThanOrEqual(1);

    await host2.stop();
  });

  it("executes SafetyGate-approved low-risk speculative clicks immediately while pre-hovering and deferring high-risk clicks", async () => {
    const executedVerbs: string[] = [];
    const deferredReasons: string[] = [];
    let allowSafeClick = true;

    const modelScripts = ["click 320 240 left\n", "click 640 480 left\n"];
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
          executedVerbs.push(
            `${cmd.verb}:${String(cmd.args.x ?? "")},${String(cmd.args.y ?? "")}`,
          );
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

  it("Track U3/U4/U7: passes move immediately during speech, holds press Enter until filler drop releases it, and stops on 2x consecutive partial stop with computer.hold(true)", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://track-u-phase1",
    });
    const dispatchedCmds: string[] = [];
    const holdMessages: Array<{
      readonly hold_epoch: number;
      readonly held: boolean;
      readonly speech_seq?: number;
    }> = [];
    let fastStep = 0;
    const stepBarriers = new Map<number, () => void>();
    const waitStep = (n: number): Promise<void> =>
      new Promise<void>((r) => {
        stepBarriers.set(n, r);
      });
    let releaseStep1Stream: (() => void) | undefined;
    const step1StreamGate = new Promise<void>((r) => {
      releaseStep1Stream = r;
    });
    let releaseStep2Stream: (() => void) | undefined;
    const step2StreamGate = new Promise<void>((r) => {
      releaseStep2Stream = r;
    });

    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      settings: { mode: "drive" },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        fastBurstMaxSteps: 4,
      },
      liveModel: {
        async *streamFast() {
          fastStep += 1;
          stepBarriers.get(fastStep)?.();
          if (fastStep === 1) {
            await step1StreamGate;
            yield "move 300 200\npress Enter\n";
          } else if (fastStep === 2) {
            await step2StreamGate;
            yield 'done "finished"\n';
          } else if (fastStep === 3) {
            yield "wait 4000\n";
          } else {
            yield 'move 400 250\ndone "post-stop-ok"\n';
          }
        },
        async completeSlow() {
          return {
            content: JSON.stringify({
              goal_met: fastStep >= 2,
              keep_running: fastStep < 2,
              next_plan: fastStep >= 2 ? "" : "finish",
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
    await host.start();

    const comp = pair.createCompanionClient();
    let seq = 1;
    const pushFrame = (): void => {
      const s = seq++;
      comp.sendEnvelope("media.frame.meta", {
        seq: s,
        frame_gen: 1,
        display_id: 1,
        width: 1280,
        height: 800,
        scale: 1,
        active_display_rect: [0, 0, 1280, 800],
        displays: [
          { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
        ],
        frontmost_bundle_id: "com.google.Chrome",
        frontmost_app: "Google Chrome",
        capture_pid: 6161,
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: s * 100,
      });
      comp.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        s,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
    };
    comp.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        for (const c of msg.data.cmds) dispatchedCmds.push(c.line);
        queueMicrotask(() => {
          comp.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            lease_epoch: msg.data.lease_epoch,
          });
          pushFrame();
        });
      } else if (msg.type === "computer.hold") {
        holdMessages.push(msg.data);
      }
    });
    comp.connect();
    comp.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 6161,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch", "speech_hold_v2"],
    });
    comp.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    pushFrame();

    const s1 = waitStep(1);
    const s2 = waitStep(2);
    const turn1 = host.runTurn("在搜索框按回车提交");
    await s1;

    // Start speech onset BEFORE Step 1 streams `move 300 200` + `press Enter`:
    comp.sendEnvelope("voice.speech_onset", { seq: 11 });
    releaseStep1Stream?.();
    // `move 300 200` MUST pass immediately while `press Enter` waits in TS speech gate!
    await vi.waitFor(() => {
      expect(dispatchedCmds).toEqual(["move 300 200"]);
    });
    expect(holdMessages).toEqual([
      expect.objectContaining({ held: false, speech_seq: 11 }),
    ]);

    // Non-stop partial keeps `press Enter` safely held until final utterance settles
    // (no brittle prefix-guessing early release).
    comp.sendEnvelope("voice.partial_transcript", {
      seq: 11,
      partial_text: "打开",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(dispatchedCmds).toEqual(["move 300 200"]);

    // Filler final ("嗯") drops without interrupting and releases `press Enter` cleanly.
    comp.sendEnvelope("input.text", {
      text: "嗯",
      source: "voice",
    });
    await vi.waitFor(() => {
      expect(dispatchedCmds).toContain("press enter");
    });

    await s2;
    releaseStep2Stream?.();
    const res1 = await turn1;
    expect(res1.ok).toBe(true);

    // U4: Single partial "算了" followed by pivot "算了，继续观察" does NOT stop;
    // 2 consecutive identical stop partials ("停" -> "停。") stop immediately AND send `computer.hold(true)`!
    const s3 = waitStep(3);
    const turn2 = host.runTurn("持续等待页面更新");
    await s3;
    await new Promise((r) => setTimeout(r, 15));

    comp.sendEnvelope("voice.speech_onset", { seq: 12 });
    comp.sendEnvelope("voice.partial_transcript", {
      seq: 12,
      partial_text: "算了",
    });
    expect(host.isRunning).toBe(true);
    comp.sendEnvelope("voice.partial_transcript", {
      seq: 12,
      partial_text: "算了，继续观察",
    });
    expect(host.isRunning).toBe(true);

    comp.sendEnvelope("voice.partial_transcript", {
      seq: 12,
      partial_text: "停",
    });
    expect(host.isRunning).toBe(true);
    comp.sendEnvelope("voice.partial_transcript", {
      seq: 12,
      partial_text: "停。",
    });

    const res2 = await turn2;
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe("cancelled");
    expect(holdMessages.some((m) => m.held === true)).toBe(true);
    // U4 must immediately release the companion's native computer.hold lock on stopSession
    // so subsequent turns never deadlock on `isHeldBySpeech == true`!
    expect(holdMessages.at(-1)?.held).toBe(false);

    const res3 = await host.runTurn("停止后继续执行下一步");
    expect(res3.ok).toBe(true);
    expect(dispatchedCmds).toContain("move 400 250");

    const snap = host.getFullDuplexRuntimeSnapshot();
    expect(snap.voiceTriage.drop).toBe(1);
    expect(snap.voiceTriage.stop).toBe(1);
    expect(snap.speechGateQueuedCount).toBeGreaterThanOrEqual(1);
    expect(snap.partialStopLatencyMs).toBeDefined();

    await host.stop();
  });

  it("arms the 2.5s anti-starvation cap timer when voice.speech_onset engages #speechHeld", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://p0-speech-onset-hold-cap",
    });
    const dispatched: string[] = [];
    let releaseStep1: (() => void) | undefined;
    let step1EnteredResolve: (() => void) | undefined;
    const step1Entered = new Promise<void>((r) => {
      step1EnteredResolve = r;
    });
    let step = 0;

    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive" },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
      },
      liveModel: {
        async *streamFast() {
          step += 1;
          if (step === 1) {
            step1EnteredResolve?.();
            await new Promise<void>((r) => {
              releaseStep1 = r;
            });
            yield "press Enter\n";
            return;
          }
          yield 'done "ok"\n';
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
    });
    await host.start();

    const comp = pair.createCompanionClient();
    let seq = 1;
    const pushFrame = (): void => {
      const s = seq++;
      comp.sendEnvelope("media.frame.meta", {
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
        capture_pid: 6262,
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: s * 100,
      });
      comp.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        s,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
    };
    comp.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        for (const c of msg.data.cmds) dispatched.push(c.line);
        comp.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          lease_epoch: msg.data.lease_epoch,
        });
        pushFrame();
      }
    });
    comp.connect();
    comp.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 6262,
      capabilities: ["protocol.v1.1", "speech_gate_ts_v1"],
    });
    comp.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    pushFrame();

    const turnP = host.runTurn("按回车提交");
    await step1Entered;

    vi.useFakeTimers();
    try {
      // 1) Speech onset arms `#speechHeld = true` + 2.5s anti-starvation cap timer.
      comp.sendEnvelope("voice.speech_onset", { seq: 1 });
      comp.sendEnvelope("voice.partial_transcript", {
        seq: 1,
        partial_text: "等一下",
      });

      // 2) Release Step 1 (`press Enter`): blocked by TS speech gate.
      releaseStep1?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(dispatched).toEqual([]);

      // 3) Even if no final transcript ever arrives, the 2.5s anti-starvation cap MUST unblock `press Enter`!
      await vi.advanceTimersByTimeAsync(2_600);
      expect(dispatched).toEqual(["press enter"]);
    } finally {
      vi.useRealTimers();
    }

    const res = await turnP;
    expect(res.ok).toBe(true);
    await host.stop();
  });

  it("executes committed non-JEV voice turns across mic-mute flush and Screen-Recording-denied conversational Q&A", async () => {
    const { BINARY_KIND_MIC_PCM16 } = await import("../protocol/types.js");
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://non-jev-voice-start-regressions",
    });
    const submittedPrompts: string[] = [];
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      enableLocalScreenCaptureFallback: false,
      settings: {
        mode: "drive",
        voiceMode: "local-live",
        voiceSttEnabled: true,
      },
      useNeuralVad: false,
      neuralVadFactory: false,
      voiceConfigResolver: () => ({
        voiceMode: "local-live",
        handsFree: true,
        useNeuralVad: false,
        neuralVadFactory: false,
        minVoicedMs: 80,
        vadOptions: { startMs: 40, hangoverMs: 600, minDb: -45 },
        sttAdapter: {
          id: "test-stt",
          async transcribe() {
            return { text: "打开计算器", durationMs: 400 };
          },
        },
      }),
      liveModel: {
        async *streamFast(messages) {
          const lastUser = [...messages]
            .reverse()
            .find((m) => m.role === "user");
          submittedPrompts.push(
            typeof lastUser?.content === "string"
              ? lastUser.content
              : JSON.stringify(lastUser?.content ?? ""),
          );
          yield 'say "好的"\ndone "answered"\n';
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
    });
    await host.start();

    const comp = pair.createCompanionClient();
    comp.connect();
    comp.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 6363,
      capabilities: [
        "protocol.v1.1",
        "vision",
        "mic_control",
        "audio_pcm16_24k",
      ],
    });
    // 1. Conversational voice Q&A when Screen Recording & Accessibility are denied (`#screenSuspended === true`)
    comp.sendEnvelope("permissions.status", {
      screen_recording: "denied",
      accessibility: "denied",
      microphone: "granted",
      relaunch_required: false,
    });
    const qaCompleted = new Promise<{
      ok: boolean;
      cancelledReason?: string;
    }>((resolve) => {
      host.once("turnCompleted", (res) => resolve(res));
    });
    comp.sendEnvelope("input.text", {
      text: "怎么开启屏幕录制权限？",
      source: "voice",
    });
    const qaRes = await qaCompleted;
    expect(qaRes.ok).toBe(true);
    expect(qaRes.cancelledReason).toBeUndefined();
    expect(submittedPrompts.at(-1)).toContain("怎么开启屏幕录制权限？");

    // 2. Mic transitions listening -> muted while committing trailing speech (mic-close flush)
    comp.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    comp.sendEnvelope("mic.state", { state: "listening" });
    const flushCompleted = new Promise<{
      ok: boolean;
      cancelledReason?: string;
    }>((resolve) => {
      host.once("turnCompleted", (res) => resolve(res));
    });
    const samples = 24_000 * 0.25; // 250ms @ 24kHz
    const pcm = new Uint8Array(samples * 2);
    const view = new DataView(pcm.buffer);
    for (let i = 0; i < samples; i += 1) {
      view.setInt16(
        i * 2,
        Math.round(Math.sin((2 * Math.PI * 440 * i) / 24_000) * 12_000),
        true,
      );
    }
    comp.sendBinary(BINARY_KIND_MIC_PCM16, Date.now(), 1, pcm);
    comp.sendEnvelope("mic.state", { state: "muted" });
    const flushRes = await flushCompleted;
    expect(flushRes.ok).toBe(true);
    expect(flushRes.cancelledReason).toBeUndefined();
    expect(submittedPrompts.at(-1)).toContain("打开计算器");

    await host.stop();
  });

  it("synchronously supersedes the active task before async display alignment and preserves pendingConfirm short answers as hard_steer", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://sync-supersede-and-confirm",
    });
    const dispatchedCmds: string[] = [];
    const seenPrompts: string[] = [];
    let releaseStep1: (() => void) | undefined;
    let step1EnteredResolve: (() => void) | undefined;
    const step1Entered = new Promise<void>((r) => {
      step1EnteredResolve = r;
    });
    let callIdx = 0;

    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive" },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
      },
      liveModel: {
        async *streamFast(messages) {
          callIdx += 1;
          const lastUser = [...messages]
            .reverse()
            .find((m) => m.role === "user");
          const prompt =
            typeof lastUser?.content === "string"
              ? lastUser.content
              : JSON.stringify(lastUser?.content ?? "");
          seenPrompts.push(prompt);
          if (callIdx === 1) {
            step1EnteredResolve?.();
            await new Promise<void>((r) => {
              releaseStep1 = r;
            });
            yield "click 200 200 left\n";
            return;
          }
          if (callIdx > 100) {
            yield 'say "要发送吗？"\ndone "asked"\n';
            return;
          }
          yield 'done "superseded_ok"\n';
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
    });
    await host.start();

    const comp = pair.createCompanionClient();
    let seq = 1;
    const pushMultiDisplayFrame = (): void => {
      const s = seq++;
      comp.sendEnvelope("media.frame.meta", {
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
          {
            display_id: 2,
            rect: [1000, 0, 1000, 800],
            scale: 1,
            is_active: false,
          },
        ],
        frontmost_bundle_id: "com.apple.Safari",
        frontmost_app: "Safari",
        capture_pid: 6464,
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: s * 100,
      });
      comp.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        s,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
    };
    comp.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        for (const c of msg.data.cmds) dispatchedCmds.push(c.line);
        comp.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          lease_epoch: msg.data.lease_epoch,
        });
        pushMultiDisplayFrame();
      } else if (msg.type === "computer.inspect.request") {
        // Delay inspect response (display alignment window) by 60ms to expose any async race.
        setTimeout(() => {
          comp.sendEnvelope("computer.inspect.response", {
            request_id: msg.data.request_id,
            ok: true,
            displays: [
              {
                display_id: 1,
                rect: [0, 0, 1000, 800],
                scale: 1,
                is_active: true,
              },
              {
                display_id: 2,
                rect: [1000, 0, 1000, 800],
                scale: 1,
                is_active: false,
              },
            ],
            windows: [],
          });
        }, 60);
      }
    });
    comp.connect();
    comp.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 6464,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch", "speech_hold_v2"],
    });
    comp.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    pushMultiDisplayFrame();

    const turn1P = host.runTurn("点击旧任务按钮");
    await step1Entered;

    comp.sendEnvelope("voice.speech_onset", { seq: 21 });
    releaseStep1?.();
    await new Promise((r) => setTimeout(r, 15));

    const turn2Done = new Promise<{ ok: boolean }>((resolve) => {
      host.once("turnCompleted", (res) => resolve(res));
    });
    comp.sendEnvelope("input.text", {
      text: "打开飞书",
      source: "voice",
    });

    const turn1Res = await turn1P;
    expect(turn1Res.status).toBe("superseded");
    const turn2Res = await turn2Done;
    expect(turn2Res.ok).toBe(true);
    // Task 1 must NEVER dispatch stale clicks OR start a Step 2 streamFast during async alignment!
    expect(dispatchedCmds).toEqual([]);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).toContain("New user request (voice): 打开飞书");

    // Verify awaiting-answer short reply ("可以") on LiveSkydiveHost routes to `hard_steer`
    // (`amendActiveTask`) rather than superseding via `submitTask`!
    // Emit a model `say "要发送吗？"` reply so host records `#lastAgentSayText` within the 8s window.
    callIdx = 100;
    await host.runTurn("询问确认");
    vi.spyOn(host.loop, "hasActiveTask", "get").mockReturnValue(true);
    const amendSpy = vi
      .spyOn(host.loop, "amendActiveTask")
      .mockReturnValue(true);
    const submitSpy = vi.spyOn(host.loop, "submitTask");
    comp.sendEnvelope("input.text", {
      text: "可以",
      source: "voice",
    });
    await vi.waitFor(() =>
      expect(amendSpy).toHaveBeenCalledWith("可以", expect.any(Number)),
    );
    expect(submitSpy).not.toHaveBeenCalled();
    expect(host.getFullDuplexRuntimeSnapshot().voiceTriage.hard_steer).toBe(1);
    amendSpy.mockRestore();
    submitSpy.mockRestore();

    await host.stop();
  });
});
