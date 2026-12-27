import { describe, expect, it } from "vitest";
import {
  DEFAULT_LUMA_COLS,
  DEFAULT_LUMA_ROWS,
  LIVE_PARAMS,
  LiveFrameStore,
  LiveLoop,
  resolveLiveParams,
  type LiveActionResult,
  type LiveCommand,
  type LiveExecutor,
  type LiveFrame,
  type LiveFrameSource,
  type LiveModel,
  type LiveSlowCompletion,
} from "../packages/core/src/index.js";

function makeFrame(
  seq: number,
  ts: number,
  opts?: { readonly companionSeq?: number; readonly secureInput?: boolean },
): LiveFrame {
  return {
    seq,
    ts,
    jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seq & 0xff]),
    width: 1280,
    height: 800,
    companionSeq: opts?.companionSeq ?? seq,
    frameGen: 1,
    ...(opts?.secureInput ? { secureInput: true } : {}),
  };
}

function makeExecutor(): LiveExecutor & { executed: LiveCommand[] } {
  const executed: LiveCommand[] = [];
  return {
    executed,
    beginTask() {},
    async execute(cmd): Promise<LiveActionResult> {
      executed.push(cmd);
      return { command: cmd, ok: true, startedAt: 1000, finishedAt: 1010 };
    },
    async releaseAll() {},
    async endTask() {},
  };
}

function makeFrames(
  initial: LiveFrame,
): LiveFrameSource & { current: LiveFrame } {
  const store = {
    current: initial,
    latest() {
      return store.current;
    },
    async capture() {
      return store.current;
    },
    async waitFresh() {
      return { fresh: true, frame: store.current };
    },
  };
  return store;
}

