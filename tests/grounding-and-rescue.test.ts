import { describe, expect, it } from "vitest";
import {
  activationRequest,
  requestsWebSearchOnly,
} from "../packages/core/src/engine/single-activation.js";
import {
  DisplayFrameFence,
  FrameRing,
  LineParser,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  SafetyGate,
  buildFencedPlannerPrompt,
  computeCoarseRoiCrop,
  computeHighResTileDimensions,
  projectRoiPointToFullFrame,
  runTwoStageGrounding,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerTurnInput,
} from "../packages/core/src/index.js";

function makeFrameMeta(
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width: 1920,
    height: 1080,
    scale: 2,
    active_display_rect: [0, 0, 1920, 1080],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1920, 1080],
        scale: 2,
        is_active: true,
        is_primary: true,
      },
    ],
    frontmost_app: "Safari",
    frontmost_bundle_id: "com.apple.Safari",
    cursor: { x: 200, y: 200 },
    capture_monotonic_ms: Date.now(),
    ...overrides,
  };
}

describe("Prompt Concrete Refs, URL Open Safety, Format Rescue & 2-Stage 4K Grounding", () => {
  it("distinguishes a visible unlisted control from a disabled one without weakening image-free plans", () => {
    const prompt = (image: boolean) =>
      buildFencedPlannerPrompt({
        turnId: "canvas",
        mode: "drive",
        turnNumber: 1,
        maxTurns: 4,
        userText: 'Click "Preview"',
        coordinateSpace: "norm1000",
        activationOnly: true,
        frameMeta: makeFrameMeta(),
        ...(image
          ? { frameJpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }
          : {}),
        axElements: {
          table_id: "a",
          target_pid: 1,
          target_bundle_id: "web",
          frame_seq: 1,
          truncated: false,
          elements: [
            {
              n: 1,
              name: "Save",
              role: "AXButton",
              bounds: [100, 120, 32, 40],
              actions: ["AXPress"],
            },
            {
              n: 2,
              name: "Send",
              role: "AXButton",
              bounds: [160, 120, 32, 40],
              actions: ["AXPress"],
              enabled: false,
            },
          ],
        },
      }).user;
    expect(prompt(true)).toContain("unlisted");
    expect(prompt(true)).toContain("disabled");
    expect(prompt(true)).not.toContain("(#1, #2)");
    expect(prompt(false)).not.toContain("unlisted");
  });

  it("keeps visual regions out of unrelated form and button indices", () => {
    const view = (userText: string) =>
      buildFencedPlannerPrompt({
        turnId: "a",
        mode: "guide",
        turnNumber: 1,
        maxTurns: 4,
        userText,
        coordinateSpace: "norm1000",
        axElements: {
          table_id: "a",
          target_pid: 1,
          target_bundle_id: "web",
          frame_seq: 1,
          truncated: false,
          elements: [
            {
              n: 1,
              name: "Close",
              role: "AXButton",
              bounds: [100, 120, 32, 40],
              actions: ["AXPress"],
            },
          ],
        },
      });
    for (const request of [
      "Circle the first photo",
      "\u5708\u51fa\u4ecb\u7ecd\u8eab\u4efd\u548c\u7ecf\u5386\u7684\u6bb5\u843d",
    ]) {
      const task = view(request);
      expect(task.user).toContain("circle X1 Y1 X2 Y2");
      expect(task.user).not.toContain("circle #42");
    }
    expect(view("Circle Close").user).toContain("circle #42");
  });

  it.each([
    ["1", "single"],
    ["11", "controls"],
    ["21", "controls"],
    ["\u5341\u4e00", "controls"],
    ["\u4e00", "single"],
  ])("reads the whole repeat count %s", (count, expected) => {
    expect(activationRequest("\u70b9\u51fb A " + count + "\u6b21")).toBe(
      expected,
    );
  });

  it("identifies a single link despite window instructions", () => {
    expect(
      activationRequest(
        "\u8bf7\u70b9\u51fb\u4eba\u7269\u4ecb\u7ecd\u94fe\u63a5\uff0c\u7559\u5728\u5f53\u524d\u7a97\u53e3\u3002",
      ),
    ).toBe("single");
    expect(activationRequest("Click the guide link in this tab")).toBe(
      "single",
    );
    expect(activationRequest("Click the guide link then click Help")).toBe(
      "controls",
    );
    expect(activationRequest("Click each link")).toBe("controls");
  });

  it("only limits simple browser queries to viewing results", () => {
    expect(
      requestsWebSearchOnly(
        "\u5728\u5f53\u524d Google \u7a97\u53e3\u91cc\u641c\u7d22\u6811\u6728\uff0c\u7b49\u641c\u7d22\u7ed3\u679c\u51fa\u73b0\u3002",
      ),
    ).toBe(true);
    expect(
      requestsWebSearchOnly("Search Google for spring, then click a link"),
    ).toBe(false);
    expect(
      requestsWebSearchOnly("Search for receipts and open the first PDF"),
    ).toBe(false);
    expect(
      requestsWebSearchOnly(
        "\u5728 Bing \u641c\u7d22\u6811\u6728\u5e76\u6253\u5f00\u7b2c\u4e00\u6761",
      ),
    ).toBe(false);
    expect(
      requestsWebSearchOnly(
        "\u5728 Google \u641c\u7d22\u6811\u6728\u540e\u544a\u8bc9\u6211\u7ed3\u679c",
      ),
    ).toBe(false);
    expect(requestsWebSearchOnly('Search Google for "tell me a story"')).toBe(
      true,
    );
    const task = buildFencedPlannerPrompt({
      mode: "drive",
      turnId: "test",
      userText: "Search Bing for trees",
      turnNumber: 2,
      maxTurns: 4,
      searchPhase: "results",
      coordinateSpace: "norm1000",
    });
    expect(task.user).toContain("The query was submitted");
    expect(task.user).not.toContain("Use type #");
  });

  it("keeps the whole target in a one-shot visual guide without a turn counter", () => {
    const guide = (userText: string) =>
      buildFencedPlannerPrompt({
        turnId: "test",
        mode: "guide",
        userText,
        coordinateSpace: "norm1000",
      }).user;
    const passage = guide(
      "\u5708\u51fa\u6b63\u6587\u4e2d\u8eab\u4efd\u548c\u7ecf\u5386\u7684\u6838\u5fc3\u6bb5\u843d",
    );
    expect(passage).toContain("first line");
    expect(passage).toContain("adjacent paragraphs");
    expect(guide("Circle the opening paragraph")).toContain("last line");
    expect(guide("Circle the photo")).toContain("four edges");
    expect(guide("Circle the folder")).not.toContain("adjacent paragraphs");
  });

  it("grounds algebraic chess squares relative to the visible board only", () => {
    const prompt = (userText: string) =>
      buildFencedPlannerPrompt({
        mode: "drive",
        turnId: "test",
        userText,
        turnNumber: 1,
        maxTurns: 4,
        coordinateSpace: "norm1000",
      }).user;
    expect(prompt("On the chessboard move b8 to c6")).toContain(
      "b8 (file 2 from a, rank 8 from 1) at 18.75% across and 6.25% down",
    );
    expect(prompt("On the chessboard move b8 to c6")).toContain(
      "31.25% across and 31.25% down",
    );
    expect(prompt("Move b8 to c6 in the spreadsheet")).not.toContain(
      "chessboard",
    );
    expect(prompt("Play chess")).not.toContain("from a, rank");
    expect(
      prompt("On this chessboard move b8 to c6. Only this move."),
    ).toContain("12.5%, 25%");
    expect(
      prompt("On this chessboard move e2 to e4. Only this move."),
    ).toContain("0%, -25%");
    expect(
      prompt("On this chessboard click e2 and e4 to move. Only this move."),
    ).not.toContain("Never click or type");
  });

  it("requests JSON object output for compatible visual grounding", async () => {
    let body: Record<string, unknown> | undefined;
    const adapter = new OpenAICompatibleModelAdapter({
      model: "qwen4-test",
      baseUrl: "http://localhost/v1",
      fetchFn: async (_url, init) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        body = JSON.parse(rawBody) as Record<string, unknown>;
        return Response.json({
          choices: [{ message: { content: '{"point_2d":[520,380]}' } }],
        });
      },
    });

    const result = await adapter.groundTarget({
      instruction: "click the Start button",
      frameJpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      enableThinking: false,
    });

    expect(result.point).toEqual([520, 380]);
    expect(body?.response_format).toEqual({ type: "json_object" });
  });

  it("keeps system prompt immutable with concrete #3..#7 examples and zero literal #N placeholders", () => {
    const emptyDrive = buildFencedPlannerPrompt({
      turnId: "t1",
      userText: "click icon",
      mode: "drive",
      coordinateSpace: "norm1000",
      supportedVerbs: new Set(["menu", "set_value", "select", "scroll_to"]),
    });
    const populatedDrive = buildFencedPlannerPrompt({
      turnId: "t2",
      userText: "click icon",
      mode: "drive",
      coordinateSpace: "norm1000",
      supportedVerbs: new Set(["menu", "set_value", "select", "scroll_to"]),
      axElements: {
        table_id: "ax-1",
        frame_seq: 1,
        target_bundle_id: "com.apple.Safari",
        target_pid: 42,
        truncated: false,
        elements: [
          {
            n: 1,
            role: "AXButton",
            name: "Reload",
            bounds: [10, 10, 30, 30],
            actions: ["AXPress"],
          },
        ],
      },
    });
    const emptyGuide = buildFencedPlannerPrompt({
      turnId: "t3",
      userText: "show me reload",
      mode: "guide",
      coordinateSpace: "norm1000",
    });

    expect(emptyDrive.system).toBe(populatedDrive.system);
    expect(emptyDrive.system).not.toContain("#N");
    expect(emptyDrive.user).not.toContain("#N");
    expect(emptyGuide.system).not.toContain("#N");
    expect(emptyGuide.user).not.toContain("#N");
    expect(emptyDrive.system).toContain("click #3");
    expect(emptyDrive.system).toContain("https://example.com");
  });

  it("allows http/https open URLs in SafetyGate and blocks dangerous URI schemes fail-closed", async () => {
    const parser = new LineParser();
    const gate = new SafetyGate();

    for (const allowedLine of [
      'open "https://example.com/docs?q=1"',
      'open "http://127.0.0.1:8080/game"',
      'open "Safari"',
      'open "/tmp/work"',
    ]) {
      const parsed = parser.parseLine(allowedLine);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        const verdict = await gate.assess(parsed.command, { mode: "drive" });
        expect(verdict.outcome).toBe("allow");
      }
    }

    for (const blockedLine of [
      'open "javascript:alert(1)"',
      'open "file:///etc/passwd"',
      'open "data:text/html,<script>alert(1)</script>"',
      'open "ssh://user@host"',
      'open "https://"',
      'open "Keychain Access"',
    ]) {
      const parsed = parser.parseLine(blockedLine);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        const verdict = await gate.assess(parsed.command, { mode: "drive" });
        expect(verdict.outcome).toBe("block");
      }
    }
  });

  it("recovers from prose drift and literal #N placeholder errors via bounded 1-shot format rescue", async () => {
    const comp = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(comp);
    const ring = new FrameRing(8);
    const meta = makeFrameMeta();
    comp.updateFromMeta(meta);
    ring.pushMeta(meta);
    ring.pushJpeg(1, Date.now(), new Uint8Array(300).fill(0x55), 1);

    const seenFeedback: string[][] = [];
    const prompts: string[] = [];
    let attempt = 0;
    const adapter: ModelAdapter = {
      id: "rescue-prose",
      provider: "fake",
      model: "rescue-v1",
      supportsVision: true,
      async *planStream(input: PlannerTurnInput) {
        seenFeedback.push([...(input.feedback ?? [])]);
        prompts.push(buildFencedPlannerPrompt(input).user);
        attempt += 1;
        if (attempt === 1) {
          yield "I will now click the reload button for you.\n";
        } else {
          yield 'done "recovered from prose"\n';
        }
      },
    };

    const loop = new PlannerLoop({
      model: adapter,
      safetyGate: new SafetyGate(),
      composition: comp,
      fence,
      frameRing: ring,
      maxTurns: 4,
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendCommands() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    const res = await loop.runTurn({
      userText: "reload",
      mode: "drive",
      coordinateSpace: "norm1000",
    });
    expect(res.ok).toBe(true);
    expect(res.doneSummary).toBe("recovered from prose");
    expect(attempt).toBe(2);
    expect(seenFeedback[1]?.some((f) => f.includes("Format rescue:"))).toBe(
      true,
    );

    expect(prompts[1]).not.toContain("I will now click");
    expect(prompts[1]).not.toContain("press cmd+l");
    expect(prompts[1]).toMatch(/If complete, return exactly done.*$/);
    expect(prompts[0]).not.toContain("If complete, return exactly done");

    // Literal `#N` placeholder error gets targeted #N format rescue and halts cleanly after 2 consecutive format failures.
    const refFeedback: string[][] = [];
    let refAttempts = 0;
    const brokenRefLoop = new PlannerLoop({
      model: {
        id: "broken-ref",
        provider: "fake",
        model: "broken-v1",
        supportsVision: true,
        async *planStream(input: PlannerTurnInput) {
          refFeedback.push([...(input.feedback ?? [])]);
          refAttempts += 1;
          yield "click #N left\n";
        },
      },
      safetyGate: new SafetyGate(),
      composition: comp,
      fence,
      frameRing: ring,
      maxTurns: 6,
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendCommands() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    const refRes = await brokenRefLoop.runTurn({
      userText: "click target",
      mode: "drive",
      coordinateSpace: "norm1000",
    });
    expect(refRes.ok).toBe(false);
    expect(refRes.errorCode).toBe("parse_error");
    expect(refAttempts).toBe(2);
    expect(
      refFeedback[1]?.some((f) =>
        f.includes('literal placeholder refs like "#N"'),
      ),
    ).toBe(true);
  });

  it("supports per-turn enableThinking override on OpenAICompatibleModelAdapter", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const adapter = new OpenAICompatibleModelAdapter({
      baseUrl: "http://127.0.0.1:9999/v1",
      model: "qwen4-test",
      supportsVision: true,
      enableThinking: false,
      fetchFn: async (_url, init) => {
        bodies.push(
          JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as Record<string, unknown>,
        );
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"content":"done \\"ok\\"\\n"}}]}\n\ndata: [DONE]\n\n',
              ),
            );
            c.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    for await (const _c of adapter.planStream({
      turnId: "fast-game",
      userText: "move left",
      mode: "drive",
      coordinateSpace: "norm1000",
    })) {
      // drain
    }
    for await (const _c of adapter.planStream({
      turnId: "office-think",
      userText: "find tiny icon",
      mode: "drive",
      coordinateSpace: "norm1000",
      enableThinking: true,
    })) {
      // drain
    }

    expect(bodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(bodies[1]?.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it("computes <=2048-tile 4K dimensions, clamped 1:1 ROI crops, and runs 2-stage coarse->ROI refinement", async () => {
    const [w4k, h4k] = computeHighResTileDimensions(3840, 2160, 2048);
    expect(w4k).toBe(1920);
    expect(h4k).toBe(1080);
    expect(Math.ceil(w4k / 32) * Math.ceil(h4k / 32)).toBeLessThanOrEqual(2048);

    // Never upscales frames already within budget.
    expect(computeHighResTileDimensions(1280, 720, 2048)).toEqual([1280, 720]);

    // Clamped 1:1 crop around corner and center on 4K frame.
    expect(
      computeCoarseRoiCrop([0, 0], [3840, 2160], { cropSize: 640 }),
    ).toEqual([0, 0, 640, 640]);
    expect(
      computeCoarseRoiCrop([1000, 1000], [3840, 2160], { cropSize: 640 }),
    ).toEqual([3200, 1520, 640, 640]);
    expect(
      computeCoarseRoiCrop([500, 500], [3840, 2160], { cropSize: 640 }),
    ).toEqual([1600, 760, 640, 640]);

    // Inverse projection from ROI norm1000 back to 4K full-frame norm1000 and pixels.
    expect(
      projectRoiPointToFullFrame(
        [500, 500],
        [1600, 760, 640, 640],
        [3840, 2160],
        "norm1000",
      ),
    ).toEqual([500, 500]);
    expect(
      projectRoiPointToFullFrame(
        [250, 750],
        [1600, 760, 640, 640],
        [3840, 2160],
        "norm1000",
      ),
    ).toEqual([
      Math.round(((1600 + 160) / 3840) * 1000),
      Math.round(((760 + 480) / 2160) * 1000),
    ]);
    expect(
      projectRoiPointToFullFrame(
        [160, 480],
        [1600, 760, 640, 640],
        [3840, 2160],
        "pixels",
      ),
    ).toEqual([1760, 1240]);

    // End-to-end 2-stage refinement helper: Stage 1 coarse -> Stage 2 1:1 ROI -> full-frame projection.
    const stageInputs: PlannerTurnInput[] = [];
    const twoStageAdapter: ModelAdapter = {
      id: "two-stage",
      provider: "fake",
      model: "vlm",
      supportsVision: true,
      async *planStream(input: PlannerTurnInput) {
        stageInputs.push(input);
        if (stageInputs.length === 1) {
          yield "click 500 500 left\n";
        } else {
          // Inside 640x640 crop [1600, 760, 640, 640], target is slightly right-up: (750, 250) in norm1000.
          yield "click 750 250 left\n";
        }
      },
    };
    const croppedRects: Array<readonly [number, number, number, number]> = [];
    const refined = await runTwoStageGrounding({
      adapter: twoStageAdapter,
      userText: "click tiny toolbar icon",
      frameJpeg: new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]),
      frameMeta: makeFrameMeta({ width: 1920, height: 1080 }),
      nativeSize: [3840, 2160],
      coordinateSpace: "norm1000",
      cropSize: 640,
      cropRoi: (rect) => {
        croppedRects.push(rect);
        return new Uint8Array([0xff, 0xd8, 0x02, 0xff, 0xd9]);
      },
    });
    expect(refined.refined).toBe(true);
    expect(croppedRects).toEqual([[1600, 760, 640, 640]]);
    expect(refined.coarsePoint).toEqual([500, 500]);
    expect(refined.point).toEqual([
      Math.round(((1600 + 480) / 3840) * 1000),
      Math.round(((760 + 160) / 2160) * 1000),
    ]);
    expect(stageInputs[1]?.frameMeta?.tile_budget_tier).toBe("inspect");

    // Refusal in Stage 1 skips Stage 2 cleanly.
    let cropCalled = false;
    const refusal = await runTwoStageGrounding({
      adapter: {
        id: "refusal",
        provider: "fake",
        model: "vlm",
        supportsVision: true,
        async *planStream() {
          yield 'done "Target element not present on screen"\n';
        },
      },
      userText: "click non-existent button",
      frameJpeg: new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]),
      frameMeta: makeFrameMeta(),
      nativeSize: [3840, 2160],
      cropRoi: () => {
        cropCalled = true;
        return new Uint8Array([0xff, 0xd8, 0x02, 0xff, 0xd9]);
      },
    });
    expect(refusal.refined).toBe(false);
    expect(refusal.point).toBeUndefined();
    expect(cropCalled).toBe(false);
  });
});
