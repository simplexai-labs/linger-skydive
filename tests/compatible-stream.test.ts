import { describe, expect, it } from "vitest";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  SafetyGate,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

const done = "data: [DONE]\n\n";
const serverError = 'data: {"error":{"message":"private error detail"}}\n\n';
const content = (text: string) =>
  "data: " +
  JSON.stringify({ choices: [{ delta: { content: text } }] }) +
  "\n\n";
const finish = (reason: string) =>
  "data: " +
  JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] }) +
  "\n\n";

function run(response: Response, extraction?: object) {
  const sent: string[] = [];
  let requests = 0;
  const model = new OpenAICompatibleModelAdapter({
    model: "test",
    baseUrl: "http://localhost/v1",
    fetchFn: async () => {
      requests++;
      if (requests === 1) return response;
      if (extraction && requests === 2) return Response.json(extraction);
      return new Response(content('done "finished"') + done);
    },
  });
  const composition = new MultiDisplayComposition();
  const frameRing = new FrameRing(2);
  const frame: MediaFrameMetaData = {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width: 800,
    height: 600,
    scale: 1,
    active_display_rect: [0, 0, 800, 600],
    displays: [],
    cursor: { x: 10, y: 20 },
    capture_monotonic_ms: 100,
  };
  composition.updateFromMeta(frame);
  frameRing.pushMeta(frame);
  frameRing.pushJpeg(frame.seq, Date.now(), new Uint8Array([1]));
  const planner = new PlannerLoop({
    model,
    composition,
    frameRing,
    fence: new DisplayFrameFence(composition),
    safetyGate: new SafetyGate(),
    awaitCommandResults: false,
    sink: {
      sendLabelUpdated() {},
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendConfirmRequest() {},
      sendSay() {},
      sendInkClear() {},
      sendInkDraw() {},
      sendCommands(data) {
        sent.push(...data.cmds.map((cmd) => cmd.line));
        return true;
      },
    },
  });
  const result = planner.runTurn({
    userText: "Choose the button",
    mode: "drive",
    coordinateSpace: "pixels",
    maxTurns: 1,
  });
  return { result, sent, requests: () => requests };
}

describe("OpenAI-compatible stream completion", () => {
  it.each([
    ["EOF", ""],
    ["server error", serverError + done],
    ["named error event", "event: error\ndata: {}\n\n" + done],
    ["empty error event", "event: error\n\n" + done],
    ["choice error", 'data: {"choices":[{"error":{"code":500}}]}\n\n' + done],
    ["invalid JSON", "data: {private error detail\n\n" + done],
    ["truncation", finish("length") + done],
    ["content filter", finish("content_filter") + done],
    ["late error", finish("stop") + serverError + done],
    ["text after stop", finish("stop") + content("4") + done],
  ])("does not dispatch an unterminated coordinate on %s", async (_, tail) => {
    const turn = run(new Response(content("click 123 16") + tail));
    const result = await turn.result;
    expect(turn.sent).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain("private error detail");
    expect(turn.requests()).toBe(1);
  });

  it.each([
    ["sentinel", done],
    ["sentinel immediately before EOF", done.trimEnd()],
    ["stop", finish("stop")],
    ["stop and sentinel", finish("stop") + done],
  ])("accepts a final command without a newline after %s", async (_, tail) => {
    const turn = run(
      new Response(content("click 123 16") + content("4") + tail),
    );
    await turn.result;
    expect(turn.sent).toEqual(["click 123 164"]);
  });

  it("streams split UTF-8 intact and accepts usage after a successful stop", async () => {
    const encoded = new TextEncoder().encode(
      content('done "完成"') +
        finish("stop") +
        'data: {"choices":[],"usage":{"completion_tokens":5}}\r\n\r\n' +
        done,
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const turn = run(new Response(body));
    expect(await turn.result).toMatchObject({ ok: true, doneSummary: "完成" });
    expect(turn.sent).toEqual([]);
    expect(turn.requests()).toBe(1);
  });

  it("streams a complete line before EOF and drops the partial next line", async () => {
    const channel = new TransformStream<Uint8Array, Uint8Array>();
    const writer = channel.writable.getWriter();
    const turn = run(new Response(channel.readable));
    const bytes = new TextEncoder().encode(
      ': heartbeat\r\n\r\ndata: {"choices":\r\ndata: [{"delta":{"content":"click 123 16"}}]}\r\n\r\n' +
        content("4\nclick 200 17"),
    );
    for (let i = 0; i < bytes.length; i += 7) {
      await writer.write(bytes.slice(i, i + 7));
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(turn.sent).toEqual(["click 123 164"]);
    await writer.close();
    expect((await turn.result).ok).toBe(false);
    expect(turn.sent).toEqual(["click 123 164"]);
    expect(turn.requests()).toBe(1);
  });

  it("cancels an idle response when a partial command is interrupted", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(content("click 123 16")));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    const adapter = new OpenAICompatibleModelAdapter({
      model: "test",
      baseUrl: "http://localhost/v1",
      fetchFn: async () => response,
    });
    const abort = new AbortController();
    const chunks = adapter.planStream(
      {
        userText: "Choose the button",
        turnId: "interrupt",
        mode: "drive",
        coordinateSpace: "pixels",
      },
      abort.signal,
    );
    const stream = chunks[Symbol.asyncIterator]();
    expect(await stream.next()).toMatchObject({ value: "click 123 16" });
    const next = stream.next();
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort();
    expect(cancelled).toBe(true);
    await expect(next).rejects.toBe(abort.signal.reason);
  });

  const reasoning =
    'data: {"choices":[{"delta":{"reasoning_content":"click 123 16"}}]}\n\n';
  const extraction = { choices: [{ message: { content: "click 123 16" } }] };
  it.each([
    ["EOF", ""],
    ["error", serverError + done],
    ["truncation", finish("length") + done],
  ])("does not retry or extract reasoning after %s", async (_, tail) => {
    const turn = run(new Response(reasoning + tail), extraction);
    expect((await turn.result).ok).toBe(false);
    expect(turn.requests()).toBe(1);
    expect(turn.sent).toEqual([]);
  });

  it("rejects a truncated non-streaming extraction", async () => {
    const turn = run(new Response(reasoning + done), {
      choices: [{ ...extraction.choices[0], finish_reason: "length" }],
    });
    expect((await turn.result).ok).toBe(false);
    expect(turn.sent).toEqual([]);
    expect(turn.requests()).toBe(2);
  });
});
