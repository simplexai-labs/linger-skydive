import { describe, expect, it } from "vitest";
import {
  AnthropicModelAdapter,
  buildFencedPlannerPrompt,
  createModelAdapter,
  DisplayFrameFence,
  FakeModelAdapter,
  FrameRing,
  LineParser,
  MultiDisplayComposition,
  parseGroundedPointJson,
  PlannerLoop,
  SafetyGate,
  SkydiveControlClient,
  SkydiveEngine,
  type ComputerCommandsData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
  type SkydiveEnvelope,
} from "../index.js";
import { isBenignNavigationOrTimingFastPath } from "../safety/fast-decider.js";

function makeFrameMeta(
  seq: number,
  extra: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 2,
    width: 1280,
    height: 720,
    scale: 2,
    active_display_rect: [0, 0, 1280, 720],
    displays: [],
    cursor: { x: 640, y: 360 },
    capture_pid: 42,
    capture_bundle_id: "com.google.Chrome",
    frontmost_bundle_id: "com.google.Chrome",
    capture_monotonic_ms: seq * 100,
    ...extra,
  };
}

function makeFakeJpeg(seed: number): Uint8Array {
  const bytes = new Uint8Array(300);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = seed & 0xff;
  bytes[3] = (seed >> 8) & 0xff;
  bytes[298] = 0xff;
  bytes[299] = 0xd9;
  return bytes;
}

function createSteerFixture(
  scriptedSteps: readonly (readonly string[])[],
  options: {
    readonly freezeFrames?: boolean;
    readonly speech?: "resume" | "no_release";
  } = {},
) {
  const composition = new MultiDisplayComposition();
  const ring = new FrameRing(12);
  let seq = 1;
  const pushFrame = (seed?: number): number => {
    const currentSeq = seq++;
    const m = makeFrameMeta(currentSeq);
    composition.updateFromMeta(m);
    ring.pushMeta(m);
    ring.pushJpeg(
      currentSeq,
      Date.now(),
      makeFakeJpeg(options.freezeFrames ? 1 : (seed ?? currentSeq)),
    );
    return currentSeq;
  };
  pushFrame(1);

  const dispatchedLines: string[] = [];
  const rawDispatches: ComputerCommandsData[] = [];
  const sink: PlannerDispatchSink = {
    sendLabelUpdated() {},
    sendSafetyStarted() {},
    sendSafetyFinished() {},
    sendConfirmRequest() {},
    sendSay() {},
    sendInkClear() {},
    sendInkDraw() {},
    sendInspectRequest() {
      if (!options.speech) return true;
      pushFrame();
      return true;
    },
    sendCommands(payload) {
      rawDispatches.push(payload);
      for (const item of payload.cmds) {
        dispatchedLines.push(item.line);
      }
      const nextSeq = pushFrame();
      planner.handleCommandResult({
        cmd_id: payload.cmd_id,
        ok: !(
          options.speech === "no_release" &&
          payload.cmds[0]?.line === "release all"
        ),
        status:
          options.speech === "no_release" &&
          payload.cmds[0]?.line === "release all"
            ? "error"
            : "succeeded",
        received_monotonic_ms: nextSeq * 100 - 10,
        completed_monotonic_ms: nextSeq * 100,
      });
      if (options.speech && dispatchedLines.length === 1) {
        planner.holdExecution("speech_onset", 4);
        planner.releaseHold();
      }
      return true;
    },
  };

  let stepIdx = 0;
  const model: ModelAdapter = {
    id: "fake-steer",
    provider: "fake",
    model: "fake-steer",
    supportsVision: true,
    async *planStream() {
      const lines = scriptedSteps[stepIdx] ?? ['done "finished"'];
      stepIdx += 1;
      for (const line of lines) {
        yield `${line}\n`;
      }
    },
  };

  const planner = new PlannerLoop({
    model,
    composition,
    frameRing: ring,
    fence: new DisplayFrameFence(composition),
    sink,
    safetyGate: new SafetyGate(),
    awaitCommandResults: true,
    commandResultTimeoutMs: 250,
    settleTimeoutMs: 120,
    turnTimeoutMs: 5_000,
  });

  return { planner, dispatchedLines, rawDispatches };
}

