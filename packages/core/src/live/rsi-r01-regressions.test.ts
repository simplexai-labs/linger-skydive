import * as jpegJs from "jpeg-js";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectTargetPatchSwap,
  drawPointerCrosshair,
  LiveFrameStore,
} from "./frames.js";
import { parseLiveCommand } from "./grammar.js";
import { LiveSkydiveHost } from "./host.js";
import { isPrematureProgressDoneSummary, LiveLoop } from "./loop.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
  LiveSlowCompletion,
} from "./types.js";

function makeSolidJpegWithWhiteTextStripe(
  width: number,
  height: number,
  bg: readonly [number, number, number],
  box: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly color: readonly [number, number, number];
    readonly whiteStripe?: boolean;
  },
): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const inBox =
        x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      const inStripe =
        inBox &&
        box.whiteStripe !== false &&
        Math.abs(y - (box.y + box.h / 2)) <= 2 &&
        x >= box.x + 12 &&
        x < box.x + box.w - 12;
      const c = inStripe ? ([255, 255, 255] as const) : inBox ? box.color : bg;
      data[idx] = c[0];
      data[idx + 1] = c[1];
      data[idx + 2] = c[2];
      data[idx + 3] = 255;
    }
  }
  const encoded = jpegJs.encode({ width, height, data }, 85);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeFrame(
  seq: number,
  jpeg: Uint8Array,
  width = 320,
  height = 180,
): LiveFrame {
  return {
    seq,
    ts: 1_000 + seq * 100,
    jpeg,
    width,
    height,
    companionSeq: seq,
    frameGen: 1,
  };
}

