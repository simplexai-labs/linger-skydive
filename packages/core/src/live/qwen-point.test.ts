import { describe, expect, it } from "vitest";
import { isDirectLeftClick, LiveFrameStore } from "./frames.js";
import * as jpegCodec from "./jpeg-codec.js";
import { LiveModelClient } from "./model-client.js";
import type { ChatMessage } from "./types.js";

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
});