describe("steer DSL parsing and safety", () => {
  it("parses single, diagonal, plus-separated, arrow-alias, and stop forms", () => {
    const parser = new LineParser();
    const okLines: Array<[string, readonly string[]]> = [
      ["steer w", ["w"]],
      ["steer w d", ["w", "d"]],
      ["steer d+s", ["d", "s"]],
      ["steer arrowup arrowleft", ["up", "left"]],
      ["steer none", []],
      ["steer stop", []],
      ["steer off", []],
    ];
    for (const [line, expectedKeys] of okLines) {
      const outcomes = parser.push(`${line}\n`);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.ok).toBe(true);
      if (outcomes[0]?.ok) {
        expect(outcomes[0].command.verb).toBe("steer");
        expect(outcomes[0].command.keys).toEqual(expectedKeys);
      }
    }
  });

  it("rejects non-movement keys, opposite pairs, quoted args, and >2 keys", () => {
    const parser = new LineParser();
    const badLines = [
      "steer cmd",
      "steer delete",
      "steer return",
      "steer space",
      "steer w s",
      "steer a d",
      "steer up down",
      "steer left right",
      "steer w a d",
      'steer "w"',
      "steer",
    ];
    for (const line of badLines) {
      const outcomes = parser.push(`${line}\n`);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.ok).toBe(false);
    }
  });

  it("allows benign steer on fast path and blocks steer in guide mode", async () => {
    const parser = new LineParser();
    const parsed = parser.push("steer w d\n")[0];
    expect(parsed?.ok).toBe(true);
    if (!parsed?.ok) return;

    expect(
      isBenignNavigationOrTimingFastPath({
        command: parsed.command,
        mode: "drive",
      }),
    ).toBe(true);

    const gate = new SafetyGate();
    const verdict = await gate.assess(parsed.command, { mode: "guide" });
    expect(verdict.outcome).toBe("block");
    expect(verdict.rule).toBe("guide_mode");
  });
});

