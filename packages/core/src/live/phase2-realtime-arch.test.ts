import { describe, expect, it } from "vitest";
import jpeg from "jpeg-js";
import { computeFrameLumaDiffRatio, LiveFrameStore } from "./frames.js";
import { LiveLedger } from "./ledger.js";
import { LiveLoop } from "./loop.js";
import { LiveModelClient, type LiveModelCallOptions } from "./model-client.js";
import { ObservationStore } from "./observation-store.js";
import { LIVE_PARAMS, resolveLiveParams } from "./params.js";
import { SlowGear } from "./slow-gear.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
  LiveSlowCompletion,
} from "./types.js";
import { LiveHistory } from "./history.js";

function makeSolidJpeg(seed: number, width = 1280, height = 720): LiveFrame {
  // Valid minimal markers aren't needed for ledger tests; for pixel diff tests we use real solid JPEGs.
  return {
    seq: seed,
    ts: seed * 200,
    jpeg: new Uint8Array([0xff, 0xd8, seed & 0xff, (seed * 7) & 0xff, 0xff, 0xd9]),
    width,
    height,
    companionSeq: seed,
    frameGen: 1,
    captureMonotonicMs: seed * 200,
  };
}

function countMsgImages(msgs: readonly ChatMessage[]): number {
  let count = 0;
  for (const m of msgs) {
    if (Array.isArray(m.content)) {
      count += m.content.filter((p) => p.type === "image_url").length;
    }
  }
  return count;
}

class FakeClock {
  now = 1_700_000_000_000;
  readonly fn = () => this.now;
  advance(ms: number): number {
    this.now += ms;
    return this.now;
  }
}

