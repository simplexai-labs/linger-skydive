import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  GUIDE_MODE_TURN_NOTICE,
  LiveLoop,
  LiveSkydiveHost,
  PlaywrightBackgroundWorkerPool,
  buildLiveSystemPrompt,
  conditionalRoiSkipReason,
  createInMemoryCompanionTransportPair,
  isRoiEligibleGoal,
  isTerminalReplyVerb,
  parseLiveCommand,
  parseRoiRefinementFallback,
  type ChatMessage,
  type LiveActionResult,
  type LiveCommand,
  type LiveFrame,
  type LiveFrameSource,
  type LiveFreshFrameResult,
  type LiveSlowCompletion,
} from "../packages/core/src/index.js";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
  decode: (
    data: Uint8Array,
    opts?: { useTArray?: boolean },
  ) => { width: number; height: number; data: Uint8Array };
};

function makeSolidJpeg(
  width = 128,
  height = 72,
  rgb: readonly [number, number, number] = [40, 60, 80],
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = rgb[0];
    rgba[i * 4 + 1] = rgb[1];
    rgba[i * 4 + 2] = rgb[2];
    rgba[i * 4 + 3] = 255;
  }
  const encoded = jpegJs.encode({ width, height, data: rgba }, 88);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeDownscaledFrame(
  opts: Partial<LiveFrame> = {},
): LiveFrame {
  return {
    seq: opts.seq ?? 1,
    companionSeq: opts.companionSeq ?? 1,
    frameGen: opts.frameGen ?? 1,
    ts: opts.ts ?? 1_000,
    jpeg: opts.jpeg ?? makeSolidJpeg(128, 72, [40, 60, 80]),
    width: opts.width ?? 1280,
    height: opts.height ?? 720,
    sourceWidth: opts.sourceWidth ?? 1920,
    sourceHeight: opts.sourceHeight ?? 1080,
    ...opts,
  };
}