describe("PlannerLoop continuous steering", () => {
  it.each(["resume", "no_release"] as const)(
    "rechecks the same direction after speech: %s",
    async (speech) => {
      const { planner, dispatchedLines, rawDispatches } = createSteerFixture(
        [["steer w"], ["steer w"], ['done "finished"']],
        { speech },
      );
      const result = await planner.runTurn({
        userText: "Walk forward",
        mode: "drive",
        coordinateSpace: "norm1000",
        requiresVision: true,
        maxTurns: 4,
      });
      expect(dispatchedLines.slice(0, 2)).toEqual(["hold w", "release all"]);
      if (speech === "resume") {
        expect(result.ok).toBe(true);
        expect(dispatchedLines).toEqual([
          "hold w",
          "release all",
          "hold w",
          "release all",
        ]);
        expect(rawDispatches[2]?.frame_seq).toBeGreaterThan(
          rawDispatches[1]!.frame_seq,
        );
      } else {
        expect(result.ok).toBe(false);
        expect(
          dispatchedLines.filter((line) => line === "hold w"),
        ).toHaveLength(1);
      }
    },
  );

  it("applies differential hold/release transitions without releasing shared keys and auto-releases before press", async () => {
    const { planner, dispatchedLines } = createSteerFixture([
      ["steer w d"],
      ["steer d s"],
      ["steer d s"],
      ["press 1"],
      ['done "leveled up"'],
    ]);

    const result = await planner.runTurn({
      userText: "Kite smoothly and select upgrade 1",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 6,
    });

    expect(result.ok).toBe(true);
    expect(dispatchedLines).toEqual([
      "hold w",
      "hold d",
      "release w",
      "hold s",
      "wait 140",
      "release d",
      "release s",
      "press 1",
      "release all",
    ]);
  });

  it("releases all held steering keys on turn completion without requiring steer none", async () => {
    const { planner, dispatchedLines } = createSteerFixture([
      ["steer a w"],
      ['done "game over"'],
    ]);

    const result = await planner.runTurn({
      userText: "Steer until done",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 4,
    });

    expect(result.ok).toBe(true);
    expect(dispatchedLines).toEqual(["hold a", "hold w", "release all"]);
  });

  it("does not trip stuck_loop during circular continuous steering on novel frames", async () => {
    const { planner } = createSteerFixture([
      ["steer w d"],
      ["steer d s"],
      ["steer s a"],
      ["steer a w"],
      ["steer w d"],
      ["steer d s"],
      ["steer s a"],
      ["steer a w"],
      ['done "survived"'],
    ]);

    const result = await planner.runTurn({
      userText: "Circle kite around enemies",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 10,
    });

    expect(result.ok).toBe(true);
    expect(result.errorCode).toBeUndefined();
  });

  it("counts repeated steering in the same direction but never an explicit wait", async () => {
    const { planner, dispatchedLines } = createSteerFixture(
      Array.from({ length: 8 }, () => ["steer w"]),
      { freezeFrames: true },
    );
    const result = await planner.runTurn({
      userText: "Steer continuously",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 8,
    });
    expect(result.errorCode).toBe("stagnant_ui_loop");
    expect(result.telemetry?.turnsUsed).toBe(6);
    expect(dispatchedLines.filter((line) => line === "hold w")).toHaveLength(1);
    expect(dispatchedLines.at(-1)).toBe("release all");
  });

  it("pauses after six verified steering steps with identical frames", async () => {
    const { planner } = createSteerFixture(
      [
        ["steer w d"],
        ["steer d s"],
        ["steer s a"],
        ["steer a w"],
        ["steer w d"],
        ["steer d s"],
      ],
      { freezeFrames: true },
    );

    const result = await planner.runTurn({
      userText: "Steer on frozen game over screen",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 8,
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("stagnant_ui_loop");
    expect(result.telemetry?.turnsUsed).toBe(6);
    expect(result.telemetry?.steps?.[2]?.alternativeRequired).toBe(true);
  });
});

describe("AnthropicModelAdapter reasoningEffort", () => {
  it("sends output_config.effort when reasoningEffort is configured", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      const sse =
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"steer w d\\n"}}\n\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
        'data: {"type":"message_stop"}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const adapter = createModelAdapter({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      apiKey: "test-key",
      reasoningEffort: "low",
      fetchFn: mockFetch,
    });
    expect(adapter).toBeInstanceOf(AnthropicModelAdapter);

    const chunks: string[] = [];
    for await (const chunk of adapter.planStream({
      turnId: "turn-1",
      userText: "Dodge north-east",
      mode: "drive",
      coordinateSpace: "norm1000",
    })) {
      chunks.push(chunk);
    }

    expect(chunks.join("")).toBe("steer w d\n");
    expect(capturedBody?.output_config).toEqual({ effort: "low" });
  });

  it("omits output_config when reasoningEffort is not set", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      const sse =
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"done \\"ok\\"\\n"}}\n\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
        'data: {"type":"message_stop"}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const adapter = createModelAdapter({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      apiKey: "test-key",
      fetchFn: mockFetch,
    });

    for await (const _chunk of adapter.planStream({
      turnId: "turn-2",
      userText: "Finish",
      mode: "drive",
      coordinateSpace: "norm1000",
    })) {
      // consume stream
    }

    expect(capturedBody?.output_config).toBeUndefined();
  });
});

