import { describe, expect, it } from "vitest";
import { isDirectLeftClick, LiveFrameStore } from "./frames.js";
import * as jpegCodec from "./jpeg-codec.js";
import { LiveLoop } from "./loop.js";
import { LiveModelClient } from "./model-client.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrameSource,
  LiveFreshFrameResult,
} from "./types.js";

const messages: ChatMessage[] = [
  { role: "system", content: "Original Fast instructions" },
  {
    role: "user",
    content: [
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
    ],
  },
];
const pointGrounding = { goal: "Click Save" };

function response(content: string, finish = "stop") {
  const chunks = [content.slice(0, 4), content.slice(4)].map((part, index) =>
    JSON.stringify({
      choices: [
        {
          delta: { content: part },
          finish_reason: index === 1 ? finish : null,
        },
      ],
    }),
  );
  return new Response(
    [...chunks, "[DONE]"].map((c) => "data: " + c + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function setup(
  respond: (body: Record<string, unknown>) => Response,
  model = "qwen4-local",
) {
  const bodies: Record<string, unknown>[] = [];
  const promptSelections: boolean[] = [];
  const client = new LiveModelClient({
    baseUrl: "https://example.com/v1",
    model,
    apiKey: "test",
    fetchFn: async (_url, init) => {
      if (typeof init?.body !== "string") throw new Error("Missing body");
      const body = JSON.parse(init.body);
      bodies.push(body);
      return respond(body);
    },
  });
  const call = (crop = false) =>
    client.collectFast(messages, new AbortController().signal, {
      pointGrounding: {
        ...pointGrounding,
        crop,
        onPromptSelected: (structured) => promptSelections.push(structured),
      },
    });
  return { call, bodies, promptSelections };
}

describe("Qwen4 point protocol", () => {
  it("keeps all other intentions in the normal Fast grammar", () => {
    expect(isDirectLeftClick("请点击保存")).toBe(true);
    for (const goal of [
      "Click Save then close the tab",
      "Don't click Save",
      "Double click it",
      "Find Save",
      "右键点击保存",
      "点击保存，然后打开设置",
      "Click Save if visible",
      "Click Save while holding Shift",
      "Click Save?",
    ])
      expect(isDirectLeftClick(goal), goal).toBe(false);
  });

  it.each([400, 422])(
    "restores the original Fast request after HTTP %i schema rejection",
    async (status) => {
      const { call, bodies, promptSelections } = setup((body) =>
        body.response_format
          ? new Response("Unsupported response_format json_schema", { status })
          : response("click 12 34"),
      );
      for (let n = 0; n < 2; n++)
        expect((await call()).content).toBe("click 12 34");
      expect(bodies).toHaveLength(3);
      expect(promptSelections).toEqual([true, false, false]);
      expect(bodies[0]).toMatchObject({
        response_format: { type: "json_schema", json_schema: { strict: true } },
        temperature: 0,
        max_tokens: 96,
      });
      for (const body of bodies.slice(1)) {
        expect(body).not.toHaveProperty("response_format");
        expect(body.messages).toMatchObject(messages);
      }
    },
  );

  it("keeps other models on their original prompt", async () => {
    const { call, bodies } = setup(
      () => response("answer hello"),
      "another-model",
    );
    expect((await call()).content).toBe("answer hello");
    expect(bodies[0]?.messages).toMatchObject(messages);
    expect(bodies[0]).not.toHaveProperty("response_format");
  });

  it.each([
    ['{"x":42,"y":95}', "length"],
    ['{"x":42,"y":95}', ""],
    ['{"x":42,"y":95}\nclick 1 1', "stop"],
    ['{"x":1001,"y":95}', "stop"],
    ['{"x":-1,"y":95}', "stop"],
    ['{"x":0.4,"y":95}', "stop"],
    ['{"x":40,"x":20,"y":95}', "stop"],
    ['{"where":"Save","x":40,"x":20,"y":95}', "stop"],
    ['{"x":10,"y":20,"action":"click"}', "stop"],
  ])(
    "does not dispatch unsafe or incomplete coordinates %s (%s)",
    async (raw, finish) => {
      await expect(setup(() => response(raw, finish)).call()).rejects.toThrow(
        "Invalid or incomplete point response",
      );
    },
  );
  it("accepts structured where anchors with colons on full frames and rejects where on crops", async () => {
    const withColon = setup(() =>
      response('{"where":"Settings: Files: Auto Save","x":420,"y":550}'),
    );
    expect((await withColon.call(false)).content.trim()).toBe(
      "click 420 550 left",
    );
    expect(withColon.bodies[0]).toMatchObject({ max_tokens: 96 });

    const crop = setup(() => response('{"x":420,"y":550}'));
    expect((await crop.call(true)).content.trim()).toBe("click 420 550 left");
    expect(crop.bodies[0]).toMatchObject({ max_tokens: 64 });

    await expect(
      setup(() => response('{"where":"extra","x":420,"y":550}')).call(true),
    ).rejects.toThrow("Invalid or incomplete point response");
  });

  it("only describes normalized 0..1000 coordinates without pixel dimensions", async () => {
    const full = setup(() => response('{"where":"Save button","x":15,"y":50}'));
    await full.call(false);
    const fullPrompt = (full.bodies[0]?.messages as ChatMessage[])[0]!
      .content as string;
    expect(fullPrompt).toContain("on the full screenshot");
    expect(fullPrompt).not.toMatch(/pixels/i);

    const crop = setup(() => response('{"x":15,"y":50}'));
    await crop.call(true);
    const cropPrompt = (crop.bodies[0]?.messages as ChatMessage[])[0]!
      .content as string;
    expect(cropPrompt).toContain("on the crop");
    expect(cropPrompt).not.toMatch(/full screenshot|pixels/i);
  });

  it("supports exclusion re-ask prompt and lazy full-frame image override only on Qwen4", async () => {
    const bodies: Record<string, unknown>[] = [];
    let resolvedCalls = 0;
    const client = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "qwen4-local",
      apiKey: "test",
      fetchFn: async (_url, init) => {
        if (typeof init?.body !== "string") throw new Error("Missing body");
        bodies.push(JSON.parse(init.body));
        return response('{"where":"Right pane link","x":880,"y":200}');
      },
    });
    const res = await client.collectFast(messages, new AbortController().signal, {
      pointGrounding: {
        goal: "Click Leaderboard",
        crop: false,
        excludeRegions: [[100, 100, 500, 500]],
        resolveImageUrl: () => {
          resolvedCalls += 1;
          return "data:image/jpeg;base64,CRISP";
        },
      },
    });
    expect(res.content.trim()).toBe("click 880 200 left");
    expect(resolvedCalls).toBe(1);
    const sentMsgs = bodies[0]?.messages as ChatMessage[];
    expect(sentMsgs[0]?.content).toContain("excluded region");
    expect(JSON.stringify(sentMsgs[1]?.content)).toContain("CRISP");
    expect(JSON.stringify(sentMsgs[1]?.content)).toContain("x=100..600");

    // Non-Qwen4 models must never invoke resolveImageUrl.
    let otherResolved = 0;
    const otherClient = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "gpt-4o",
      apiKey: "test",
      fetchFn: async () => response("click 10 20 left"),
    });
    await otherClient.collectFast(messages, new AbortController().signal, {
      pointGrounding: {
        goal: "Click Leaderboard",
        resolveImageUrl: () => {
          otherResolved += 1;
          return "data:image/jpeg;base64,UNUSED";
        },
      },
    });
    expect(otherResolved).toBe(0);
  });

  it("returns control to the planner on a full-frame miss and distinguishes both crop outcomes", async () => {
    const missing = setup(() => response('{"x":-1,"y":-1}'));
    expect((await missing.call()).content.trim()).toBe("noop");
    expect((await missing.call(true)).content.trim()).toBe("not_in_crop");
    const conflict = setup(() => response('{"x":-2,"y":-2}'));
    expect((await conflict.call(true)).content).toMatch(/^mismatch /);
  });

  it("exports cached crisp point-grounding JPEGs only for downscaled non-secure frames", () => {
    const store = new LiveFrameStore();
    const w = 1920;
    const h = 1080;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i / 4) & 0xff;
      rgba[i + 1] = 120;
      rgba[i + 2] = 200;
      rgba[i + 3] = 255;
    }
    const rawJpeg = jpegCodec.encode({ data: rgba, width: w, height: h }, 92).data;
    const { frame } = store.ingestCompanionFrame(
      {
        seq: 1,
        frame_gen: 1,
        exclusion_epoch: 0,
        display_id: 1,
        width: w,
        height: h,
        scale: 1,
        active_display_rect: [0, 0, w, h],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, w, h],
            x: 0,
            y: 0,
            width: w,
            height: h,
            scale: 1,
            is_active: true,
            is_primary: true,
          },
        ],
        cursor: { x: 0, y: 0 },
        capture_monotonic_ms: 1000,
      },
      rawJpeg,
    );
    const crisp1 = store.exportPointGroundingFrame(frame, 1280, 85);
    expect(crisp1).toBeDefined();
    expect(crisp1!.byteLength).toBeGreaterThan(frame.jpeg.byteLength);
    // Weakly cached on the same LiveFrame instance when (maxEdge, quality) match.
    expect(store.exportPointGroundingFrame(frame, 1280, 85)).toBe(crisp1);
    const smaller = store.exportPointGroundingFrame(frame, 800, 70);
    expect(smaller).toBeDefined();
    expect(smaller).not.toBe(crisp1);
    expect(smaller!.byteLength).toBeLessThan(crisp1!.byteLength);

    // Secure frames must never export crisp point frames.
    const { frame: secureFrame } = store.ingestCompanionFrame(
      {
        seq: 2,
        frame_gen: 1,
        exclusion_epoch: 0,
        display_id: 1,
        width: w,
        height: h,
        scale: 1,
        active_display_rect: [0, 0, w, h],
        displays: [],
        cursor: { x: 0, y: 0 },
        capture_monotonic_ms: 2000,
        secure_input: true,
      },
      rawJpeg,
    );
    expect(store.exportPointGroundingFrame(secureFrame, 1280, 85)).toBeUndefined();
  });

  it("reports supportsPointGrounding accurately, activates Stage-2 point pyramid for non-'Click' 4K left-click goals, and vetoes confirmed-absent targets", async () => {
    let qwenCall = 0;
    const qwenClient = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      apiKey: "test",
      fetchFn: async (_url, init) => {
        qwenCall += 1;
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        return body.response_format
          ? new Response("Unsupported response_format", { status: 422 })
          : response("click 10 20 left");
      },
    });
    expect(qwenClient.supportsPointGrounding()).toBe(true);
    await qwenClient.collectFast(messages, new AbortController().signal, {
      pointGrounding,
    });
    expect(qwenCall).toBe(2);
    // After HTTP 422 schema rejection, supportsPointGrounding flips to false.
    expect(qwenClient.supportsPointGrounding()).toBe(false);

    const otherClient = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "gpt-4o",
      apiKey: "test",
      fetchFn: async () => response("click 10 20 left"),
    });
    expect(otherClient.supportsPointGrounding()).toBe(false);

    // End-to-end LiveLoop: Pass 1 receives a ScreenSpot-Pro style goal ("switch to brush tool")
    // that does NOT satisfy isDirectLeftClick, runs normal Fast grammar, emits `click 400 400`,
    // and Stage 2 automatically activates the Qwen4 500x500 -> 260x260 point pyramid.
    const bodies: Record<string, unknown>[] = [];
    let callIdx = 0;
    const loopModel = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "qwen4-local",
      apiKey: "test",
      fetchFn: async (_url, init) => {
        if (typeof init?.body !== "string") throw new Error("Missing body");
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        bodies.push(parsed);
        callIdx += 1;
        if (callIdx === 1) {
          // Pass 1: normal Fast grammar (no response_format json_schema)
          return response("click 400 400\n");
        }
        if (callIdx === 2) {
          // Hop 1 (500x500 wide crop centered at 400,400 -> [150,150,500,500]):
          // return crop-local (540, 520) -> full (420, 410), separation 22.36 > 10 -> triggers tight hop.
          return response('{"x":540,"y":520}');
        }
        // Hop 2 (260x260 tight crop centered at 420,410 -> [290,280,260,260]):
        // return crop-local (525, 500) -> full (426.5, 410).
        return response('{"x":525,"y":500}');
      },
    });
    expect(loopModel.supportsPointGrounding()).toBe(true);
    expect(isDirectLeftClick("switch to brush tool")).toBe(false);

    const w = 500;
    const h = 500;
    const rgba = new Uint8Array(w * h * 4).fill(180);
    const jpeg = new Uint8Array(
      jpegCodec.encode({ data: rgba, width: w, height: h }, 85).data,
    );
    const frame4k = {
      seq: 1,
      ts: 1000,
      jpeg,
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
      companionSeq: 1,
      frameGen: 1,
    };
    const frameSource: LiveFrameSource = {
      latest: () => frame4k,
      waitFresh: async (): Promise<LiveFreshFrameResult> => ({
        frame: frame4k,
        fresh: true,
      }),
      capture: async () => frame4k,
    };
    const executed: LiveCommand[] = [];
    const executor: LiveExecutor = {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        executed.push(cmd);
        return { command: cmd, ok: true, startedAt: 1010, finishedAt: 1020 };
      },
    };
    const loop = new LiveLoop({
      model: loopModel,
      executor,
      frames: frameSource,
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      clock: () => 1000,
      sleep: async () => {},
      params: { maxStepsPerTask: 1, fastBurstMaxSteps: 1 },
    });
    await loop.submitTask("switch to brush tool", "voice");
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({
      verb: "click",
      args: { x: 426.5, y: 410 },
    });
    // Pass 1 stayed in normal Fast grammar (no screen_point json_schema);
    // Hops 1 & 2 used structured Qwen4 crop schema.
    expect(bodies[0]?.response_format).toBeUndefined();
    expect(bodies[1]?.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "screen_point" },
    });
    expect(bodies[2]?.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "screen_point" },
    });

    // Fail-closed veto: when wide crop returns not_in_crop (-1,-1) AND exclusion re-ask
    // confirms absent (-1,-1), the loop MUST veto before OS dispatch and hand off to Slow Gear.
    let vetoCall = 0;
    const vetoExecuted: LiveCommand[] = [];
    const vetoModel = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "qwen4-local",
      apiKey: "test",
      fetchFn: async () => {
        vetoCall += 1;
        if (vetoCall === 1) return response("click 400 400\n");
        if (vetoCall === 2) return response('{"x":-1,"y":-1}');
        if (vetoCall === 3) return response('{"where":"not visible","x":-1,"y":-1}');
        // Slow Gear reflection after veto
        return response(
          JSON.stringify({
            goal_met: true,
            keep_running: false,
            progress_made: false,
            next_plan: "",
            user_reply: "Target not found on screen.",
          }),
        );
      },
    });
    const vetoLoop = new LiveLoop({
      model: vetoModel,
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd: LiveCommand): Promise<LiveActionResult> {
          vetoExecuted.push(cmd);
          return { command: cmd, ok: true, startedAt: 1010, finishedAt: 1020 };
        },
      },
      frames: frameSource,
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      clock: () => 1000,
      sleep: async () => {},
      params: { maxStepsPerTask: 3, fastBurstMaxSteps: 1 },
    });
    const vetoOutcome = await vetoLoop.submitTask("Toggle Auto-Save", "voice");
    expect(vetoExecuted.filter((c) => c.kind === "gui")).toHaveLength(0);
    expect(vetoCall).toBeGreaterThanOrEqual(4);
    expect(vetoOutcome.status).toBe("completed");

    // P2-1: roi_mismatch ({"x":-2,"y":-2}) MUST still veto even when allowStage2NoopVeto is false
    // (e.g. maxStepsPerTask: 1) on a non-"Click" goal routed through usePointCropPyramid.
    let mismatchCall = 0;
    const mismatchExecuted: LiveCommand[] = [];
    const mismatchModel = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "qwen4-local",
      apiKey: "test",
      fetchFn: async () => {
        mismatchCall += 1;
        if (mismatchCall === 1) return response("click 400 400\n");
        return response('{"x":-2,"y":-2}');
      },
    });
    const mismatchLoop = new LiveLoop({
      model: mismatchModel,
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd: LiveCommand): Promise<LiveActionResult> {
          mismatchExecuted.push(cmd);
          return { command: cmd, ok: true, startedAt: 1010, finishedAt: 1020 };
        },
      },
      frames: frameSource,
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      clock: () => 1000,
      sleep: async () => {},
      params: { maxStepsPerTask: 1, fastBurstMaxSteps: 1 },
    });
    await mismatchLoop.submitTask("Toggle Auto-Save", "voice");
    expect(mismatchExecuted.filter((c) => c.kind === "gui")).toHaveLength(0);

    // P2-2: if Hop 1 triggers HTTP 422 (disabling point schemas) and its text retry
    // returns not_in_crop, #runPointExclusionReask MUST NOT send a doomed 1280px re-ask call.
    const schema422Bodies: Record<string, unknown>[] = [];
    const schema422Model = new LiveModelClient({
      baseUrl: "https://example.com/v1",
      model: "qwen4-local",
      apiKey: "test",
      fetchFn: async (_url, init) => {
        if (typeof init?.body !== "string") throw new Error("Missing body");
        const body = JSON.parse(init.body) as Record<string, unknown>;
        schema422Bodies.push(body);
        if (schema422Bodies.length === 1) return response("click 400 400\n");
        if (body.response_format) {
          return new Response("Unsupported response_format", { status: 422 });
        }
        return response("not_in_crop\n");
      },
    });
    const schema422Loop = new LiveLoop({
      model: schema422Model,
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd: LiveCommand): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1010, finishedAt: 1020 };
        },
      },
      frames: frameSource,
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      clock: () => 1000,
      sleep: async () => {},
      params: { maxStepsPerTask: 1, fastBurstMaxSteps: 1 },
    });
    await schema422Loop.submitTask("Toggle Auto-Save", "voice");
    expect(schema422Model.supportsPointGrounding()).toBe(false);
    // Zero doomed #runPointExclusionReask call (none of the requests should include the exclusion prompt).
    const sawExclusionReask = schema422Bodies.some((b) =>
      JSON.stringify(b.messages ?? "").includes("Already checked and NOT found"),
    );
    expect(sawExclusionReask).toBe(false);
    // Only Hop 1 attempted the json_schema point call (HTTP 422); #runPointExclusionReask was skipped.
    const pointSchemaCalls = schema422Bodies.filter(
      (b) =>
        typeof b.response_format === "object" &&
        b.response_format !== null &&
        (b.response_format as { type?: string }).type === "json_schema",
    );
    expect(pointSchemaCalls).toHaveLength(1);
  });
});