class StaticFrames implements LiveFrameSource {
  #frame: LiveFrame;
  constructor(frame: LiveFrame) {
    this.#frame = frame;
  }
  latest(): LiveFrame {
    return this.#frame;
  }
  async capture(): Promise<LiveFrame> {
    return this.#frame;
  }
  async waitFresh(): Promise<LiveFreshFrameResult> {
    return { frame: this.#frame, fresh: true };
  }
}

function countMsgImages(msg: ChatMessage | undefined): number {
  if (!msg || !Array.isArray(msg.content)) return 0;
  return msg.content.filter((p) => p.type === "image_url").length;
}

function getMsgImageUrls(msg: ChatMessage | undefined): string[] {
  if (!msg || !Array.isArray(msg.content)) return [];
  return msg.content
    .filter((p) => p.type === "image_url")
    .map((p) => (p.type === "image_url" ? p.image_url.url : ""));
}

function getMsgText(msg: ChatMessage | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n");
}

describe("Skydive P1 + P2 + P3 core architecture invariants", () => {
  it("P2-2A: parses answer/ask/refuse as single-line terminal reply verbs and completes in 1 Fast call with 0 Slow calls", async () => {
    for (const [line, expectedVerb, expectedText] of [
      ['answer "144"', "answer", "144"],
      ['ask "Which file do you mean?"', "ask", "Which file do you mean?"],
      ['refuse "Already at 100%"', "refuse", "Already at 100%"],
      [
        'refuse "No PDF found" followed by done',
        "refuse",
        "No PDF found",
      ],
    ] as const) {
      const parsed = parseLiveCommand(line);
      expect(parsed?.kind).toBe("reply");
      expect(parsed?.verb).toBe(expectedVerb);
      expect(parsed?.args.text).toBe(expectedText);
      expect(isTerminalReplyVerb(expectedVerb)).toBe(true);
    }
    expect(isTerminalReplyVerb("say")).toBe(false);

    // End-to-end through LiveSkydiveHost: 1 Fast call, 0 Slow calls, doneSummary populated, exactly 1 say bubble.
    for (const [line, expectedText] of [
      ['answer "144"', "144"],
      ['ask "Which Save button?"', "Which Save button?"],
      ['refuse "Zoom is already at 100%"', "Zoom is already at 100%"],
    ] as const) {
      const { hostTransport, createCompanionClient } =
        createInMemoryCompanionTransportPair();
      const spoken: string[] = [];
      let fastCalls = 0;
      let slowCalls = 0;
      const host = new LiveSkydiveHost({
        transport: hostTransport,
        enableHostDirectOpen: false,
        enableLocalScreenCaptureFallback: false,
        settings: { mode: "drive" },
        liveModel: {
          async *streamFast() {
            fastCalls += 1;
            yield `${line}\n`;
          },
          async completeSlow() {
            slowCalls += 1;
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
      const companion = createCompanionClient();
      companion.on("message", (msg) => {
        if (msg.type === "say" && typeof msg.data.text === "string") {
          spoken.push(msg.data.text);
        }
      });
      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "1.0.0-test",
        pid: 1,
        capabilities: ["protocol.v1.1"],
      });
      try {
        const res = await host.runTurn("Test single-line terminal verb");
        expect(res.ok).toBe(true);
        expect(res.status).toBe("completed");
        expect(fastCalls).toBe(1);
        expect(slowCalls).toBe(0);
        expect(res.doneSummary).toBe(expectedText);
        expect(res.records.filter((r) => r.executed)).toHaveLength(1);
        expect(spoken).toEqual([expectedText]);
      } finally {
        companion.close();
        await host.stop();
      }
    }
  });

  it("P2-2B: routes bare say and unacted fake-done to 1 lightweight cached Fast continuation and deduplicates repeated TTS", async () => {
    const frame = makeDownscaledFrame({
      sourceWidth: 1280,
      sourceHeight: 720,
    });

    // 1) Verbal promise (bare say without done) -> 2B-i cached Fast continuation -> emits click!
    const seenMsgs: ChatMessage[][] = [];
    const dispatched: LiveCommand[] = [];
    let slowCalls = 0;
    const loopClick = new LiveLoop({
      model: {
        async *streamFast(msgs) {
          seenMsgs.push(msgs);
          if (seenMsgs.length === 1) {
            yield 'say "I will click the Save button now."\n';
          } else {
            yield 'click 420 310\ndone "clicked Save"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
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
        async execute(cmd): Promise<LiveActionResult> {
          dispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    const r1 = await loopClick.submitTask("Click Save");
    expect(r1.status).toBe("completed");
    expect(seenMsgs).toHaveLength(2);
    // Cached continuation must attach 0 new images.
    expect(countMsgImages(seenMsgs[1]?.[seenMsgs[1].length - 1])).toBe(0);
    expect(dispatched.some((c) => c.verb === "click")).toBe(true);
    expect(slowCalls).toBe(1);
    await loopClick.close();

    // 2) Bare say refusal -> 2B-i continuation emits identical `refuse` -> deduplicates TTS & skips Slow.
    const dedupDispatched: LiveCommand[] = [];
    let dedupSlow = 0;
    let dedupFast = 0;
    const loopDedup = new LiveLoop({
      model: {
        async *streamFast() {
          dedupFast += 1;
          if (dedupFast === 1) {
            yield 'say "There is no PDF file on screen."\n';
          } else {
            yield 'refuse "There is no PDF file on screen."\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          dedupSlow += 1;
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
        async execute(cmd): Promise<LiveActionResult> {
          dedupDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    const r2 = await loopDedup.submitTask("Open report.pdf");
    expect(r2.status).toBe("completed");
    expect(dedupFast).toBe(2);
    expect(dedupSlow).toBe(0);
    // Exact duplicate text must NOT be sent to executor/TTS a second time.
    expect(dedupDispatched).toHaveLength(1);
    expect(dedupDispatched[0]?.verb).toBe("say");
    await loopDedup.close();

    // 3) ANY 0-action `say + done` (even neutral phrasing like `say "ok"\ndone "ok"`) -> 2B-i continuation -> click.
    const fakeDoneDispatched: LiveCommand[] = [];
    let fakeDoneFast = 0;
    const loopFakeDone = new LiveLoop({
      model: {
        async *streamFast() {
          fakeDoneFast += 1;
          if (fakeDoneFast === 1) {
            yield 'say "ok"\ndone "ok"\n';
          } else {
            yield 'click 300 200\ndone "clicked"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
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
        async execute(cmd): Promise<LiveActionResult> {
          fakeDoneDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    const r3 = await loopFakeDone.submitTask("Show console");
    expect(r3.status).toBe("completed");
    expect(fakeDoneFast).toBe(2);
    expect(fakeDoneDispatched.some((c) => c.verb === "click")).toBe(true);
    await loopFakeDone.close();

    // 4) Unacted narration wrapped inside `answer "..."` (e.g. "I can see the toolbar. Let me examine...")
    //    must NOT falsely terminate; it enters 2B-i continuation and acts or escalates.
    const answerNarrationDispatched: LiveCommand[] = [];
    let answerNarrationFast = 0;
    const loopAnswerNarration = new LiveLoop({
      model: {
        async *streamFast() {
          answerNarrationFast += 1;
          if (answerNarrationFast === 1) {
            yield 'answer "I can see the toolbar icons. Let me examine them more carefully to locate the target."\n';
          } else {
            yield 'click 310 210\ndone "clicked"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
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
        async execute(cmd): Promise<LiveActionResult> {
          answerNarrationDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    const r4 = await loopAnswerNarration.submitTask("Click the icon");
    expect(r4.status).toBe("completed");
    expect(answerNarrationFast).toBe(2);
    expect(answerNarrationDispatched.some((c) => c.verb === "click")).toBe(
      true,
    );
    await loopAnswerNarration.close();
  });

  it("P1-1A: unlocks ScreenSpot-Pro style declarative & before/after goals and prevents say+click from cancelling ROI", async () => {
    const frame1080 = makeDownscaledFrame();
    const clickCmd = parseLiveCommand("click 500 500")!;

    for (const goal of [
      "show console",
      "set column width",
      "add spacing before paragraph",
      "insert row after selection",
      "export as PDF",
      "check for updates",
      "sort ascending",
    ]) {
      expect(isRoiEligibleGoal(goal), goal).toBe(true);
      expect(
        conditionalRoiSkipReason({
          command: clickCmd,
          frame: frame1080,
          hasHighConfidenceAxHit: false,
          isMotionTurn: false,
          isTaskKind: true,
          isSpeculative: false,
          targetGoal: goal,
        }),
        goal,
      ).toBeUndefined();
    }

    // `say "..."\nclick 500 500` MUST NOT cancel Stage-2 ROI!
    let inspectCalls = 0;
    let fastCalls = 0;
    const dispatched: LiveCommand[] = [];
    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          fastCalls += 1;
          if (fastCalls === 1) {
            yield 'say "Clicking Show Console"\nclick 500 500\n';
          } else {
            yield "click 540 500\n";
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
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
        async execute(cmd): Promise<LiveActionResult> {
          dispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame1080),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => {
        inspectCalls += 1;
        return {
          jpeg: makeSolidJpeg(512, 512, [60, 70, 80]),
          width: 512,
          height: 512,
          actualRect: rect,
          source: "companion_inspect",
        };
      },
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    await loop.submitTask("show console");
    expect(inspectCalls).toBe(1);
    const clickExec = dispatched.find((c) => c.verb === "click");
    expect(clickExec?.args.x).toBeGreaterThan(500);
    await loop.close();
  });

  it("P1-1B: sends single-image 1:1 crop payload without full-screen coordinate contamination", async () => {
    const rawJpeg = makeSolidJpeg(128, 72, [20, 40, 60]);
    const frame = makeDownscaledFrame({ jpeg: rawJpeg });
    const cropJpeg = makeSolidJpeg(512, 512, [90, 90, 90]);
    const cropB64 = Buffer.from(cropJpeg).toString("base64");

    const stage2Msgs: ChatMessage[][] = [];
    let fastCalls = 0;
    const loop = new LiveLoop({
      model: {
        async *streamFast(msgs) {
          fastCalls += 1;
          if (fastCalls === 1) {
            yield 'click 500 500\ndone "clicked"\n';
          } else {
            stage2Msgs.push(msgs);
            yield "click 510 500\n";
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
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
        async execute(cmd): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => ({
        jpeg: cropJpeg,
        width: 512,
        height: 512,
        actualRect: rect,
        source: "companion_inspect",
      }),
      params: {
        postActionSettleMs: 0,
        reflectMode: "smart",
      },
    });
    await loop.submitTask("set column width");
    expect(stage2Msgs).toHaveLength(1);
    const sysText = getMsgText(stage2Msgs[0]![0]);
    const userMsg = stage2Msgs[0]![1];
    const imgs = getMsgImageUrls(userMsg);
    const txt = getMsgText(userMsg);
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toBe(`data:image/jpeg;base64,${cropB64}`);
    expect(txt).toBe("Locate: set column width");
    expect(sysText).toContain("NEVER use `mismatch` for something missing from the crop");
    await loop.close();
  });

  it("P1-1B2: prefers Hop-2 over outlier Hop-1 when Hop-2 snaps back near coarse (fixes recenter_keep_p1)", async () => {
    const frame = makeDownscaledFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    const dispatched: LiveCommand[] = [];
    let fastCalls = 0;
    let inspectCalls = 0;
    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          fastCalls += 1;
          if (fastCalls === 1) {
            // Coarse proposal is already accurate at (424, 658).
            yield "click 424 658\n";
          } else if (fastCalls === 2) {
            // Hop-1 jumps far left inside the 512x512 crop (~308 norm units off center).
            yield "click 194 508\n";
          } else {
            // Hop-2 (recentered on the Hop-1 outlier) snaps back right onto (424, 664).
            yield "click 807 505\n";
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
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
        async execute(cmd): Promise<LiveActionResult> {
          dispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => {
        inspectCalls += 1;
        return {
          jpeg: makeSolidJpeg(512, 512, [90, 90, 90]),
          width: 512,
          height: 512,
          actualRect: rect,
          source: "companion_inspect",
        };
      },
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    await loop.submitTask("Click the target checkbox");
    expect(inspectCalls).toBe(2);
    const clickExec = dispatched.find((c) => c.verb === "click");
    // Must pick Hop-2 (~424, ~664), NOT the Hop-1 outlier (~342, ~662).
    expect(Number(clickExec?.args.x)).toBeGreaterThan(415);
    expect(Number(clickExec?.args.x)).toBeLessThan(435);
    await loop.close();
  });

  it("P1-1C: distinguishes 1-hop mismatch (veto -> cached Fast refuse, 0 clicks, 0 Slow) from 2-hop not_in_crop recovery", async () => {
    expect(
      parseRoiRefinementFallback(
        'mismatch "File is report.txt, not report.pdf"',
        1000,
        1000,
      ),
    ).toEqual({
      kind: "mismatch",
      reason: "File is report.txt, not report.pdf",
    });
    expect(
      parseRoiRefinementFallback("mismatch: wrong color", 1000, 1000),
    ).toEqual({
      kind: "mismatch",
      reason: "wrong color",
    });
    expect(parseRoiRefinementFallback("mismatch", 1000, 1000)).toEqual({
      kind: "mismatch",
      reason: "target conflicts with visible control",
    });
    // Word prefix without delimiter boundary must NOT parse as mismatch.
    expect(
      parseRoiRefinementFallback("mismatched label", 1000, 1000),
    ).toBeUndefined();
    expect(parseRoiRefinementFallback("not_in_crop", 1000, 1000)).toEqual({
      kind: "not_in_crop",
    });
    // Crop-visibility mismatch phrases must downgrade to `not_in_crop` so 2-hop zoom-out can recover.
    expect(
      parseRoiRefinementFallback(
        'mismatch "The Preferences window is not visible in the provided crop area."',
        1000,
        1000,
      ),
    ).toEqual({ kind: "not_in_crop" });
    expect(
      parseRoiRefinementFallback(
        'mismatch "The scissors icon is outside the provided crop area."',
        1000,
        1000,
      ),
    ).toEqual({ kind: "not_in_crop" });
    expect(
      parseRoiRefinementFallback(
        'mismatch "The requested Color window is not visible in the cropped Image 2; only its title bar is shown."',
        1000,
        1000,
      ),
    ).toEqual({ kind: "not_in_crop" });

    const frame = makeDownscaledFrame();

    // 1) 1-hop mismatch -> NO wide-crop retry, 0 clicks executed, 1 cached Fast turn emits `refuse`, 0 Slow calls!
    let mismatchInspects = 0;
    let mismatchSlow = 0;
    const mismatchMsgs: ChatMessage[][] = [];
    const mismatchExecuted: LiveCommand[] = [];
    const loopMismatch = new LiveLoop({
      model: {
        async *streamFast(msgs) {
          mismatchMsgs.push(msgs);
          if (mismatchMsgs.length === 1) {
            yield "click 500 500\n";
          } else if (mismatchMsgs.length === 2) {
            yield 'mismatch "File is notes.txt, not notes.pdf"\n';
          } else {
            yield 'refuse "Only notes.txt is shown; notes.pdf does not exist."\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          mismatchSlow += 1;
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
        async execute(cmd): Promise<LiveActionResult> {
          mismatchExecuted.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => {
        mismatchInspects += 1;
        return {
          jpeg: makeSolidJpeg(512, 512, [70, 70, 70]),
          width: 512,
          height: 512,
          actualRect: rect,
          source: "companion_inspect",
        };
      },
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    const resMismatch = await loopMismatch.submitTask("Open notes.pdf");
    expect(resMismatch.status).toBe("completed");
    expect(mismatchInspects).toBe(1); // 1-hop immediate veto (no wide crop!)
    expect(mismatchSlow).toBe(0);
    expect(mismatchExecuted.filter((c) => c.kind === "gui")).toHaveLength(0);
    expect(mismatchExecuted.some((c) => c.verb === "refuse")).toBe(true);
    // Turn 3 cached Fast continuation attaches 0 new images and includes mismatch detail.
    const turn3User = mismatchMsgs[2]![mismatchMsgs[2]!.length - 1];
    expect(countMsgImages(turn3User)).toBe(0);
    expect(getMsgText(turn3User)).toContain("notes.txt, not notes.pdf");
    await loopMismatch.close();

    // 2) `not_in_crop` triggers wide-crop 2-hop recovery (OS012 protection).
    let wideInspects = 0;
    let wideFast = 0;
    const wideExecuted: LiveCommand[] = [];
    const loopWide = new LiveLoop({
      model: {
        async *streamFast() {
          wideFast += 1;
          if (wideFast === 1) {
            yield 'click 500 500\ndone "clicked"\n';
          } else if (wideFast === 2) {
            yield "not_in_crop\n";
          } else if (wideFast === 3) {
            yield "click 750 500\n";
          } else {
            yield "click 505 500\n";
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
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
        async execute(cmd): Promise<LiveActionResult> {
          wideExecuted.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => {
        wideInspects += 1;
        return {
          jpeg: makeSolidJpeg(512, 512, [70, 70, 70]),
          width: 512,
          height: 512,
          actualRect: rect,
          source: "companion_inspect",
        };
      },
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    await loopWide.submitTask("Click hidden toggle");
    expect(wideInspects).toBe(3); // tight not_in_crop -> wide 1024 -> tight 512
    expect(wideExecuted.find((c) => c.verb === "click")?.args.x).toBeGreaterThan(
      500,
    );
    await loopWide.close();
  });

  it("PR #109 review fixes: step-limit terminal replies, second roi_mismatch veto to Slow, Playwright reply verbs, watch cleanup, and prompt alignment", async () => {
    // 1) P1-1: Terminal reply on the final allowed step (`executionStepLimit: 1`) completes with ok=true and doneSummary intact.
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const hostLimit1 = new LiveSkydiveHost({
      transport: hostTransport,
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive" },
      params: { executionStepLimit: 1 },
      liveModel: {
        async *streamFast() {
          yield 'refuse "Target file does not exist."\n';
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
    await hostLimit1.start();
    try {
      const res = await hostLimit1.runTurn("Open missing.pdf");
      expect(res.ok).toBe(true);
      expect(res.status).toBe("completed");
      expect(res.doneSummary).toBe("Target file does not exist.");
    } finally {
      await hostLimit1.stop();
    }

    // 2) P1-3: Second consecutive roi_mismatch on Turn 2 STILL vetoes the click (0 clicks) and escalates to SlowGear!
    const frame = makeDownscaledFrame();
    let doubleMismatchFast = 0;
    let doubleMismatchSlow = 0;
    const doubleMismatchSlowMsgs: ChatMessage[][] = [];
    const doubleMismatchExecuted: LiveCommand[] = [];
    const loopDoubleMismatch = new LiveLoop({
      model: {
        async *streamFast() {
          doubleMismatchFast += 1;
          if (doubleMismatchFast === 1) {
            yield "click 400 400\n";
          } else if (doubleMismatchFast === 2) {
            yield 'mismatch "First spot is notes.txt, not notes.pdf"\n';
          } else if (doubleMismatchFast === 3) {
            yield "click 700 400\n";
          } else {
            yield 'mismatch "Second spot is readme.md, not notes.pdf"\n';
          }
        },
        async completeSlow(msgs): Promise<LiveSlowCompletion> {
          doubleMismatchSlow += 1;
          doubleMismatchSlowMsgs.push(msgs);
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":"notes.pdf is not on screen"}',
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
        async execute(cmd): Promise<LiveActionResult> {
          doubleMismatchExecuted.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => ({
        jpeg: makeSolidJpeg(512, 512, [70, 70, 70]),
        width: 512,
        height: 512,
        actualRect: rect,
        source: "companion_inspect",
      }),
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    const dmRes = await loopDoubleMismatch.submitTask("Open notes.pdf");
    expect(dmRes.status).toBe("completed");
    expect(doubleMismatchExecuted.filter((c) => c.kind === "gui")).toHaveLength(
      0,
    );
    expect(doubleMismatchSlow).toBe(1);
    expect(JSON.stringify(doubleMismatchSlowMsgs[0])).toContain(
      "Second spot is readme.md, not notes.pdf",
    );
    await loopDoubleMismatch.close();

    // 3) P1-2: PlaywrightBackgroundWorkerPool accepts answer, ask, and refuse without unsupported-verb errors.
    const fakeJpeg = makeSolidJpeg(64, 36, [10, 20, 30]);
    const pool = new PlaywrightBackgroundWorkerPool({
      allowDataUrls: true,
      playwright: {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return {
                  async route() {},
                  async newPage() {
                    return {
                      url: () => "about:blank",
                      async goto() {},
                      async screenshot() {
                        return fakeJpeg;
                      },
                      async setViewportSize() {},
                      async close() {},
                      mouse: {
                        async move() {},
                        async click() {},
                        async dblclick() {},
                        async down() {},
                        async up() {},
                        async wheel() {},
                      },
                      keyboard: {
                        async type() {},
                        async press() {},
                        async down() {},
                        async up() {},
                      },
                    };
                  },
                  async close() {},
                };
              },
              async close() {},
            };
          },
        },
      },
    });
    const worker = await pool.acquireWorker();
    try {
      for (const line of [
        'answer "Done"',
        'ask "Which tab?"',
        'refuse "Not found"',
      ]) {
        const cmd = parseLiveCommand(line)!;
        const r = await worker.executor.execute(
          cmd,
          undefined,
          new AbortController().signal,
        );
        expect(r.ok, line).toBe(true);
      }
    } finally {
      await worker.close();
      await pool.close();
    }

    // 4) P2-6: Watch alert via `answer` still triggers cleanupProactiveWatches; Slow plan leading `answer` executes.
    let watchCleanupCalled = 0;
    const watchExecuted: LiveCommand[] = [];
    let watchStep = 0;
    const watchLoop = new LiveLoop({
      model: {
        async *streamFast() {
          watchStep += 1;
          if (watchStep === 1) {
            yield 'answer "Watching for build completion"\n';
          } else {
            yield 'answer "Build finished!"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          watchCleanupCalled += 1;
          return {
            content: JSON.stringify({
              resolved_items: ["build finished"],
              remaining_active_watches: [],
              should_keep_watching: false,
            }),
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
        async execute(cmd): Promise<LiveActionResult> {
          watchExecuted.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    await watchLoop.submitTask("Watch for build completion");
    watchLoop.setWatches(["build finished"]);
    await watchLoop.submitScreenWatch(frame, 0.25);
    expect(watchCleanupCalled).toBe(1);
    expect(watchLoop.getWatches()).toEqual([]);

    // Leading `answer "..."` in SlowGear next_plan also executes cleanly via extractLeadingSayCommand.
    const slowAnswerExecuted: LiveCommand[] = [];
    const slowAnswerLoop = new LiveLoop({
      model: {
        async *streamFast() {
          yield 'escalate "check status"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: 'answer "Status verified"',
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
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          slowAnswerExecuted.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrames(frame),
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    const saRes = await slowAnswerLoop.submitTask("Verify status");
    expect(saRes.status).toBe("completed");
    expect(slowAnswerExecuted.some((c) => c.verb === "answer" && c.args.text === "Status verified")).toBe(true);
    await slowAnswerLoop.close();
    await watchLoop.close();

    // 5) P2-5: Prompt consistency checks (Guide notice + confirmation ask + watch answer).
    const sysPrompt = buildLiveSystemPrompt({ os: "macos" });
    expect(sysPrompt).toContain('Request user confirmation via `ask "…"`');
    expect(sysPrompt).toContain('For open-ended watch requests, emit `answer "…"`');
    expect(GUIDE_MODE_TURN_NOTICE).toContain("answer, ask, refuse, say");
  });
});