class SimpleFrameSource implements LiveFrameSource {
  #current: LiveFrame;
  constructor(initial: LiveFrame) {
    this.#current = initial;
  }
  setCurrent(frame: LiveFrame): void {
    this.#current = frame;
  }
  latest(): LiveFrame | undefined {
    return this.#current;
  }
  async capture(): Promise<LiveFrame | undefined> {
    return this.#current;
  }
  async waitFresh(): Promise<{ frame?: LiveFrame; fresh: boolean }> {
    return { frame: this.#current, fresh: true };
  }
}

class SimpleExecutor implements LiveExecutor {
  readonly calls: LiveCommand[] = [];
  isMouseHeld = false;
  hasHeldInput = false;
  #clock: FakeClock;
  constructor(clock: FakeClock) {
    this.#clock = clock;
  }
  beginTask(): void {}
  async endTask(): Promise<void> {}
  async releaseAll(): Promise<void> {
    this.isMouseHeld = false;
    this.hasHeldInput = false;
  }
  async execute(cmd: LiveCommand): Promise<LiveActionResult> {
    this.calls.push(cmd);
    if (cmd.verb === "mouse_down") {
      this.isMouseHeld = true;
      this.hasHeldInput = true;
    } else if (cmd.verb === "mouse_up") {
      this.isMouseHeld = false;
      this.hasHeldInput = false;
    }
    const start = this.#clock.now;
    this.#clock.advance(10);
    return {
      command: cmd,
      ok: true,
      startedAt: start,
      finishedAt: this.#clock.now,
    };
  }
}

describe("Phase 2 Real-Time Architecture (WHI-1997)", () => {
  it("exports expected Phase 2 default LiveParams without disturbing existing contracts", () => {
    expect(LIVE_PARAMS.fastImageStripThreshold).toBe(128);
    expect(LIVE_PARAMS.maxConsecutiveWaitStepsWithMotion).toBe(8);
    expect(LIVE_PARAMS.waitEventMaxIdleMs).toBe(6000);
    expect(LIVE_PARAMS.maxPassiveWaitTurnsPerTask).toBe(10);
    expect(LIVE_PARAMS.waitAudioStreamingObserveMs).toBe(1800);
    expect(LIVE_PARAMS.slowMaxRecentImages).toBe(6);
    expect(LIVE_PARAMS.fastRedundantImageStripThreshold).toBe(0);
    expect(LIVE_PARAMS.fastRedundantImageKeepTurns).toBe(4);
  });

  it("messagesForSlowView omits older images without mutating Fast ledger or prefixEpoch, and skips prompt calibration on compact Slow calls", async () => {
    const ledger = new LiveLedger({
      systemPrompt: "SYS",
      params: resolveLiveParams({ slowMaxRecentImages: 4 }),
    });
    // Turn 0 pinned initial frame
    ledger.appendUser("Initial goal", [
      {
        seq: 1,
        ts: 1000,
        width: 1280,
        height: 720,
        dataUrl: "data:image/jpeg;base64,AA==",
      },
    ], { pinned: true });
    ledger.appendAssistant("click 100 100");

    // 10 subsequent turns, each with 2 images (20 unpinned images)
    for (let i = 2; i <= 11; i += 1) {
      ledger.appendUser(`Step ${String(i)} observation`, [
        {
          seq: i * 10,
          ts: i * 1000,
          width: 640,
          height: 360,
          dataUrl: "data:image/jpeg;base64,BB==",
        },
        {
          seq: i * 10 + 1,
          ts: i * 1000 + 100,
          width: 1280,
          height: 720,
          dataUrl: "data:image/jpeg;base64,CC==",
        },
      ]);
      ledger.appendAssistant(`move ${String(i * 10)} 200`);
    }

    const epochBefore = ledger.prefixEpoch;
    const fastMsgsBefore = ledger.messages();
    expect(countMsgImages(fastMsgsBefore)).toBe(21);

    const view = ledger.messagesForSlowView({ maxRecentImages: 4 });
    // Pinned Turn-0 (1 image) + 4 most recent unpinned images = 5 images total
    expect(countMsgImages(view.messages)).toBe(5);
    expect(view.omittedImages).toBe(16);
    // Fast ledger & prefixEpoch must be 100% untouched!
    expect(ledger.prefixEpoch).toBe(epochBefore);
    expect(countMsgImages(ledger.messages())).toBe(21);
    expect(ledger.messages()).toEqual(fastMsgsBefore);
    // All text turns preserved
    const serialized = JSON.stringify(view.messages);
    expect(serialized).toContain("Step 2 observation");
    expect(serialized).toContain("Step 11 observation");
    expect(serialized).toContain("use recall_history if needed");

    // Verify SlowGear uses the compact view AND does not pollute Fast's promptCalibration
    let slowReceivedImages = -1;
    const model: LiveModel = {
      async *streamFast() {
        yield "done\n";
      },
      async completeSlow(messages): Promise<LiveSlowCompletion> {
        slowReceivedImages = countMsgImages(messages);
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 12,
          usage: {
            promptTokens: 4500,
            completionTokens: 20,
            cachedTokens: 0,
          },
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };
    const slowGear = new SlowGear({
      ledger,
      history: new LiveHistory(),
      model,
      params: resolveLiveParams({ slowMaxRecentImages: 4 }),
    });
    const out = await slowGear.reflect({
      goal: "Track target",
      step: 11,
      maxSteps: 24,
      executed: [],
      attachPostFrame: false,
      warnings: [],
      signal: new AbortController().signal,
    });
    expect(out.decision.taskCompleted).toBe(true);
    expect(slowReceivedImages).toBe(5);
    // Calibration MUST NOT have been polluted by the compact Slow projection!
    expect(ledger.hasPromptCalibration).toBe(false);
    expect(ledger.prefixEpoch).toBe(epochBefore);
  });

  it("pruneRedundantMotionAndWaitImages strips intermediate motion and pure-wait frames in batch while preserving milestones, first_task/new_task, slow_tool_recall, and pinned Turn 0", () => {
    const ledger = new LiveLedger({
      systemPrompt: "SYS",
      params: resolveLiveParams({
        fastRedundantImageStripThreshold: 6,
        fastRedundantImageKeepTurns: 2,
      }),
    });

    // Turn 0: UNPINNED first_task (matches real LiveLoop!) followed by `wait 1000` -> MUST NEVER be dropped!
    ledger.appendUser(
      "Opening task state",
      [
        {
          seq: 1,
          ts: 100,
          width: 1280,
          height: 720,
          dataUrl: "data:image/jpeg;base64,AA==",
        },
      ],
      { tag: "first_task" },
    );
    ledger.appendAssistant("wait 1000");

    // Single-frame post-action milestone turns (must NEVER be treated as redundant!)
    for (let i = 2; i <= 10; i += 1) {
      ledger.appendUser(`Milestone ${String(i)}`, [
        {
          seq: i,
          ts: i * 100,
          width: 1280,
          height: 720,
          dataUrl: "data:image/jpeg;base64,MM==",
        },
      ]);
      ledger.appendAssistant(`click ${String(i * 10)} 300`);
    }
    expect(ledger.pruneRedundantMotionAndWaitImages(6, 2)).toBe(0);

    // Multi-frame `slow_tool_recall` turn (must NEVER be treated as motion burst!)
    ledger.appendUser(
      "Recalled history",
      [
        {
          seq: 91,
          ts: 910,
          width: 640,
          height: 360,
          dataUrl: "data:image/jpeg;base64,R1==",
        },
        {
          seq: 92,
          ts: 920,
          width: 640,
          height: 360,
          dataUrl: "data:image/jpeg;base64,R2==",
        },
      ],
      { tag: "slow_tool_recall" },
    );
    ledger.appendAssistant('{"goal_met":false,"keep_running":true}');

    // 5 consecutive wait turns after a non-wait turn:
    // Wait 11 is post-action entry frame (prev is NOT wait) -> MUST be preserved!
    // Wait 12..15 are intermediate polling wait frames (prev & next are clean waits, incl. `ms`/`s`/`sleep`) -> 4 redundant!
    const waitReplies = [
      "wait 1000",
      "wait 500ms",
      "sleep 1.5s",
      "wait 800 # hold",
      "wait 600",
    ];
    for (let idx = 0; idx < waitReplies.length; idx += 1) {
      const i = 11 + idx;
      ledger.appendUser(`Wait ${String(i)}`, [
        {
          seq: i * 10,
          ts: i * 100,
          width: 1280,
          height: 720,
          dataUrl: "data:image/jpeg;base64,WW==",
        },
      ]);
      ledger.appendAssistant(waitReplies[idx]!);
    }
    // Interrupted wait turn must NOT count as clean wait
    ledger.appendUser("Interrupted wait obs", [
      {
        seq: 159,
        ts: 1590,
        width: 1280,
        height: 720,
        dataUrl: "data:image/jpeg;base64,IW==",
      },
    ]);
    ledger.appendAssistant("wait 1000\n# interrupted by user", {
      tag: "interrupted",
    });

    for (let i = 16; i <= 18; i += 1) {
      ledger.appendUser(`Motion ${String(i)}`, [
        {
          seq: i * 10,
          ts: i * 100,
          width: 640,
          height: 360,
          dataUrl: "data:image/jpeg;base64,M1==",
        },
        {
          seq: i * 10 + 1,
          ts: i * 100 + 20,
          width: 640,
          height: 360,
          dataUrl: "data:image/jpeg;base64,M2==",
        },
        {
          seq: i * 10 + 2,
          ts: i * 100 + 40,
          width: 1280,
          height: 720,
          dataUrl: "data:image/jpeg;base64,M3==",
        },
      ]);
      ledger.appendAssistant(`move ${String(i * 20)} 400`);
    }

    // Outside last 2 image-bearing turns (17, 18):
    // Wait 12..15 = 4 redundant + Motion 16 intermediate = 2 redundant = 6 (<= 6, no prune yet)
    expect(ledger.pruneRedundantMotionAndWaitImages(6, 2)).toBe(0);

    // Add 1 more motion turn so Motion 17 leaves the keep-2 shield -> eligible redundant becomes 8 (> 6)
    ledger.appendUser("Motion 19", [
      {
        seq: 190,
        ts: 1900,
        width: 640,
        height: 360,
        dataUrl: "data:image/jpeg;base64,M1==",
      },
      {
        seq: 191,
        ts: 1940,
        width: 1280,
        height: 720,
        dataUrl: "data:image/jpeg;base64,M3==",
      },
    ]);
    ledger.appendAssistant("move 380 400");

    const stripped = ledger.pruneRedundantMotionAndWaitImages(6, 2);
    expect(stripped).toBe(8); // 4 intermediate waits (12..15) + 2 intermediate (Motion 16) + 2 intermediate (Motion 17)
    // Verify unpinned first_task, all milestones, slow_tool_recall, Wait 11 (post-action entry), and interrupted wait stay intact!
    expect(ledger.turns[0]!.images).toHaveLength(1);
    const recallTurn = ledger.turns.find((t) => t.tag === "slow_tool_recall");
    expect(recallTurn?.images).toHaveLength(2);
    const wait11 = ledger.turns.find((t) => t.text.startsWith("Wait 11"));
    expect(wait11?.images).toHaveLength(1);
    const interruptedObs = ledger.turns.find((t) =>
      t.text.startsWith("Interrupted wait obs"),
    );
    expect(interruptedObs?.images).toHaveLength(1);
    // Intermediate waits 12..15 had all images archived
    const wait12 = ledger.turns.find((t) => t.text.startsWith("Wait 12"));
    expect(wait12?.images).toHaveLength(0);
    // Motion 16 and 17 kept their final settled frame (1 image each)
    const turn16 = ledger.turns.find((t) => t.text.startsWith("Motion 16"));
    const turn17 = ledger.turns.find((t) => t.text.startsWith("Motion 17"));
    expect(turn16?.images).toHaveLength(1);
    expect(turn16?.images[0]?.seq).toBe(162);
    expect(turn17?.images).toHaveLength(1);
    expect(turn17?.images[0]?.seq).toBe(172);
    // Second call immediately after is a no-op (hysteresis!)
    expect(ledger.pruneRedundantMotionAndWaitImages(6, 2)).toBe(0);
  });

  it("SlowGear multi-round tool loops freeze historical prefix via preserveFromTurnIndex and never self-evict postFrame or recalled/ROI images (P1-1)", async () => {
    const ledger = new LiveLedger({
      systemPrompt: "SYS",
      params: resolveLiveParams({ slowMaxRecentImages: 2 }),
    });
    for (let i = 1; i <= 5; i += 1) {
      ledger.appendUser(`Fast turn ${String(i)}`, [
        {
          seq: i,
          ts: i * 1000,
          width: 1280,
          height: 720,
          dataUrl: `data:image/jpeg;base64,F${String(i)}==`,
        },
      ]);
      ledger.appendAssistant(`click ${String(i * 10)} 100`);
    }

    const history = new LiveHistory();
    for (let i = 1; i <= 4; i += 1) {
      history.recordFrame(makeSolidJpeg(i), "post_action");
    }

    const slowCallsMessages: ChatMessage[][] = [];
    let slowRound = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield "done\n";
      },
      async completeSlow(messages): Promise<LiveSlowCompletion> {
        slowCallsMessages.push(messages.map((m) => ({ ...m })));
        slowRound += 1;
        if (slowRound === 1) {
          return {
            content:
              '{"goal_met":false,"keep_running":true,"next_plan":"recall_history 0 5000","user_reply":""}',
            elapsedMs: 10,
          };
        }
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 10,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const slowGear = new SlowGear({
      ledger,
      history,
      model,
      params: resolveLiveParams({ slowMaxRecentImages: 2 }),
    });
    const postFrame = makeSolidJpeg(99);
    const out = await slowGear.reflect({
      goal: "Verify multi-round Slow KV prefix & postFrame preservation",
      step: 5,
      maxSteps: 24,
      executed: [],
      postFrame,
      attachPostFrame: true,
      warnings: [],
      signal: new AbortController().signal,
    });
    expect(out.decision.taskCompleted).toBe(true);
    expect(slowCallsMessages).toHaveLength(2);
    const r0 = slowCallsMessages[0]!;
    const r1 = slowCallsMessages[1]!;
    // Historical prefix (system + 10 fast turns = 11 messages) MUST be byte-identical across tool rounds!
    expect(r1.slice(0, 11)).toEqual(r0.slice(0, 11));
    // `arbiter_verdict` postFrame (seq=99) MUST still be attached in Round 2 even after `recall_history` attached 4 frames!
    const verdictR1 = r1[11]!;
    expect(Array.isArray(verdictR1.content)).toBe(true);
    expect(countMsgImages([verdictR1])).toBe(1);
    expect(JSON.stringify(verdictR1)).not.toContain("seq=99 omitted");
  });

  it("event-driven passive waits do not consume maxStepsPerTask when a live stream is active, while enforcing passive cap and consecutive wait cap", async () => {
    const clock = new FakeClock();
    const frames = new SimpleFrameSource(makeSolidJpeg(1));
    const executor = new SimpleExecutor(clock);
    let fastCalls = 0;
    let slowCalls = 0;

    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        // Emit 4 passive waits followed by 3 real clicks + done (total 8 turns > maxSteps=4!)
        if (fastCalls <= 4) {
          yield "wait 200\n";
          return;
        }
        if (fastCalls <= 7) {
          yield `click ${String(100 * fastCalls)} 200\n`;
          return;
        }
        yield 'done "finished all 3 clicks"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 5,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
      params: {
        maxStepsPerTask: 4,
        maxPassiveWaitTurnsPerTask: 6,
        maxConsecutiveWaitSteps: 6,
        waitEventMaxIdleMs: 0,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
      },
    });

    // Attach a live frame push so the loop knows a live event stream is active.
    loop.pushLive({ frame: makeSolidJpeg(2) });

    const res = await loop.submitTask("Wait for cue then click 3 times");
    expect(res.status).toBe("completed");
    // 4 passive waits did NOT starve the 3 clicks + done within maxSteps=4!
    expect(fastCalls).toBe(8);
    expect(executor.calls.filter((c) => c.verb === "click")).toHaveLength(3);
    expect(res.steps).toBe(4);
    expect(slowCalls).toBe(1); // Only final verification Slow call
    await loop.close();
  });

  it("extends consecutive idle waits locally up to waitEventMaxIdleMs and wakes immediately on speech/frame without extra LLM turns", async () => {
    const clock = new FakeClock();
    const frames = new SimpleFrameSource(makeSolidJpeg(1));
    const executor = new SimpleExecutor(clock);
    const sleptDurations: number[] = [];
    let fastCalls = 0;

    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls <= 2) {
          yield "wait 1000\n";
          return;
        }
        yield 'answer "saw event"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 5,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: (ms) => {
        sleptDurations.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
      params: {
        waitMaxMs: 2500,
        waitEventMaxIdleMs: 5000,
        waitStreamingObserveMs: 550,
      },
    });

