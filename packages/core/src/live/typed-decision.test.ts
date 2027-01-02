import { describe, expect, it, vi } from "vitest";
import { DualTrackScheduler } from "./dual-track-scheduler.js";
import * as jpegCodec from "./jpeg-codec.js";
import { LiveLoop } from "./loop.js";
import { LiveModelClient, parseStrictTypedChoice } from "./model-client.js";
import { parseSlowDecisionJson } from "./slow-gear.js";
import {
  buildTypedDecisionMessages,
  buildTypedDecisionSystemPrompt,
  controlActionToLiveCommand,
  parseControlPalette,
  runTypedDecisionBurst,
} from "./typed-decision.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
  LiveSlowCompletion,
  LiveTypedChoiceResult,
} from "./types.js";

function makeFrame(seq: number, ts = seq * 100): LiveFrame {
  return {
    seq,
    ts,
    jpeg: new Uint8Array([0xff, 0xd8, seq & 0xff, 0xff, 0xd9]),
    width: 1280,
    height: 720,
    companionSeq: seq,
    frameGen: 1,
    activeDisplayId: 1,
    captureMonotonicMs: ts,
  };
}

describe("Step 2 control_palette parsing & safety validation", () => {
  it("parses valid Slow control_palette JSON and filters unsafe actions", () => {
    const decision = parseSlowDecisionJson(
      JSON.stringify({
        goal_met: false,
        keep_running: true,
        next_plan: "Steer smoothly around oncoming hazards.",
        control_palette: {
          objective: "Move right and hop over oncoming obstacles",
          ttl_ms: 1200,
          frame_max_edge: 512,
          frames: 2,
          max_ticks: 120,
          actions: [
            { id: 0, label: "Forbidden zero", keys: ["right"] },
            { id: 1, label: "Move right", keys: ["ArrowRight"] },
            {
              id: 2,
              label: "Move right and jump",
              keys: ["right"],
              pulse_key: "space",
              pulse_ms: 240,
            },
            { id: 3, label: "Unsafe shortcut", keys: ["cmd+q"] },
            { id: 4, label: "Stop", keys: [] },
          ],
        },
      }),
    );

    expect(decision?.shouldContinue).toBe(true);
    const palette = decision?.controlPalette;
    expect(palette).toBeDefined();
    expect(palette?.actions).toEqual([
      { id: 1, label: "Move right", keys: ["right"] },
      {
        id: 2,
        label: "Move right and jump",
        keys: ["right"],
        pulseKey: "space",
        pulseMs: 240,
      },
      { id: 3, label: "Stop", keys: [] },
    ]);

    const cmd2 = controlActionToLiveCommand(
      palette!.actions[1]!,
      palette!.ttlMs,
    );
    expect(cmd2).toMatchObject({
      verb: "set_keys",
      kind: "gui",
      args: { keys: "right", ttlMs: 1200, pulseKey: "space", pulseMs: 240 },
    });

    const cmd3 = controlActionToLiveCommand(
      palette!.actions[2]!,
      palette!.ttlMs,
    );
    expect(cmd3).toMatchObject({
      verb: "set_keys",
      kind: "gui",
      args: { keys: "", ttlMs: 1200 },
    });
  });

  it("drops malformed or single-action palettes cleanly without breaking Slow decision", () => {
    expect(
      parseControlPalette({
        objective: "Bad",
        actions: [{ id: 1, label: "Only one", keys: ["right"] }],
      }),
    ).toBeUndefined();
    expect(
      parseControlPalette({
        objective: "All unsafe",
        actions: [
          { id: 1, label: "Quit", keys: ["cmd+q"] },
          { id: 2, label: "Enter", keys: ["enter"] },
        ],
      }),
    ).toBeUndefined();
  });

  it("keeps static KV-cached system prefix byte-identical before changing images", () => {
    const palette = parseControlPalette({
      objective: "Steer through open lanes",
      actions: [
        { id: 1, label: "Up", keys: ["w"] },
        { id: 2, label: "Down", keys: ["s"] },
      ],
    })!;
    const sys = buildTypedDecisionSystemPrompt(palette);
    expect(sys).toContain("0: Escalate");
    expect(sys).toContain("1: Up");
    expect(sys).toContain("2: Down");

    // Verify explicit `when` triggers and synthesized proactive cues for pulsing palettes.
    const withWhen = parseControlPalette({
      objective: "Advance safely",
      actions: [
        {
          id: 1,
          label: "Move Right",
          when: "path ahead is clear",
          keys: ["right"],
        },
        {
          id: 2,
          label: "Jump",
          when: "obstacle ahead",
          keys: ["right"],
          pulse_key: "space",
          pulse_ms: 220,
        },
      ],
    })!;
    expect(withWhen.frameMaxEdge).toBe(640);
    const sysWithWhen = buildTypedDecisionSystemPrompt(withWhen);
    expect(sysWithWhen).toContain(
      "1: Move Right [hold right] — USE WHEN: path ahead is clear",
    );
    expect(sysWithWhen).toContain(
      "2: Jump [hold right + pulse space] — USE WHEN: obstacle ahead",
    );

    const autoCues = parseControlPalette({
      objective: "Advance safely",
      actions: [
        { id: 1, label: "Move Right", keys: ["right"] },
        {
          id: 2,
          label: "Jump",
          keys: ["right"],
          pulse_key: "space",
          pulse_ms: 220,
        },
      ],
    })!;
    const sysAuto = buildTypedDecisionSystemPrompt(autoCues);
    expect(sysAuto).toContain("USE ONLY when the path ahead is clear");
    expect(sysAuto).toContain(
      "USE IMMEDIATELY whenever any enemy, obstacle, hazard",
    );

    const m1 = buildTypedDecisionMessages({
      systemPrompt: sys,
      frameDataUrls: [
        "data:image/jpeg;base64,AAA",
        "data:image/jpeg;base64,BBB",
      ],
      heldKeys: ["w"],
      maxOptionId: 2,
    });
    const m2 = buildTypedDecisionMessages({
      systemPrompt: sys,
      frameDataUrls: [
        "data:image/jpeg;base64,BBB",
        "data:image/jpeg;base64,CCC",
      ],
      heldKeys: ["s"],
      maxOptionId: 2,
    });
    expect(m1[0]!.content).toBe(m2[0]!.content);
    expect(Array.isArray(m1[1]!.content)).toBe(true);
    const parts = m1[1]!.content as Array<{ type: string; text?: string }>;
    expect(parts[0]!.type).toBe("image_url");
    expect(parts[1]!.type).toBe("image_url");
    expect(parts[2]!.text).toBe("Held: w | Pick 0-2:");
  });
});

