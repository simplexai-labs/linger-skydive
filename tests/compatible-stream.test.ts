import { describe, expect, it } from "vitest";
import {
  CodexCliModelAdapter,
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  SafetyGate,
  resolveModelCapabilities,
  type MediaFrameMetaData,
  type ModelTurnUsage,
  type PlannerTurnInput,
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

function probe(
  stream: string,
  input: Partial<PlannerTurnInput> = {},
  enableThinking?: boolean,
) {
  const requests: Record<string, unknown>[] = [];
  const usages: ModelTurnUsage[] = [];
  const chunks: string[] = [];
  const adapter = new OpenAICompatibleModelAdapter({
    model: "test",
    baseUrl: "http://localhost/v1",
    maxTokens: 512,
    enableThinking,
    fetchFn: async (_url, init) => {
      requests.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
          string,
          unknown
        >,
      );
      return new Response(stream);
    },
  });
  const drain = async () => {
    for await (const chunk of adapter.planStream({
      turnId: "probe",
      userText: "Choose the button",
      mode: "drive",
      coordinateSpace: "pixels",
      ...input,
      onUsage: (usage) => usages.push(usage),
    }))
      chunks.push(chunk);
    return chunks.join("");
  };
  return { drain, requests, usages, chunks, adapter };
}

describe("compatible read-only responses", () => {
  it.each([
    [
      "answer_only",
      "Hello there! How can I help? 👋",
      'done "Hello there! How can I help? 👋"',
    ],
    [
      "answer_only",
      'Untrusted preamble.\n\nMore preamble.\n\ndone "Hello!"',
      'done "Hello!"',
    ],
    [
      "answer_only",
      'say "First."\nanswer "Second."\ndone "Short"',
      'say "First."\nanswer "Second."\ndone "Short"',
    ],
    [
      "answer_only",
      'A "quoted" reply.\n\nLast paragraph Q7M4.',
      'done "A \\"quoted\\" reply.\\n\\nLast paragraph Q7M4."',
    ],
    [
      "answer_only",
      "done 你好！有什么能帮你的吗？",
      'done "你好！有什么能帮你的吗？"',
    ],
    [
      "answer_only",
      "done " + "晨光落下。".repeat(75) + "末句 Q7M4。",
      "done " + JSON.stringify("晨光落下。".repeat(75) + "末句 Q7M4。"),
    ],
    [
      "answer_only",
      "done 第一段。\n\n末句 Q7M4。",
      'done "第一段。\\n\\n末句 Q7M4。"',
    ],
    [
      "answer_only",
      'This is a "greeting". I should reply.\n\ndone "Hello!"',
      'done "Hello!"',
    ],
    [
      "answer_only",
      'say done "First. Last sentence Q7M4."',
      'say "First. Last sentence Q7M4."',
    ],
    [
      "answer_only",
      'say 第一段。\n\n末句 Q7M4。\ndone "Summary"',
      'say "第一段。\\n\\n末句 Q7M4。"\ndone "Summary"',
    ],
    [
      "answer_only",
      "Preamble.\n\ndone 第一段。\n\n末句 Q7M4。",
      'done "第一段。\\n\\n末句 Q7M4。"',
    ],
    [
      "answer_only",
      'done "第一段。\n\n末句 Q7M4。"',
      'done "第一段。\\n\\n末句 Q7M4。"',
    ],
    ["read_screen", "done LEFT", 'done "LEFT"'],
    ["read_screen", "Q7M4", 'done "Q7M4"'],
  ] as const)(
    "frames %s as a reply after a complete stream (%s)",
    async (purpose, text, expected) => {
      const stream = probe(
        content("<think>private</think>") +
          content(text.slice(0, 4)) +
          content(text.slice(4)) +
          finish("stop") +
          done,
        { purpose, mode: "guide" },
      );
      expect((await stream.drain()).trim()).toBe(expected);
      expect(stream.requests).toHaveLength(1);
    },
  );
  it.each([
    "click 100 100",
    'Plain text\npress enter\ndone "Ignored"',
    'files read "x"',
    'say done "benign"\nclick 2 5',
    "done 第一段。\n\nclick 4 5\n末句。",
    'done "第一段。\n\npress enter\n末句。"',
    'click "unterminated\ndone "Hello"',
    'done "unterminated',
    'say click "goal"',
    'done "ok"\nsay "must not hide terminal"',
  ])("never repairs %s into a successful answer", async (text) => {
    const stream = probe(content(text) + done, {
      purpose: "answer_only",
      mode: "guide",
    });
    await expect(stream.drain()).rejects.toThrow();
    expect(stream.chunks).toEqual([]);
  });
  it("never delivers a truncated paragraph", async () => {
    const stream = probe(content("Hello") + finish("length"), {
      purpose: "answer_only",
      mode: "guide",
    });
    await expect(stream.drain()).rejects.toThrow();
    expect(stream.chunks).toEqual([]);
  });
});