    // Seed a prior live frame far enough in the past that `!alreadyStreaming` (static screen).
    loop.pushLive({ frame: makeSolidJpeg(2) });
    clock.advance(10_000);

    const res = await loop.submitTask("Wait on static page");
    expect(res.status).toBe("completed");
    // Wait #1 (consecutiveWaitSteps=0) slept 1000ms.
    // Wait #2 (consecutiveWaitSteps=1) timed out at 1000ms and extended locally by 4000ms (total 5000ms)!
    expect(sleptDurations).toEqual([1000, 1000, 4000]);
    await loop.close();
  });

  it("uses audio streaming wait cap (1800ms, 0ms speech wake) when audio cues are active without held input, while keeping 280ms when >=2 visual frames are queued or mouse is held", async () => {
    const clock = new FakeClock();
    const frames = new SimpleFrameSource(makeSolidJpeg(1));
    const executor = new SimpleExecutor(clock);
    const sleptDurations: number[] = [];
    let fastCalls = 0;

    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls === 1) {
          // Streaming >=2 visual frames without audio -> crisp 280ms cap
          yield "wait 2000\n";
          return;
        }
        if (fastCalls === 2) {
          // Active audio cue + streaming frames without held input -> audio cap 1800ms
          yield "wait 2000\n";
          return;
        }
        if (fastCalls === 3) {
          // Hold mouse down + streaming frames -> crisp 280ms cap even with active audio
          yield "mouse_down 200 200\n";
          return;
        }
        if (fastCalls === 4) {
          yield "wait 2000\n";
          return;
        }
        yield 'mouse_up 200 200\ndone "ok"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 5,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: (ms) => {
        sleptDurations.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
      params: {
        waitStreamingObserveMs: 550,
        waitAudioStreamingObserveMs: 1800,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
      },
    });

    let stepSeen = 0;
    loop.on((ev) => {
      if (ev.type === "command.dispatched" && ev.command.verb === "wait") {
        stepSeen += 1;
        loop.pushLive({ frame: makeSolidJpeg(10 + stepSeen * 3) });
        loop.pushLive({ frame: makeSolidJpeg(11 + stepSeen * 3) });
      }
    });

    // Seed streaming frames before turn 1
    loop.pushLive({ frame: makeSolidJpeg(2) });
    loop.pushLive({ frame: makeSolidJpeg(3) });

    // Inject an audio cue right after turn 1 finishes so turn 2 sees `liveAudioStreamActive = true`
    loop.on((ev) => {
      if (ev.type === "command.result" && ev.result.command.verb === "wait" && fastCalls === 1) {
        loop.pushLive({ speech: "beat 1", preempt: false });
      }
    });

    const res = await loop.submitTask("Test streaming wait caps");
    expect(res.status).toBe("completed");
    // Turn 1: >=2 visual frames without audio -> 280ms
    // Turn 2: audio streaming wait without held input -> 1800ms
    // Turn 4: held-mouse streaming wait even during audio -> 280ms
    // (Filter out 0ms postActionSettleMs and 220ms Slow think-recorder ticks.)
    const waitSleeps = sleptDurations.filter((d) => d > 0 && d !== 220);
    expect(waitSleeps).toEqual([280, 1800, 280]);
    await loop.close();
  });

  it("nudges held-mouse premature done back to Fast during active motion (max 2 nudges) before allowing Slow completion on 3rd done", async () => {
    const clock = new FakeClock();
    const store = new LiveFrameStore({ clock: clock.fn });
    const LUMA_COLS = 64;
    const LUMA_ROWS = 36;
    const makeMovingJpeg = (seq: number, ts: number, boxCol: number): LiveFrame => {
      const u8 = new Uint8Array(LUMA_COLS * LUMA_ROWS).fill(20);
      for (let r = 10; r < 22; r += 1) {
        for (let c = boxCol; c < boxCol + 8; c += 1) {
          if (c >= 0 && c < LUMA_COLS) {
            u8[r * LUMA_COLS + c] = 230;
          }
        }
      }
      return store.ingestCompanionFrame(
        {
          seq,
          frame_gen: 1,
          exclusion_epoch: 0,
          display_id: 1,
          width: 1280,
          height: 720,
          scale: 1,
          active_display_rect: [0, 0, 1280, 720],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 1280, 720],
              x: 0,
              y: 0,
              width: 1280,
              height: 720,
              scale: 1,
              is_active: true,
              is_primary: true,
            },
          ],
          cursor: { x: 0, y: 0 },
          capture_monotonic_ms: ts,
          luma_grid_64x36_b64: Buffer.from(u8).toString("base64"),
        },
        new Uint8Array([0xff, 0xd8, seq & 0xff, (seq * 13) & 0xff, 0xff, 0xd9]),
      ).frame;
    };

    let seq = 1;
    let boxCol = 6;
    let cur = makeMovingJpeg(seq, clock.now, boxCol);
    const frames: LiveFrameSource = {
      latest: () => cur,
      capture: async () => cur,
      waitFresh: async () => {
        seq += 1;
        boxCol += 4;
        cur = makeMovingJpeg(seq, clock.advance(100), boxCol);
        return { frame: cur, fresh: true };
      },
    };
    const executor = new SimpleExecutor(clock);
    let fastTurns = 0;
    let slowCalls = 0;
    let sawHeldDoneNudge = false;

    const loop = new LiveLoop({
      model: {
        async *streamFast(msgs) {
          fastTurns += 1;
          const lastText = JSON.stringify(msgs[msgs.length - 1] ?? "");
          if (lastText.includes("Target is still moving while mouse is held")) {
            sawHeldDoneNudge = true;
          }
          // Push two moving live frames so `hasActiveMotionAtLatest === true`
          seq += 1;
          boxCol += 4;
          const f1 = makeMovingJpeg(seq, clock.advance(60), boxCol);
          seq += 1;
          boxCol += 4;
          const f2 = makeMovingJpeg(seq, clock.advance(60), boxCol);
          cur = f2;
          loop.pushLive({ frame: f1, ratio: 0.15 });
          loop.pushLive({ frame: f2, ratio: 0.15 });

          if (fastTurns === 1) {
            yield "mouse_down 50 50\n";
            return;
          }
          // Turns 2, 3, 4 emit `move + done` while mouse is held & moving:
          // Turns 2 & 3 should nudge Fast directly without Slow; Turn 4 reaches Slow!
          yield `move ${String(60 + fastTurns * 10)} 50\ndone "tracked"\n`;
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 5,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor,
      frames,
      clock: clock.fn,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
      },
    });

    const res = await loop.submitTask("Hold and track moving target");
    expect({
      status: res.status,
      sawHeldDoneNudge,
      fastTurns,
      slowCalls,
    }).toEqual({
      status: "completed",
      sawHeldDoneNudge: true,
      fastTurns: 4,
      slowCalls: 1,
    });
    await loop.close();
  });

  const makeRealJpegFrame = (
    seq: number,
    ts: number,
    rectX: number,
    bgGray = 20,
    [rectWidth, rectHeight] = [36, 50],
  ): LiveFrame => {
    const w = 160;
    const h = 90;
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        const inside =
          x >= rectX && x < rectX + rectWidth && y >= 20 && y < 20 + rectHeight;
        const v = inside ? 240 : bgGray;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
    const encoded = jpeg.encode({ data, width: w, height: h }, 75);
    return {
      seq,
      ts,
      jpeg: new Uint8Array(encoded.data),
      width: w,
      height: h,
      companionSeq: seq,
      frameGen: 1,
      captureMonotonicMs: ts,
    };
  };

  it("suppresses false cyclePeriod Slow stalls on visibly changing live scenes while preserving cyclePeriod Slow recovery on frozen static screens", async () => {
    // Case A: Visibly moving live audio/motion scene — repeated `press Space` does NOT stall into Slow mid-stream.
    {
      const clock = new FakeClock();
      let seq = 1;
      let rectX = 10;
      let curFrame = makeRealJpegFrame(seq, clock.now, rectX);
      const frames: LiveFrameSource = {
        latest: () => curFrame,
        capture: async () => curFrame,
        waitFresh: async () => {
          seq += 1;
          rectX += 35;
          curFrame = makeRealJpegFrame(seq, clock.advance(100), rectX);
          return { frame: curFrame, fresh: true };
        },
      };
      const executor = new SimpleExecutor(clock);
      let fastTurns = 0;
      let slowCalls = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastTurns += 1;
            if (fastTurns === 1) {
              loop.pushLive({
                speech: "beat 1",
                preempt: false,
              });
            }
            if (fastTurns <= 3) {
              yield "press Space\n";
              return;
            }
            yield 'done "rhythm complete"\n';
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            slowCalls += 1;
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 5,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor,
        frames,
        clock: clock.fn,
        sleep: (ms) => {
          clock.advance(ms);
          return Promise.resolve();
        },
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 20,
        },
      });
      const res = await loop.submitTask("Hit space on beats");
      expect(res.status).toBe("completed");
      // Only the final completion verification Slow call ran — NOT mid-stream on step 2/3!
      expect(slowCalls).toBe(1);
      expect(fastTurns).toBe(4);
      await loop.close();
    }

    // Case B: Frozen static screen — repeated `press Space` STILL triggers cyclePeriod Slow recovery immediately!
    {
      const clock = new FakeClock();
      let seq = 1;
      const staticFrame = makeRealJpegFrame(1, clock.now, 20);
      const frames: LiveFrameSource = {
        latest: () => staticFrame,
        capture: async () => staticFrame,
        waitFresh: async () => {
          seq += 1;
          return {
            frame: { ...staticFrame, seq, ts: clock.advance(100), companionSeq: seq },
            fresh: true,
          };
        },
      };
      const executor = new SimpleExecutor(clock);
      let fastTurns = 0;
      let slowCalls = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastTurns += 1;
            yield "press Space\n";
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            slowCalls += 1;
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 5,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor,
        frames,
        clock: clock.fn,
        sleep: (ms) => {
          clock.advance(ms);
          return Promise.resolve();
        },
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 20,
        },
      });
      const res = await loop.submitTask("Press space on static screen");
      expect(res.status).toBe("completed");
      // Step 2 repeated identical command on unchanged screen -> immediately stopped Fast and invoked Slow!
      expect(fastTurns).toBe(2);
      expect(slowCalls).toBe(1);
      await loop.close();
    }

    // Case C (P1-5): Animated background with unbounded identical dead clicks MUST escalate to Slow after 4 suppressed repeats!
    {
      const clock = new FakeClock();
      let seq = 1;
      let rectX = 10;
      let curFrame = makeRealJpegFrame(seq, clock.now, rectX);
      const frames: LiveFrameSource = {
        latest: () => curFrame,
        capture: async () => curFrame,
        waitFresh: async () => {
          seq += 1;
          rectX = (rectX + 30) % 120;
          curFrame = makeRealJpegFrame(seq, clock.advance(100), rectX);
          // Production pushes a screen-change note with every moving frame.
          loop.pushLive({ frame: curFrame, ratio: 0.12 });
          return { frame: curFrame, fresh: true };
        },
      };
      const executor = new SimpleExecutor(clock);
      let fastTurns = 0;
      let slowCalls = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastTurns += 1;
            if (fastTurns === 1) {
              loop.pushLive({
                speech: "beat",
                preempt: false,
              });
            }
            yield "click 520 340\n";
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            slowCalls += 1;
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 5,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor,
        frames,
        clock: clock.fn,
        sleep: (ms) => {
          clock.advance(ms);
          return Promise.resolve();
        },
        params: {
          maxStepsPerTask: 20,
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 20,
        },
      });
      const res = await loop.submitTask("Click dead button on animated page");
      expect(res.status).toBe("completed");
      // Turn 1 initial click + 4 suppressed cycles (Turns 2..5) + Turn 6 escalates to Slow!
      expect(fastTurns).toBe(6);
      expect(slowCalls).toBe(1);
      await loop.close();
    }
  });

  it.each([
    ["d+w", true, 3],
    ["d+w", false, 2],
    ["d", true, 3],
    ["d", false, 2],
  ] as const)(
    "bounds repeated platformer moves (%s, moving=%s)",
    async (keys, moving, reviewAt) => {
      const clock = new FakeClock();
      let seq = 1;
      const next = () => {
        const x = moving ? (seq % 2) * 50 : 0;
        return makeRealJpegFrame(seq++, clock.advance(100), x, 20, [5, 5]);
      };
      let current = next();
      let turns = 0;
      const attached: number[] = [];
      const loop = new LiveLoop({
        model: {
          async *streamFast(messages) {
            turns++;
            attached.push(countMsgImages(messages));
            yield `hold_key ${keys} 650\n`;
          },
          async completeSlow() {
            return {
              content: '{"goal_met":true,"keep_running":false}',
              elapsedMs: 5,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor: new SimpleExecutor(clock),
        frames: {
          latest: () => current,
          capture: async () => current,
          waitFresh: async () => {
            current = next();
            return { frame: current, fresh: true };
          },
        },
        clock: clock.fn,
        sleep: async () => {},
        params: {
          maxStepsPerTask: 10,
          localImageStripThreshold: 3,
          localImageKeepTurns: 1,
          postActionSettleMs: 0,
        },
      });
      try {
        await loop.submitTask("Play a WASD platformer");
        expect(turns).toBe(reviewAt);
        if (moving) expect(Math.max(...attached)).toBeLessThanOrEqual(4);
      } finally {
        await loop.close();
      }
    },
  );

  it.each([
    {
      goal: "Use WASD to dodge obstacles",
      latestOnly: true,
      actions: ["press s control=motion", "hold_key s 500"],
      reviewAt: 3,
      warnedAt: [],
    },
    {
      goal: "Scroll down a document",
      actions: ["hold_key down 300", "hold_key down 800"],
      reviewAt: 3,
      warnedAt: [],
      stationary: true,
    },
    {
      goal: "Dodge obstacles",
      latestOnly: true,
      actions: ["hold_key w 500", "hold_key W 800", "hold_key w 600"],
      reviewAt: 3,
      warnedAt: [3],
    },
    {
      goal: "Move through the course",
      latestOnly: true,
      actions: [
        "hold_key left 600",
        "hold_key left 500",
        "hold_key right 500",
        "hold_key right 500",
        "hold_key right 600",
      ],
      reviewAt: 5,
      warnedAt: [3, 5],
    },
    {
      goal: "Collect pickups",
      latestOnly: true,
      actions: [..."dwasdwasd"].map((key) => `hold_key ${key} 500`),
      reviewAt: 8,
      warnedAt: [],
    },
    {
      goal: "Trace the path",
      latestOnly: true,
      actions: [..."wswsw"].map((key) => `hold_key ${key} 250`),
      reviewAt: 4,
      warnedAt: [],
    },
    {
      goal: "Navigate the menu",
      actions: [..."dwasdwasd"].map((key) => `press ${key}`),
      reviewAt: 10,
      warnedAt: [],
    },
    {
      goal: "一直按 W",
      actions: Array<string>(4).fill("hold_key w 500"),
      reviewAt: 5,
      warnedAt: [],
    },
    {
      goal: "用 WASD 走位",
      latestOnly: true,
      actions: Array<string>(3).fill("press s control=motion"),
      reviewAt: 3,
      warnedAt: [3],
    },
    {
      goal: "Use WASD",
      actions: ["key_down d", "key_up d", "hold_key d 500"],
      reviewAt: 4,
      warnedAt: [],
      hint: "Release it with key_up",
    },
    {
      goal: "Navigate a list",
      actions: Array<string>(3).fill("press down"),
      reviewAt: 4,
      warnedAt: [],
    },
  ])(
    "reviews repeated movement on live frames for $goal",
    async ({ goal, actions, reviewAt, warnedAt, hint, stationary, latestOnly }) => {
      const clock = new FakeClock();
      let seq = 1;
      const frames = new SimpleFrameSource(
        makeRealJpegFrame(seq, clock.now, 0),
      );
      const prompts: string[] = [];
      const reviews: number[] = [];
      const images: number[] = [];
      const loop = new LiveLoop({
        model: {
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
          async *streamFast(messages) {
            const action = actions[prompts.length];
            images.push(countMsgImages(messages.slice(-1)));
            prompts.push(JSON.stringify(messages.at(-1)));
            if (!action) {
              yield 'done "finished"\n';
              return;
            }
            for (let i = 0; i < 3; i++) {
              seq += 1;
              const frame = makeRealJpegFrame(
                seq,
                clock.advance(100),
                stationary ? 0 : (seq * 20) % 120,
              );
              const ratio = computeFrameLumaDiffRatio(frames.latest(), frame)!;
              frames.setCurrent(frame);
              loop.pushLive({ frame, ratio });
            }
            yield `${action}\n`;
          },
          async completeSlow() {
            reviews.push(prompts.length);
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 5,
            };
          },
        },
        executor: new SimpleExecutor(clock),
        frames,
        clock: clock.fn,
        sleep: async () => {},
        params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 20 },
      });
      try {
        await loop.submitTask(goal);
        expect(reviews, goal).toEqual([reviewAt]);
        const warned = prompts
          .map((p, i) => (/Same direction|moves repeated/.test(p) ? i + 1 : 0))
          .filter(Boolean);
        expect(warned, goal).toEqual(warnedAt);
        if (hint) expect(prompts[1]).toContain(hint);
        expect(prompts.join(" ")).not.toContain("hold_key KEY 500");
        if (latestOnly) expect(images[1]).toBe(1);
        else expect(images[1]).toBeGreaterThan(1);
      } finally {
        await loop.close();
      }
    },
  );

  it("nudges single-line held-mouse done even at fastTurnMaxActions=1 and burst=maxBurst (P1-3), and guards idle wait against held input & preempting speech (P1-4)", async () => {
    // Subtest A (P1-3): Single-line `done "tracked"` (0 GUI commands on Turn 2, burst === maxBurst=2)
    {
      const clock = new FakeClock();
      const store = new LiveFrameStore({ clock: clock.fn });
      const LUMA_COLS = 64;
      const LUMA_ROWS = 36;
      const makeMovingJpeg = (
        seq: number,
        ts: number,
        boxCol: number,
      ): LiveFrame => {
        const u8 = new Uint8Array(LUMA_COLS * LUMA_ROWS).fill(20);
        for (let r = 10; r < 22; r += 1) {
          for (let c = boxCol; c < boxCol + 8; c += 1) {
            if (c >= 0 && c < LUMA_COLS) {
              u8[r * LUMA_COLS + c] = 230;
            }
          }
        }
        return store.ingestCompanionFrame(
          {
            seq,
            frame_gen: 1,
            exclusion_epoch: 0,
            display_id: 1,
            width: 1280,
            height: 720,
            scale: 1,
            active_display_rect: [0, 0, 1280, 720],
            displays: [
              {
                display_id: 1,
                rect: [0, 0, 1280, 720],
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                scale: 1,
                is_active: true,
                is_primary: true,
              },
            ],
            cursor: { x: 0, y: 0 },
            capture_monotonic_ms: ts,
            luma_grid_64x36_b64: Buffer.from(u8).toString("base64"),
          },
          new Uint8Array([0xff, 0xd8, seq & 0xff, (seq * 17) & 0xff, 0xff, 0xd9]),
        ).frame;
      };

      let seq = 1;
      let boxCol = 6;
      let cur = makeMovingJpeg(seq, clock.now, boxCol);
      const frames: LiveFrameSource = {
        latest: () => cur,
        capture: async () => cur,
        waitFresh: async () => {
          seq += 1;
          boxCol += 4;
          cur = makeMovingJpeg(seq, clock.advance(100), boxCol);
          return { frame: cur, fresh: true };
        },
      };
      const executor = new SimpleExecutor(clock);
      let fastTurns = 0;
      let slowCalls = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastTurns += 1;
            seq += 1;
            boxCol += 4;
            const f1 = makeMovingJpeg(seq, clock.advance(60), boxCol);
            seq += 1;
            boxCol += 4;
            const f2 = makeMovingJpeg(seq, clock.advance(60), boxCol);
            cur = f2;
            loop.pushLive({ frame: f1, ratio: 0.15 });
            loop.pushLive({ frame: f2, ratio: 0.15 });
            if (fastTurns === 1) {
              yield "mouse_down 50 50\n";
              return;
            }
            // Single-line `done` (0 GUI commands!) right at burst === maxBurst (2)
            yield 'done "tracked"\n';
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            slowCalls += 1;
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 5,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor,
        frames,
        clock: clock.fn,
        sleep: (ms) => {
          clock.advance(ms);
          return Promise.resolve();
        },
        params: {
          fastBurstMaxSteps: 2,
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 20,
        },
      });
      const res = await loop.submitTask("Track while mouse held");
      expect(res.status).toBe("completed");
      // Turn 1 mouse_down + Turns 2 & 3 nudged single-line done + Turn 4 escalates to Slow!
      expect(fastTurns).toBe(4);
      expect(slowCalls).toBe(1);
      await loop.close();
    }

    // Subtest B (P1-4): Held input never triggers 6000ms idle-wait extension, and preempting speech keeps 280ms visual wakeup
    {
      const clock = new FakeClock();
      const frames = new SimpleFrameSource(makeSolidJpeg(1));
      const executor = new SimpleExecutor(clock);
      const sleptDurations: number[] = [];
      let fastCalls = 0;

      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastCalls += 1;
            if (fastCalls === 1) {
              yield "mouse_down 100 100\n";
              return;
            }
            if (fastCalls <= 3) {
              // 2 consecutive waits on static screen while mouse is held -> MUST NOT extend to 6000ms!
              yield "wait 400\n";
              return;
            }
            if (fastCalls === 4) {
              // Preempting human speech arrives on Turn 4 and is drained entering Turn 5
              // (`#lastLiveSpeechCueAt` recent <= 4.5s, `#lastPassiveAudioCueAt` untouched).
              loop.pushLive({
                speech: "now click the second photo",
                preempt: true,
              });
              yield "mouse_up 100 100\n";
              return;
            }
            if (fastCalls === 5) {
              // >=2 streaming frames + recent preempting speech -> MUST stay 280ms, NOT 1800ms!
              loop.pushLive({ frame: makeSolidJpeg(20), ratio: 0.1 });
              loop.pushLive({ frame: makeSolidJpeg(21), ratio: 0.1 });
              yield "wait 2000\n";
              return;
            }
            yield 'done "ok"\n';
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 5,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor,
        frames,
        clock: clock.fn,
        sleep: (ms) => {
          sleptDurations.push(ms);
          clock.advance(ms);
          return Promise.resolve();
        },
        params: {
          waitEventMaxIdleMs: 6000,
          waitStreamingObserveMs: 550,
          waitAudioStreamingObserveMs: 1800,
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 20,
        },
      });
      loop.pushLive({ frame: makeSolidJpeg(2) });
      clock.advance(10_000);
      const res = await loop.submitTask("Held wait safety and preempting speech");
      expect(res.status).toBe("completed");
      expect(sleptDurations.filter((d) => d > 0 && d !== 220)).toEqual([
        400, 400, 280,
      ]);
      await loop.close();
    }
  });

  it("compacts historical Fast boilerplate text in messagesForSlowView (only when projecting past maxRecentImages, preserving short Fast->Slow prefix parity) and shortens long goals on Fast continuation turns", async () => {
    // 1. Slow view boilerplate compaction
    const ledger = new LiveLedger({
      systemPrompt: "SYS",
      params: resolveLiveParams({ slowMaxRecentImages: 1 }),
    });
    const img = (seq: number) => ({
      seq,
      ts: seq * 1000,
      width: 1280,
      height: 720,
      dataUrl: `data:image/jpeg;base64,I${String(seq)}==`,
    });
    ledger.appendUser(
      "[GEAR: REFLEX]\nUser request (text): Complete long task with details...",
      [img(1)],
      { tag: "first_task" },
    );
    ledger.appendAssistant("click 100 100");
    ledger.appendUser(
      [
        "[GEAR: REFLEX]",
        "Timestamp: 2026-12-28T09:00:00.000+08:00",
        "Active surface mode: drive",
        "Goal: Complete long task with details...",
        "Screen: frame seq=2. Coordinates are normalized 0..1000",
        "Step: 2/24 (fast burst 2/12)",
        "Previous action:",
        "  09:00:00.000 click 100 100 -> OK",
        "Live stream update: beat 1 matched",
        "Check the red crosshair on the newest frame first: if the target shifted...",
        "Emit EXACTLY ONE mutating GUI command WITHOUT done...",
      ].join("\n"),
      [img(2)],
      { tag: "fast_continuation" },
    );
    ledger.appendAssistant("click 200 200");
    const preserveFrom = ledger.turns.length;
    ledger.appendUser("[GEAR: ARBITER]\nGoal: Complete long task", [img(3)], {
      tag: "arbiter_verdict",
    });

    const epochBefore = ledger.prefixEpoch;
    // Short budget (maxRecentImages: 6 >= 2 historical images) keeps 100% byte-identical Fast->Slow prefix!
    const shortView = ledger.messagesForSlowView({
      maxRecentImages: 6,
      preserveFromTurnIndex: preserveFrom,
    });
    expect(shortView.omittedImages).toBe(0);
    expect(shortView.compactedTextTurns).toBe(0);
    expect(shortView.messages).toEqual(ledger.messages());

    // Compacting past maxRecentImages (1 < 2 historical images) omits older image AND trims boilerplate!
    const view = ledger.messagesForSlowView({
      maxRecentImages: 1,
      preserveFromTurnIndex: preserveFrom,
    });
    expect(view.omittedImages).toBe(1);
    expect(view.compactedTextTurns).toBe(1);
    expect(ledger.prefixEpoch).toBe(epochBefore);
    // Turn 0 (first_task) & active arbiter_verdict stay verbatim
    expect(JSON.stringify(view.messages[1]!.content)).toContain(
      "User request (text): Complete long task",
    );
    expect(JSON.stringify(view.messages[5]!.content)).toContain("[GEAR: ARBITER]");
    // Historical fast_continuation dropped static boilerplate while keeping receipts & audio cues!
    const compactedFast = JSON.stringify(view.messages[3]!.content);
    expect(compactedFast).not.toContain("Emit EXACTLY ONE");
    expect(compactedFast).not.toContain("Check the red crosshair");
    expect(compactedFast).not.toContain("Goal: Complete long task");
    expect(compactedFast).toContain("click 100 100 -> OK");
    expect(compactedFast).toContain("Live stream update: beat 1 matched");
    // Original Fast ledger message is untouched
    expect(JSON.stringify(ledger.messages()[3]!.content)).toContain(
      "Emit EXACTLY ONE",
    );

    // 2. Continuation goal compaction on >220-char requests preserves Turn 1 and live amendments
    const clock = new FakeClock();
    const frames = new SimpleFrameSource(makeSolidJpeg(1));
    const executor = new SimpleExecutor(clock);
    const seenPrompts: string[] = [];
    let turn = 0;
    const longGoal =
      "Complete Arena task D2.\n" + "Detailed stage rule text ".repeat(20);
    expect(longGoal.length).toBeGreaterThan(220);

    const loop = new LiveLoop({
      model: {
        async *streamFast(msgs) {
          turn += 1;
          seenPrompts.push(JSON.stringify(msgs[msgs.length - 1] ?? ""));
          if (turn === 1) {
            yield "click 100 100\n";
            return;
          }
          yield 'done "ok"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 5,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor,
      frames,
      clock: clock.fn,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
      params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 20 },
    });
    const res = await loop.submitTask(longGoal);
    expect(res.status).toBe("completed");
    expect(seenPrompts[0]).toContain("Detailed stage rule text");
    expect(seenPrompts[1]).toContain("(see full request in Turn 1)");
    expect(seenPrompts[1]).not.toContain("Detailed stage rule text");
    await loop.close();
  });

  it("ages out unpinned Turn 0 screenshot past slowMaxRecentImages (PR #60) and strips PR #57 boilerplate lines in messagesForSlowView", () => {
    const ledger = new LiveLedger({
      systemPrompt: "SYS",
      params: resolveLiveParams({ slowMaxRecentImages: 6 }),
    });
    const img = (seq: number) => ({
      seq,
      ts: seq * 1000,
      width: 1280,
      height: 720,
      dataUrl: `data:image/jpeg;base64,UNPINNED_${String(seq)}==`,
    });

    // LiveLoop does not set pinned: true on Turn 0 (PR #60).
    ledger.appendUser(
      "[GEAR: REFLEX]\nUser request (text): Complete long multi-step workflow",
      [img(1)],
      { tag: "first_task" },
    );
    ledger.appendAssistant("click 100 100");

    for (let turn = 2; turn <= 10; turn += 1) {
      ledger.appendUser(
        [
          "[GEAR: REFLEX]",
          `Goal: Complete long multi-step workflow`,
          `Previous action:`,
          `  09:00:0${String(turn % 10)}.000 click ${String(turn * 10)} 100 -> OK`,
          'Compare the previous pointer target with the control on the newest frame. Emit done "brief summary" ONLY once the newest frame visually confirms the goal succeeded.',
          "[AX hints, verify visually] editable focused, btn Submit",
          `Live stream update: milestone ${String(turn)}`,
        ].join("\n"),
        [img(turn)],
        { tag: "fast_continuation" },
      );
      ledger.appendAssistant(`click ${String(turn * 10)} 200`);
    }

    const preserveFrom = ledger.turns.length;
    ledger.appendUser(
      [
        "[GEAR: ARBITER]",
        "Compare the previous pointer target with the control on the newest frame.",
        "[AX hints, verify visually] dialog open",
      ].join("\n"),
      [img(11)],
      { tag: "arbiter_verdict" },
    );

    const epochBefore = ledger.prefixEpoch;
    const proj = ledger.messagesForSlowView({
      maxRecentImages: 6,
      preserveFromTurnIndex: preserveFrom,
    });

    // 10 historical unpinned images -> oldest 4 (seq 1..4, including Turn 0) omitted;
    // newest 6 historical (seq 5..10) + active postFrame (seq 11) preserved = 7 images.
    expect(proj.omittedImages).toBe(4);
    expect(countMsgImages(proj.messages)).toBe(7);
    expect(proj.compactedTextTurns).toBe(9);
    expect(ledger.prefixEpoch).toBe(epochBefore);

    // Turn 0 text stays intact while its aged screenshot is omitted.
    const turn0Wire = JSON.stringify(proj.messages[1]!.content);
    expect(turn0Wire).toContain("User request (text): Complete long multi-step workflow");
    expect(turn0Wire).toContain("[screenshot seq=1 omitted; use recall_history if needed]");
    expect(turn0Wire).not.toContain("UNPINNED_1==");

    // Historical fast_continuation turns drop both PR #57 boilerplate prefixes while keeping receipts/notes.
    const histTurn2Wire = JSON.stringify(proj.messages[3]!.content);
    expect(histTurn2Wire).not.toContain("Compare the previous pointer target");
    expect(histTurn2Wire).not.toContain("[AX hints, verify visually]");
    expect(histTurn2Wire).toContain("click 20 100 -> OK");
    expect(histTurn2Wire).toContain("Live stream update: milestone 2");

    // Active reflection turn (>= preserveFrom) keeps its lines & image untouched.
    const activeArbiterWire = JSON.stringify(
      proj.messages[proj.messages.length - 1]!.content,
    );
    expect(activeArbiterWire).toContain("Compare the previous pointer target");
    expect(activeArbiterWire).toContain("[AX hints, verify visually] dialog open");
    expect(activeArbiterWire).toContain("UNPINNED_11==");

    // Fast ledger stays completely unmutated.
    expect(countMsgImages(ledger.messages())).toBe(11);
    expect(JSON.stringify(ledger.messages()[3]!.content)).toContain(
      "[AX hints, verify visually]",
    );
  });

  it("falls back to full verbatim goal in resolveContinuationGoal() once a mid-task eviction occurs", async () => {
    const clock = new FakeClock();
    const frames = new SimpleFrameSource(makeSolidJpeg(1));
    const executor = new SimpleExecutor(clock);
    const seenPrompts: string[] = [];
    let turn = 0;
    const longGoal =
      "Complete the desktop form workflow.\n" +
      "Intermediate specification details ".repeat(10) +
      "TAIL_REQUIREMENT_MUST_SURVIVE_EVICTION";
    expect(longGoal.length).toBeGreaterThan(220);

    const loop: LiveLoop = new LiveLoop({
      model: {
        async *streamFast(msgs) {
          turn += 1;
          seenPrompts.push(JSON.stringify(msgs[msgs.length - 1] ?? ""));
          if (turn === 1) {
            frames.setCurrent(makeSolidJpeg(2));
            yield "click 100 100\n";
            return;
          }
          if (turn === 2) {
            // Simulate mid-task eviction folding Turn 1 before Turn 3 runs.
            loop.ledger.compactForContextOverflow();
            frames.setCurrent(makeSolidJpeg(3));
            yield "click 200 200\n";
            return;
          }
          yield 'done "finished"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 5,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor,
      frames,
      clock: clock.fn,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
      params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 20 },
    });

    const res = await loop.submitTask(longGoal);
    expect(res.status).toBe("completed");
    expect(loop.ledger.evictions).toBeGreaterThan(0);
    // Turn 1: full verbatim goal
    expect(seenPrompts[0]).toContain("TAIL_REQUIREMENT_MUST_SURVIVE_EVICTION");
    // Turn 2 (before eviction): compact reminder
    expect(seenPrompts[1]).toContain("(see full request in Turn 1)");
    expect(seenPrompts[1]).not.toContain("TAIL_REQUIREMENT_MUST_SURVIVE_EVICTION");
    // Turn 3 (after mid-task eviction): automatically restored full verbatim goal
    expect(seenPrompts[2]).toContain("TAIL_REQUIREMENT_MUST_SURVIVE_EVICTION");
    expect(seenPrompts[2]).not.toContain("(see full request in Turn 1)");
    await loop.close();
  });

  it("honors skipSlowPrefill in LiveModelClient.prefill() and aligns LiveLoop background prefill with Slow projection omission", async () => {
    // 1. LiveModelClient.prefill(): skipSlowPrefill suppresses drainSlow() while keeping drainFast().
    const seenThinkingFlags: boolean[] = [];
    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:18426/v1",
      model: "qwen4-35b-a3b",
      fetchFn: async (_url, init) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as {
          chat_template_kwargs?: { enable_thinking?: boolean };
        };
        seenThinkingFlags.push(Boolean(body.chat_template_kwargs?.enable_thinking));
        const sse =
          'data: {"choices":[{"delta":{"content":""},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    expect(client.providerProfile.supportsDualTemplatePrefill).toBe(true);

    const msgs: ChatMessage[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "hi" },
    ];
    await client.prefill(msgs, new AbortController().signal, {
      priority: "background",
    });
    expect(seenThinkingFlags).toEqual([false, true]);

    seenThinkingFlags.length = 0;
    await client.prefill(msgs, new AbortController().signal, {
      priority: "background",
      skipSlowPrefill: true,
    });
    expect(seenThinkingFlags).toEqual([false]);

    // 2. LiveLoop.#maybeStartBackgroundPrefill():
    //    - passes skipSlowPrefill: true when ledger has > slowMaxRecentImages (omittedImages > 0)
    //    - omits skipSlowPrefill when local rollover prunes images <= slowMaxRecentImages (omittedImages === 0)
    const runPrefillCase = async (opts: {
      readonly localImageStripThreshold: number;
      readonly localImageKeepTurns: number;
      readonly slowMaxRecentImages: number;
      readonly turnsCount: number;
    }): Promise<LiveModelCallOptions[]> => {
      const clock = new FakeClock();
      const frames = new SimpleFrameSource(makeSolidJpeg(1));
      const executor = new SimpleExecutor(clock);
      const capturedPrefillOpts: LiveModelCallOptions[] = [];
      let step = 0;

      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            step += 1;
            frames.setCurrent(makeSolidJpeg(step + 1));
            if (step < opts.turnsCount) {
              yield `click ${String(100 + step * 40)} 100\n`;
              return;
            }
            yield 'done "ok"\n';
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            return {
              content:
                step < opts.turnsCount
                  ? '{"goal_met":false,"keep_running":true,"next_plan":"continue","user_reply":""}'
                  : '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 5,
            };
          },
          async prefill(
            _m: ChatMessage[],
            _sig: AbortSignal,
            callOpts?: LiveModelCallOptions,
          ) {
            capturedPrefillOpts.push(callOpts ?? {});
          },
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor,
        frames,
        clock: clock.fn,
        sleep: (ms) => {
          clock.advance(ms);
          return Promise.resolve();
        },
        params: {
          prefillOnRollover: true,
          slowMaxRecentImages: opts.slowMaxRecentImages,
          localImageStripThreshold: opts.localImageStripThreshold,
          localImageKeepTurns: opts.localImageKeepTurns,
          fastBurstMaxSteps: 20,
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 20,
        },
      });

      const res = await loop.submitTask("run steps");
      expect(res.status).toBe("completed");
      await new Promise((r) => setTimeout(r, 10));
      await loop.close();
      return capturedPrefillOpts;
    };

    // Case A (local 8 -> 4 prune, slowMaxRecentImages: 6 => omittedImages === 0 => dual prefill intact)
    const localOpts = await runPrefillCase({
      localImageStripThreshold: 6,
      localImageKeepTurns: 4,
      slowMaxRecentImages: 6,
      turnsCount: 8,
    });
    expect(localOpts.length).toBeGreaterThanOrEqual(1);
    expect(localOpts[localOpts.length - 1]?.skipSlowPrefill).toBeUndefined();

    // Case B (local 8 -> 5 prune, slowMaxRecentImages: 3 => omittedImages === 2 > 0 => skipSlowPrefill: true)
    const projectedOpts = await runPrefillCase({
      localImageStripThreshold: 6,
      localImageKeepTurns: 5,
      slowMaxRecentImages: 3,
      turnsCount: 8,
    });
    expect(projectedOpts.length).toBeGreaterThanOrEqual(1);
    expect(projectedOpts[projectedOpts.length - 1]?.skipSlowPrefill).toBe(true);
  });

  it("guards activeSettle preencode with !streamsVision and returns reportedSteps() on pre-Slow observation_invalidated", async () => {
    // 1. activeSettle respects !this.streamsVision during audio-streaming wait (waitAudioStreamingObserveMs=1800ms)
    const runActiveSettleCase = async (
      withVisionStream: boolean,
    ): Promise<{ activeSettlePreencodes: number; offers: string[] }> => {
      const clock = new FakeClock();
      const frames = new SimpleFrameSource(makeSolidJpeg(1));
      const executor = new SimpleExecutor(clock);
      let activeSettlePreencodes = 0;
      const observations = new ObservationStore(clock.fn);
      const offers: string[] = [];
      let turn = 0;
      let resolveWaitStarted!: () => void;
      const waitStarted = new Promise<void>((r) => {
        resolveWaitStarted = r;
      });

      const baseModel: Record<string, unknown> = {
        async *streamFast() {
          turn += 1;
          if (turn === 1) {
            // Active video + passive audio cue during task activates
            // waitAudioStreamingObserveMs=1800ms on the following `wait 1500`.
            loop.pushLive({ frame: makeSolidJpeg(2), ratio: 0.02 });
            loop.pushLive({
              speech: "[Live Audio] melody note C4",
              preempt: false,
              wakeWait: false,
            });
            yield "click 100 100\n";
            return;
          }
          if (turn === 2) {
            yield "wait 1500\n";
            return;
          }
          yield 'done "ok"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 5,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
        async preencodeFrame(
          _jpeg: Uint8Array,
          opts?: { readonly activeSettle?: boolean },
        ) {
          if (opts?.activeSettle === true) {
            activeSettlePreencodes += 1;
          }
          return { ok: true, status: "ready" };
        },
      };
      if (withVisionStream) {
        baseModel.offerVisionFrame = (cand: { readonly reason: string }) => {
          offers.push(cand.reason);
        };
      }

      const loop: LiveLoop = new LiveLoop({
        model: baseModel as unknown as LiveModel,
        executor,
        frames,
        ...(withVisionStream ? { observations } : {}),
        clock: clock.fn,
        sleep: (ms, sig) =>
          new Promise<void>((resolve) => {
            if (ms >= 200) resolveWaitStarted();
            const t = setTimeout(() => {
              clock.advance(ms);
              resolve();
            }, 40);
            sig?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          }),
        params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 10 },
      });

      expect(loop.streamsVision).toBe(withVisionStream);
      const taskPromise = loop.submitTask("wait during audio stream");
      await waitStarted;
      clock.advance(50);
      const frame = makeSolidJpeg(99);
      if (withVisionStream) {
        // The host admits and offers the frame before the trigger router
        // pushes it into the running wait. Unadmitted frames are ignored.
        observations.record(frame, {
          seq: frame.companionSeq,
          frame_gen: frame.frameGen,
          display_id: 1,
          width: frame.width,
          height: frame.height,
          scale: 1,
          active_display_rect: [0, 0, frame.width, frame.height],
          displays: [],
          cursor: { x: 0, y: 0 },
        });
        loop.offerVisionFrame(frame, "active");
      }
      loop.pushLive({ frame, ratio: 0.05 });
      await taskPromise;
      await loop.close();
      return { activeSettlePreencodes, offers };
    };

    const withStream = await runActiveSettleCase(true);
    expect(withStream.activeSettlePreencodes).toBe(0);
    expect(withStream.offers).toEqual(["active"]);

    const withoutStream = await runActiveSettleCase(false);
    expect(withoutStream.activeSettlePreencodes).toBeGreaterThanOrEqual(1);

    // 2. Pre-Slow observation_invalidated returns reportedSteps() (1) even when
    //    passive waits credited decision `step` back to 0 before Slow triggered.
    const clock = new FakeClock();
    const initial = makeSolidJpeg(1);
    const frames = new SimpleFrameSource(initial);
    const executor = new SimpleExecutor(clock);
    const observations = new ObservationStore(clock.fn);
    observations.record(initial, {
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: initial.width,
      height: initial.height,
      scale: 1,
      active_display_rect: [0, 0, initial.width, initial.height],
      displays: [],
      cursor: { x: 0, y: 0 },
      capture_pid: 21,
      capture_bundle_id: "app",
    });
    let joinCalls = 0;
    let fastCalls = 0;
    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          fastCalls += 1;
          yield "wait 100\n";
        },
        async joinVisionFrame() {
          joinCalls += 1;
          // 1st join is Turn 1 Fast observation; 2nd join is the pre-Slow
          // reflection observation recheck after 3 passive waits -> invalidate here!
          if (joinCalls === 2) {
            observations.clear();
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          throw new Error("Slow should not run after observation_invalidated");
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor,
      frames,
      observations,
      clock: clock.fn,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        maxPassiveWaitTurnsPerTask: 10,
        maxConsecutiveWaitSteps: 3,
      },
    });

    // Mark active live stream so passive wait turns credit `step` back to 0.
    loop.pushLive({ frame: initial, ratio: 0.02 });
    const res = await loop.submitTask("watch stream until motion stops");
    expect(fastCalls).toBe(3);
    expect(joinCalls).toBe(2);
    expect(res.status).toBe("paused");
    expect(res.reason).toBe("observation_invalidated");
    expect(res.steps).toBe(1);
    await loop.close();
  });
});
