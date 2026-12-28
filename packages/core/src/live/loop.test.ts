import { describe, expect, it } from "vitest";
import { TokenBudgetGuard } from "../models/provider-matrix.js";
import { detectCycle, isExplicitRepeatRequest } from "./cycle.js";
import { LiveHistory, parseRecallDirective } from "./history.js";
import { LiveLoop } from "./loop.js";
import { ContextOverflowError } from "./model-client.js";
import { buildLiveSystemPrompt, STALE_FRAME_WARNING } from "./prompts.js";
import {
  parseShellDirective,
  parseSlowDecisionJson,
  parseWatchCleanupJson,
  sanitizeSlowPlanForFastGear,
} from "./slow-gear.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveCounterName,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveFreshFrameResult,
  LiveLoopEvent,
  LiveMetricsSink,
  LiveModel,
  LiveSlowCompletion,
  Usage,
} from "./types.js";

// ---------------------------------------------------------------------------
// Deterministic test fakes (zero network, zero real OS input)
// ---------------------------------------------------------------------------

class FakeClock {
  now = 1_700_000_000_000;

  readonly fn = (): number => this.now;

  advance(ms: number): number {
    this.now += ms;
    return this.now;
  }
}

function makeFrame(
  seq: number,
  ts: number,
  options: {
    readonly byteSeed?: number;
    readonly pointerMarker?: [number, number];
    readonly secureInput?: boolean;
    readonly width?: number;
    readonly height?: number;
  } = {},
): LiveFrame {
  const seed = options.byteSeed ?? seq;
  const jpeg = new Uint8Array([
    0xff,
    0xd8,
    seed & 0xff,
    (seed >> 8) & 0xff,
    0xff,
    0xd9,
  ]);
  return {
    seq,
    ts,
    jpeg,
    width: options.width ?? 1280,
    height: options.height ?? 800,
    companionSeq: seq,
    frameGen: 1,
    captureMonotonicMs: ts,
    ...(options.pointerMarker ? { pointerMarker: options.pointerMarker } : {}),
    ...(options.secureInput !== undefined
      ? { secureInput: options.secureInput }
      : {}),
  };
}

class FakeFrameSource implements LiveFrameSource {
  readonly #clock: FakeClock;
  #seq = 0;
  #latest: LiveFrame | undefined;
  captureCalls = 0;
  waitFreshCalls: Array<{ afterTs: number; timeoutMs: number }> = [];
  nextFreshQueue: LiveFreshFrameResult[] = [];

  constructor(clock: FakeClock, initial?: LiveFrame) {
    this.#clock = clock;
    if (initial) {
      this.#latest = initial;
      this.#seq = initial.seq;
    }
  }

  setLatest(frame: LiveFrame): void {
    this.#latest = frame;
    this.#seq = Math.max(this.#seq, frame.seq);
  }

  latest(): LiveFrame | undefined {
    return this.#latest;
  }

