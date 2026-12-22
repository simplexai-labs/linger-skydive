import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CanvasReplacement,
  CodexAppServerClient,
  CodexCliModelAdapter,
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  closeAllCodexAppServers,
  getSharedCodexAppServer,
  resolveCodexAppServerLaunchSpec,
  type ComputerCommandsData,
  type JsonRpcMessage,
  type PlannerTurnInput,
} from "../index.js";

const processes = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  ...processes,
}));

const input: PlannerTurnInput = {
  turnId: "task",
  userText: "Select the icon",
  mode: "drive",
  coordinateSpace: "pixels",
  frameJpeg: new Uint8Array([1, 2, 3]),
};

function nextTick() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function connected(
  defer?: string,
  model = "gpt-6.3-astra",
  selectedModel = model,
) {
  let delayed: JsonRpcMessage | undefined;
  const sent: JsonRpcMessage[] = [];
  let receive!: (message: JsonRpcMessage) => void;
  let thread = 0;
  let turn = 0;
  const client = new CodexAppServerClient(
    {
      send(msg) {
        const request: JsonRpcMessage = msg;
        sent.push(request);
        if (request.id === undefined || !request.method) return;
        const result =
          request.method === "thread/start"
            ? { thread: { id: "t" + ++thread }, model: selectedModel }
            : request.method === "turn/start"
              ? { turn: { id: "a" + ++turn } }
              : request.method === "turn/steer"
                ? { turnId: "a" + turn }
                : {};
        const reply = { id: request.id, result };
        if (request.method === defer && !delayed) delayed = reply;
        else receive(reply);
      },
      onMessage(handler) {
        receive = handler;
      },
      onClose() {},
      stderrTail() {
        return "";
      },
      close() {},
    },
    new Set(),
  );
  const adapter = new CodexCliModelAdapter({
    model,
    appServerClient: client,
  });
  function emit(method: string, params: Record<string, unknown> = {}) {
    receive({
      method,
      params: { threadId: "t" + thread, turnId: "a" + turn, ...params },
    });
  }
  const item = { type: "agentMessage", phase: "final_answer", id: "answer" };
  return {
    adapter,
    sent,
    emit,
    item,
    reply() {
      if (!delayed) throw new Error("Expected a deferred request");
      receive(delayed);
    },
    async begin(signal: AbortSignal) {
      const stream = adapter.planStream(input, signal)[Symbol.asyncIterator]();
      const before = turn;
      const first = stream.next();
      await nextTick();
      expect(turn).toBe(before + 1);
      return { first, stream };
    },
    finish(text: string) {
      emit("item/completed", { item: { ...item, text } });
      emit("turn/completed", { turn: { id: "a" + turn, status: "completed" } });
    },
  };
}

describe("Codex observation prefixes", () => {
  it("rotates on a memory task or observation purpose change even with one shared signal", async () => {
    const { adapter, sent, emit, finish, item } = connected();
    const task = new AbortController();
    const onUsage = vi.fn();
    for (const step of [
      { memoryTaskId: 31 },
      { memoryTaskId: 32 },
      { memoryTaskId: 32, purpose: "read_screen" as const },
    ]) {
      const pending = adapter.planStream(
        { ...input, ...step, onUsage },
        task.signal,
      );
      const stream = pending[Symbol.asyncIterator]();
      const first = stream.next();
      await nextTick();
      emit("item/started", { item });
      emit("thread/tokenUsage/updated", {
        turnId: "earlier",
        tokenUsage: { last: { inputTokens: 50, cachedInputTokens: 20 } },
      });
      emit("thread/tokenUsage/updated", {
        tokenUsage: { total: { inputTokens: 1000, cachedInputTokens: 800 } },
      });
      finish("done");
      await first;
      await stream.next();
    }
    adapter.release(task.signal);
    await nextTick();
    expect(
      sent
        .filter((m) => m.method === "turn/start")
        .map((m) => m.params?.threadId),
    ).toEqual(["t1", "t2", "t3"]);
    expect(sent.filter((m) => m.method === "thread/unsubscribe")).toHaveLength(
      3,
    );
    expect(
      sent.filter((m) => m.method === "thread/start").at(-1)?.params
        ?.baseInstructions,
    ).toContain("Never operate the computer");
    expect(onUsage).toHaveBeenCalledTimes(3);
    for (const [usage] of onUsage.mock.calls) {
      expect(usage).not.toHaveProperty("cachedInputTokens");
      expect(usage).not.toHaveProperty("inputTokens");
    }
  });

  it("seeds each fresh thread once, sends later instructions and accounts only the last turn", async () => {
    const { adapter, sent, emit, finish, item } = connected();
    const task = new AbortController();
    const onUsage = vi.fn();
    const history = [
      { assistantLines: "click 22 15 left", outcome: "prior result" },
    ];
    for (const i of [1, 2, 3]) {
      const pending = adapter.planStream(
        {
          ...input,
          turnId: "turn-" + i,
          turnNumber: i,
          userText: "current request " + i,
          frameJpeg: new Uint8Array([i]),
          compactedSummary: "folded summary",
          history,
          axElements: {
            target_bundle_id: "test",
            target_pid: 1,
            table_id: "current",
            frame_seq: i,
            truncated: false,
            elements: [
              {
                n: 1,
                role: "AXButton",
                name: "full control",
                bounds: [0, 0, 20, 15],
                actions: ["AXPress"],
              },
            ],
          },
          axRendered: {
            body: "only changed rows",
            headerSuffix: "delta",
            isDelta: true,
          },
          executedLinesReceipt: "accepted batch",
          forceThreadRotation: i === 3,
          onUsage,
        },
        task.signal,
      );
      const stream = pending[Symbol.asyncIterator]();
      const first = stream.next();
      await nextTick();
      emit("item/started", { item });
      emit("thread/tokenUsage/updated", {
        tokenUsage: {
          total: { inputTokens: 9999, cachedInputTokens: 8888 },
          last: { inputTokens: 30, cachedInputTokens: i, outputTokens: 2 },
        },
      });
      finish("done");
      await first;
      await stream.next();
    }
    adapter.release(task.signal);
    const turns = sent.filter((request) => request.method === "turn/start");
    expect(turns.map((turn) => turn.params?.threadId)).toEqual([
      "t1",
      "t1",
      "t2",
    ]);
    for (const [index, turn] of turns.entries()) {
      const body = JSON.stringify(turn.params?.input);
      expect(body).toContain("current request " + (index + 1));
      expect(body.match(/data:image/g)).toHaveLength(1);
      if (index === 1) {
        expect(body).not.toMatch(/folded summary|prior result|full control/);
        expect(body).toContain("accepted batch");
        expect(body).toContain("only changed rows");
      } else {
        expect(body).toContain("full control");
        expect(body).not.toContain("only changed rows");
        expect(body.indexOf("folded summary")).toBeLessThan(
          body.indexOf("prior result"),
        );
        expect(body.indexOf("prior result")).toBeLessThan(
          body.indexOf("data:image"),
        );
      }
      expect(onUsage).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          inputTokens: 30,
          cachedInputTokens: index + 1,
          outputTokens: 2,
        }),
      );
    }
  });
});