describe("Step 2 LiveModelClient.chooseTypedOption", () => {
  it("sends GBNF grammar + max_tokens=1 + enable_thinking=false and falls back when grammar is unsupported", async () => {
    const bodies: Record<string, unknown>[] = [];
    let callNum = 0;
    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:18100/v1",
      model: "qwen4-35b-a3b-ud-q4_k_xl",
      apiKey: "test-key",
      fetchFn: async (_url, init) => {
        callNum += 1;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        bodies.push(body);
        if (callNum === 1) {
          return new Response(
            JSON.stringify({ error: "unsupported parameter: grammar" }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "2" } }],
            usage: {
              prompt_tokens: 430,
              completion_tokens: 1,
              prompt_tokens_details: { cached_tokens: 148 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const msg: ChatMessage[] = [
      { role: "system", content: "Pick 0-3" },
      { role: "user", content: "Held: none | Pick 0-3:" },
    ];
    const r1 = await client.chooseTypedOption(
      msg,
      3,
      new AbortController().signal,
    );
    expect(r1.choiceId).toBe(2);
    expect(r1.usage).toEqual({
      promptTokens: 430,
      completionTokens: 1,
      cachedTokens: 148,
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.grammar).toBe("root ::= [0-3]");
    expect(bodies[0]!.max_tokens).toBe(1);
    expect(bodies[0]!.temperature).toBe(0);
    expect(bodies[0]!.stream).toBe(false);
    expect(
      (bodies[0]!.chat_template_kwargs as Record<string, unknown>)
        .enable_thinking,
    ).toBe(false);
    // Second attempt omitted grammar and cached the unsupported endpoint
    expect(bodies[1]!.grammar).toBeUndefined();

    const r2 = await client.chooseTypedOption(
      msg,
      3,
      new AbortController().signal,
    );
    expect(r2.choiceId).toBe(2);
    expect(bodies).toHaveLength(3);
    expect(bodies[2]!.grammar).toBeUndefined();
  });
});

describe("Step 2 LiveLoop + TypedDecisionController integration", () => {
  it("hands off from continuous set_keys to Slow palette, runs typed single-pass ticks, and escalates cleanly on 0", async () => {
    let seq = 1;
    const current = () => makeFrame(seq, seq * 100);
    const frames: LiveFrameSource = {
      latest: () => current(),
      async waitFresh() {
        seq += 1;
        return { frame: current(), fresh: true };
      },
      async capture() {
        return current();
      },
    };

    const fpsChanges: Array<number | undefined> = [];
    const executedCmds: string[] = [];
    const leased: string[] = [];
    let releaseCalls = 0;

    const executor: LiveExecutor = {
      get activeLeasedKeys() {
        return [...leased];
      },
      get hasActiveHeldInput() {
        return leased.length > 0;
      },
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        executedCmds.push(cmd.raw);
        if (cmd.verb === "set_keys") {
          leased.length = 0;
          const k = String(cmd.args.keys ?? "").trim();
          if (k) leased.push(...k.split("+"));
        }
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {
        releaseCalls += 1;
        leased.length = 0;
      },
      beginTask() {},
      async endTask() {
        leased.length = 0;
      },
    };

    let slowCalls = 0;
    const typedChoices = [1, 2, 1, 0];
    let typedCallIdx = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield "set_keys right ttl=1200\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        if (slowCalls === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Use typed palette.",
              control_palette: {
                objective: "Advance right and leap over obstacles",
                ttl_ms: 1200,
                frames: 2,
                max_ticks: 20,
                actions: [
                  { id: 1, label: "Move right", keys: ["right"] },
                  {
                    id: 2,
                    label: "Move right + jump",
                    keys: ["right"],
                    pulse_key: "space",
                    pulse_ms: 220,
                  },
                ],
              },
            }),
            elapsedMs: 25,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Completed cleanly after typed escalation.",
          }),
          elapsedMs: 15,
        };
      },
      async chooseTypedOption(): Promise<LiveTypedChoiceResult> {
        const choiceId = typedChoices[typedCallIdx] ?? 0;
        typedCallIdx += 1;
        return {
          choiceId,
          raw: String(choiceId),
          elapsedMs: 18,
          usage: { promptTokens: 420, completionTokens: 1, cachedTokens: 140 },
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
      setCaptureFrameRate: (fps) => fpsChanges.push(fps),
      params: { continuousControlWaitFreshMs: 5 },
    });

    const result = await loop.submitTask("Advance continuously");
    expect(result.status).toBe("completed");
    expect(slowCalls).toBe(2);
    expect(typedCallIdx).toBe(4);
    expect(executedCmds).toContain("set_keys right ttl=1200 pulse=space:220");
    expect(fpsChanges).toContain(12);
    expect(fpsChanges.at(-1)).toBeUndefined();
    expect(releaseCalls).toBeGreaterThan(0);
    expect(leased).toEqual([]);
  });

  it("escalates typed burst on static_stall and releases all leased keys", async () => {
    const fixedFrame = makeFrame(1, 100);
    const frames: LiveFrameSource = {
      latest: () => fixedFrame,
      async waitFresh() {
        return { frame: fixedFrame, fresh: false };
      },
      async capture() {
        return fixedFrame;
      },
    };

    let released = 0;
    const executor: LiveExecutor = {
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {
        released += 1;
      },
      beginTask() {},
      async endTask() {},
    };

    const model: LiveModel = {
      async *streamFast() {},
      async completeSlow() {
        return { content: "{}", elapsedMs: 1 };
      },
      async chooseTypedOption() {
        return { choiceId: 1, raw: "1", elapsedMs: 10 };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const palette = parseControlPalette({
      objective: "Move right",
      max_ticks: 20,
      actions: [
        { id: 1, label: "Right", keys: ["right"] },
        { id: 2, label: "Stop", keys: [] },
      ],
    })!;

    const outcome = await runTypedDecisionBurst({
      taskId: "t-static",
      sessionId: "s-static",
      palette,
      initialFrame: fixedFrame,
      model,
      executor,
      frames,
      signal: new AbortController().signal,
      shouldInterrupt: () => false,
      captureFps: 12,
      frameQuality: 55,
      waitFreshMs: 5,
      staticStallTicks: 3,
    });

    expect(outcome.exitReason).toBe("static_stall");
    expect(outcome.ticks).toBe(3);
    expect(released).toBe(1);
  });

  it("catches AbortError cleanly when followSlow is aborted during voice barge-in", async () => {
    let seq = 1;
    const frames: LiveFrameSource = {
      latest: () => makeFrame(seq, seq * 100),
      async waitFresh() {
        seq += 1;
        return { frame: makeFrame(seq, seq * 100), fresh: true };
      },
      async capture() {
        return makeFrame(seq, seq * 100);
      },
    };
    const executor: LiveExecutor = {
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };

    let slowCalls = 0;
    let fastCalls = 0;
    let typedCalls = 0;
    const steerHook = { trigger: () => {} };
    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls === 1) {
          yield "set_keys right ttl=900\n";
          return;
        }
        // After voice steer aborts followSlow cleanly, loop resumes Fast and finishes!
        yield "done\n";
      },
      async chooseTypedOption() {
        typedCalls += 1;
        // Tick 1 actuates option 1; tick 2 escalates with 0 to trigger followSlow.
        return {
          choiceId: typedCalls >= 2 ? 0 : 1,
          raw: typedCalls >= 2 ? "0" : "1",
          elapsedMs: 5,
        };
      },
      async completeSlow(_msgs, signal): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        if (slowCalls === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Use palette.",
              control_palette: {
                objective: "Move right",
                max_ticks: 10,
                actions: [
                  { id: 1, label: "Right", keys: ["right"] },
                  {
                    id: 2,
                    label: "Right + Jump",
                    keys: ["right"],
                    pulse_key: "space",
                    pulse_ms: 220,
                  },
                ],
              },
            }),
            elapsedMs: 10,
          };
        }
        if (slowCalls === 2) {
          // Second call is followSlow after typed escalation: simulate voice hard_steer aborting Slow!
          return await new Promise<LiveSlowCompletion>((_resolve, reject) => {
            const abortErr = () => {
              const err = new Error("This operation was aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (signal?.aborted) {
              abortErr();
              return;
            }
            signal?.addEventListener("abort", abortErr, { once: true });
            queueMicrotask(() => steerHook.trigger());
          });
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Steered cleanly without abort crash.",
          }),
          elapsedMs: 10,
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
      params: { continuousControlWaitFreshMs: 5 },
    });
    steerHook.trigger = () => {
      loop.amendActiveTask("Start playing now");
    };

    const outcome = await loop.submitTask("Drive right");
    // Must actually enter Step 2, trigger followSlow, and survive voice steering cleanly!
    expect(outcome.status).toBe("completed");
    expect(typedCalls).toBe(2);
    expect(slowCalls).toBe(3);
    await loop.close();
  });

  it("escalates via anchor-window static_stall when only a tiny HUD timer flickers while keys are held", async () => {
    const makeHudFrame = (seq: number, brightHud: boolean): LiveFrame => {
      const width = 320;
      const height = 180;
      const rgba = Buffer.alloc(width * height * 4);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const idx = (y * width + x) * 4;
          // Tiny flickering timer box (~6 cells out of 2240 ≈ 0.0027 lumaDiff)
          const inHud = x >= 270 && x < 280 && y >= 10 && y < 22;
          if (inHud) {
            const v = brightHud ? 255 : 0;
            rgba[idx] = v;
            rgba[idx + 1] = v;
            rgba[idx + 2] = v;
          } else {
            rgba[idx] = 68;
            rgba[idx + 1] = 136;
            rgba[idx + 2] = 204;
          }
          rgba[idx + 3] = 255;
        }
      }
      const jpeg = new Uint8Array(
        jpegCodec.encode({ width, height, data: rgba }, 80).data,
      );
      return {
        seq,
        ts: seq * 100,
        jpeg,
        width,
        height,
        companionSeq: seq,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: seq * 100,
      };
    };

    let seq = 1;
    let curr = makeHudFrame(seq, false);
    const frames: LiveFrameSource = {
      latest: () => curr,
      async waitFresh() {
        seq += 1;
        curr = makeHudFrame(seq, seq % 2 === 1);
        return { frame: curr, fresh: true };
      },
      async capture() {
        return curr;
      },
    };
    const executor: LiveExecutor = {
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };
    const model: LiveModel = {
      async *streamFast() {},
      async completeSlow() {
        return { content: "{}", elapsedMs: 1 };
      },
      async chooseTypedOption() {
        return { choiceId: 1, raw: "1", elapsedMs: 10 };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };
    const palette = parseControlPalette({
      objective: "Move right",
      max_ticks: 20,
      actions: [
        { id: 1, label: "Right", keys: ["right"] },
        { id: 2, label: "Stop", keys: [] },
      ],
    })!;

    const outcome = await runTypedDecisionBurst({
      taskId: "t-hud-flicker",
      sessionId: "s-hud-flicker",
      palette,
      initialFrame: curr,
      model,
      executor,
      frames,
      signal: new AbortController().signal,
      shouldInterrupt: () => false,
      captureFps: 12,
      frameQuality: 55,
      waitFreshMs: 5,
      staticStallTicks: 4,
    });

    // Even though per-tick HUD flicker exceeds 0.002, cumulative anchor diff stays < 0.0032 -> exits at 2*staticStallTicks (8)!
    expect(outcome.exitReason).toBe("static_stall");
    expect(outcome.ticks).toBe(8);
  });

  it("still enters Step 2 typed control after a prior voice goal amendment, interrupting only on a NEW amendment", async () => {
    let seq = 1;
    const frames: LiveFrameSource = {
      latest: () => makeFrame(seq, seq * 100),
      async waitFresh() {
        seq += 1;
        return { frame: makeFrame(seq, seq * 100), fresh: true };
      },
      async capture() {
        return makeFrame(seq, seq * 100);
      },
    };
    const executor: LiveExecutor = {
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };

    let slowCalls = 0;
    let typedTicks = 0;
    let fastCalls = 0;
    const amendHook = { run: () => {} };
    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls === 1) {
          // Simulate a voice soft_steer / hard_steer before Slow emits control_palette!
          amendHook.run();
          yield "set_keys right ttl=1000\n";
          return;
        }
        yield "set_keys right ttl=1000\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        if (slowCalls === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Run continuously with palette.",
              control_palette: {
                objective: "Move right and jump",
                max_ticks: 5,
                actions: [
                  { id: 1, label: "Right", keys: ["right"] },
                  {
                    id: 2,
                    label: "Right + Jump",
                    keys: ["right"],
                    pulse_key: "space",
                    pulse_ms: 240,
                  },
                ],
              },
            }),
            elapsedMs: 10,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Done after typed ticks.",
          }),
          elapsedMs: 10,
        };
      },
      async chooseTypedOption() {
        typedTicks += 1;
        return {
          choiceId: typedTicks >= 3 ? 0 : 1,
          raw: typedTicks >= 3 ? "0" : "1",
          elapsedMs: 10,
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
      params: { continuousControlWaitFreshMs: 5 },
    });
    amendHook.run = () => {
      loop.amendActiveTask("Go faster");
    };

    const outcome = await loop.submitTask("Play continuously");
    expect(outcome.status).toBe("completed");
    // Step 2 MUST run all 3 ticks even though #goalAmendments.length === 1!
    expect(typedTicks).toBe(3);
    expect(slowCalls).toBe(2);
    await loop.close();
  });

  it("defers control_palette to Reflex Fast when Slow next_plan starts with a discrete focus click", async () => {
    let seq = 1;
    const frames: LiveFrameSource = {
      latest: () => makeFrame(seq, seq * 100),
      async waitFresh() {
        seq += 1;
        return { frame: makeFrame(seq, seq * 100), fresh: true };
      },
      async capture() {
        return makeFrame(seq, seq * 100);
      },
    };
    const verbs: string[] = [];
    const executor: LiveExecutor = {
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        verbs.push(cmd.verb);
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };

    let slowCalls = 0;
    let fastCalls = 0;
    let typedTicks = 0;
    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls === 1) {
          yield "escalate\n";
          return;
        }
        if (fastCalls === 2) {
          yield "click 492 456\n";
          return;
        }
        yield "done\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        if (slowCalls === 1) {
          // Slow accidentally emits BOTH "Click ..." next_plan AND control_palette!
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Click the canvas at 492 456 to focus it first.",
              control_palette: {
                objective: "Move right",
                max_ticks: 10,
                actions: [
                  { id: 1, label: "Right", keys: ["right"] },
                  { id: 2, label: "Jump", keys: ["space"] },
                ],
              },
            }),
            elapsedMs: 10,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Focused and completed.",
          }),
          elapsedMs: 10,
        };
      },
      async chooseTypedOption() {
        typedTicks += 1;
        return { choiceId: 0, raw: "0", elapsedMs: 10 };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({ model, executor, frames });
    const outcome = await loop.submitTask("Focus canvas and play");
    expect(outcome.status).toBe("completed");
    // Step 2 was deferred until Fast ran `click 492 456` instead of spinning on 0:escalate!
    expect(typedTicks).toBe(0);
    expect(verbs).toContain("click");
    await loop.close();
  });

  it("defers control_palette for a focus click even after prior non-click GUI steps, then enters Step 2 once a click succeeds", async () => {
    let seq = 1;
    const frames: LiveFrameSource = {
      latest: () => makeFrame(seq, seq * 100),
      async waitFresh() {
        seq += 1;
        return { frame: makeFrame(seq, seq * 100), fresh: true };
      },
      async capture() {
        return makeFrame(seq, seq * 100);
      },
    };
    const verbs: string[] = [];
    const executor: LiveExecutor = {
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        verbs.push(cmd.verb);
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };

    let slowCalls = 0;
    let fastCalls = 0;
    let typedTicks = 0;
    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls === 1) {
          // Non-click GUI action sets taskHadAnyGuiAction=true while taskHadSucceededClick stays false.
          yield "press enter\n";
          return;
        }
        if (fastCalls === 2) {
          yield "escalate\n";
          return;
        }
        if (fastCalls === 3) {
          yield "click 500 550\n";
          return;
        }
        yield "escalate\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        if (slowCalls <= 2) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan:
                "1. Click the game canvas at X 500 Y 550 to focus the window. 2. Run right.",
              control_palette: {
                objective: "Move right and jump",
                max_ticks: 4,
                actions: [
                  { id: 1, label: "Move Right", keys: ["right"] },
                  {
                    id: 2,
                    label: "Jump",
                    keys: ["right"],
                    pulse_key: "space",
                    pulse_ms: 250,
                  },
                ],
              },
            }),
            elapsedMs: 10,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Focused and played.",
          }),
          elapsedMs: 10,
        };
      },
      async chooseTypedOption() {
        typedTicks += 1;
        return {
          choiceId: typedTicks >= 2 ? 0 : 1,
          raw: typedTicks >= 2 ? "0" : "1",
          elapsedMs: 10,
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
      params: { continuousControlWaitFreshMs: 5 },
    });
    const outcome = await loop.submitTask("Play fullscreen game");
    expect(outcome.status).toBe("completed");
    // Click ran BEFORE typed ticks started (press -> click -> set_keys)!
    const clickIdx = verbs.indexOf("click");
    const keysIdx = verbs.indexOf("set_keys");
    expect(clickIdx).toBeGreaterThan(-1);
    expect(keysIdx).toBeGreaterThan(clickIdx);
    expect(typedTicks).toBe(2);
    await loop.close();
  });

  it("chooseTypedOption fails closed on empty/unparseable or 0 tick-1 replies and falls back on adapter transport", async () => {
    // 1. Empty / unparseable / explicit "0" replies on tick 1 (minOptionId=1) must NEVER fabricate Action 1.
    const responses = ["", "Option", "0"];
    let idx = 0;
    const httpClient = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:18100/v1",
      model: "qwen4-35b-a3b",
      apiKey: "test-key",
      fetchFn: async () =>
        Response.json({
          choices: [{ message: { content: responses[idx++] ?? "" } }],
        }),
    });
    const signal = new AbortController().signal;
    const rEmpty = await httpClient.chooseTypedOption(
      [{ role: "user", content: "choose" }],
      2,
      signal,
      { minOptionId: 1 },
    );
    expect(rEmpty.choiceId).toBe(-1);
    const rWord = await httpClient.chooseTypedOption(
      [{ role: "user", content: "choose" }],
      2,
      signal,
      { minOptionId: 1 },
    );
    expect(rWord.choiceId).toBe(-1);
    const rZero = await httpClient.chooseTypedOption(
      [{ role: "user", content: "choose" }],
      2,
      signal,
      { minOptionId: 1 },
    );
    expect(rZero.choiceId).toBe(0);

    // 2. Non-openai-chat adapter transport works cleanly without crashing with MODEL_CONFIG_ERROR.
    const adapterClient = new LiveModelClient({
      provider: "openai-compatible",
      model: "custom-adapter",
      adapter: {
        id: "mock-adapter",
        provider: "openai-compatible",
        model: "custom-adapter",
        supportsVision: true,
        async *planStream() {
          yield "2";
        },
      },
    });
    const rAdapter = await adapterClient.chooseTypedOption(
      [{ role: "user", content: "choose" }],
      3,
      signal,
      { minOptionId: 1 },
    );
    expect(rAdapter.choiceId).toBe(2);
  });

  it("exits immediately on mid-burst secureInput and detects anchor stall for press_key palettes", async () => {
    const palette = parseControlPalette({
      objective: "Navigate with discrete press_key",
      max_ticks: 10,
      actions: [
        { id: 1, label: "Tap Right", press_key: "right" },
        { id: 2, label: "Tap Jump", press_key: "space" },
      ],
    })!;

    // 1. Mid-burst secureInput: frame #2 has secureInput=true -> MUST exit immediately without sending stale frame #1.
    let currentFrame: LiveFrame = makeFrame(1, 100);
    let chooseCount = 0;
    const executed: string[] = [];
    const secureOutcome = await runTypedDecisionBurst({
      taskId: "t-sec",
      sessionId: "sess-sec",
      palette,
      initialFrame: currentFrame,
      model: {
        async *streamFast() {
          yield "noop\n";
        },
        async completeSlow() {
          return { content: "{}", elapsedMs: 1 };
        },
        async chooseTypedOption() {
          chooseCount += 1;
          return { choiceId: 1, raw: "1", elapsedMs: 5 };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        async execute(cmd) {
          executed.push(cmd.raw);
          // Secure Input activates right after tick 1 executes!
          currentFrame = { ...makeFrame(2, 200), secureInput: true };
          return { command: cmd, ok: true, startedAt: 100, finishedAt: 105 };
        },
        async releaseAll() {},
        beginTask() {},
        async endTask() {},
      },
      frames: {
        latest: () => currentFrame,
        async waitFresh() {
          return { frame: currentFrame, fresh: true };
        },
        async capture() {
          return currentFrame;
        },
      },
      signal: new AbortController().signal,
      shouldInterrupt: () => false,
      captureFps: 12,
      frameQuality: 55,
      waitFreshMs: 5,
      staticStallTicks: 3,
    });
    expect(secureOutcome.exitReason).toBe("secure_input");
    expect(chooseCount).toBe(1);
    expect(executed).toEqual(["press right"]);

    // 2. press_key anchor-window static_stall when only a tiny HUD pixel flickers (~0.0027 lumaDiff).
    const makeHudFrame = (seq: number, bright: boolean): LiveFrame => {
      const w = 320;
      const h = 180;
      const rgba = Buffer.alloc(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const isHud = x >= 270 && x < 280 && y >= 10 && y < 22;
          const v = isHud ? (bright ? 255 : 0) : 120;
          const i = (y * w + x) * 4;
          rgba[i] = v;
          rgba[i + 1] = v;
          rgba[i + 2] = v;
          rgba[i + 3] = 255;
        }
      }
      return {
        seq,
        ts: seq * 100,
        jpeg: new Uint8Array(
          jpegCodec.encode({ width: w, height: h, data: rgba }, 80).data,
        ),
        width: w,
        height: h,
        companionSeq: seq,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: seq * 100,
      };
    };
    let hudSeq = 1;
    let hudFrame = makeHudFrame(1, false);
    const pressStallOutcome = await runTypedDecisionBurst({
      taskId: "t-press-stall",
      sessionId: "sess-press-stall",
      palette,
      initialFrame: hudFrame,
      model: {
        async *streamFast() {
          yield "noop\n";
        },
        async completeSlow() {
          return { content: "{}", elapsedMs: 1 };
        },
        async chooseTypedOption() {
          return { choiceId: 1, raw: "1", elapsedMs: 5 };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        async execute(cmd) {
          hudSeq += 1;
          hudFrame = makeHudFrame(hudSeq, hudSeq % 2 === 0);
          return { command: cmd, ok: true, startedAt: 100, finishedAt: 105 };
        },
        async releaseAll() {},
        beginTask() {},
        async endTask() {},
      },
      frames: {
        latest: () => hudFrame,
        async waitFresh() {
          return { frame: hudFrame, fresh: true };
        },
        async capture() {
          return hudFrame;
        },
      },
      signal: new AbortController().signal,
      shouldInterrupt: () => false,
      captureFps: 12,
      frameQuality: 55,
      waitFreshMs: 5,
      staticStallTicks: 2,
    });
    expect(pressStallOutcome.exitReason).toBe("static_stall");
    expect(pressStallOutcome.ticks).toBe(4);
  });

  it("fails closed on multi-digit and prose replies in parseStrictTypedChoice and chooseTypedOption", async () => {
    // Direct unit checks across multi-digit, prose, and out-of-range outputs.
    expect(parseStrictTypedChoice("0", 1, 2)).toBe(0);
    expect(parseStrictTypedChoice(" 2\n", 1, 2)).toBe(2);
    expect(parseStrictTypedChoice("10", 1, 2)).toBe(-1);
    expect(parseStrictTypedChoice("12", 1, 2)).toBe(-1);
    expect(parseStrictTypedChoice("01", 0, 2)).toBe(-1);
    expect(parseStrictTypedChoice("3", 1, 2)).toBe(-1);
    expect(
      parseStrictTypedChoice("Looking at 2 frames, escalate (0)", 0, 3),
    ).toBe(-1);
    expect(parseStrictTypedChoice("Cannot pick 1, choose 0", 0, 3)).toBe(-1);
    expect(parseStrictTypedChoice("Option 1", 0, 3)).toBe(-1);

    // Non-GBNF HTTP endpoint returning multi-char/prose text must fail closed (-1).
    const proseReplies = [
      "10",
      "12",
      "Looking at 2 frames, escalate (0)",
      "Cannot pick 1, choose 0",
    ];
    let idx = 0;
    const httpClient = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:18100/v1",
      model: "qwen4-35b-a3b",
      apiKey: "test-key",
      fetchFn: async () =>
        Response.json({
          choices: [{ message: { content: proseReplies[idx++] ?? "" } }],
        }),
    });
    const signal = new AbortController().signal;
    for (const _reply of proseReplies) {
      const res = await httpClient.chooseTypedOption(
        [{ role: "user", content: "choose" }],
        3,
        signal,
      );
      expect(res.choiceId).toBe(-1);
    }

    // Adapter / non-openai-chat transport returning prose also fails closed (-1).
    const adapterClient = new LiveModelClient({
      provider: "openai-compatible",
      model: "custom-adapter",
      adapter: {
        id: "mock-adapter",
        provider: "openai-compatible",
        model: "custom-adapter",
        supportsVision: true,
        async *planStream() {
          yield "Cannot pick 1, choose 0";
        },
      },
    });
    const rAdapter = await adapterClient.chooseTypedOption(
      [{ role: "user", content: "choose" }],
      3,
      signal,
    );
    expect(rAdapter.choiceId).toBe(-1);
  });

  it("accounts foreground calls during chooseTypedOption so prepareActionVision does not race", async () => {
    vi.useFakeTimers();
    try {
      let loadCalls = 0;
      let releaseTypedCall!: () => void;
      const typedGate = new Promise<void>((resolve) => {
        releaseTypedCall = resolve;
      });
      const client = new LiveModelClient({
        provider: "openai-compatible",
        model: "qwen",
        baseUrl: "http://127.0.0.1:3426/v1",
        sessionId: "s-typed",
        frameDedup: true,
        fetchFn: async (input) => {
          const path = input instanceof Request ? input.url : String(input);
          if (path.endsWith("/loads")) {
            loadCalls += 1;
            return Response.json({ idle: true });
          }
          await typedGate;
          return Response.json({
            choices: [{ message: { content: "1" } }],
          });
        },
      });

      const pending = client.chooseTypedOption(
        [{ role: "user", content: "choose" }],
        2,
        new AbortController().signal,
        { sessionId: "s-typed" },
      );
      await vi.advanceTimersByTimeAsync(1);
      // While chooseTypedOption is in flight, foreground active count > 0 blocks /loads probe.
      client.prepareActionVision("s-typed");
      await vi.advanceTimersByTimeAsync(1);
      expect(loadCalls).toBe(0);

      releaseTypedCall();
      const res = await pending;
      expect(res.choiceId).toBe(1);

      // Once chooseTypedOption exits, foreground count returns to 0 and prepareActionVision works again.
      client.prepareActionVision("s-typed");
      await vi.advanceTimersByTimeAsync(1);
      expect(loadCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards activeLeasedKeys through DualTrackScheduler foreground executor wrappers", async () => {
    let seq = 1;
    const frames: LiveFrameSource = {
      latest: () => makeFrame(seq, seq * 100),
      async waitFresh() {
        seq += 1;
        return { frame: makeFrame(seq, seq * 100), fresh: true };
      },
      async capture() {
        return makeFrame(seq, seq * 100);
      },
    };
    const leased: string[] = [];
    const executor: LiveExecutor = {
      get activeLeasedKeys() {
        return [...leased];
      },
      get hasActiveHeldInput() {
        return leased.length > 0;
      },
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        if (cmd.verb === "set_keys") {
          leased.length = 0;
          const keys = String(cmd.args.keys ?? "").trim();
          if (keys) leased.push(...keys.split("+"));
        }
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {
        leased.length = 0;
      },
      beginTask() {},
      async endTask() {
        leased.length = 0;
      },
    };

    let slowCalls = 0;
    const seenHeldPrompts: string[] = [];
    const model: LiveModel = {
      async *streamFast() {
        yield "set_keys right ttl=1200\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        if (slowCalls === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "Use typed palette.",
              control_palette: {
                objective: "Advance right",
                ttl_ms: 1200,
                frames: 2,
                max_ticks: 10,
                actions: [
                  { id: 1, label: "Move right", keys: ["right"] },
                  { id: 2, label: "Stop", keys: [] },
                ],
              },
            }),
            elapsedMs: 10,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Done.",
          }),
          elapsedMs: 10,
        };
      },
      async chooseTypedOption(messages): Promise<LiveTypedChoiceResult> {
        const userParts = messages[1]?.content;
        const textPart = Array.isArray(userParts)
          ? userParts.find((p) => p.type === "text")
          : undefined;
        if (textPart && textPart.type === "text") {
          seenHeldPrompts.push(textPart.text);
        }
        const choiceId = seenHeldPrompts.length >= 2 ? 0 : 1;
        return { choiceId, raw: String(choiceId), elapsedMs: 10 };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const scheduler = new DualTrackScheduler({
      model,
      foregroundExecutor: executor,
      foregroundFrames: frames,
    });
    const result = await scheduler.runForegroundTask({
      sessionId: "fg-leased",
      prompt: "Advance continuously",
      loopOptions: { params: { continuousControlWaitFreshMs: 5 } },
    });
    expect(result.event.status).toBe("completed");
    // Tick 2 prompt MUST reflect `Held: right` through DualTrackScheduler's wrapper!
    expect(seenHeldPrompts).toHaveLength(2);
    expect(seenHeldPrompts[1]).toContain("Held: right");
    await scheduler.close();
  });
});