  async waitFresh(
    afterTs: number,
    timeoutMs: number,
  ): Promise<LiveFreshFrameResult> {
    this.waitFreshCalls.push({ afterTs, timeoutMs });
    const scripted = this.nextFreshQueue.shift();
    if (scripted) {
      if (scripted.frame) this.setLatest(scripted.frame);
      return scripted;
    }
    this.#clock.advance(25);
    this.#seq += 1;
    const frame = makeFrame(this.#seq, this.#clock.now);
    this.#latest = frame;
    return { frame, fresh: true };
  }

  async capture(): Promise<LiveFrame | undefined> {
    this.captureCalls += 1;
    this.#clock.advance(10);
    this.#seq += 1;
    const frame = makeFrame(this.#seq, this.#clock.now);
    this.#latest = frame;
    return frame;
  }
}

interface ExecutedCall {
  readonly command: LiveCommand;
  readonly frame: LiveFrame | undefined;
  readonly at: number;
}

class FakeExecutor implements LiveExecutor {
  readonly #clock: FakeClock;
  readonly calls: ExecutedCall[] = [];
  beginTaskCalls = 0;
  endTaskCalls = 0;
  releaseAllCalls = 0;
  onExecute?: (
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ) =>
    | Promise<Partial<LiveActionResult> | void>
    | Partial<LiveActionResult>
    | void;

  constructor(clock: FakeClock) {
    this.#clock = clock;
  }

  beginTask(): void {
    this.beginTaskCalls += 1;
  }

  async endTask(): Promise<void> {
    this.endTaskCalls += 1;
  }

  async releaseAll(): Promise<void> {
    this.releaseAllCalls += 1;
  }

  async execute(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
    signal: AbortSignal,
  ): Promise<LiveActionResult> {
    const startedAt = this.#clock.now;
    this.calls.push({ command: cmd, frame, at: startedAt });
    const custom = await this.onExecute?.(cmd, frame, signal);
    this.#clock.advance(5);
    const finishedAt = this.#clock.now;
    return {
      command: cmd,
      ok: custom?.ok ?? true,
      ...(custom?.error !== undefined ? { error: custom.error } : {}),
      startedAt,
      finishedAt,
      ...(custom?.landing !== undefined ? { landing: custom.landing } : {}),
      ...(custom?.completedMonotonicMs !== undefined
        ? { completedMonotonicMs: custom.completedMonotonicMs }
        : {}),
      ...(custom?.settledFrameSeq !== undefined
        ? { settledFrameSeq: custom.settledFrameSeq }
        : {}),
    };
  }
}

type FastHandler = (
  messages: ChatMessage[],
  signal: AbortSignal,
  callIndex: number,
) => AsyncIterable<string>;

type SlowHandler = (
  messages: ChatMessage[],
  signal: AbortSignal,
  callIndex: number,
) => Promise<LiveSlowCompletion>;

class FakeModel implements LiveModel {
  readonly fastRequests: ChatMessage[][] = [];
  readonly slowRequests: ChatMessage[][] = [];
  readonly allRequests: Array<{
    readonly gear: "fast" | "slow" | "prefill";
    readonly messages: ChatMessage[];
  }> = [];
  prefillCalls = 0;
  detectMaxModelLenCalls = 0;
  advertisedMaxModelLen: number | undefined;
  lastTtftMs: number | undefined = 42;
  lastUsage: Usage | undefined = {
    promptTokens: 1000,
    cachedTokens: 800,
    completionTokens: 20,
  };

  #fastScript: Array<string[] | FastHandler> = [];
  #slowScript: Array<LiveSlowCompletion | SlowHandler> = [];
  onPrefill?: (messages: ChatMessage[], signal: AbortSignal) => Promise<void>;

  enqueueFast(...items: Array<string[] | FastHandler>): void {
    this.#fastScript.push(...items);
  }

  enqueueSlow(...items: Array<LiveSlowCompletion | SlowHandler>): void {
    this.#slowScript.push(...items);
  }

  streamFast(
    messages: ChatMessage[],
    signal: AbortSignal,
  ): AsyncIterable<string> {
    const snapshot = structuredClone(messages);
    const idx = this.fastRequests.length;
    this.fastRequests.push(snapshot);
    this.allRequests.push({ gear: "fast", messages: snapshot });

    const handler = this.#fastScript.shift();
    if (!handler) {
      return (async function* (): AsyncGenerator<string> {
        yield "noop\n";
      })();
    }
    if (typeof handler === "function") {
      return handler(snapshot, signal, idx);
    }
    return (async function* (): AsyncGenerator<string> {
      for (const chunk of handler) {
        if (signal.aborted) return;
        yield chunk;
      }
    })();
  }

  async completeSlow(
    messages: ChatMessage[],
    signal: AbortSignal,
  ): Promise<LiveSlowCompletion> {
    const snapshot = structuredClone(messages);
    const idx = this.slowRequests.length;
    this.slowRequests.push(snapshot);
    this.allRequests.push({ gear: "slow", messages: snapshot });

    const item = this.#slowScript.shift();
    if (!item) {
      return {
        content:
          '{"task_completed": true, "should_continue": false, "next_action_plan": ""}',
        elapsedMs: 30,
        usage: { promptTokens: 1200, cachedTokens: 1000, completionTokens: 35 },
      };
    }
    if (typeof item === "function") {
      return item(snapshot, signal, idx);
    }
    return item;
  }

  async prefill(messages: ChatMessage[], signal: AbortSignal): Promise<void> {
    this.prefillCalls += 1;
    const snapshot = structuredClone(messages);
    this.allRequests.push({ gear: "prefill", messages: snapshot });
    if (this.onPrefill) {
      await this.onPrefill(snapshot, signal);
    }
  }

  async detectMaxModelLen(): Promise<number | undefined> {
    this.detectMaxModelLenCalls += 1;
    return this.advertisedMaxModelLen;
  }
}

class FakeMetrics implements LiveMetricsSink {
  readonly counters: Record<LiveCounterName, number> = {
    dualGearTurns: 0,
    slowGearCalls: 0,
    framesIngested: 0,
    motionSamplesRecorded: 0,
    proactiveWatchChecks: 0,
    speculativePrefetches: 0,
    liveFramePushes: 0,
    toolRounds: 0,
    evictions: 0,
    prefills: 0,
  };
  usages: Usage[] = [];
  ttfts: number[] = [];
  totals: number[] = [];

  increment(counter: LiveCounterName, by = 1): void {
    this.counters[counter] += by;
  }

  recordUsage(usage: Usage): void {
    this.usages.push(usage);
  }

  recordTtft(ms: number): void {
    this.ttfts.push(ms);
  }

  recordTaskTotal(ms: number): void {
    this.totals.push(ms);
  }
}

function fastSleep(clock: FakeClock) {
  return (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.resolve();
    clock.advance(ms);
    return new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  };
}

function extractMessageText(msg: ChatMessage | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function countMessageImages(msg: ChatMessage | undefined): number {
  if (!msg || typeof msg.content === "string") return 0;
  return msg.content.filter((p) => p.type === "image_url").length;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("LiveLoop & SlowGear", () => {
  it.each(["completed", "paused", "plan", "abort", "supplement", "rescue"])(
    "keeps the same task and ignores a stale Slow %s after new speech",
    async (scenario) => {
      const clock = new FakeClock();
      const executor = new FakeExecutor(clock);
      const model = new FakeModel();
      const loop = new LiveLoop({
        model,
        executor,
        frames: new FakeFrameSource(clock, makeFrame(1, clock.now)),
        clock: clock.fn,
        sleep: fastSleep(clock),
      });
      const decisions: number[] = [];
      loop.on((e) => {
        if (e.type === "slow_decision") decisions.push(e.step);
      });
      model.enqueueFast(
        ['press down\ndone "first"\n'],
        ['press up\ndone "second"\n'],
      );
      if (scenario === "rescue")
        model.enqueueSlow({ content: "invalid", elapsedMs: 1 });
      let aborted = false;
      model.enqueueSlow(async (_, signal) => {
        if (scenario === "supplement")
          loop.pushLive({ speech: "new constraint", wakeWait: false });
        else expect(loop.amendActiveTask("new constraint")).toBe(true);
        aborted = signal.aborted;
        if (scenario === "abort") signal.throwIfAborted();
        // Some transports finish normally even after cancellation.
        return {
          content: JSON.stringify({
            task_completed: scenario === "completed",
            should_continue: scenario === "plan",
            next_action_plan: 'say "stale reply"',
          }),
          elapsedMs: 10,
        };
      });
      try {
        const result = await loop.submitTask("Change direction");
        expect(executor.calls.map((c) => c.command.raw)).toEqual([
          "press down",
          "press up",
        ]);
        expect(result.status).toBe("completed");
        expect(executor.beginTaskCalls).toBe(1);
        expect(aborted).toBe(true);
        expect(decisions).toEqual([2]);
        expect(extractMessageText(model.fastRequests[1]?.at(-1))).toContain(
          "new constraint",
        );
        expect(JSON.stringify(model.fastRequests[1])).not.toContain(
          "stale reply",
        );
      } finally {
        await loop.close();
      }
    },
  );
  it.each(["replace", "ignore", "stop", "budget"] as const)(
    "rechecks a Slow result when a voice decision is still pending (%s)",
    async (scenario) => {
      const clock = new FakeClock();
      const executor = new FakeExecutor(clock);
      const model = new FakeModel();
      const loop = new LiveLoop({
        model,
        executor,
        frames: new FakeFrameSource(clock, makeFrame(1, clock.now)),
        clock: clock.fn,
        sleep: fastSleep(clock),
        params: { maxStepsPerTask: scenario === "budget" ? 1 : 3 },
      });
      const decisions: number[] = [];
      loop.on((e) => {
        if (e.type === "slow_decision") decisions.push(e.step);
      });
      model.enqueueFast(
        ['press down\ndone "first"\n'],
        ['press up\ndone "second"\n'],
      );
      let ready!: () => void;
      const started = new Promise<void>((done) => {
        ready = done;
      });
      let release!: () => void;
      model.enqueueSlow(async () => {
        const prior = loop.holdSlowVerdict();
        release = loop.holdSlowVerdict();
        prior();
        loop.pushLive({ frame: makeFrame(2, clock.now), ratio: 0.5 });
        ready();
        return {
          content:
            '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
          elapsedMs: 1,
        };
      });
      const result = loop.submitTask("move");
      try {
        await started;
        await new Promise<void>((done) => setImmediate(done));
        expect(decisions).toEqual([]);
        expect(loop.hasActiveTask).toBe(true);
        if (scenario === "stop") await loop.stop("user_stop");
        if (scenario === "replace" || scenario === "budget")
          loop.amendActiveTask("change direction");
        release();
        const event = await result;
        expect(event.status).toBe(
          scenario === "stop"
            ? "cancelled"
            : scenario === "budget"
              ? "max_steps"
              : "completed",
        );
        expect(decisions).toEqual(
          scenario === "ignore" ? [1] : scenario === "replace" ? [2] : [],
        );
        expect(executor.calls.map((c) => c.command.raw)).toEqual(
          scenario === "replace" ? ["press down", "press up"] : ["press down"],
        );
      } finally {
        release?.();
        await loop.close();
      }
    },
  );
  it.each(["lease_preempted", "stale_lease_epoch"])(
    "ends a task after the executor rejects the lease (%s), including queued actions",
    async (error) => {
      const clock = new FakeClock();
      const model = new FakeModel();
      const executor = new FakeExecutor(clock);
      executor.onExecute = () => ({ ok: false, error });
      model.enqueueFast(['scroll 500 500 0 -5\nclick 300 300\ndone "ok"\n']);
      const loop = new LiveLoop({
        model,
        executor,
        frames: new FakeFrameSource(clock, makeFrame(1, clock.now)),
        clock: clock.fn,
        sleep: fastSleep(clock),
      });
      try {
        const result = await loop.submitTask("scroll the page");
        expect(executor.calls.map((c) => c.command.verb)).toEqual(["scroll"]);
        expect(result).toMatchObject({
          status: "failed",
          reason: error,
          steps: 1,
        });
        expect(model.slowRequests).toHaveLength(0);
        expect(executor.endTaskCalls).toBe(1);
      } finally {
        await loop.close();
      }
    },
  );
  it.each(["retype", "new action", "stale frame"])(
    "does not replay uncertain typing or flush a queued Enter (%s)",
    async (scenario) => {
      const clock = new FakeClock();
      const model = new FakeModel();
      const executor = new FakeExecutor(clock);
      const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
      if (scenario === "stale frame")
        frames.nextFreshQueue.push({ fresh: false, frame: frames.latest() });
      executor.onExecute = (cmd) =>
        cmd.verb === "type"
          ? { ok: false, error: "effect_unknown" }
          : { ok: true };
      model.enqueueFast(
        ['type "draft"\npress Enter\n'],
        [
          scenario === "new action"
            ? 'scroll 500 500 0 -5\ndone "ok"\n'
            : 'type "draft"\ndone "ok"\n',
        ],
      );
      model.enqueueSlow({
        content:
          '{"task_completed":false,"should_continue":true,"next_action_plan":"inspect the current page"}',
        elapsedMs: 1,
      });
      const loop = new LiveLoop({
        model,
        executor,
        frames,
        clock: clock.fn,
        sleep: fastSleep(clock),
      });
      try {
        const result = await loop.submitTask("fill and continue");
        expect(executor.calls.map((c) => c.command.verb)).toEqual(
          scenario === "new action" ? ["type", "scroll"] : ["type"],
        );
        if (scenario === "new action") expect(result.status).toBe("completed");
        else
          expect(result).toMatchObject({
            status: "failed",
            reason: "type_effect_unknown",
          });
        if (scenario !== "stale frame")
          expect(JSON.stringify(model.slowRequests[0])).toContain(
            "Do not retype",
          );
      } finally {
        await loop.close();
      }
    },
  );
  it("dispatches the first streamed command BEFORE the Fast stream finishes (spec §16.1 case 1)", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    let firstCommandDispatchedAt = -1;
    let lastDeltaYieldedAt = -1;
    let releaseSecondDelta!: () => void;
    const secondDeltaGate = new Promise<void>((resolve) => {
      releaseSecondDelta = resolve;
    });

    executor.onExecute = (cmd) => {
      if (cmd.verb === "say") {
        firstCommandDispatchedAt = clock.now;
        clock.advance(50);
        releaseSecondDelta();
      }
    };

    model.enqueueFast(async function* () {
      yield 'say "Working on it"\n';
      await secondDeltaGate;
      clock.advance(20);
      lastDeltaYieldedAt = clock.now;
      yield 'done "answered"\n';
    });

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    const completed = await loop.submitTask("What is on screen?");
    expect(completed.status).toBe("completed");
    expect(firstCommandDispatchedAt).toBeGreaterThan(0);
    expect(lastDeltaYieldedAt).toBeGreaterThan(0);
    expect(firstCommandDispatchedAt).toBeLessThan(lastDeltaYieldedAt);

    await loop.close();
  });

  it("maintains byte-identical message prefixes across 5 fast steps + 1 slow call (spec §16.1 case 2)", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();
    const metrics = new FakeMetrics();

    model.enqueueFast(
      ["click 100 120\n"],
      ["click 220 140\n"],
      ['type "report"\n'],
      ["scroll 400 400 0 120\n"],
      ['click 500 320\ndone "submitted"\n'],
    );
    model.enqueueSlow({
      content:
        '{"task_completed": true, "should_continue": false, "next_action_plan": "say \\"Report submitted\\""}',
      elapsedMs: 55,
      usage: { promptTokens: 4000, cachedTokens: 3600, completionTokens: 40 },
    });

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      metrics,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    const completed = await loop.submitTask("Submit the quarterly report");
    expect(completed.status).toBe("completed");
    expect(completed.steps).toBe(5);
    expect(model.fastRequests).toHaveLength(5);
    expect(model.slowRequests).toHaveLength(1);
    expect(model.allRequests).toHaveLength(6);

    // Every request r (0..4) must be a byte-identical prefix of request r+1 (1..5).
    const systemJson = JSON.stringify(model.allRequests[0]!.messages[0]);
    for (let r = 0; r < model.allRequests.length - 1; r += 1) {
      const curr = model.allRequests[r]!.messages;
      const next = model.allRequests[r + 1]!.messages;
      expect(JSON.stringify(curr[0])).toBe(systemJson);
      expect(next.length).toBeGreaterThan(curr.length);
      for (let k = 0; k < curr.length; k += 1) {
        expect(JSON.stringify(next[k])).toBe(JSON.stringify(curr[k]));
      }
    }

    // Verify leading `say` from Slow decision was delivered on completion.
    const lastExecuted = executor.calls[executor.calls.length - 1];
    expect(lastExecuted?.command.verb).toBe("say");
    expect(lastExecuted?.command.args.text).toBe("Report submitted");
    expect(metrics.counters.dualGearTurns).toBe(5);
    expect(metrics.counters.slowGearCalls).toBe(1);

    await loop.close();
  });

  it("keeps only the system prompt pinned and prunes the first screenshot at idle", async () => {
    const clock = new FakeClock();
    const model = new FakeModel();
    const loop = new LiveLoop({
      model,
      executor: new FakeExecutor(clock),
      frames: new FakeFrameSource(clock),
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    const system = loop.ledger.messages()[0];
    try {
      for (let i = 1; i <= 9; i += 1) {
        model.enqueueFast(['done "ok"\n']);
        const result = await loop.submitTask(`Inspect screen ${String(i)}`);
        expect(result.status).toBe("completed");
      }

      // All nine images reach the last Fast call before idle pruning.
      const request = model.fastRequests.at(-1)!;
      expect(request.filter((m) => countMessageImages(m) > 0)).toHaveLength(9);
      expect(
        loop.ledger.turns.flatMap((t) => t.images.map((img) => img.seq)),
      ).toEqual([6, 7, 8, 9]);
      expect(loop.ledger.turns.every((t) => !t.pinned)).toBe(true);
      expect(loop.ledger.turns[0]?.text).toContain("Inspect screen 1");
      expect(loop.ledger.messages()[0]).toBe(system);
      expect(model.prefillCalls).toBe(1);
      expect(model.allRequests.at(-1)).toEqual({
        gear: "prefill",
        messages: loop.ledger.messages(),
      });
    } finally {
      await loop.close();
    }
  });

  it("keeps remote image pruning independent from local idle pruning", async () => {
    const clock = new FakeClock();
    const model = new FakeModel();
    const loop = new LiveLoop({
      model,
      executor: new FakeExecutor(clock),
      frames: new FakeFrameSource(clock),
      clock: clock.fn,
      sleep: fastSleep(clock),
      isRemoteEndpoint: true,
    });
    try {
      for (let i = 1; i <= 13; i += 1) {
        model.enqueueFast(['say "OK"\ndone "answered"\n']);
        const task = await loop.submitTask(`Inspect screen ${String(i)}`);
        expect(task.status).toBe("completed");
        expect(loop.ledger.stats().attachedImages).toBe(i <= 12 ? i : 4);
      }
      expect(loop.ledger.prefixEpoch).toBe(1);
      expect(
        loop.ledger.turns.flatMap((t) => t.images.map((img) => img.seq)),
      ).toEqual([10, 11, 12, 13]);
      expect(model.prefillCalls).toBe(0);
    } finally {
      await loop.close();
    }
  });

  it("batch-prunes active multi-step remote screenshots via remoteActiveImageStripThreshold without touching local endpoints", async () => {
    // 1. Remote multi-step task caps attached images via 4 -> 2 hysteresis with 0 WAN prefills.
    const remoteClock = new FakeClock();
    const remoteModel = new FakeModel();
    const remoteLoop = new LiveLoop({
      model: remoteModel,
      executor: new FakeExecutor(remoteClock),
      frames: new FakeFrameSource(remoteClock),
      clock: remoteClock.fn,
      sleep: fastSleep(remoteClock),
      isRemoteEndpoint: true,
      params: {
        fastBurstMaxSteps: 12,
        remoteActiveImageStripThreshold: 4,
        remoteActiveImageKeepTurns: 2,
      },
    });
    try {
      for (let i = 0; i < 6; i += 1) {
        remoteModel.enqueueFast([`click ${String(100 + i * 50)} 100\n`]);
      }
      remoteModel.enqueueFast(['done "finished"\n']);
      const task = await remoteLoop.submitTask("Multi-step remote task");
      expect(task.status).toBe("completed");
      const seenImageCounts = remoteModel.fastRequests.map((messages) => {
        let count = 0;
        for (const m of messages) {
          if (Array.isArray(m.content)) {
            count += m.content.filter((p) => p.type === "image_url").length;
          }
        }
        return count;
      });
      // Turn 1..4 grow 1,2,3,4; Turn 5 exceeds threshold 4 -> pruned to 2; Turn 6 -> 3; Turn 7 -> 4.
      expect(seenImageCounts).toEqual([1, 2, 3, 4, 2, 3, 4]);
      expect(remoteLoop.ledger.prefixEpoch).toBe(1);
      expect(remoteModel.prefillCalls).toBe(0);
    } finally {
      await remoteLoop.close();
    }

    // 2. Local multi-step task (isRemoteEndpoint: false) is 100% unaffected by remoteActiveImageStripThreshold.
    const localClock = new FakeClock();
    const localModel = new FakeModel();
    const localLoop = new LiveLoop({
      model: localModel,
      executor: new FakeExecutor(localClock),
      frames: new FakeFrameSource(localClock),
      clock: localClock.fn,
      sleep: fastSleep(localClock),
      isRemoteEndpoint: false,
      params: {
        fastBurstMaxSteps: 12,
        remoteActiveImageStripThreshold: 4,
        remoteActiveImageKeepTurns: 2,
      },
    });
    try {
      for (let i = 0; i < 6; i += 1) {
        localModel.enqueueFast([`click ${String(100 + i * 50)} 100\n`]);
      }
      localModel.enqueueFast(['done "finished"\n']);
      const task = await localLoop.submitTask("Multi-step local task");
      expect(task.status).toBe("completed");
      const seenLocalCounts = localModel.fastRequests.map((messages) => {
        let count = 0;
        for (const m of messages) {
          if (Array.isArray(m.content)) {
            count += m.content.filter((p) => p.type === "image_url").length;
          }
        }
        return count;
      });
      // Local endpoint retains all 7 turns intact during the task (zero mid-task prune).
      expect(seenLocalCounts).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(localLoop.ledger.prefixEpoch).toBe(0);
    } finally {
      await localLoop.close();
    }
  });

  it("cancels a running prefill only when the rendered prompt changes", async () => {
    const clock = new FakeClock();
    const model = new FakeModel();
    const signals: AbortSignal[] = [];
    model.onPrefill = (_, signal) => {
      signals.push(signal);
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    };
    const loop = new LiveLoop({
      model,
      executor: new FakeExecutor(clock),
      frames: new FakeFrameSource(clock),
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    try {
      loop.ledger.appendUser("First request");
      loop.ledger.appendAssistant("done");
      expect(loop.setCustomInstructions("Be concise")).toBe(true);
      model.enqueueFast(['say "OK"\ndone "answered"\n']);
      await loop.submitTask("Next request");
      expect(loop.setCustomInstructions(" Be concise ")).toBe(false);
      expect(loop.syncTargetPrompt()).toBe(false);
      expect(signals[0]?.aborted).toBe(false);
      expect(loop.setCustomInstructions("Give details")).toBe(true);
      expect(signals[0]?.aborted).toBe(true);
      expect(loop.ledger.needsPrefill).toBe(true);
      model.enqueueFast(['say "OK"\ndone "answered"\n']);
      await loop.submitTask("Follow-up");
      expect(signals).toHaveLength(2);
      expect(signals[1]?.aborted).toBe(false);
    } finally {
      await loop.close();
    }
  });

  it("schedules one prefill per pruned prefix even when the next task cancels it", async () => {
    const clock = new FakeClock();
    const model = new FakeModel();
    const metrics = new FakeMetrics();
    const loop = new LiveLoop({
      model,
      metrics,
      executor: new FakeExecutor(clock),
      frames: new FakeFrameSource(clock),
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    const attempts: number[] = [];
    const signals: AbortSignal[] = [];
    model.onPrefill = async (_, signal) => {
      attempts.push(loop.ledger.prefixEpoch);
      signals.push(signal);
      if (attempts.length === 1) {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    };
    try {
      for (let i = 1; i <= 15; i += 1) {
        model.enqueueFast(['say "OK"\ndone "answered"\n']);
        const result = await loop.submitTask(`Inspect screen ${String(i)}`);
        expect(result.status).toBe("completed");
        if (i === 9) expect(signals[0]?.aborted).toBe(false);
        if (i === 13) {
          expect(signals[0]?.aborted).toBe(true);
          expect(metrics.counters.prefills).toBe(0);
          expect(attempts).toEqual([1]);
        }
      }
      expect(attempts).toEqual([1, 2]);
      expect(metrics.counters.prefills).toBe(1);
      expect(loop.ledger.needsPrefill).toBe(false);
      expect(
        loop.ledger.turns.flatMap((t) => t.images.map((img) => img.seq)),
      ).toEqual([11, 12, 13, 14, 15]);
    } finally {
      await loop.close();
    }
  });

  it("does not retry failed background work until a new prefix requests it", async () => {
    const clock = new FakeClock();
    const model = new FakeModel();
    const metrics = new FakeMetrics();
    const loop = new LiveLoop({
      model,
      metrics,
      executor: new FakeExecutor(clock),
      frames: new FakeFrameSource(clock),
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    model.onPrefill = () => Promise.reject(new Error("prefill failed"));
    try {
      for (let i = 1; i <= 11; i += 1) {
        model.enqueueFast(['say "OK"\ndone "answered"\n']);
        await loop.submitTask(`Inspect screen ${String(i)}`);
      }
      expect(model.prefillCalls).toBe(1);
      expect(metrics.counters.prefills).toBe(0);
      expect(loop.setCustomInstructions("Use concise replies")).toBe(true);
      model.enqueueFast(['say "OK"\ndone "answered"\n']);
      await loop.submitTask("Check again");
      expect(model.prefillCalls).toBe(2);
      expect(metrics.counters.prefills).toBe(0);
    } finally {
      await loop.close();
    }
  });

  it("leaves ledger unchanged on ephemeral watch noop, commits watch say, and cleans up resolved watches (spec §16.1 case 3)", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    // Seed an initial user request so the session has user history.
    model.enqueueFast(['say "Watching the build"\ndone "ok"\n']);

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    await loop.submitTask("Let me know when the build finishes");
    loop.addWatch("notify when build finishes");
    loop.addWatch("warn on disk full");

    const baselineMessagesJson = JSON.stringify(loop.ledger.messages());
    const baselineTurnCount = loop.ledger.turns.length;

    // 1. Watch returns `noop` -> ledger MUST remain completely unchanged.
    model.enqueueFast(["noop\n"]);
    const noopWatch = await loop.submitScreenWatch(
      makeFrame(10, clock.advance(1000)),
      0.06,
    );
    expect(noopWatch.status).toBe("noop");
    expect(loop.ledger.turns).toHaveLength(baselineTurnCount);
    expect(JSON.stringify(loop.ledger.messages())).toBe(baselineMessagesJson);
    expect(loop.consecutiveWatchNoops).toBe(1);

    // 2. Watch returns `say` -> commits turn AND runs watch cleanup keeping unresolved watches.
    model.enqueueFast(['say "Build finished with 0 errors"\n']);
    model.enqueueSlow({
      content: JSON.stringify({
        resolved_items: ["notify when build finishes"],
        remaining_active_watches: ["warn on disk full"],
        should_keep_watching: true,
      }),
      elapsedMs: 25,
    });

    const actedWatch = await loop.submitScreenWatch(
      makeFrame(11, clock.advance(1000)),
      0.11,
    );
    expect(actedWatch.status).toBe("completed");
    expect(loop.consecutiveWatchNoops).toBe(0);
    // Watch user+assistant pair + cleanup user+assistant pair committed.
    expect(loop.ledger.turns.length).toBeGreaterThan(baselineTurnCount);
    expect(
      loop.ledger.turns.some((t) =>
        t.text.includes("Build finished with 0 errors"),
      ),
    ).toBe(true);
    expect(loop.activeWatches).toEqual(["warn on disk full"]);

    await loop.close();
  });

  it("attaches post-action fresh frame with crosshair landing and emits stale warning on 400ms timeout (spec §16.1 case 6)", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    // Step 1 -> fresh frame seq=2 with pointerMarker [198, 304].
    // Step 2 -> timeout (fresh: false) -> Step 3 must contain STALE_FRAME_WARNING.
    const freshFrame2 = makeFrame(2, clock.now + 250, {
      pointerMarker: [198, 304],
    });
    const staleFrame2 = makeFrame(2, clock.now + 250);
    frames.nextFreshQueue.push(
      { frame: freshFrame2, fresh: true },
      { frame: staleFrame2, fresh: false },
    );

    model.enqueueFast(
      ["click 200 300\n"],
      ["click 250 320\n"],
      ['wait 600\ndone "checked"\n'],
    );
    model.enqueueSlow({
      content:
        '{"task_completed": true, "should_continue": false, "next_action_plan": ""}',
      elapsedMs: 20,
    });

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    const res = await loop.submitTask("Toggle dark mode");
    expect(res.status).toBe("completed");
    expect(frames.waitFreshCalls).toHaveLength(2);
    expect(frames.waitFreshCalls[0]?.timeoutMs).toBe(400);

    // Step 2 user message (last message of fastRequests[1]):
    const step2Msgs = model.fastRequests[1]!;
    const step2User = step2Msgs[step2Msgs.length - 1];
    const step2Text = extractMessageText(step2User);
    expect(countMessageImages(step2User)).toBe(1);
    expect(step2Text).toContain("frame seq=2");
    expect(step2Text).toContain("198 304 (red crosshair)");
    expect(step2Text).not.toContain(STALE_FRAME_WARNING);

    // Step 3 user message (last message of fastRequests[2]):
    const step3Msgs = model.fastRequests[2]!;
    const step3User = step3Msgs[step3Msgs.length - 1];
    const step3Text = extractMessageText(step3User);
    expect(step3Text).toContain(STALE_FRAME_WARNING);

    await loop.close();
  });

  it("applies smart reflect policy: GUI calls Slow, say+done Q&A and overlay-only skip Slow (spec §16.1 case 7)", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    // 1. Pure Q&A: `say` + `done` -> Slow NOT called.
    model.enqueueFast(['say "The temperature is 22C"\ndone "answered"\n']);
    const qaRes = await loop.submitTask("What temperature is shown?");
    expect(qaRes.status).toBe("completed");
    expect(model.slowRequests).toHaveLength(0);

    // 2. Overlay-only: `circle color=...` + `label` + `done` -> Slow NOT called.
    model.enqueueFast([
      'circle 400 300 48 color=mint\nlabel 400 240 "Export button"\ndone "highlighted"\n',
    ]);
    const overlayRes = await loop.submitTask("Highlight the Export button");
    expect(overlayRes.status).toBe("completed");
    expect(model.slowRequests).toHaveLength(0);

    // 3. GUI task: `click` + `done` -> Slow IS called.
    model.enqueueFast(['click 400 300\ndone "clicked export"\n']);
    model.enqueueSlow({
      content:
        '{"task_completed": true, "should_continue": false, "next_action_plan": ""}',
      elapsedMs: 30,
    });
    const guiRes = await loop.submitTask("Click Export");
    expect(guiRes.status).toBe("completed");
    expect(model.slowRequests).toHaveLength(1);

    // 4. Bare `done` without any GUI/overlay/`say` action -> Slow MUST verify (OSWorld-G P0 guard).
    model.enqueueFast(
      ['done "absent"\n'],
      ['click 420 310\ndone "clicked subtle icon"\n'],
    );
    model.enqueueSlow(
      {
        content:
          '{"task_completed": false, "should_continue": true, "next_action_plan": "click 420 310"}',
        elapsedMs: 25,
      },
      {
        content:
          '{"task_completed": true, "should_continue": false, "next_action_plan": ""}',
        elapsedMs: 20,
      },
    );
    const bareDoneRes = await loop.submitTask("Click the tiny toolbar icon");
    expect(bareDoneRes.status).toBe("completed");
    expect(model.slowRequests).toHaveLength(3);

    // When no screenshot frame is attached (pure voice/text Q&A before screen stream),
    // bare `done "9604"` completes directly without calling visual Slow gatekeeper.
    const framelessLoop = new LiveLoop({
      model,
      executor,
      frames: {
        latest: () => undefined,
        waitFresh: () => Promise.resolve({ fresh: false }),
        capture: () => Promise.resolve(undefined),
      },
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    model.enqueueFast(['done "9604"\n']);
    const mathRes = await framelessLoop.submitTask("98 * 98?");
    expect(mathRes.status).toBe("completed");
    expect(model.slowRequests).toHaveLength(3);
    await framelessLoop.close();

    await loop.close();
  });

  it(
    "executes Slow gear recall_history and run_shell tool rounds, JSON rescue, and enforces 12-round cap (spec §16.1 case 8)",
    async () => {
      const clock = new FakeClock();
      const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
      const executor = new FakeExecutor(clock);
      const model = new FakeModel();
      const metrics = new FakeMetrics();

      const loop = new LiveLoop({
        model,
        executor,
        frames,
        metrics,
        clock: clock.fn,
        sleep: fastSleep(clock),
      });

      // Seed history with an earlier turn.
      model.enqueueFast(['say "Deployment ticket DEPLOY-42"\ndone "noted"\n']);
      await loop.submitTask("Read the ticket ID");
      clock.advance(15_000);

      // Second task escalates to Slow gear, which runs:
      // Round 1: fenced JSON with legacy aliases -> `recall_history last 5m`
      // Round 2: JSON inside `reasoning` (empty content) -> `run_shell echo hi`
      // Round 3: non-JSON reply -> triggers 1 rescue call -> completes with leading `say`
      model.enqueueFast(['escalate "need history and shell check"\n']);
      model.enqueueSlow(
        {
          content:
            '```json\n{"task_completed": false, "need_continue": true, "next_step": "recall_history last 5m"}\n```',
          elapsedMs: 25,
        },
        {
          content: "",
          reasoning:
            'Checking shell output next: {"task_completed": false, "should_continue": true, "next_action_plan": "run_shell echo hi"}',
          elapsedMs: 30,
        },
        {
          content: "I see both results now, finishing up without braces.",
          elapsedMs: 15,
        },
        {
          content:
            '{"task_completed": true, "should_continue": false, "next_action_plan": "say \\"Ticket DEPLOY-42 verified: hi\\""}',
          elapsedMs: 20,
        },
      );

      const completed = await loop.submitTask("Verify ticket and echo hi");
      expect(completed.status).toBe("completed");
      expect(metrics.counters.toolRounds).toBe(2);
      // 1 initial + 2 tool follow-ups + 1 JSON rescue = 4 slow calls.
      expect(model.slowRequests).toHaveLength(4);

      // Confirm recall_history result (with DEPLOY-42 + recalled image) was fed to Slow round 2.
      const round2Msgs = model.slowRequests[1]!;
      const round2User = round2Msgs[round2Msgs.length - 1];
      expect(extractMessageText(round2User)).toContain("DEPLOY-42");
      expect(countMessageImages(round2User)).toBeGreaterThanOrEqual(1);

      // Confirm run_shell `echo hi` stdout was fed to Slow round 3.
      const round3Msgs = model.slowRequests[2]!;
      const round3User = round3Msgs[round3Msgs.length - 1];
      expect(extractMessageText(round3User)).toContain("hi");

      // Confirm leading `say` from rescued decision executed.
      const lastExec = executor.calls[executor.calls.length - 1];
      expect(lastExec?.command.verb).toBe("say");
      expect(lastExec?.command.args.text).toBe("Ticket DEPLOY-42 verified: hi");

      // Verify hard cap at 12 tool rounds when Slow keeps emitting tool directives.
      model.enqueueFast(['escalate "looping shell test"\n']);
      for (let i = 0; i < 15; i += 1) {
        model.enqueueSlow({
          content:
            '{"task_completed": false, "should_continue": false, "next_action_plan": "run_shell echo cap"}',
          elapsedMs: 10,
        });
      }
      const capped = await loop.submitTask("Test tool round cap");
      expect(capped.status).toBe("paused");
      // 2 from previous task + 12 capped rounds = 14 total.
      expect(metrics.counters.toolRounds).toBe(14);

      await loop.close();
    },
    process.platform === "win32" ? 45_000 : 10_000,
  );

  it("commits executed lines + '# interrupted by user', sends releaseAll, clears watches, and records cancel notice on mid-stream cancel (spec §16.1 case 9)", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    let secondActionFinished!: () => void;
    const secondActionGate = new Promise<void>((resolve) => {
      secondActionFinished = resolve;
    });

    executor.onExecute = (cmd) => {
      if (cmd.verb === "type") {
        secondActionFinished();
      }
    };

    model.enqueueFast(async function* (_msgs, signal) {
      yield "click 100 150\n";
      yield 'type "draft"\n';
      // Hold stream open until cancelled mid-stream before a 3rd command arrives.
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    loop.addWatch("watch inbox");
    expect(loop.activeWatches).toEqual(["watch inbox"]);

    const taskPromise = loop.submitTask("Fill the draft field");
    await secondActionGate;
    await loop.stop("user_stop");
    const completed = await taskPromise;

    expect(completed.status).toBe("cancelled");
    expect(executor.releaseAllCalls).toBeGreaterThanOrEqual(1);
    expect(executor.endTaskCalls).toBeGreaterThanOrEqual(1);
    expect(loop.activeWatches).toEqual([]);

    const interruptedTurn = loop.ledger.turns.find(
      (t) => t.tag === "interrupted",
    );
    expect(interruptedTurn?.role).toBe("assistant");
    expect(interruptedTurn?.text).toBe(
      'click 100 150\ntype "draft"\n# interrupted by user',
    );

    const cancelNotice = loop.ledger.turns.find(
      (t) => t.tag === "cancel_notice",
    );
    const cancelAck = loop.ledger.turns.find((t) => t.tag === "cancel_ack");
    expect(cancelNotice?.text).toContain("user_stop");
    expect(cancelAck?.role).toBe("assistant");

    await loop.close();
  });

  it("handles instant clear, speculative safe/deferred verbs, interruptible wait motion sampling, and secureInput redaction", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();
    const events: LiveLoopEvent[] = [];

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    loop.on((ev) => events.push(ev));

    // 1. Instant `clear` fast-path: zero model calls, zero frame captures.
    const clearRes = await loop.submitTask("clear");
    expect(clearRes.status).toBe("completed");
    expect(clearRes.steps).toBe(0);
    expect(model.fastRequests).toHaveLength(0);
    expect(frames.captureCalls).toBe(0);
    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0]?.command.verb).toBe("clear");

    // 2. Speculative run: executes safe `open_app`, defers unsafe `click`.
    model.enqueueFast(['open_app "Calculator"\nclick 80 90\n']);
    const specRes = await loop.submitPartial("open calculator and click");
    expect(specRes.status).toBe("completed");
    expect(executor.calls.some((c) => c.command.verb === "open_app")).toBe(
      true,
    );
    expect(executor.calls.some((c) => c.command.verb === "click")).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === "command.deferred" &&
          e.reason === "deferred_until_final_speech",
      ),
    ).toBe(true);

    // 3. Interruptible `wait` woken by pushed live motion frames (sampled <= 5).
    model.enqueueFast(["wait 2000\n"], ['say "Animation done"\ndone "ok"\n']);
    // Use real short sleep for the wait test so pushLive wakes an active wait.
    const realLoop = new LiveLoop({
      model,
      executor,
      frames,
      clock: Date.now,
      params: { waitFrameCoalesceMs: 25 },
    });
    realLoop.on((ev) => {
      if (ev.type === "command.dispatched" && ev.command.verb === "wait") {
        setTimeout(() => {
          for (let s = 20; s <= 26; s += 1) {
            realLoop.pushLive({ frame: makeFrame(s, Date.now()) });
          }
        }, 10);
      }
    });
    const waitStarted = Date.now();
    const waitTask = await realLoop.submitTask("Watch the animation");
    const waitElapsed = Date.now() - waitStarted;
    expect(waitTask.status).toBe("completed");
    expect(waitElapsed).toBeLessThan(600);
    // Next turn attached <= 5 motion-sampled frames.
    const contMsgs = model.fastRequests[model.fastRequests.length - 1]!;
    const contUser = contMsgs[contMsgs.length - 1];
    expect(countMessageImages(contUser)).toBeLessThanOrEqual(5);
    expect(countMessageImages(contUser)).toBeGreaterThanOrEqual(2);
    expect(extractMessageText(contUser)).toContain("Motion:");
    await realLoop.close();

    // 4. Privacy gate: `secureInput: true` frames are never attached to model turns.
    const secureClock = new FakeClock();
    const secureFrame = makeFrame(99, secureClock.now, { secureInput: true });
    const secureFrames = new FakeFrameSource(secureClock, secureFrame);
    secureFrames.capture = async () => secureFrame;
    const secureModel = new FakeModel();
    secureModel.enqueueFast(['say "Secure field active"\ndone "ok"\n']);
    const secureLoop = new LiveLoop({
      model: secureModel,
      executor: new FakeExecutor(secureClock),
      frames: secureFrames,
      clock: secureClock.fn,
      sleep: fastSleep(secureClock),
    });
    await secureLoop.submitTask("Check password field");
    const firstReq = secureModel.fastRequests[0]!;
    expect(countMessageImages(firstReq[firstReq.length - 1])).toBe(0);
    await secureLoop.close();

    await loop.close();
  });

  it("parses all recall_history forms, JSON aliases, and action cycle helpers", () => {
    expect(
      parseRecallDirective("recall_history 09:15:00 09:20:30 safari"),
    ).toEqual({
      mode: "time_range",
      raw: "recall_history 09:15:00 09:20:30 safari",
      startClock: "09:15:00",
      endClock: "09:20:30",
      keyword: "safari",
    });
    expect(parseRecallDirective("recall_history last 5m")).toEqual({
      mode: "last_duration",
      raw: "recall_history last 5m",
      lastSeconds: 300,
    });
    expect(parseRecallDirective("recall_history turns 2-4 invoice")).toEqual({
      mode: "turns",
      raw: "recall_history turns 2-4 invoice",
      turns: [2, 4],
      keyword: "invoice",
    });
    expect(parseRecallDirective("recall_history seq 10-18")).toEqual({
      mode: "seq",
      raw: "recall_history seq 10-18",
      seq: [10, 18],
    });

    const clock = new FakeClock();
    const history = new LiveHistory({ clock: clock.fn });
    history.recordUserInput("Open calculator", "voice", clock.now);
    history.recordFrame(makeFrame(1, clock.advance(50)), "initial");
    history.recordActions(1, [
      { raw: "click 10 20", ok: true, at: clock.advance(50) },
    ]);
    history.recordUserInput("Press 5 three times", "voice", clock.advance(100));
    history.recordFrame(makeFrame(2, clock.advance(50)), "step2");

    expect(history.recall("recall_history turns 1-1").totalMatchedEntries).toBe(
      3,
    );
    expect(history.recall("recall_history seq 1-2").frames).toHaveLength(2);
    expect(history.timeBounds()).toBeDefined();
    history.close();

    expect(
      parseSlowDecisionJson(
        '{"task_completed": false, "need_continue": true, "next_step": "click \\"{ok}\\""}',
      ),
    ).toEqual({
      taskCompleted: false,
      shouldContinue: true,
      nextActionPlan: 'click "{ok}"',
    });
    expect(
      parseWatchCleanupJson(
        '{"resolved_items": ["a"], "remaining_active_watches": ["b"], "should_keep_watching": true}',
      ),
    ).toEqual({
      resolvedItems: ["a"],
      remainingActiveWatches: ["b"],
      shouldKeepWatching: true,
    });

    expect(detectCycle(["a", "b", "a", "b"])).toBe(2);
    expect(detectCycle(["a", "b", "c", "a", "b", "c"])).toBe(3);
    expect(isExplicitRepeatRequest("press 5 three times")).toBe(true);
    expect(isExplicitRepeatRequest("open safari")).toBe(false);
  });

  it("executes run_bash alias identically to run_shell in SlowGear and sanitizes capped run_bash directives (spec §19.4)", async () => {
    expect(parseShellDirective("run_shell echo hello")).toBe("echo hello");
    expect(parseShellDirective("run_bash echo hello")).toBe("echo hello");
    expect(parseShellDirective("`run_bash ls -la`")).toBe("ls -la");
    expect(sanitizeSlowPlanForFastGear("run_bash echo leak")).not.toContain(
      "run_bash",
    );
    expect(
      sanitizeSlowPlanForFastGear("run_bash echo leak\nclick 120 140"),
    ).toBe("click 120 140");

    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();
    const metrics = new FakeMetrics();

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      metrics,
      params: { slowMaxToolRounds: 2 },
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    // 1. `run_bash echo hello` executes through SlowGear and returns stdout to the next Slow turn.
    model.enqueueFast(['escalate "check bash alias"\n']);
    model.enqueueSlow(
      {
        content:
          '{"task_completed": false, "should_continue": true, "next_action_plan": "run_bash echo hello"}',
        elapsedMs: 15,
      },
      {
        content:
          '{"task_completed": true, "should_continue": false, "next_action_plan": "say \\"Bash said hello\\""}',
        elapsedMs: 15,
      },
    );

    const completed = await loop.submitTask("Run bash hello");
    expect(completed.status).toBe("completed");
    expect(metrics.counters.toolRounds).toBe(1);
    const slowFollowUp = model.slowRequests[1]!;
    const followUpText = extractMessageText(
      slowFollowUp[slowFollowUp.length - 1],
    );
    expect(followUpText).toContain("run_bash echo hello");
    expect(followUpText).toContain("hello");

    // 2. When `slowMaxToolRounds` cap is reached with a trailing `run_bash` directive,
    // Fast gear receives the sanitized fallback plan (never a raw `run_bash` line).
    model.enqueueFast(
      ['escalate "cap bash alias"\n'],
      ['say "Proceeding safely"\ndone "finished"\n'],
    );
    model.enqueueSlow(
      {
        content:
          '{"task_completed": false, "should_continue": true, "next_action_plan": "run_bash echo round1"}',
        elapsedMs: 10,
      },
      {
        content:
          '{"task_completed": false, "should_continue": true, "next_action_plan": "run_bash echo round2"}',
        elapsedMs: 10,
      },
      {
        content:
          '{"task_completed": false, "should_continue": true, "next_action_plan": "run_bash echo leaked_cap"}',
        elapsedMs: 10,
      },
    );

    const capped = await loop.submitTask("Test run_bash cap sanitization");
    expect(capped.status).toBe("completed");
    const afterSlowFastReq = model.fastRequests[model.fastRequests.length - 1]!;
    const afterSlowUserText = extractMessageText(
      afterSlowFastReq[afterSlowFastReq.length - 1],
    );
    expect(afterSlowUserText).not.toContain("run_bash echo leaked_cap");
    expect(afterSlowUserText).toContain(
      "Inspect the visible screen directly and proceed with the next concrete GUI or reply action.",
    );

    await loop.close();
  });

  it("builds 71742ef platform-aware system prompts without macOS leaks, syncs target prompt idempotently, wakes wait in 0ms on pre-queued live speech, and honors Slow should_continue:false as paused even with pending live speech", async () => {
    // 1. Platform prompt profiles & Windows cmd.exe hint parity (`71742ef`)
    const macPrompt = buildLiveSystemPrompt({
      os: "macos",
      hostPlatform: "darwin",
    });
    const winPrompt = buildLiveSystemPrompt({
      os: "windows",
      hostPlatform: "win32",
    });
    const linuxPrompt = buildLiveSystemPrompt({
      os: "linux",
      hostPlatform: "linux",
    });
    const androidPrompt = buildLiveSystemPrompt({
      os: "phone",
      hostPlatform: "linux",
    });

    expect(macPrompt).toContain("macOS desktop");
    expect(macPrompt).toContain("Single-Action Closed-Loop GUI Rule");
    expect(macPrompt).toContain("[GEAR: REFLEX]");
    expect(macPrompt).toContain("[GEAR: ARBITER]");
    expect(macPrompt).toContain("# state:");
    expect(macPrompt).not.toContain("cmd.exe");

    expect(winPrompt).toContain("Windows desktop");
    expect(winPrompt).toContain("cmd.exe");
    expect(linuxPrompt).toContain("Linux desktop");
    expect(androidPrompt).toContain("Android device (via ADB)");

    for (const nonMac of [winPrompt, linuxPrompt, androidPrompt]) {
      for (const forbidden of [
        "macOS",
        "cmd+space",
        "Freeform",
        "Preview",
        "Metal",
      ]) {
        expect(nonMac).not.toContain(forbidden);
      }
    }

    // 2. LiveLoop target OS hot-switch (`syncTargetPrompt`) + 0ms wait wake + honoring Slow `should_continue: false` -> `status: "paused"`
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    let sleptDuringPreSpeechWait = false;
    const trackingSleep = (ms: number, signal?: AbortSignal): Promise<void> => {
      if (ms >= 1000) {
        sleptDuringPreSpeechWait = true;
      }
      if (signal?.aborted) return Promise.resolve();
      clock.advance(ms);
      return new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      os: "windows",
      clock: clock.fn,
      sleep: trackingSleep,
    });

    expect(loop.syncTargetPrompt("win32")).toBe(false);
    expect(loop.ledger.prefixEpoch).toBe(0);
    expect(loop.syncTargetPrompt("android")).toBe(true);
    expect(loop.targetOs).toBe("android");
    expect(loop.ledger.prefixEpoch).toBe(1);

    // Step 1: live speech arrives WHILE model is streaming `wait 1800` (before wait executes) -> 0ms wait!
    // Step 2: clicks Start (`click 640 400`) + `done`, while another speech note arrives before Slow reflect;
    // Slow sees the pending live update in `slowWarnings` and returns `should_continue: false` -> loop MUST honor `status: "paused"`!
    model.enqueueFast(
      async function* () {
        loop.pushLive({
          speech: "[Arena spoken audio cue]: Ready...",
          frame: makeFrame(2, clock.now),
          ratio: 0.14,
        });
        yield "wait 1800\n";
      },
      async function* () {
        loop.pushLive({
          speech: "[Arena spoken audio cue]: Confirm before proceeding",
        });
        yield 'click 640 400\ndone "started"\n';
      },
    );
    model.enqueueSlow({
      content:
        '{"task_completed": false, "should_continue": false, "next_action_plan": "Waiting for user to confirm deletion"}',
      elapsedMs: 25,
    });

    const pausedRes = await loop.submitTask("Listen and click that target");
    expect(pausedRes.status).toBe("paused");
    expect(sleptDuringPreSpeechWait).toBe(false);
    expect(model.fastRequests).toHaveLength(2);
    // Step 2 received both the pre-wait speech AND the screen change ratio note!
    const step2Text = extractMessageText(
      model.fastRequests[1]![model.fastRequests[1]!.length - 1],
    );
    expect(step2Text).toContain("Ready...");
    expect(step2Text).toContain("Live screen changed (14.0%, seq=2)");
    // Slow request received the speech that arrived during Step 2 in its warnings!
    const slowText = extractMessageText(
      model.slowRequests[0]![model.slowRequests[0]!.length - 1],
    );
    expect(slowText).toContain("Confirm before proceeding");

    await loop.close();
  });

  it("fails fast immediately on permission errors and 0-frame stale_context without spinning Slow gear or shell workarounds", async () => {
    // 1. Hard permission error (`tcc_denied` / `permission_denied` / `osascript error 1002`)
    //    halts remaining queued actions in the burst and aborts in 1 step with 0 Slow calls.
    const permClock = new FakeClock();
    const permFrames = new FakeFrameSource(
      permClock,
      makeFrame(1, permClock.now),
    );
    const permExec = new FakeExecutor(permClock);
    permExec.onExecute = () => ({ ok: false, error: "tcc_denied" });
    const permModel = new FakeModel();
    permModel.enqueueFast(['click 120 140\ntype "55+55"\npress return\n']);

    const permLoop = new LiveLoop({
      model: permModel,
      executor: permExec,
      frames: permFrames,
      clock: permClock.fn,
      sleep: fastSleep(permClock),
    });

    const permStarted = permClock.now;
    const permRes = await permLoop.submitTask("打开计算器算 55+55");
    expect(permRes.status).toBe("failed");
    expect(permRes.reason).toBe("tcc_denied");
    expect(permRes.steps).toBe(1);
    expect(permExec.calls).toHaveLength(1);
    expect(permModel.slowRequests).toHaveLength(0);
    expect(permFrames.waitFreshCalls).toHaveLength(0);
    expect(permClock.now - permStarted).toBeLessThan(100);
    await permLoop.close();

    // 2. Blind `0`-frame `stale_context` (Screen Recording ungranted -> `framesIngested: 0`)
    //    fails fast on Step 1 in < 100 ms simulated time instead of spinning 16 Fast + Slow steps.
    const blindClock = new FakeClock();
    const deadFrames: LiveFrameSource = {
      latest: () => undefined,
      waitFresh: async () => {
        blindClock.advance(400);
        return { fresh: false };
      },
      capture: async () => undefined,
    };
    const blindExec = new FakeExecutor(blindClock);
    blindExec.onExecute = () => ({ ok: false, error: "stale_context" });
    const blindModel = new FakeModel();
    for (let i = 0; i < 6; i += 1) {
      blindModel.enqueueFast(['open_app "Calculator"\n']);
    }

    const blindLoop = new LiveLoop({
      model: blindModel,
      executor: blindExec,
      frames: deadFrames,
      clock: blindClock.fn,
      sleep: fastSleep(blindClock),
    });

    const blindStarted = blindClock.now;
    const blindRes = await blindLoop.submitTask("打开计算器算 55+55");
    expect(blindRes.status).toBe("failed");
    expect(blindRes.reason).toBe("stale_context");
    expect(blindRes.steps).toBe(1);
    expect(blindModel.fastRequests).toHaveLength(1);
    expect(blindModel.slowRequests).toHaveLength(0);
    expect(blindClock.now - blindStarted).toBeLessThan(100);
    await blindLoop.close();
  });

  it("completes standalone open_app requests without Slow reflection overhead and deduplicates pre-executed speculative instant opens while keeping compound tasks multi-step", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      os: "macos",
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    // 1. Standalone typed "打开计算器": completes right after Step 1 `open_app` with 0 Slow calls and 0 post-action waitFresh sleeps.
    model.enqueueFast(['open_app "Calculator"\ndone "Calculator opened"\n']);
    const standaloneRes = await loop.submitTask("打开计算器", "text");
    expect(standaloneRes.status).toBe("completed");
    expect(standaloneRes.steps).toBe(1);
    expect(model.fastRequests).toHaveLength(1);
    expect(model.slowRequests).toHaveLength(0);
    expect(frames.waitFreshCalls).toHaveLength(0);

    // 2. Speculative instant pre-act recorded during partial speech + matching standalone final utterance:
    //    completes in 0 VLM calls and 0 duplicate `open_app` dispatches.
    const fastBeforeVoice = model.fastRequests.length;
    const execBeforeVoice = executor.calls.length;
    loop.recordInstantCommand("打开计算器", {
      verb: "open_app",
      kind: "gui",
      args: { app: "Calculator" },
      raw: 'open_app "Calculator"',
    });
    const dedupRes = await loop.submitTask("打开计算器", "voice");
    expect(dedupRes.status).toBe("completed");
    expect(dedupRes.steps).toBe(0);
    expect(model.fastRequests).toHaveLength(fastBeforeVoice);
    expect(model.slowRequests).toHaveLength(0);
    expect(executor.calls).toHaveLength(execBeforeVoice);

    // 3. Compound multi-step utterance ("打开计算器算 55+55") is NEVER short-circuited:
    //    runs full multi-step Fast loop + Slow verification, and avoids 400ms waitFresh timeout
    //    when `open_app` already delivered a fresh frame during execution.
    executor.onExecute = (cmd) => {
      if (cmd.verb === "open_app") {
        clock.advance(20);
        frames.setLatest(makeFrame(10, clock.now));
      }
    };
    model.enqueueFast(
      ['open_app "Calculator"\n'],
      ['type "55+55"\npress return\nsay "110"\ndone "computed"\n'],
    );
    model.enqueueSlow({
      content:
        '{"task_completed": true, "should_continue": false, "next_action_plan": ""}',
      elapsedMs: 20,
    });

    const compoundRes = await loop.submitTask("打开计算器算 55+55", "text");
    expect(compoundRes.status).toBe("completed");
    expect(compoundRes.steps).toBe(2);
    expect(model.slowRequests).toHaveLength(1);
    // Step 1 (`open_app`) consumed the fresh frame ingested during `open_app` without `waitFresh` or stale warning!
    expect(frames.waitFreshCalls).toHaveLength(1);
    const step2Prompt = extractMessageText(
      model.fastRequests[model.fastRequests.length - 1]![
        model.fastRequests[model.fastRequests.length - 1]!.length - 1
      ],
    );
    expect(step2Prompt).not.toContain(STALE_FRAME_WARNING);

    await loop.close();
  });

  it("continues step-by-step HUD overlay + wait pacing turns without premature completion in smart reflectMode", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    const sleptDurations: number[] = [];
    const loop = new LiveLoop({
      model,
      executor,
      frames,
      params: {
        reflectMode: "smart",
        fastBurstMaxSteps: 6,
        waitStreamingObserveMs: 550,
      },
      clock: clock.fn,
      sleep: (ms) => {
        sleptDurations.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
    });

    // Simulate active streaming frames before task starts so `alreadyStreaming` would clamp non-pacing waits to 550ms.
    loop.pushLive({ frame: makeFrame(2, clock.advance(100)) });

    // Model circles 3 dates across 3 separate Fast turns (`circle + wait 2000` without `done` on Steps 1-2, `done` on Step 3).
    model.enqueueFast(
      ["circle 200 300 30 color=coral\nwait 2000\n"],
      ["circle 300 300 30 color=coral\nwait 2000\n"],
      ['circle 400 300 30 color=coral\ndone "circled 3 dates"\n'],
    );

    const res = await loop.submitTask("每两秒圈一个日期，共 3 个");
    expect(res.status).toBe("completed");
    expect(res.steps).toBe(3);
    expect(
      executor.calls.filter((c) => c.command.kind === "overlay"),
    ).toHaveLength(3);
    // Both trailing overlay-pacing `wait 2000` commands slept the full 2000ms instead of clamping to 550ms!
    expect(sleptDurations.filter((d) => d === 2000)).toHaveLength(2);
    expect(model.slowRequests).toHaveLength(0);

    await loop.close();
  });

  it("never reuses a mid-typing frame captured before lastGui.finishedAt as a settled post-action frame", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);
    const model = new FakeModel();

    executor.onExecute = (cmd) => {
      if (cmd.verb === "type") {
        // Mid-typing frame arrives 40ms into typing (before `=` completes at +220ms).
        clock.advance(40);
        frames.setLatest(makeFrame(2, clock.now, { byteSeed: 2 }));
        clock.advance(180);
      }
    };
    frames.nextFreshQueue.push({
      frame: makeFrame(3, clock.now + 260, { byteSeed: 3 }),
      fresh: true,
    });

    model.enqueueFast(['type "18*18="\n'], ['say "324"\ndone "computed"\n']);
    model.enqueueSlow({
      content:
        '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
      elapsedMs: 10,
    });

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    const res = await loop.submitTask("Calculate 18*18");
    expect(res.status).toBe("completed");
    // Must wait for the post-completion frame (seq=3) rather than feeding mid-typing frame (seq=2) to Step 2!
    expect(frames.waitFreshCalls).toHaveLength(1);
    const step2Text = extractMessageText(
      model.fastRequests[1]![model.fastRequests[1]!.length - 1],
    );
    expect(step2Text).toContain("seq=3");
    expect(step2Text).not.toContain("seq=2");

    await loop.close();
  });

  it("passes completedMonotonicMs to waitFresh, skips redundant postActionSettleMs sleep, and serializes #runInstantClear in #activeRun", async () => {
    const clock = new FakeClock();
    const monotonicFrameSource = new FakeFrameSource(clock, {
      ...makeFrame(1, clock.now),
      captureMonotonicMs: 50_000,
    });
    const executor = new FakeExecutor(clock);
    executor.onExecute = (cmd) => {
      if (cmd.verb === "click") {
        return {
          completedMonotonicMs: 50_180,
          settledFrameSeq: 2,
        };
      }
      return undefined;
    };
    monotonicFrameSource.nextFreshQueue.push({
      frame: {
        ...makeFrame(2, clock.now + 10),
        companionSeq: 2,
        captureMonotonicMs: 50_200,
      },
      fresh: true,
    });

    const sleptDurations: number[] = [];
    const model = new FakeModel();
    model.enqueueFast(["click 100 100\n"], ['done "clicked"\n']);
    model.enqueueSlow({
      content:
        '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
      elapsedMs: 5,
    });

    const loop = new LiveLoop({
      model,
      executor,
      frames: monotonicFrameSource,
      params: { postActionSettleMs: 180 },
      clock: clock.fn,
      sleep: (ms) => {
        sleptDurations.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
    });

    const clickRes = await loop.submitTask("Click target");
    expect(clickRes.status).toBe("completed");
    expect(monotonicFrameSource.waitFreshCalls).toHaveLength(1);
    expect(monotonicFrameSource.waitFreshCalls[0]?.afterTs).toBe(50_180);
    expect(sleptDurations).not.toContain(180);

    // Concurrent submitTask during in-flight `#runInstantClear` must wait for clear's
    // `releaseAll()` + `endTask()` to finish before starting its own `beginTask()`.
    const lifecycle: string[] = [];
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });

    const clearExecutor: LiveExecutor = {
      beginTask() {
        lifecycle.push("beginTask");
      },
      async releaseAll() {
        lifecycle.push("releaseAll");
      },
      async endTask() {
        await Promise.resolve();
        lifecycle.push("endTask");
      },
      async execute(cmd) {
        lifecycle.push(`execute:${cmd.verb}`);
        if (cmd.verb === "clear") {
          await clearGate;
        }
        return {
          command: cmd,
          ok: true,
          startedAt: clock.now,
          finishedAt: clock.advance(5),
        };
      },
    };

    const clearModel = new FakeModel();
    clearModel.enqueueFast(['say "done"\ndone "ok"\n']);
    const clearLoop = new LiveLoop({
      model: clearModel,
      executor: clearExecutor,
      frames: monotonicFrameSource,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });

    const pClear = clearLoop.submitTask("clear");
    await Promise.resolve();
    const pFollow = clearLoop.submitTask("say hi");
    releaseClear();
    const [resClear, resFollow] = await Promise.all([pClear, pFollow]);

    expect(resClear.status).toBe("superseded");
    expect(resFollow.status).toBe("completed");
    expect(lifecycle).toEqual([
      "beginTask",
      "execute:clear",
      "releaseAll",
      "endTask",
      "beginTask",
      "execute:say",
      "releaseAll",
      "endTask",
    ]);

    await loop.close();
    await clearLoop.close();
  });

  it("aborts streamFast iterator + AbortSignal on done/escalate, enforces TokenBudgetGuard, and compacts on ContextOverflowError", async () => {
    const clock = new FakeClock();
    const frames = new FakeFrameSource(clock, makeFrame(1, clock.now));
    const executor = new FakeExecutor(clock);

    // 1) Early SSE abort when `done` is parsed and committed before trailing chunks settle.
    let iteratorReturned = false;
    let signalAbortedOnStream = false;
    const hangingTailModel: LiveModel = {
      lastTtftMs: 12,
      lastUsage: { promptTokens: 200, completionTokens: 10 },
      streamFast(_messages, signal) {
        signal.addEventListener(
          "abort",
          () => {
            signalAbortedOnStream = true;
          },
          { once: true },
        );
        return {
          [Symbol.asyncIterator](): AsyncIterator<string> {
            let idx = 0;
            return {
              next(): Promise<IteratorResult<string>> {
                idx += 1;
                if (idx === 1) {
                  return Promise.resolve({
                    value: 'done "early"\n',
                    done: false,
                  });
                }
                return new Promise<IteratorResult<string>>(() => {
                  // Never resolves unless aborted / returned.
                });
              },
              return(): Promise<IteratorResult<string>> {
                iteratorReturned = true;
                return Promise.resolve({ value: undefined, done: true });
              },
            };
          },
        };
      },
      async completeSlow() {
        return {
          content: '{"goal_met": true, "keep_running": false, "next_plan": ""}',
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };

    const earlyLoop = new LiveLoop({
      model: hangingTailModel,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    const earlyRes = await earlyLoop.submitTask("Finish immediately");
    expect(earlyRes.status).toBe("completed");
    expect(iteratorReturned).toBe(true);
    expect(signalAbortedOnStream).toBe(true);
    await earlyLoop.close();

    // 2) TokenBudgetGuard terminates cleanly with `failed` (`budget_exceeded`).
    const budgetModel = new FakeModel();
    budgetModel.enqueueFast(["click 10 10\n"], ["click 20 20\n"]);
    const guard = new TokenBudgetGuard({
      taskTokenBudget: 150,
      dailyTokenBudget: 10_000,
      nowMs: clock.fn,
    });
    const budgetLoop = new LiveLoop({
      model: budgetModel,
      executor,
      frames,
      tokenBudgetGuard: guard,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    // Patch FakeModel's usage via custom wrapper exceeding 150 uncached tokens on step 1.
    const cappedModel: LiveModel = {
      get lastTtftMs() {
        return 10;
      },
      get lastUsage() {
        return { promptTokens: 220, cachedTokens: 100, completionTokens: 60 };
      },
      streamFast(m, s) {
        return budgetModel.streamFast(m, s);
      },
      completeSlow(m, s) {
        return budgetModel.completeSlow(m, s);
      },
      prefill(m, s) {
        return budgetModel.prefill(m, s);
      },
      detectMaxModelLen() {
        return budgetModel.detectMaxModelLen();
      },
    };
    budgetLoop.setModel(cappedModel);
    const budgetRes = await budgetLoop.submitTask("Exceed budget");
    expect(budgetRes.status).toBe("failed");
    expect(budgetRes.reason).toBe("budget_exceeded");
    expect(budgetModel.fastRequests).toHaveLength(1);
    expect(budgetModel.slowRequests).toHaveLength(0);
    await budgetLoop.close();

    // 3) ContextOverflowError on Fast triggers compactForContextOverflow() and retries cleanly.
    let overflowAttempts = 0;
    let seenCompactedMessages: ChatMessage[] = [];
    const overflowModel: LiveModel = {
      lastTtftMs: 5,
      lastUsage: { promptTokens: 100, completionTokens: 5 },
      streamFast(messages) {
        overflowAttempts += 1;
        seenCompactedMessages = [...messages];
        if (overflowAttempts === 1) {
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () =>
                  Promise.reject(
                    new ContextOverflowError(400, "context_length_exceeded"),
                  ),
              };
            },
          };
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield 'done "recovered"\n';
          },
        };
      },
      async completeSlow() {
        return {
          content: '{"goal_met": true, "keep_running": false, "next_plan": ""}',
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };
    const overflowLoop = new LiveLoop({
      model: overflowModel,
      executor,
      frames,
      clock: clock.fn,
      sleep: fastSleep(clock),
    });
    overflowLoop.ledger.appendUser("Old turn 1", [
      {
        seq: 91,
        ts: clock.now,
        width: 100,
        height: 100,
        dataUrl: "data:image/jpeg;base64,AAA",
      },
    ]);
    overflowLoop.ledger.appendAssistant("click 1 1");
    overflowLoop.ledger.appendUser("Old turn 2", [
      {
        seq: 92,
        ts: clock.now,
        width: 100,
        height: 100,
        dataUrl: "data:image/jpeg;base64,BBB",
      },
    ]);
    overflowLoop.ledger.appendAssistant("click 2 2");

    const overflowRes = await overflowLoop.submitTask("Recover from 400");
    expect(overflowRes.status).toBe("completed");
    expect(overflowAttempts).toBe(2);
    expect(
      seenCompactedMessages.some(
        (m) =>
          typeof m.content === "string" &&
          m.content.includes("Compacted earlier timeline"),
      ),
    ).toBe(true);
    await overflowLoop.close();
  });
});