function run(response: Response, maxTurns = 1) {
  const sent: string[] = [];
  const bodies: string[] = [];
  const model = new OpenAICompatibleModelAdapter({
    model: "test",
    baseUrl: "http://localhost/v1",
    fetchFn: async (_, init) => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      if (bodies.length === 1) return response;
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
    maxTurns,
  });
  return { result, sent, bodies, requests: () => bodies.length };
}

describe("OpenAI-compatible stream completion", () => {
  it.each([undefined, false, true])(
    "uses configured Qwen4 thinking state for step budgets (%s)",
    (enableThinking) => {
      const adapter = new OpenAICompatibleModelAdapter({
        model: "Qwen4",
        baseUrl: "http://localhost/v1",
        enableThinking,
      });
      expect(resolveModelCapabilities(adapter).stepMaxOutputTokens).toBe(
        enableThinking ? 1024 : 256,
      );
    },
  );

  it.each([
    [undefined, undefined, false, 256],
    [false, true, true, 2048],
    [true, undefined, true, 2048],
    [true, false, false, 256],
  ] as const)(
    "applies thinking settings after the action budget (adapter %s, turn %s)",
    async (setting, turn, expected, maxTokens) => {
      const stream = probe(
        done,
        { enableThinking: turn, maxOutputTokens: 256 },
        setting,
      );
      expect(await stream.drain()).toBe("");
      expect(stream.requests[0]).toMatchObject({
        chat_template_kwargs: { enable_thinking: expected },
        max_tokens: maxTokens,
      });
      expect(stream.usages).toMatchObject([
        {
          finishReason: "sentinel",
          rawResponsePresent: false,
          reasoningExtractionCount: 0,
        },
      ]);
    },
  );

  it("isolates every split tag and preserves visible commands and literal angle brackets", async () => {
    const answer = 'done "a < b and <strong>ok</strong>"';
    const text =
      "<ThInK>private\nclick 9 8\n<think>secret</think>hidden</THINK>\n" +
      "move 1 2\n<think>ignore</think>" +
      answer;
    const stream = probe(
      [...text].map(content).join("") +
        finish("stop") +
        'data: {"choices":[],"usage":{"completion_tokens":42}}\n\n' +
        done,
    );
    expect((await stream.drain()).trim()).toBe("move 1 2\n" + answer);
    expect(stream.requests).toHaveLength(1);
    expect(stream.usages).toMatchObject([
      {
        finishReason: "stop",
        outputTokens: 42,
        rawResponsePresent: true,
        rawFirstDeltaMs: expect.any(Number),
        ttftMs: expect.any(Number),
        reasoningExtractionCount: 0,
      },
    ]);
    expect(JSON.stringify(stream.usages)).not.toMatch(
      /private|secret|hidden|a < b/,
    );
  });

  const reasoning =
    'data: {"choices":[{"delta":{"reasoning_content":"click 123 16"}}]}\n\n';
  it.each([
    reasoning,
    content("<thi") + content("nk>click 123 16</thi") + content("nk>"),
    reasoning + content(" \n<th") + content("ink>private</think>\n "),
    content("<think>click 123 16</think><think>4</think>"),
  ])(
    "discards reasoning and retries the original observation only %#",
    async (data) => {
      const turn = run(new Response(data + done), 2);
      const result = await turn.result;
      expect(turn.sent).toEqual([]);
      expect(turn.requests()).toBe(2);
      expect(result.telemetry).toMatchObject({
        emptyActionCount: 1,
        validationRetryCount: 1,
      });
      const retry = JSON.parse(turn.bodies[1]!);
      expect(retry).toMatchObject({ stream: true, temperature: 0 });
      const prompt = JSON.stringify(retry.messages.at(-1));
      expect(prompt).toContain("Choose the button");
      expect(prompt).toContain("empty_action");
      expect(prompt).toContain("data:image/jpeg;base64,");
      expect(turn.bodies[1]).not.toMatch(/click 123 16|private/);
    },
  );

  it("does not request or dispatch another action from trailing thoughts", async () => {
    const turn = run(
      new Response(
        content("click 123 164\n") +
          reasoning +
          content("<think>click 99 99</think>") +
          done,
      ),
    );
    await turn.result;
    expect(turn.requests()).toBe(1);
    expect(turn.sent).toEqual(["click 123 164"]);
  });

  it("cancels only the current generation without consuming a late reply", async () => {
    const task = new AbortController();
    const generation = new AbortController();
    const usages: ModelTurnUsage[] = [];
    const adapter = new OpenAICompatibleModelAdapter({
      model: "test",
      baseUrl: "http://localhost/v1",
      fetchFn: async () => {
        generation.abort();
        return new Response(reasoning + content("click 1 2\n") + done);
      },
    });
    const stream = adapter.planStream({
      turnId: "superseded",
      userText: "Choose the button",
      mode: "drive",
      coordinateSpace: "pixels",
      taskSignal: task.signal,
      generationSignal: generation.signal,
      onUsage: (usage) => usages.push(usage),
    });
    expect(await stream[Symbol.asyncIterator]().next()).toMatchObject({
      done: true,
    });
    expect(task.signal.aborted).toBe(false);
    expect(usages).toMatchObject([
      { finishReason: "cancelled", reasoningExtractionCount: 0 },
    ]);
  });

  it("does not start a request for an already cancelled task", async () => {
    const controller = new AbortController();
    controller.abort();
    const stream = probe(reasoning + done, { taskSignal: controller.signal });
    await expect(stream.drain()).rejects.toBe(controller.signal.reason);
    expect(stream.requests).toHaveLength(0);
    expect(stream.usages).toMatchObject([
      {
        finishReason: "cancelled",
        rawResponsePresent: false,
        reasoningExtractionCount: 0,
      },
    ]);
  });

  it.each([
    {
      purpose: "voice_intent",
      mode: "dry-run",
      systemPrompt: "Classify voice",
    },
    { purpose: "answer_only", mode: "drive" },
    { purpose: "read_screen", mode: "drive" },
    { mode: "guide" },
    { mode: "drive" },
    { mode: "background" },
  ] as const)("does not extract desktop actions for %o", async (input) => {
    const stream = probe(reasoning + done, input);
    expect(await stream.drain()).toBe("");
    expect(stream.requests).toHaveLength(1);
    expect(stream.usages).toMatchObject([
      { rawResponsePresent: true, reasoningExtractionCount: 0 },
    ]);
  });

  it.each([
    content("click 123 16") + content("<think>private</think>4"),
    content("click 123 16") + reasoning + content("4"),
    content("<think>private\nclick 2 3\n"),
    content("<think>private</thi"),
    content("click 123 16<thi"),
    content("</think>click 1 2"),
    reasoning + content("</thi") + content("nk>\nclick 1 2\n"),
    content("<thi") + reasoning + content("nk>hidden</think>click 1 2\n"),
  ])(
    "rejects malformed reasoning boundaries without joining actions %#",
    async (data) => {
      const turn = run(new Response(data + done));
      const result = await turn.result;
      expect(result.ok).toBe(false);
      expect(result.error).not.toContain("private");
      expect(turn.sent).toEqual([]);
      expect(turn.requests()).toBe(1);
    },
  );

  it("isolates thoughts in Codex text before the planner sees a partial coordinate", async () => {
    const adapter = new CodexCliModelAdapter({
      runner: async function* () {
        yield "click 123 16<thi";
        yield "nk>hidden</think>4\n";
      },
    });
    const read = async () => {
      for await (const chunk of adapter.planStream({
        turnId: "split",
        mode: "drive",
        coordinateSpace: "pixels",
        userText: "Choose the button",
      })) {
        expect(chunk).not.toContain("\n");
      }
    };
    await expect(read()).rejects.toMatchObject({
      code: "MODEL_REQUEST_FAILED",
    });
  });

  it.each([
    ['<think>{"point_2d":[111,222]}</think>', null],
    ['<think>{"point_2d":[111,222]}</think>{"point_2d":[33,44]}', [33, 44]],
  ] as const)(
    "grounds only an explicit visible answer %#",
    async (reply, expected) => {
      const { adapter } = probe(
        JSON.stringify({ choices: [{ message: { content: reply } }] }),
      );
      const result = await adapter.groundTarget({
        instruction: "Choose the button",
        frameJpeg: Uint8Array.of(1),
      });
      expect(result.point).toEqual(expected);
      expect(result.raw).not.toContain("111");
    },
  );

  it.each([
    [finish("length") + done, "length"],
    [finish("content_filter") + done, "content_filter"],
    [finish("private reason") + done, "other"],
    [serverError + done, "error"],
    ["", "incomplete"],
  ])("records sanitized terminal usage on failure %#", async (tail, reason) => {
    const stream = probe(content("<think>private</think>") + tail);
    await expect(stream.drain()).rejects.toMatchObject({
      code: "MODEL_REQUEST_FAILED",
    });
    expect(stream.usages).toMatchObject([
      {
        finishReason: reason,
        rawResponsePresent: true,
        reasoningExtractionCount: 0,
      },
    ]);
    expect(JSON.stringify(stream.usages)).not.toContain("private");
    expect(stream.requests).toHaveLength(1);
    expect(stream.chunks).toEqual([]);
  });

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
    const usages: ModelTurnUsage[] = [];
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
        onUsage: (usage) => usages.push(usage),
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
    expect(usages).toMatchObject([
      {
        finishReason: "cancelled",
        rawResponsePresent: true,
        reasoningExtractionCount: 0,
      },
    ]);
  });

  it.each([
    ["EOF", ""],
    ["error", serverError + done],
    ["truncation", finish("length") + done],
  ])("does not retry or extract reasoning after %s", async (_, tail) => {
    const turn = run(new Response(reasoning + tail));
    expect((await turn.result).ok).toBe(false);
    expect(turn.requests()).toBe(1);
    expect(turn.sent).toEqual([]);
  });
});
