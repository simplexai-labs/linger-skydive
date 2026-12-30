import { describe, expect, it } from "vitest";
import { isDirectLeftClick } from "./frames.js";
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
const pointGrounding = { goal: "Click Save", width: 1280, height: 720 };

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
        max_tokens: 64,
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
    ['{"x":10,"y":20,"action":"click"}', "stop"],
  ])(
    "does not dispatch unsafe or incomplete coordinates %s (%s)",
    async (raw, finish) => {
      await expect(setup(() => response(raw, finish)).call()).rejects.toThrow(
        "Invalid or incomplete point response",
      );
    },
  );
  it("only describes the crop coordinate system in a crop request", async () => {
    const { call, bodies } = setup(() => response('{"x":15,"y":50}'));
    await call(true);
    const prompt = (bodies[0]?.messages as ChatMessage[])[0]!.content;
    expect(prompt).toContain("on the crop");
    expect(prompt).not.toMatch(/full screenshot/i);
  });

  it("returns control to the planner on a full-frame miss and distinguishes both crop outcomes", async () => {
    const missing = setup(() => response('{"x":-1,"y":-1}'));
    expect((await missing.call()).content.trim()).toBe("noop");
    expect((await missing.call(true)).content.trim()).toBe("not_in_crop");
    const conflict = setup(() => response('{"x":-2,"y":-2}'));
    expect((await conflict.call(true)).content).toMatch(/^mismatch /);
  });
});