describe("Round 6 Audio-Visual Sync & Speculative Beat Timing", () => {
  it("keeps motionSampleMaxFrames at 3 to bound high-motion vision token latency", () => {
    expect(LIVE_PARAMS.motionSampleMaxFrames).toBe(3);
  });

  it("wires OnsetFrameAnchorTracker into LiveLoop using exact companionSeq, persists across waits, and consumes on click", async () => {
    let nowMs = 1_000;
    const seenPrompts: string[] = [];
    const lockedAnchors: Array<{
      seq: number;
      companionSeq?: number;
      deltaMs: number;
    }> = [];
    let stepIdx = 0;
    const replies = [
      "wait 200",
      "wait 200",
      "click 500 400",
      'done "selected anchored frame"',
    ];
    const frames = makeFrames(makeFrame(10, 1_000, { companionSeq: 1 }));
    const executor = makeExecutor();

    const model: LiveModel = {
      async *streamFast(messages) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const text =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : (lastUser?.content ?? [])
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        seenPrompts.push(text);
        const reply = replies[stepIdx] ?? 'done "ok"';
        stepIdx += 1;
        if (stepIdx === 1) {
          // Simulate slideshow frame seq drift (LiveFrame.seq=12 vs companionSeq=3)
          const f3 = makeFrame(12, 1_200, { companionSeq: 3 });
          frames.current = f3;
          loop.pushLive({ frame: f3, ratio: 0.25 });
          nowMs = 1_450;
          loop.pushLive({
            speech:
              "[Arena spoken audio cue (voice_onset_frame=seq#3)]: 上一张，帮我留下来",
            onsetMs: 1_320,
            anchorCompanionSeq: 3,
          });
        } else if (stepIdx === 2) {
          const f4 = makeFrame(14, 1_600, { companionSeq: 4 });
          frames.current = f4;
          loop.pushLive({ frame: f4, ratio: 0.2 });
        } else if (stepIdx === 3) {
          const f5 = makeFrame(16, 1_900, { companionSeq: 5 });
          frames.current = f5;
        }
        yield reply;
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
      clock: () => nowMs,
      sleep: async (ms) => {
        nowMs += Math.min(ms, 20);
      },
      params: resolveLiveParams({
        reflectMode: "smart",
        postActionSettleMs: 1,
        postActionFreshTimeoutMs: 5,
        waitStreamingObserveMs: 100,
      }),
      onOnsetAnchorLocked: (anchor) => {
        lockedAnchors.push(anchor);
      },
    });

    const res = await loop.submitTask("Remember the photo when voice starts");
    expect(res.status).toBe("completed");
    expect(lockedAnchors).toEqual([{ seq: 12, companionSeq: 3, deltaMs: 120 }]);
    // Step 2 (turn index 1) drains Live notes with resolved live_frame tag.
    expect(seenPrompts[1]).toContain("[live_frame=seq#12]");
    expect(seenPrompts[1]).not.toContain("Speech-onset anchor (frame seq=12");
    // Step 3 (turn index 2) carries the persistent anchor note after Live notes drained.
    expect(seenPrompts[2]).toContain("Speech-onset anchor (frame seq=12");
    expect(seenPrompts[2]).toContain("上一张，帮我留下来");
    // Step 4 (turn index 3) after successful click has consumed the anchor.
    expect(seenPrompts[3] ?? "").not.toContain(
      "Speech-onset anchor (frame seq=12",
    );
  });

  it("never locks a speech-onset anchor onto a secureInput frame", async () => {
    const lockedAnchors: number[] = [];
    const frames = makeFrames(
      makeFrame(1, 1_000, { companionSeq: 1, secureInput: true }),
    );
    const model: LiveModel = {
      async *streamFast() {
        yield 'done "ok"';
      },
      async completeSlow() {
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
      executor: makeExecutor(),
      frames,
      clock: () => 1_200,
      onOnsetAnchorLocked: (a) => lockedAnchors.push(a.seq),
    });
    loop.pushLive({ frame: frames.current, ratio: 0.1 });
    loop.pushLive({
      speech: "[Arena spoken audio cue]: secret",
      onsetMs: 1_100,
      anchorCompanionSeq: 1,
    });
    expect(lockedAnchors).toEqual([]);
  });

  it("ignores pure fillers, accepts short CJK/EN cues, fences secureInput cross-boundary fallbacks, and suppresses anchor note while Track: motion is active", async () => {
    const lockedAnchors: number[] = [];
    let nowMs = 1_000;
    const store = new LiveFrameStore({ clock: () => nowMs });
    let seq = 0;
    const ingestMovingFrame = (
      ts: number,
      boxCol: number,
      secure = false,
    ): LiveFrame => {
      nowMs = ts;
      const u8 = new Uint8Array(DEFAULT_LUMA_COLS * DEFAULT_LUMA_ROWS).fill(20);
      for (let r = 10; r < 18; r += 1) {
        for (let c = boxCol; c < boxCol + 6; c += 1) {
          if (c >= 0 && c < DEFAULT_LUMA_COLS) {
            u8[r * DEFAULT_LUMA_COLS + c] = 220;
          }
        }
      }
      seq += 1;
      const jpeg = new Uint8Array([0xff, 0xd8, 0x01, seq & 0xff, 0xff, 0xd9]);
      return store.ingestCompanionFrame(
        {
          seq,
          frame_gen: 1,
          exclusion_epoch: 0,
          display_id: 1,
          width: 1280,
          height: 800,
          scale: 1,
          active_display_rect: [0, 0, 1280, 800],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 1280, 800],
              scale: 1,
              is_active: true,
            },
          ],
          cursor: { x: 0, y: 0 },
          capture_monotonic_ms: ts,
          luma_grid_64x36_b64: Buffer.from(u8).toString("base64"),
          ...(secure ? { secure_input: true } : {}),
        },
        jpeg,
      ).frame;
    };

    const frames = makeFrames(ingestMovingFrame(1_000, 10));
    const seenPrompts: string[] = [];
    let stepIdx = 0;
    const model: LiveModel = {
      async *streamFast(messages) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const text =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : (lastUser?.content ?? [])
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        seenPrompts.push(text);
        stepIdx += 1;
        if (stepIdx === 1) {
          // Push 3 moving frames (+2 grid cells / 150 ms => ~267 px/s < 0.35*1280 cap).
          const m1 = ingestMovingFrame(1_100, 12);
          const m2 = ingestMovingFrame(1_250, 14);
          const m3 = ingestMovingFrame(1_400, 16);
          loop.pushLive({ frame: m1, ratio: 0.2 });
          loop.pushLive({ frame: m2, ratio: 0.2 });
          loop.pushLive({ frame: m3, ratio: 0.2 });
          loop.pushLive({
            speech: "[Arena spoken audio cue]: 上一张！",
            onsetMs: 1_300,
            anchorCompanionSeq: m2.companionSeq,
          });
          yield "wait 200";
          return;
        }
        if (stepIdx === 2) {
          // Live notes drained on step 2; keep motion moving on step 3 to verify Track: suppresses anchor note.
          const m4 = ingestMovingFrame(1_550, 18);
          const m5 = ingestMovingFrame(1_700, 20);
          const m6 = ingestMovingFrame(1_850, 22);
          loop.pushLive({ frame: m4, ratio: 0.2 });
          loop.pushLive({ frame: m5, ratio: 0.2 });
          loop.pushLive({ frame: m6, ratio: 0.2 });
          yield "wait 200";
          return;
        }
        yield 'done "ok"';
      },
      async completeSlow() {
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
      executor: makeExecutor(),
      frames,
      clock: () => nowMs,
      sleep: async () => {},
      onOnsetAnchorLocked: (a) => lockedAnchors.push(a.seq),
      params: resolveLiveParams({
        reflectMode: "smart",
        postActionSettleMs: 1,
        postActionFreshTimeoutMs: 5,
      }),
    });

    // Pure multi-char filler must NOT lock an anchor.
    loop.pushLive({ frame: frames.current, ratio: 0.1 });
    loop.pushLive({
      speech: "[Arena spoken audio cue]: 嗯嗯啊啊。",
      onsetMs: 1_050,
      anchorCompanionSeq: 1,
    });
    expect(lockedAnchors).toEqual([]);

    // Non-secure -> secureInput transition must fence out the earlier frame.
    const secFrame = ingestMovingFrame(1_060, 11, true);
    frames.current = secFrame;
    loop.pushLive({ frame: secFrame, ratio: 0.1 });
    loop.pushLive({
      speech: "[Arena spoken audio cue]: secret password cue",
      onsetMs: 1_070,
      anchorCompanionSeq: secFrame.companionSeq,
    });
    expect(lockedAnchors).toEqual([]);

    // Back to normal frame: short CJK cue ("上一张！") locks, and active Track: suppresses anchor note on step 2.
    const normalFrame = ingestMovingFrame(1_080, 12, false);
    frames.current = normalFrame;
    loop.pushLive({ frame: normalFrame, ratio: 0.1 });
    await loop.submitTask("track target");
    expect(lockedAnchors.length).toBe(1);
    expect(seenPrompts[2]).toContain("Track:");
    expect(seenPrompts[2]).not.toContain("Speech-onset anchor (frame seq=");
  });

  it("does not abort in-flight Slow-gear reflection on passive preempt:false cues", async () => {
    let slowAborted = false;
    let slowCalls = 0;
    const frames = makeFrames(makeFrame(1, 1_000));
    const model: LiveModel = {
      async *streamFast() {
        yield "click 500 500";
      },
      async completeSlow(_msgs, signal) {
        slowCalls += 1;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 40);
          signal.addEventListener(
            "abort",
            () => {
              slowAborted = true;
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 40,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };
    const loop = new LiveLoop({
      model,
      executor: makeExecutor(),
      frames,
      clock: () => 1_000,
      sleep: async () => {},
      params: resolveLiveParams({
        reflectMode: "smart",
        postActionSettleMs: 1,
        postActionFreshTimeoutMs: 5,
      }),
    });
    const taskPromise = loop.submitTask("verify passive cue");
    await new Promise((r) => setTimeout(r, 15));
    loop.pushLive({
      speech: "[AUDIO PITCH] #1 (onset, len=5) rel=[0,+4,+7,+12,+7]",
      preempt: false,
    });
    const res = await taskPromise;
    expect(res.status).toBe("completed");
    expect(slowAborted).toBe(false);
    expect(slowCalls).toBe(1);
  });

  it("does not consume a newly locked onset anchor during an in-flight GUI action from the same step", async () => {
    let nowMs = 1_000;
    const seenPrompts: string[] = [];
    let stepIdx = 0;
    const frames = makeFrames(makeFrame(1, 1_000, { companionSeq: 1 }));
    const executor: LiveExecutor = {
      beginTask() {},
      async execute(cmd): Promise<LiveActionResult> {
        if (cmd.verb === "click" && stepIdx === 1) {
          // Speech cue arrives mid-click on Step 1 (after Step 1 prompt was built).
          nowMs = 1_150;
          loop.pushLive({
            speech: "[Arena spoken audio cue]: 就这张照片",
            onsetMs: 1_120,
            anchorCompanionSeq: 1,
          });
        }
        return { command: cmd, ok: true, startedAt: 1_000, finishedAt: 1_160 };
      },
      async releaseAll() {},
      async endTask() {},
    };
    const model: LiveModel = {
      async *streamFast(messages) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        seenPrompts.push(
          typeof lastUser?.content === "string"
            ? lastUser.content
            : (lastUser?.content ?? [])
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n"),
        );
        stepIdx += 1;
        if (stepIdx === 1) {
          yield "click 500 700";
          return;
        }
        if (stepIdx === 2) {
          yield "wait 200";
          return;
        }
        yield 'done "ok"';
      },
      async completeSlow() {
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
      clock: () => nowMs,
      sleep: async () => {},
      params: resolveLiveParams({
        reflectMode: "smart",
        postActionSettleMs: 1,
        postActionFreshTimeoutMs: 5,
        waitStreamingObserveMs: 50,
      }),
    });
    const res = await loop.submitTask("start and remember");
    expect(res.status).toBe("completed");
    expect(seenPrompts[1]).toContain("就这张照片");
    expect(seenPrompts[2]).toContain("Speech-onset anchor (frame seq=1");
  });

  it("uses a tighter streaming wait observe window (<=280ms) when >=2 live frames are queued", async () => {
    const sleepCalls: number[] = [];
    let turn = 0;
    const frames = makeFrames(makeFrame(1, 1_000));
    const model: LiveModel = {
      async *streamFast() {
        turn += 1;
        if (turn === 1) {
          loop.pushLive({ frame: makeFrame(2, 1_100), ratio: 0.1 });
          loop.pushLive({ frame: makeFrame(3, 1_200), ratio: 0.1 });
          yield "wait 2000";
          return;
        }
        yield 'done "done"';
      },
      async completeSlow() {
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
      executor: makeExecutor(),
      frames,
      clock: () => 1_250,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      params: resolveLiveParams({
        reflectMode: "smart",
        waitStreamingObserveMs: 550,
      }),
    });
    await loop.submitTask("wait for beat");
    expect(sleepCalls.some((ms) => ms === 280)).toBe(true);
    expect(sleepCalls.some((ms) => ms === 550)).toBe(false);
  });

  it("defers fastBurstMaxSteps cleanly during continuous error-free motion up to maxBurst extra steps", async () => {
    let slowCalls = 0;
    let fastCalls = 0;
    let seq = 1;
    let col = 10;
    let nowMs = 1_000;
    const store = new LiveFrameStore({ clock: () => nowMs });
    const ingestMovingFrame = (ts: number, boxCol: number): LiveFrame => {
      nowMs = ts;
      const u8 = new Uint8Array(DEFAULT_LUMA_COLS * DEFAULT_LUMA_ROWS).fill(20);
      for (let r = 10; r < 18; r += 1) {
        for (let c = boxCol; c < boxCol + 6; c += 1) {
          if (c >= 0 && c < DEFAULT_LUMA_COLS) {
            u8[r * DEFAULT_LUMA_COLS + c] = 220;
          }
        }
      }
      seq += 1;
      const jpeg = new Uint8Array([0xff, 0xd8, 0x01, seq & 0xff, 0xff, 0xd9]);
      return store.ingestCompanionFrame(
        {
          seq,
          frame_gen: 1,
          exclusion_epoch: 0,
          display_id: 1,
          width: 1280,
          height: 800,
          scale: 1,
          active_display_rect: [0, 0, 1280, 800],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 1280, 800],
              scale: 1,
              is_active: true,
            },
          ],
          cursor: { x: 0, y: 0 },
          capture_monotonic_ms: ts,
          luma_grid_64x36_b64: Buffer.from(u8).toString("base64"),
        },
        jpeg,
      ).frame;
    };
    const frames = makeFrames(ingestMovingFrame(nowMs, col));
    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls <= 3) {
          col += 3;
          const fPrev = ingestMovingFrame(nowMs + 100, col);
          col += 3;
          const fCurr = ingestMovingFrame(nowMs + 150, col);
          frames.current = fCurr;
          loop.pushLive({ frame: fPrev, ratio: 0.2 });
          loop.pushLive({ frame: fCurr, ratio: 0.2 });
          yield `press ${String((fastCalls % 3) + 1)}`;
          return;
        }
        yield 'done "finished"';
      },
      async completeSlow() {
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
      executor: makeExecutor(),
      frames,
      clock: () => nowMs,
      sleep: async () => {},
      params: resolveLiveParams({
        fastBurstMaxSteps: 2,
        maxStepsPerTask: 10,
        reflectMode: "smart",
        postActionSettleMs: 1,
        postActionFreshTimeoutMs: 5,
      }),
    });
    const res = await loop.submitTask("dub live motion");
    expect(res.status).toBe("completed");
    // Only 1 slow audit at the very end (done), NOT a mid-stream stall at burst=2.
    expect(slowCalls).toBe(1);
    expect(fastCalls).toBe(4);
  });

  it("enforces bounded ceiling (2 * fastBurstMaxSteps) even during continuous motion", async () => {
    let slowCalls = 0;
    let fastCalls = 0;
    let seq = 1;
    let col = 10;
    let nowMs = 1_000;
    const store = new LiveFrameStore({ clock: () => nowMs });
    const ingestMovingFrame = (ts: number, boxCol: number): LiveFrame => {
      nowMs = ts;
      const u8 = new Uint8Array(DEFAULT_LUMA_COLS * DEFAULT_LUMA_ROWS).fill(20);
      for (let r = 10; r < 18; r += 1) {
        for (let c = boxCol; c < boxCol + 6; c += 1) {
          if (c >= 0 && c < DEFAULT_LUMA_COLS) {
            u8[r * DEFAULT_LUMA_COLS + c] = 220;
          }
        }
      }
      seq += 1;
      const jpeg = new Uint8Array([0xff, 0xd8, 0x01, seq & 0xff, 0xff, 0xd9]);
      return store.ingestCompanionFrame(
        {
          seq,
          frame_gen: 1,
          exclusion_epoch: 0,
          display_id: 1,
          width: 1280,
          height: 800,
          scale: 1,
          active_display_rect: [0, 0, 1280, 800],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 1280, 800],
              scale: 1,
              is_active: true,
            },
          ],
          cursor: { x: 0, y: 0 },
          capture_monotonic_ms: ts,
          luma_grid_64x36_b64: Buffer.from(u8).toString("base64"),
        },
        jpeg,
      ).frame;
    };
    const frames = makeFrames(ingestMovingFrame(nowMs, col));
    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        col += 3;
        const fPrev = ingestMovingFrame(nowMs + 100, col);
        col += 3;
        const fCurr = ingestMovingFrame(nowMs + 150, col);
        frames.current = fCurr;
        loop.pushLive({ frame: fPrev, ratio: 0.2 });
        loop.pushLive({ frame: fCurr, ratio: 0.2 });
        yield `press ${String((fastCalls % 3) + 1)}`;
      },
      async completeSlow() {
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
      executor: makeExecutor(),
      frames,
      clock: () => nowMs,
      sleep: async () => {},
      params: resolveLiveParams({
        fastBurstMaxSteps: 2,
        maxStepsPerTask: 10,
        reflectMode: "smart",
        postActionSettleMs: 1,
        postActionFreshTimeoutMs: 5,
      }),
    });
    const res = await loop.submitTask("continuous motion cap check");
    expect(res.status).toBe("completed");
    expect(slowCalls).toBe(1);
    expect(fastCalls).toBe(4);
  });
});