describe("SkydiveEngine silent say suppression", () => {
  it("never speaks aloud via AVSpeech when voiceMode is off or on typed input.text", async () => {
    const engine = new SkydiveEngine({
      modelAdapter: new FakeModelAdapter({
        supportsVision: false,
        scriptedLines: ['say "Opened window"', 'done "ok"'],
      }),
      settings: {
        mode: "dry-run",
        voiceMode: "off",
        opensWithVoice: false,
        instantCommandsEnabled: false,
        supportsVision: false,
      },
    });
    const socketPath = await engine.start();
    const authed = new Promise<void>((resolve) =>
      engine.once("companionAuthenticated", () => resolve()),
    );
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    const hostMessages: SkydiveEnvelope[] = [];
    client.on("message", (m: SkydiveEnvelope) => hostMessages.push(m));
    await client.connect();
    await authed;
    try {
      const waitSay = () =>
        new Promise<SkydiveEnvelope>((resolve) => {
          const onMsg = (m: SkydiveEnvelope) => {
            if (m.type === "say") {
              client.off("message", onMsg);
              resolve(m);
            }
          };
          client.on("message", onMsg);
        });

      const firstSay = waitSay();
      await engine.runTurn("Open window", {
        mode: "dry-run",
        requiresVision: false,
      });
      const offSay = await firstSay;
      expect((offSay.data as { speak?: boolean }).speak).toBe(false);

      // Even in push-to-talk mode, a typed text submission must stay silent (`speak: false`).
      await engine.reconfigureVoice({
        voiceMode: "push-to-talk",
        handsFree: false,
      });
      const secondSay = waitSay();
      const donePromise = new Promise<void>((resolve) =>
        engine.once("turnCompleted", () => resolve()),
      );
      client.sendJson("input.text", {
        text: "Click button",
        source: "typed",
        mode: "dry-run",
      });
      await donePromise;
      const typedSay = await secondSay;
      expect((typedSay.data as { speak?: boolean }).speak).toBe(false);

      // Default spokenRepliesEnabled is false: even a voice-sourced turn stays silent (`speak: false`)
      // and displays only the model reply visually in the external bubble.
      const thirdSay = waitSay();
      const voiceDonePromise = new Promise<void>((resolve) =>
        engine.once("turnCompleted", () => resolve()),
      );
      client.sendJson("input.text", {
        text: "Open Calculator",
        source: "voice",
        mode: "dry-run",
      });
      await voiceDonePromise;
      const silentVoiceSay = await thirdSay;
      const spokenControl = engine
        .getSettings()
        .flatMap((section) => section.controls)
        .find((control) => control.id === "spokenRepliesEnabled");
      expect(spokenControl?.value).toBe("false");
      expect((silentVoiceSay.data as { speak?: boolean }).speak).toBe(false);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("omits raw pixel dimensions from norm1000 prompts and parses native point_2d JSON", () => {
    const normPrompt = buildFencedPlannerPrompt({
      turnId: "t-norm",
      userText: "Click filter icon",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      frameMeta: makeFrameMeta(1, { width: 1920, height: 1080 }),
    });
    expect(normPrompt.user).not.toContain("1920x1080 px");
    expect(normPrompt.user).toContain("normalized 0-1000 grid");

    const pxPrompt = buildFencedPlannerPrompt({
      turnId: "t-px",
      userText: "Click filter icon",
      mode: "drive",
      coordinateSpace: "pixels",
      requiresVision: true,
      frameMeta: makeFrameMeta(1, { width: 1920, height: 1080 }),
    });
    expect(pxPrompt.user).toContain("1920x1080 px");

    expect(parseGroundedPointJson('{"point_2d": [748, 318]}')).toEqual({
      point: [748, 318],
      refused: false,
    });
    expect(parseGroundedPointJson('{"refusal": true}')).toEqual({
      point: null,
      refused: true,
    });
    expect(parseGroundedPointJson('{"bbox_2d": [100, 200, 300, 400]}')).toEqual(
      {
        point: [200, 300],
        refused: false,
      },
    );
  });
});