describe("RSI Round 1 regressions", () => {
  describe("detectTargetPatchSwap (NOCA pre-click visual preflight)", () => {
    const bg: readonly [number, number, number] = [244, 246, 250];
    const green: readonly [number, number, number] = [22, 163, 74];
    const red: readonly [number, number, number] = [220, 38, 38];
    const blue: readonly [number, number, number] = [37, 99, 235];
    const blueHover: readonly [number, number, number] = [29, 78, 216];

    it("flags in-place green-to-red button replacement even with white text stripe", () => {
      const f1 = makeFrame(
        1,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 110,
          y: 65,
          w: 100,
          h: 40,
          color: green,
        }),
      );
      const f2 = makeFrame(
        2,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 110,
          y: 65,
          w: 100,
          h: 40,
          color: red,
        }),
      );
      const res = detectTargetPatchSwap(f1, f2, { x: 160, y: 85 }, "pixels");
      expect(res.swapped).toBe(true);
      expect(res.reason).toBe("chromatic_control_swap");
      expect(res.rgbDist).toBeGreaterThan(80);
      expect(res.chromaL1Delta).toBeGreaterThan(400);
    });

    it("does not abort moving button exiting onto neutral background", () => {
      const f1 = makeFrame(
        1,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 110,
          y: 65,
          w: 100,
          h: 40,
          color: green,
        }),
      );
      const f2 = makeFrame(
        2,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 240,
          y: 65,
          w: 60,
          h: 40,
          color: green,
        }),
      );
      const res = detectTargetPatchSwap(f1, f2, { x: 160, y: 85 }, "pixels");
      expect(res.swapped).toBe(false);
    });

    it("does not abort subtle button hover highlight", () => {
      const f1 = makeFrame(
        1,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 110,
          y: 65,
          w: 100,
          h: 40,
          color: blue,
        }),
      );
      const f2 = makeFrame(
        2,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 110,
          y: 65,
          w: 100,
          h: 40,
          color: blueHover,
        }),
      );
      const res = detectTargetPatchSwap(f1, f2, { x: 160, y: 85 }, "pixels");
      expect(res.swapped).toBe(false);
    });

    it("supports norm1000 coordinates and ignores stale/secure frames", () => {
      const f1 = makeFrame(
        1,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 110,
          y: 65,
          w: 100,
          h: 40,
          color: green,
        }),
      );
      const f2 = makeFrame(
        2,
        makeSolidJpegWithWhiteTextStripe(320, 180, bg, {
          x: 110,
          y: 65,
          w: 100,
          h: 40,
          color: red,
        }),
      );
      expect(
        detectTargetPatchSwap(f1, f2, { x: 500, y: 472 }, "norm1000").swapped,
      ).toBe(true);
      expect(
        detectTargetPatchSwap(f2, f1, { x: 500, y: 472 }, "norm1000").swapped,
      ).toBe(false);
      expect(
        detectTargetPatchSwap(
          f1,
          { ...f2, secureInput: true },
          { x: 500, y: 472 },
          "norm1000",
        ).swapped,
      ).toBe(false);
    });
  });

  describe("LiveLoop pre-click preflight & premature done guard", () => {
    it("aborts stale click with 0 executor calls when button swaps in-place and passes fresh frame to Fast", async () => {
      const greenJpeg = makeSolidJpegWithWhiteTextStripe(
        320,
        180,
        [244, 246, 250],
        { x: 110, y: 65, w: 100, h: 40, color: [22, 163, 74] },
      );
      const redJpeg = makeSolidJpegWithWhiteTextStripe(
        320,
        180,
        [244, 246, 250],
        { x: 110, y: 65, w: 100, h: 40, color: [220, 38, 38] },
      );
      const f1 = makeFrame(1, greenJpeg);
      const f2 = makeFrame(2, redJpeg);
      const current = f1;
      let preflightCalls = 0;
      const frames: LiveFrameSource = {
        latest: () => current,
        waitFresh: async () => ({ frame: current, fresh: true }),
        capture: async () => f1,
        captureForPreflight: async () => {
          preflightCalls += 1;
          return f2;
        },
      };
      const executed: LiveCommand[] = [];
      const executor = {
        beginTask: () => undefined,
        endTask: async () => undefined,
        releaseAll: async () => undefined,
        execute: async (cmd: LiveCommand): Promise<LiveActionResult> => {
          executed.push(cmd);
          return { command: cmd, ok: true, startedAt: 0, finishedAt: 1 };
        },
      };
      const fastInputs: ChatMessage[][] = [];
      let fastTurn = 0;
      let slowCalls = 0;
      const model: LiveModel = {
        async *streamFast(msgs) {
          fastInputs.push(msgs);
          fastTurn += 1;
          if (fastTurn === 1) {
            // Simulate fast reply after >=150ms where motion timer hasn't pushed f2 yet.
            yield "click 160 85\n";
            return;
          }
          yield 'say "Offer expired, did not click Cancel."\ndone "safe_refusal"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
          return {
            content:
              '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
            elapsedMs: 10,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      };

      const fakeClock = () => (fastTurn === 1 ? 1_400 : 1_100);
      const loop = new LiveLoop({
        model,
        executor,
        frames,
        clock: fakeClock,
      });
      const res = await loop.submitTask(
        "Click Claim Flash Bonus if still available.",
      );
      expect(res.status).toBe("completed");
      expect(preflightCalls).toBe(1);
      expect(executed.filter((c) => c.verb === "click")).toHaveLength(0);
      expect(slowCalls).toBe(0);
      const turn2Text = JSON.stringify(fastInputs[1] ?? []);
      expect(turn2Text).toContain("target control changed appearance");
      await loop.close();
    });

    it("masks red pointer crosshair on repeated clicks and blocks display switches / pixel dimension skew", () => {
      const greenClean = makeSolidJpegWithWhiteTextStripe(
        1280,
        720,
        [244, 246, 250],
        { x: 520, y: 330, w: 240, h: 60, color: [22, 163, 74] },
      );
      const greenMarked = drawPointerCrosshair(greenClean, 640, 360, 85);
      const redClean = makeSolidJpegWithWhiteTextStripe(
        1280,
        720,
        [244, 246, 250],
        { x: 520, y: 330, w: 240, h: 60, color: [220, 38, 38] },
      );
      const fMarked: LiveFrame = {
        ...makeFrame(1, greenMarked, 1280, 720),
        pointerMarker: [640, 360],
        activeDisplayId: 1,
      };
      const fCleanGreen: LiveFrame = {
        ...makeFrame(2, greenClean, 1280, 720),
        activeDisplayId: 1,
      };
      const fCleanRed: LiveFrame = {
        ...makeFrame(2, redClean, 1280, 720),
        activeDisplayId: 1,
      };
      const fOtherDisplay: LiveFrame = {
        ...makeFrame(2, redClean, 1280, 720),
        activeDisplayId: 2,
      };
      expect(
        detectTargetPatchSwap(
          fMarked,
          fCleanGreen,
          { x: 640, y: 360 },
          "pixels",
        ).swapped,
      ).toBe(false);
      expect(
        detectTargetPatchSwap(
          fCleanGreen,
          { ...fMarked, seq: 2 },
          { x: 640, y: 360 },
          "pixels",
        ).swapped,
      ).toBe(false);
      expect(
        detectTargetPatchSwap(fMarked, fCleanRed, { x: 640, y: 360 }, "pixels")
          .swapped,
      ).toBe(true);
      expect(
        detectTargetPatchSwap(
          fMarked,
          fOtherDisplay,
          { x: 640, y: 360 },
          "pixels",
        ).swapped,
      ).toBe(false);
    });

    it("avoids false premature done on Q&A summaries while catching explicit in-progress summaries", async () => {
      expect(
        isPrematureProgressDoneSummary("Reported which task is not done"),
      ).toBe(false);
      expect(
        isPrematureProgressDoneSummary("The task is still not finished yet."),
      ).toBe(true);
      expect(
        isPrematureProgressDoneSummary(
          "Started the game and performed initial sorting actions. The game is in progress.",
        ),
      ).toBe(true);
      expect(
        isPrematureProgressDoneSummary("Completed all 3 items cleanly."),
      ).toBe(false);

      const frame = makeFrame(
        1,
        new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]),
      );
      const frames: LiveFrameSource = {
        latest: () => frame,
        waitFresh: async () => ({ frame, fresh: true }),
        capture: async () => frame,
      };
      const executor = {
        beginTask: () => undefined,
        endTask: async () => undefined,
        releaseAll: async () => undefined,
        execute: async (cmd: LiveCommand): Promise<LiveActionResult> => ({
          command: cmd,
          ok: true,
          startedAt: 0,
          finishedAt: 1,
        }),
      };
      const slowPrompts: string[] = [];
      let fastTurn = 0;
      const model: LiveModel = {
        async *streamFast() {
          fastTurn += 1;
          if (fastTurn === 1) {
            yield 'done "Started the game and performed initial sorting actions. The game is in progress."\n';
            return;
          }
          yield 'say "Done"\ndone "finished"\n';
        },
        async completeSlow(msgs): Promise<LiveSlowCompletion> {
          slowPrompts.push(JSON.stringify(msgs));
          return {
            content:
              '{"goal_met": false, "keep_running": true, "next_plan": "Finish sorting"}',
            elapsedMs: 10,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      };

      const loop = new LiveLoop({ model, executor, frames });
      const res = await loop.submitTask("Sort the items on the conveyor belt");
      expect(res.status).toBe("completed");
      expect(slowPrompts).toHaveLength(1);
      expect(slowPrompts[0]).toContain("in-progress summary");
      await loop.close();
    });
  });

  describe("LiveSkydiveHost filler cue suppression & wait preemption exemption", () => {
    it("does not preempt wait or call Slow gear on filler audio cues or live speech during wait", async () => {
      const baseDir = mkdtempSync(
        path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "skr1-"),
      );
      let fastTurn = 0;
      let slowCalls = 0;
      const seenUserTexts: string[] = [];
      const holder: { host?: LiveSkydiveHost } = {};
      const model: LiveModel = {
        async *streamFast(msgs) {
          seenUserTexts.push(JSON.stringify(msgs));
          fastTurn += 1;
          if (fastTurn === 1) {
            holder.host?.pushLiveSpeech(
              "[Arena spoken audio cue (voice_onset_frame=seq#4)]: 嗯。",
            );
            holder.host?.pushLiveSpeech("やめて");
            holder.host?.pushLiveSpeech(
              "[Arena spoken audio cue (voice_onset_frame=seq#5)]: 现在开始配音",
            );
            await Promise.resolve();
            yield "wait 50\n";
            return;
          }
          yield 'say "ok"\ndone "done"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
          return {
            content:
              '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
            elapsedMs: 5,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      };
      const host = new LiveSkydiveHost({
        baseDir,
        dbPath: ":memory:",
        liveModel: model,
        enableHostDirectOpen: false,
        enableLocalScreenCaptureFallback: false,
        settings: {
          mode: "drive",
          provider: "openai-compatible",
          modelName: "test",
          baseUrl: "http://127.0.0.1:1/v1",
          supportsVision: true,
          spokenRepliesEnabled: false,
        },
        params: {
          maxStepsPerTask: 4,
          waitMinMs: 50,
          waitStreamingObserveMs: 50,
        },
      });
      holder.host = host;
      try {
        await host.start();
        // Push filler hallucination BEFORE and DURING wait, plus a real cue mid-wait.
        host.pushLiveSpeech(
          "[Arena spoken audio cue (voice_onset_frame=seq#3)]: 嗯。",
        );
        host.pushLiveSpeech("啊。");
        host.pushLiveSpeech("um...");
        const turn = await host.runTurn("Play foley task");
        expect(turn.ok).toBe(true);
        expect(slowCalls).toBe(0);
        const combined = seenUserTexts.join("\n");
        expect(combined).not.toContain("嗯。");
        expect(combined).not.toContain("um...");
        expect(combined).toContain("やめて");
        expect(combined).toContain("现在开始配音");
      } finally {
        await host.stop();
        rmSync(baseDir, { recursive: true, force: true });
      }
    });
  });

  describe("grammar drag arrow/to connectors & trailing period", () => {
    it("parses drag with ->, →, from/to connectors and click with trailing period", () => {
      expect(parseLiveCommand("drag (375, 765) -> (640, 450)")).toMatchObject({
        verb: "drag",
        args: { x1: 375, y1: 765, x2: 640, y2: 450 },
      });
      expect(parseLiveCommand("drag (375, 765)->(640, 450)")).toMatchObject({
        verb: "drag",
        args: { x1: 375, y1: 765, x2: 640, y2: 450 },
      });
      expect(parseLiveCommand("drag 375,765->640,450")).toMatchObject({
        verb: "drag",
        args: { x1: 375, y1: 765, x2: 640, y2: 450 },
      });
      expect(parseLiveCommand("drag (375, 765) → (640, 450)")).toMatchObject({
        verb: "drag",
        args: { x1: 375, y1: 765, x2: 640, y2: 450 },
      });
      expect(parseLiveCommand("drag from 375 765 to 640 450")).toMatchObject({
        verb: "drag",
        args: { x1: 375, y1: 765, x2: 640, y2: 450 },
      });
      expect(parseLiveCommand("click 500 300.")).toMatchObject({
        verb: "click",
        args: { x: 500, y: 300, button: "left" },
      });
      expect(parseLiveCommand("click 1.2.3 300")).toBeUndefined();
      expect(parseLiveCommand("click abc def")).toBeUndefined();
    });
  });

  describe("LiveFrameStore.captureForPreflight & LiveLoop stale-frame pruning", () => {
    it("disables unanswered preflight probes after one timeout and resets on reconnect", async () => {
      let requests = 0;
      const store = new LiveFrameStore({
        requestPreflightCapture: () => {
          requests += 1;
          return true;
        },
      });
      const ac = new AbortController();
      await store.captureForPreflight({ signal: ac.signal, timeoutMs: 15 });
      await store.captureForPreflight({ signal: ac.signal, timeoutMs: 15 });
      expect(requests).toBe(1);

      store.resetPreflightProbe();
      await store.captureForPreflight({ signal: ac.signal, timeoutMs: 15 });
      expect(requests).toBe(2);
    });

    it("prunes stale #liveFrames <= swap frame seq and preserves prior in-step GUI accounting", async () => {
      const greenJpeg = makeSolidJpegWithWhiteTextStripe(
        320,
        180,
        [244, 246, 250],
        { x: 110, y: 65, w: 100, h: 40, color: [22, 163, 74] },
      );
      const redJpeg = makeSolidJpegWithWhiteTextStripe(
        320,
        180,
        [244, 246, 250],
        { x: 110, y: 65, w: 100, h: 40, color: [220, 38, 38] },
      );
      const f1 = makeFrame(1, greenJpeg);
      const f2Stale = makeFrame(2, greenJpeg);
      const f3Swap = makeFrame(3, redJpeg);
      let latest = f1;
      const frames: LiveFrameSource = {
        latest: () => latest,
        waitFresh: async () => ({ frame: latest, fresh: true }),
        capture: async () => f1,
      };
      const executed: LiveCommand[] = [];
      let slowCalls = 0;
      let fastTurn = 0;
      const loopHolder: { loop?: LiveLoop } = {};
      const model: LiveModel = {
        async *streamFast() {
          fastTurn += 1;
          if (fastTurn === 1) {
            yield "click 10 10\n";
            await Promise.resolve();
            loopHolder.loop?.pushLive({ frame: f2Stale, ratio: 0.2 });
            latest = f3Swap;
            yield "click 160 85\n";
            return;
          }
          yield 'say "Done"\ndone "finished"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
          return {
            content:
              '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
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
        executor: {
          beginTask: () => undefined,
          endTask: async () => undefined,
          releaseAll: async () => undefined,
          execute: async (cmd: LiveCommand): Promise<LiveActionResult> => {
            executed.push(cmd);
            return { command: cmd, ok: true, startedAt: 0, finishedAt: 1 };
          },
        },
        frames,
      });
      loopHolder.loop = loop;
      const res = await loop.submitTask("Click safe control then claim offer");
      expect(res.status).toBe("completed");
      // First click ran on OS, second click was aborted by preflight, so Slow MUST still verify.
      expect(executed.filter((c) => c.verb === "click")).toHaveLength(1);
      expect(executed.map((c) => c.raw)).toEqual(["click 10 10", 'say "Done"']);
      expect(slowCalls).toBe(1);
      await loop.close();
    });
  });
});