describe("Backpressure from the Codex CLI", () => {
  it("reports a 429 once and consumes the original turn without resending input", async () => {
    const { adapter, emit, finish, sent, item } = connected();
    const onRateLimited = vi.fn();
    const onProviderRetry = vi.fn();
    const stream = adapter.planStream(
      { ...input, onRateLimited, onProviderRetry },
      new AbortController().signal,
    );
    const streamed = stream[Symbol.asyncIterator]();
    const first = streamed.next();
    await nextTick();
    const retry = {
      willRetry: true,
      error: {
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
      },
    };
    emit("error", { ...retry, turnId: "previous" });
    emit("error", {
      willRetry: true,
      error: { message: "received 429 of 1024 bytes" },
    });
    emit("error", { willRetry: true, error: { httpStatusCode: 503 } });
    emit("error", { willRetry: true, error: { message: "network error" } });
    await nextTick();
    expect(onProviderRetry).toHaveBeenCalledTimes(1);
    expect(onRateLimited).not.toHaveBeenCalled();
    emit("error", retry);
    emit("error", retry);
    emit("item/started", { item });
    finish("done");
    expect((await first).value).toContain("done");
    expect((await streamed.next()).done).toBe(true);
    expect(onRateLimited).toHaveBeenCalledTimes(1);
    expect(sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
  });
});

describe("Codex read-only answers", () => {
  it.each(["gpt-6.1-terra", "gpt-6.3-astra"])(
    "answers without desktop tools or visual context on %s",
    async (model) => {
      const { adapter, sent, emit, item, finish } = connected(undefined, model);
      const onUsage = vi.fn();
      const onProviderRetry = vi.fn();
      const pending = adapter.planStream(
        {
          ...input,
          frameJpeg: undefined,
          purpose: "answer_only",
          userText: "89+89",
          mode: "guide",
          onUsage,
          onProviderRetry,
        },
        new AbortController().signal,
      );
      const stream = pending[Symbol.asyncIterator]();
      const first = stream.next();
      await nextTick();
      const start = sent.find((m) => m.method === "thread/start")?.params;
      expect(start).toMatchObject({
        model,
        dynamicTools: [],
        environments: [],
        allowProviderModelFallback: false,
        baseInstructions: expect.stringContaining('done "the answer"'),
      });
      expect(JSON.stringify(start)).not.toContain("89+89");
      emit("error", { willRetry: true, error: { httpStatusCode: 503 } });
      emit("item/started", { item });
      finish('done "178"');
      expect((await first).value?.trim()).toBe('done "178"');
      expect((await stream.next()).done).toBe(true);
      expect(onUsage).toHaveBeenCalledWith(
        expect.objectContaining({ ttftMs: expect.any(Number) }),
      );
      expect(onProviderRetry).toHaveBeenCalledOnce();
      expect(
        sent.filter((m) => m.method === "thread/unsubscribe"),
      ).toHaveLength(1);
    },
  );

  it.each(["failed", "completed"] as const)(
    "never shows an unsealed prefix or inline reasoning (%s)",
    async (status) => {
      const { adapter, emit, item } = connected(undefined, "gpt-6.1-terra");
      const pending = adapter.planStream(
        {
          ...input,
          frameJpeg: undefined,
          purpose: "answer_only",
          mode: "guide",
          userText: "hi",
        },
        new AbortController().signal,
      );
      const stream = pending[Symbol.asyncIterator]();
      const first = stream.next();
      await nextTick();
      emit("item/started", { item });
      const text = "<think>private</think>\nHi there!";
      emit("item/agentMessage/delta", {
        itemId: item.id,
        delta: text.slice(0, 6),
      });
      emit("item/completed", { item: { ...item, text } });
      emit("turn/completed", { turn: { id: "a1", status } });
      if (status === "failed") await expect(first).rejects.toThrow();
      else expect((await first).value).toBe('done "Hi there!"');
      await stream.return?.(undefined);
    },
  );

  it.each(["other", ""])(
    "refuses an unverified Terra selection before sending the desktop (%s)",
    async (actual) => {
      const { adapter, sent } = connected(undefined, "gpt-6.1-terra", actual);
      const task = new AbortController();
      const pending = adapter.planStream(input, task.signal);
      const stream = pending[Symbol.asyncIterator]();
      const failure = expect(stream.next()).rejects.toThrow(/did not select/);
      await nextTick();
      task.abort();
      await failure;
      expect(sent[0]?.params?.allowProviderModelFallback).toBe(false);
      expect(sent.some((m) => m.method === "turn/start")).toBe(false);
    },
  );
});

describe("Codex tool fallback", () => {
  it("excludes commentary when the model returns text without using the tool", async () => {
    const { begin, emit, item, finish } = connected(undefined, "codex-cli");
    const { first, stream } = await begin(new AbortController().signal);
    const note = { ...item, id: "note", phase: "commentary" };
    emit("item/started", { item: note });
    emit("item/agentMessage/delta", { itemId: note.id, delta: "press tab\n" });
    emit("item/completed", { item: { ...note, text: "press tab\n" } });
    emit("item/started", { item });
    emit("item/agentMessage/delta", { itemId: item.id, delta: 'done "ok"' });
    finish('done "ok"');
    expect((await first).value).toBe('done "ok"\n');
    expect((await stream.next()).done).toBe(true);
  });

  it.each(["commentary", "final_answer"])(
    "does not accept an unfinished %s as commands",
    async (phase) => {
      const { begin, emit, item } = connected(undefined, "codex-cli");
      const { first } = await begin(new AbortController().signal);
      emit("item/started", { item: { ...item, phase } });
      emit("item/agentMessage/delta", { itemId: item.id, delta: "press tab" });
      emit("turn/completed", { turn: { id: "a1", status: "completed" } });
      expect((await first).done).toBe(true);
    },
  );

  it("preserves unphased delta fallback for older servers", async () => {
    const { begin, emit } = connected(undefined, "codex-cli");
    const { first, stream } = await begin(new AbortController().signal);
    emit("item/agentMessage/delta", { delta: "press " });
    emit("item/agentMessage/delta", { delta: "tab" });
    emit("turn/completed", { turn: { id: "a1", status: "completed" } });
    expect((await first).value).toBe("press tab\n");
    expect((await stream.next()).done).toBe(true);
  });
});

describe("Astra command transport", () => {
  it("keeps visible references without duplicating clipped or repeated AX cells", async () => {
    const { adapter, sent, emit, item, finish } = connected();
    const entry = {
      n: 7,
      role: "AXButton",
      name: "Visible",
      actions: ["AXPress"],
      bounds: [110, 30, 40, 20],
    } as const;
    const task = new AbortController();
    const pending = adapter.planStream(
      {
        ...input,
        frameMeta: {
          seq: 1,
          frame_gen: 1,
          display_id: 1,
          width: 200,
          height: 100,
          scale: 1,
          active_display_rect: [100, 20, 200, 100],
          displays: [],
          cursor: { x: 110, y: 30 },
        },
        axElements: {
          target_bundle_id: "test",
          target_pid: 1,
          table_id: "test",
          frame_seq: 1,
          truncated: false,
          elements: [
            { ...entry, n: 2, name: "Hidden", bounds: [110, 120, 40, 0] },
            { ...entry, n: 3, name: "Other screen", bounds: [20, 30, 40, 20] },
            entry,
            { ...entry, n: 8 },
            { ...entry, n: 10, name: "Distinct", bounds: [210, 30, 40, 20] },
          ],
        },
      },
      task.signal,
    );
    const stream = pending[Symbol.asyncIterator]();
    const first = stream.next();
    await nextTick();
    const user = JSON.stringify(
      sent.find((msg) => msg.method === "turn/start")?.params,
    );
    expect(user).toContain("#7 AXButton");
    expect(user).toContain("#10 AXButton");
    expect(user).not.toMatch(/Hidden|Other screen|#8 AXButton/);
    emit("item/started", { item });
    finish('done "Checked"');
    await first;
    await stream.next();
    adapter.release(task.signal);
  });

  it.each([
    [0, true],
    [6, false],
  ] as const)(
    "measures uniform row spacing in desktop points (shift=%i)",
    async (shift, uniform) => {
      const { adapter, sent, emit, item, finish } = connected();
      const task = new AbortController();
      const pending = adapter.planStream(
        {
          ...input,
          frameMeta: {
            seq: 1,
            frame_gen: 1,
            display_id: 1,
            width: 200,
            height: 170,
            scale: 2,
            active_display_rect: [0, 0, 400, 340],
            displays: [],
            cursor: { x: 60, y: 45 },
          },
          axElements: {
            target_bundle_id: "test",
            target_pid: 1,
            table_id: "first",
            frame_seq: 1,
            truncated: false,
            elements: Array.from({ length: 6 }, (_, i) => ({
              n: i + 1,
              role: "AXButton",
              name: "Item",
              bounds: [
                120,
                10 + i * 53 + (i === 2 ? shift : 0),
                90,
                22,
              ] as const,
              actions: ["AXPress"],
            })),
          },
        },
        task.signal,
      );
      const stream = pending[Symbol.asyncIterator]();
      const first = stream.next();
      await nextTick();
      const payload = JSON.stringify(
        sent.find((m) => m.method === "turn/start")?.params,
      );
      expect(payload.includes("53 desktop points apart")).toBe(uniform);
      emit("item/started", { item });
      finish('done "Checked"');
      await first;
      await stream.next();
      adapter.release(task.signal);
    },
  );

  it.each(["gpt-6.3-astra", "gpt-6.2-sol"])(
    "prepares %s with no user data and delivers only identified final deltas before completion",
    async (model) => {
      const { adapter, sent, emit, item, begin, finish } = connected(
        undefined,
        model,
      );
      adapter.prepare(input);
      await nextTick();
      expect(sent.map((m) => m.method)).toEqual(["thread/start"]);
      expect(sent[0]?.params).toMatchObject({
        model,
        dynamicTools: [],
        environments: [],
        ephemeral: true,
        allowProviderModelFallback: false,
        sandbox: "read-only",
        approvalPolicy: "never",
        config: {
          web_search: "disabled",
          skills: { include_instructions: false },
          model_reasoning_effort: "low",
        },
      });
      expect(JSON.stringify(sent)).not.toContain(input.userText);
      const task = new AbortController();
      const { first, stream } = await begin(task.signal);
      emit("item/started", {
        item: { ...item, phase: "commentary", id: "note" },
      });
      emit("item/agentMessage/delta", {
        itemId: "note",
        delta: "click 999 999\n",
      });
      emit("item/started", { item });
      emit("item/agentMessage/delta", {
        itemId: "answer",
        turnId: "old",
        delta: "click 40 40\n",
      });
      emit("item/agentMessage/delta", {
        itemId: "answer",
        turnId: undefined,
        delta: "click 50 50\n",
      });
      emit("item/agentMessage/delta", {
        itemId: "answer",
        delta: "click 42 37\n",
      });
      expect(await first).toEqual({ value: "click 42 37\n", done: false });
      finish("click 42 37\npress tab");
      expect(await stream.next()).toEqual({
        value: "press tab\n",
        done: false,
      });
      expect((await stream.next()).done).toBe(true);
      const next = await begin(task.signal);
      emit("item/started", { item });
      emit("turn/completed", { turn: { id: "a1", status: "completed" } });
      finish('done "Selected"');
      expect((await next.first).value).toBe('done "Selected"\n');
      expect((await next.stream.next()).done).toBe(true);
      adapter.release(task.signal);
      const other = new AbortController();
      const last = await begin(other.signal);
      other.abort();
      expect((await last.first).done).toBe(true);
      adapter.release(other.signal);
      await Promise.resolve();
      expect(
        sent
          .filter((m) => m.method === "turn/start")
          .map((m) => m.params?.threadId),
      ).toEqual(["t1", "t1", "t2"]);
      expect(
        sent
          .filter((m) => m.method === "thread/unsubscribe")
          .map((m) => m.params?.threadId),
      ).toEqual(["t1", "t2"]);
      expect(sent.find((m) => m.method === "turn/interrupt")?.params).toEqual({
        threadId: "t2",
        turnId: "a3",
      });
    },
  );

  it.each(["thread/start", "turn/start"])(
    "stops during %s and cleans up its late reply without touching the next task",
    async (method) => {
      const { adapter, sent, begin, emit, item, finish, reply } =
        connected(method);
      const task = new AbortController();
      const pending = adapter.planStream(input, task.signal);
      const first = pending[Symbol.asyncIterator]().next();
      await nextTick();
      task.abort();
      expect(await Promise.race([first, nextTick()])).toMatchObject({
        done: true,
      });

      const other = new AbortController();
      const next = await begin(other.signal);
      reply();
      await nextTick();
      expect(
        sent
          .filter((m) => m.method === "thread/unsubscribe")
          .map((m) => m.params?.threadId),
      ).toEqual(["t1"]);
      expect(
        sent.filter((m) => m.method === "turn/interrupt").map((m) => m.params),
      ).toEqual(
        method === "turn/start" ? [{ threadId: "t1", turnId: "a1" }] : [],
      );
      emit("item/started", { item });
      finish('done "New task"');
      expect((await next.first).value).toBe('done "New task"\n');
      expect((await next.stream.next()).done).toBe(true);
      adapter.release(other.signal);
    },
  );

  it.each([
    ["malformed suffix", false],
    ["failed receipt", false],
    ["failed receipt", true],
  ] as const)(
    "replans immediately after a %s with input-only wrapper=%s",
    async (fault, instrumented) => {
      const { adapter, sent, emit, item, finish, reply } =
        connected("turn/interrupt");
      if (instrumented) {
        const plan = adapter.planStream.bind(adapter);
        adapter.planStream = async function* (observation) {
          yield* plan(observation);
        };
      }
      const composition = new MultiDisplayComposition();
      const ring = new FrameRing();
      const commands: ComputerCommandsData[] = [];
      function capture(seq: number) {
        const meta = {
          seq,
          frame_gen: 1,
          display_id: 1,
          width: 800,
          height: 600,
          scale: 1,
          active_display_rect: [0, 0, 800, 600] as const,
          displays: [],
          cursor: { x: 20, y: 20 },
          capture_monotonic_ms: seq * 100,
        };
        composition.updateFromMeta(meta);
        ring.pushMeta(meta);
        ring.pushJpeg(seq, Date.now(), new Uint8Array([seq]));
      }
      capture(1);
      const planner = new PlannerLoop({
        model: adapter,
        safetyGate: new SafetyGate(),
        frameRing: ring,
        composition,
        fence: new DisplayFrameFence(composition),
        awaitCommandResults: true,
        turnTimeoutMs: 1500,
        sink: {
          sendLabelUpdated() {},
          sendSafetyStarted() {},
          sendSafetyFinished() {},
          sendConfirmRequest() {},
          sendSay() {},
          sendInkClear() {},
          sendInkDraw() {},
          sendCommands(data) {
            commands.push(data);
            return true;
          },
        },
      });
      const result = planner.runTurn({ ...input, maxTurns: 2 });
      await nextTick();
      expect(
        sent.find((m) => m.method === "thread/start")?.params?.dynamicTools,
      ).toEqual([]);
      emit("item/started", { item });
      const validPrefix = fault === "malformed suffix";
      emit("item/agentMessage/delta", {
        itemId: item.id,
        delta: validPrefix
          ? "press tab\ninvalid\npress space\n"
          : "press tab\n",
      });
      await nextTick();
      expect(commands.map((c) => c.cmds[0]?.line)).toEqual(["press tab"]);
      expect(sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
      planner.handleCommandResult({
        cmd_id: commands[0]!.cmd_id,
        ok: validPrefix,
        status: validPrefix ? "succeeded" : "error",
        completed_monotonic_ms: 150,
      });
      await nextTick();
      // A failed receipt can still mean the application changed.
      expect(sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
      capture(2);
      await nextTick();
      const starts = sent.filter((m) => m.method === "turn/start");
      expect(starts.map((m) => m.params?.threadId)).toEqual(["t1", "t2"]);
      if (validPrefix)
        expect(JSON.stringify(starts[1]?.params?.input)).toContain("press tab");
      reply();
      emit("item/started", { item });
      finish('done "Checked"');
      const finished = await result;
      // Replanning must still start after the fresh frame. A check alone
      // cannot turn a rejected Tab into a successful input receipt.
      expect(finished.ok).toBe(validPrefix);
      if (!validPrefix) expect(finished.errorCode).toBe("command_failed");
      expect(finished.records[0]?.executed).toBe(validPrefix);
      expect(finished.parseErrors).toHaveLength(validPrefix ? 1 : 0);
      expect(commands).toHaveLength(1);
    },
  );

  it.each([
    "valid",
    "no echo",
    "outside",
    "extra command",
    "line break",
    "old id",
    "empty update",
    "new task",
    "next frame",
    "takeover",
  ] as const)(
    "separates the stale answer from a single canvas correction (%s)",
    async (condition) => {
      const { adapter, sent, emit, item, finish } = connected(
        undefined,
        "gpt-6.2-sol",
      );
      const task = new AbortController(),
        generation = new AbortController();
      const frame = {
        seq: 1,
        display_id: 5,
        width: 800,
        height: 400,
        scale: 2,
        frame_gen: 9,
        active_display_rect: [-400, 0, 400, 200] as const,
        cursor: { x: 0, y: 0 },
        displays: [],
      };
      const next = { ...frame, seq: 2, replaced_surface_seq: 1 };
      const initialStream = adapter.planStream(
        {
          ...input,
          frameMeta: frame,
          visualFollow: true,
          turnNumber: 1,
          generationSignal: generation.signal,
        },
        task.signal,
      );
      const initial = initialStream[Symbol.asyncIterator]();
      const old = initial.next();
      await nextTick();
      const replacementFrame = new CanvasReplacement(
        next,
        [-350, 25, 300, 150],
        "canvas",
      );
      generation.abort(replacementFrame);
      expect((await old).done).toBe(true);
      expect(sent.some((s) => s.method === "turn/interrupt")).toBe(false);
      if (condition === "new task") {
        adapter.release(task.signal);
        await nextTick();
        expect(sent.find((s) => s.method === "turn/interrupt")?.params).toEqual(
          { threadId: "t1", turnId: "a1" },
        );
        return;
      }
      const updateStream = adapter.planStream(
        {
          ...input,
          frameMeta: condition === "next frame" ? { ...next, seq: 3 } : next,
          frameJpeg: new Uint8Array([4, 5, 6]),
          canvasReplacement: replacementFrame,
          turnNumber: 2,
        },
        task.signal,
      );
      const update = updateStream[Symbol.asyncIterator]();
      const first = update.next();
      await nextTick();
      const replacement = sent.find((s) => s.method === "turn/steer");
      const image = { type: "image", url: "data:image/jpeg;base64,BAUG" };
      if (condition === "next frame") {
        expect(replacement).toBeUndefined();
        expect(sent.filter((s) => s.method === "turn/start")).toHaveLength(2);
        task.abort();
        expect((await first).done).toBe(true);
        return;
      }
      expect(replacement?.params).toEqual({
        threadId: "t1",
        expectedTurnId: "a1",
        input: [image],
      });
      // An acknowledged update can still be followed by an old final answer.
      const stale = { ...item, id: "obsolete" };
      emit("item/completed", {
        item: { type: "userMessage", content: [{ ...image, url: "old" }] },
      });
      emit("item/started", { item: stale });
      emit("item/agentMessage/delta", {
        itemId: stale.id,
        delta: "click 140 130\n",
      });
      emit("item/completed", { item: { ...stale, text: "click 140 130\n" } });
      await nextTick();
      expect(await Promise.race([first, nextTick()])).toBeUndefined();
      if (condition === "takeover") {
        task.abort();
        expect((await first).done).toBe(true);
        expect(sent.some((s) => s.method === "turn/interrupt")).toBe(true);
        return;
      }
      emit("item/completed", {
        item: { ...stale, id: "obsolete-2", text: "click 80 80" },
      });
      if (condition !== "no echo")
        emit("item/completed", {
          item: { type: "userMessage", id: "fresh", content: [image] },
        });
      if (condition === "old id") {
        emit("item/started", { item: stale });
        await expect(first).rejects.toThrow(/identity/);
        return;
      }
      if (condition === "empty update") {
        emit("turn/completed", { turn: { id: "a1", status: "completed" } });
      } else {
        emit("item/started", { item });
        finish(
          condition === "line break"
            ? "click 300 200\nleft"
            : condition === "outside"
              ? "click 50 50"
              : condition === "extra command"
                ? "click 300 200\npress tab"
                : "click 300 200",
        );
      }
      if (condition === "no echo") {
        await expect(first).rejects.toThrow(/did not complete/);
        return;
      }
      if (condition !== "valid") {
        await expect(first).rejects.toThrow(/Updated answer|Turn ended/);
        expect(sent.filter((s) => s.method === "turn/start")).toHaveLength(1);
        return;
      }
      expect((await first).value).toBe("click 300 200\n");
      expect(sent.filter((s) => s.method === "turn/start")).toHaveLength(1);
      expect((await update.next()).done).toBe(true);
      adapter.release(task.signal);
    },
  );

  it("rejects a mismatched final item and never replays the prefix", async () => {
    const { emit, item, begin, finish } = connected();
    const { first, stream } = await begin(new AbortController().signal);
    emit("item/started", { item });
    emit("item/agentMessage/delta", { itemId: item.id, delta: "press ta" });
    expect((await first).value).toBe("press ta");
    finish("press return");
    await expect(stream.next()).rejects.toThrow(/Inconsistent/);
  });

  it("seals an unterminated line only at final item completion, before turn completion", async () => {
    const { emit, item, begin } = connected();
    const { first, stream } = await begin(new AbortController().signal);
    emit("item/started", { item });
    emit("item/agentMessage/delta", { itemId: item.id, delta: "press tab" });
    expect((await first).value).toBe("press tab");
    const delimiter = stream.next();
    expect(await Promise.race([delimiter, nextTick()])).toBeUndefined();
    emit("item/completed", { item: { ...item, text: "press tab" } });
    expect(await delimiter).toEqual({ value: "\n", done: false });
    const completion = stream.next();
    expect(await Promise.race([completion, nextTick()])).toBeUndefined();
    emit("turn/completed", { turn: { id: "a1", status: "failed" } });
    await expect(completion).rejects.toThrow(/turn failed/);
  });

  it("does not duplicate a delimiter that arrived in a delta", async () => {
    const { emit, item, begin, finish } = connected();
    const { first, stream } = await begin(new AbortController().signal);
    emit("item/started", { item });
    emit("item/agentMessage/delta", { itemId: item.id, delta: "press tab\n" });
    expect((await first).value).toBe("press tab\n");
    finish("press tab\n");
    expect((await stream.next()).done).toBe(true);
  });

  it("does not upload a cancelled input or interpret a tool on the text channel", async () => {
    const { adapter, sent, begin, emit } = connected();
    const cancelled = new AbortController();
    cancelled.abort();
    const stream = adapter.planStream(input, cancelled.signal);
    expect((await stream[Symbol.asyncIterator]().next()).done).toBe(true);
    expect(sent).toHaveLength(0);
    const { first } = await begin(new AbortController().signal);
    emit("item/started", {
      item: { type: "dynamicToolCall", tool: "skydive_commands" },
    });
    await expect(first).rejects.toThrow(/disallowed/);
    expect(sent.some((m) => m.method === "turn/interrupt")).toBe(true);
  });
});

function fakeServers() {
  const stalled = new Set<string>();
  const children: Array<{
    kill: () => void;
    receive: (msg: JsonRpcMessage) => void;
  }> = [];
  processes.execFile.mockImplementation(
    (
      _bin: string,
      args: string[],
      _opts: unknown,
      reply: (error: null, output: string) => void,
    ) => {
      reply(null, args[0] === "features" ? "shell_tool" : "[]");
      return {};
    },
  );
  processes.spawn.mockImplementation(() => {
    const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    const kill = vi.fn();
    const receive = (msg: JsonRpcMessage): void => {
      stdout.emit("data", JSON.stringify(msg) + "\n");
    };
    children.push({ kill, receive });
    const stdin = Object.assign(new EventEmitter(), {
      end() {},
      write(text: string) {
        const msg = JSON.parse(text) as JsonRpcMessage;
        if (!msg.method || msg.id === undefined || stalled.has(msg.method))
          return;
        const result =
          msg.method === "mcpServerStatus/list"
            ? { data: [] }
            : msg.method === "turn/start"
              ? { turn: { id: "active" } }
              : {};
        receive({ id: msg.id, result });
      },
    });
    return Object.assign(new EventEmitter(), { stdout, stdin, kill });
  });
  return { stalled, children };
}

describe("Shared Codex process lifetime", () => {
  const binary = "fixture-only";
  const params = {
    instructions: "Test",
    inputItems: [],
    textThreadId: "thread",
  };
  afterEach(() => {
    closeAllCodexAppServers();
    vi.useRealTimers();
    processes.execFile.mockReset();
    processes.execFileSync.mockReset();
    processes.spawn.mockReset();
  });

  it("isolates profiles during concurrent startup and warm reuse", async () => {
    fakeServers();
    const homeA = path.resolve("fixture-home-a");
    const homeB = path.resolve("fixture-home-b");
    const [a, b, same] = await Promise.all([
      getSharedCodexAppServer(binary, { CODEX_HOME: homeA }),
      getSharedCodexAppServer(binary, { CODEX_HOME: homeB }),
      getSharedCodexAppServer(binary, { CODEX_HOME: homeA }),
    ]);
    expect(a).toBe(same);
    expect(a).not.toBe(b);
    expect(await getSharedCodexAppServer(binary, { CODEX_HOME: homeB })).toBe(
      b,
    );
    expect(await getSharedCodexAppServer(binary, { CODEX_HOME: homeA })).toBe(
      a,
    );
    const profile = (call: unknown[]) =>
      (call[2] as { env?: NodeJS.ProcessEnv }).env?.CODEX_HOME;
    expect(processes.execFile.mock.calls.map(profile).sort()).toEqual([
      homeA,
      homeA,
      homeB,
      homeB,
    ]);
    expect(processes.spawn.mock.calls.map(profile).sort()).toEqual([
      homeA,
      homeB,
    ]);
    await expect(
      getSharedCodexAppServer(binary, { CODEX_HOME: "relative" }),
    ).rejects.toThrow(/absolute path/);
  });

  it("uses the configured profile for both synchronous probes and their cache", () => {
    const homeA = path.resolve("sync-home-a");
    const homeB = path.resolve("sync-home-b");
    const profiles: string[] = [];
    processes.execFileSync.mockImplementation(
      (_bin: string, args: string[], opts: { env: { CODEX_HOME: string } }) => {
        profiles.push(opts.env.CODEX_HOME);
        return args[0] === "features" ? "shell_tool" : "[]";
      },
    );
    for (const home of [homeA, homeB, homeA]) {
      resolveCodexAppServerLaunchSpec(binary, undefined, { CODEX_HOME: home });
    }
    expect(profiles).toEqual([homeA, homeA, homeB, homeB]);
  });

  it.each(["thread/start", "turn/start"])(
    "restarts after %s times out without replaying",
    async (method) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { stalled, children } = fakeServers();
      const first = await getSharedCodexAppServer(binary);
      stalled.add(method);
      const request =
        method === "thread/start"
          ? first.startThread(params, true)
          : first.runTurn(params)[Symbol.asyncIterator]().next();
      const failure = expect(request).rejects.toThrow(/did not reply/);
      await vi.advanceTimersByTimeAsync(30_000);
      await failure;
      expect(first.isClosed).toBe(true);
      expect(children[0]?.kill).toHaveBeenCalledOnce();
      const replacement = await getSharedCodexAppServer(binary);
      expect(replacement).not.toBe(first);
      expect(await getSharedCodexAppServer(binary)).toBe(replacement);
      expect(children).toHaveLength(2);
    },
  );

  it("drains an existing task while a timed-out prewarm is replaced", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stalled, children } = fakeServers();
    const first = await getSharedCodexAppServer(binary);
    const stream = first.runTurn(params)[Symbol.asyncIterator]();
    const chunk = stream.next();
    await nextTick();
    stalled.add("thread/start");
    const failure = expect(first.startThread(params, true)).rejects.toThrow(
      /did not reply/,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(await getSharedCodexAppServer(binary)).not.toBe(first);
    expect(children[0]?.kill).not.toHaveBeenCalled();
    const item = { type: "agentMessage", phase: "final_answer", id: "answer" };
    const ids = { threadId: "thread", turnId: "active" };
    const { receive } = children[0]!;
    receive({ method: "item/started", params: { ...ids, item } });
    receive({
      method: "item/completed",
      params: { ...ids, item: { ...item, text: "press tab" } },
    });
    receive({
      method: "turn/completed",
      params: { ...ids, turn: { id: "active", status: "completed" } },
    });
    expect((await chunk).value).toBe("press tab\n");
    expect((await stream.next()).done).toBe(true);
    expect(children[0]?.kill).toHaveBeenCalledOnce();
    expect(children[1]?.kill).not.toHaveBeenCalled();
  });

  it("discards a late probe after shutdown without removing the replacement startup", async () => {
    const { stalled, children } = fakeServers();
    let resume!: () => void;
    processes.execFile.mockImplementationOnce(
      (
        _bin: string,
        _args: string[],
        _opts: unknown,
        reply: (error: null, output: string) => void,
      ) => {
        resume = () => reply(null, "shell_tool");
        return {};
      },
    );
    const old = getSharedCodexAppServer(binary);
    closeAllCodexAppServers();
    stalled.add("initialize");
    const replacement = getSharedCodexAppServer(binary);
    resume();
    await expect(old).rejects.toThrow();
    const joined = getSharedCodexAppServer(binary);
    await nextTick();
    expect(children).toHaveLength(1);
    children[0]!.receive({ id: 1, result: {} });
    expect(await joined).toBe(await replacement);
    closeAllCodexAppServers();
    expect(children[0]?.kill).toHaveBeenCalledOnce();
  });

  it("closes a server still waiting for initialization", async () => {
    const { stalled, children } = fakeServers();
    stalled.add("initialize");
    const starting = getSharedCodexAppServer(binary);
    await nextTick();
    closeAllCodexAppServers();
    await expect(starting).rejects.toThrow(/stopped/);
    expect(children[0]?.kill).toHaveBeenCalledOnce();
  });

  it("cleans the isolated startup directory if spawning fails synchronously", async () => {
    fakeServers();
    let directory = "";
    processes.spawn.mockImplementationOnce(
      (_bin: string, _args: string[], options: { cwd: string }) => {
        directory = options.cwd;
        throw new Error("fixture launch rejected");
      },
    );
    await expect(getSharedCodexAppServer(binary)).rejects.toThrow(
      /fixture launch rejected/,
    );
    expect(directory).toContain("skydive-codex-app-");
    expect(existsSync(directory)).toBe(false);
    expect((await getSharedCodexAppServer(binary)).isReusable).toBe(true);
  });
});

describe("Astra voice routing alongside visual planning", () => {
  it("classifies on a separate text thread without releasing or steering the visual turn", async () => {
    const { adapter, begin, sent, finish, emit, item } = connected();
    const session = new AbortController();
    const { first, stream } = await begin(session.signal);
    const { createVoiceRouterFromModelAdapter } =
      await import("../voice/voice-intent-router.js");
    emit("item/started", { item });
    const route = createVoiceRouterFromModelAdapter(adapter).classify(
      "hello",
      "Return JSON only",
      new AbortController().signal,
    );
    await nextTick();
    const threads = sent.filter((m) => m.method === "thread/start");
    expect(threads).toHaveLength(2);
    expect(threads[1]?.params).toMatchObject({
      baseInstructions: "Return JSON only",
      dynamicTools: [],
    });
    emit("item/started", { item });
    finish('{"intent":"ignore"}');
    expect(await route).toContain("ignore");
    expect(
      sent
        .filter((m) => m.method === "thread/unsubscribe")
        .map((m) => m.params),
    ).toEqual([{ threadId: "t2" }]);
    emit("item/completed", {
      threadId: "t1",
      turnId: "a1",
      item: { ...item, text: "click 80 20" },
    });
    emit("turn/completed", {
      threadId: "t1",
      turnId: "a1",
      turn: { id: "a1", status: "completed" },
    });
    expect((await first).value).toContain("click 80 20");
    await stream.next();
    adapter.release(session.signal);
  });
});
