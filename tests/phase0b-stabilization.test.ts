import { existsSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};
import {
  downscaleJpegWithDimensions,
  getFramesWorkerPoolStats,
  LiveFrameStore,
} from "../packages/core/src/live/frames.js";
import { LiveSkydiveHost } from "../packages/core/src/live/host.js";
import { LiveLedger } from "../packages/core/src/live/ledger.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import { resolveLiveParams } from "../packages/core/src/live/params.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
  LiveSlowCompletion,
} from "../packages/core/src/live/types.js";
import { TokenBudgetGuard } from "../packages/core/src/models/provider-matrix.js";
import {
  BINARY_KIND_JPEG,
  type MediaFrameMetaData,
} from "../packages/core/src/protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../packages/core/src/transport/companion-transport.js";

function makeJpeg(
  width: number,
  height: number,
  bg: readonly [number, number, number],
  rectColor: readonly [number, number, number] = [240, 180, 40],
  rectX = 60,
): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const idx = i * 4;
    data[idx] = bg[0];
    data[idx + 1] = bg[1];
    data[idx + 2] = bg[2];
    data[idx + 3] = 255;
  }
  for (let y = 80; y < Math.min(height, 260); y += 1) {
    for (let x = rectX; x < Math.min(width, rectX + 260); x += 1) {
      const idx = (y * width + x) * 4;
      data[idx] = rectColor[0];
      data[idx + 1] = rectColor[1];
      data[idx + 2] = rectColor[2];
      data[idx + 3] = 255;
    }
  }
  const encoded = jpegJs.encode({ width, height, data }, 85);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeFrameMeta(
  seq: number,
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  const width = overrides.width ?? 160;
  const height = overrides.height ?? 90;
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width,
    height,
    scale: 1,
    active_display_rect: [0, 0, width, height],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, width, height],
        x: 0,
        y: 0,
        width,
        height,
        scale: 1,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 40, y: 40 },
    frontmost_app: "Finder",
    ...overrides,
  };
}

class DeterministicClock {
  now = 1_700_000_000_000;
  readonly fn = (): number => this.now;
  advance(ms: number): number {
    this.now += ms;
    return this.now;
  }
}

const activeServers: http.Server[] = [];

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ readonly baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${String(addr.port)}/v1` };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (!srv) continue;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe("Phase 0B M0B-1 Stabilization", () => {
  it("aborts SSE immediately on `escalate` without waiting for trailing tokens and proceeds cleanly to SlowGear", async () => {
    const clock = new DeterministicClock();
    const frame: LiveFrame = {
      seq: 1,
      ts: clock.now,
      jpeg: new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9]),
      width: 1280,
      height: 720,
      companionSeq: 1,
      frameGen: 1,
      captureMonotonicMs: 1_000,
    };
    const frames: LiveFrameSource = {
      latest: () => frame,
      waitFresh: async () => ({ frame, fresh: true }),
      capture: async () => frame,
    };
    const executor: LiveExecutor = {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command: LiveCommand): Promise<LiveActionResult> {
        return {
          command,
          ok: true,
          startedAt: clock.now,
          finishedAt: clock.advance(5),
        };
      },
    };

    let iteratorReturned = false;
    let fastAborted = false;
    let slowCalls = 0;

    const model: LiveModel = {
      lastTtftMs: 8,
      lastUsage: { promptTokens: 120, cachedTokens: 80, completionTokens: 10 },
      streamFast(_messages, signal) {
        signal.addEventListener(
          "abort",
          () => {
            fastAborted = true;
          },
          { once: true },
        );
        return {
          [Symbol.asyncIterator](): AsyncIterator<string> {
            let chunkIdx = 0;
            return {
              next() {
                chunkIdx += 1;
                if (chunkIdx === 1) {
                  return Promise.resolve({
                    value: 'escalate "need arbiter"\n',
                    done: false,
                  });
                }
                return new Promise<IteratorResult<string>>(() => {
                  // Stalled trailing token stream that must never be waited on.
                });
              },
              return() {
                iteratorReturned = true;
                return Promise.resolve({ value: undefined, done: true });
              },
            };
          },
        };
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":"Handled"}',
          usage: { promptTokens: 200, cachedTokens: 150, completionTokens: 25 },
          elapsedMs: 10,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
    });

    const result = await loop.submitTask("Complex action");
    expect(result.status).toBe("completed");
    expect(iteratorReturned).toBe(true);
    expect(fastAborted).toBe(true);
    expect(slowCalls).toBe(1);
    await loop.close();
  });

  it("accounts Slow-gear token usage in TokenBudgetGuard and resets task budget while keeping daily budget", async () => {
    const clock = new DeterministicClock();
    const frame: LiveFrame = {
      seq: 1,
      ts: clock.now,
      jpeg: new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9]),
      width: 1280,
      height: 720,
      companionSeq: 1,
      frameGen: 1,
    };
    const frames: LiveFrameSource = {
      latest: () => frame,
      waitFresh: async () => ({ frame, fresh: true }),
      capture: async () => frame,
    };
    const executor: LiveExecutor = {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command: LiveCommand): Promise<LiveActionResult> {
        return {
          command,
          ok: true,
          startedAt: clock.now,
          finishedAt: clock.advance(5),
        };
      },
    };

    const guard = new TokenBudgetGuard({
      taskTokenBudget: 120,
      dailyTokenBudget: 180,
      nowMs: clock.fn,
    });

    let step = 0;
    const model: LiveModel = {
      lastTtftMs: 5,
      // Fast uses 60 uncached tokens (100 - 50 + 10 = 60).
      lastUsage: { promptTokens: 100, cachedTokens: 50, completionTokens: 10 },
      streamFast() {
        step += 1;
        return {
          async *[Symbol.asyncIterator]() {
            if (step === 1) {
              yield 'escalate "need slow"\n';
            } else {
              yield 'done "ok"\n';
            }
          },
        };
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        // Slow uses 80 uncached tokens -> 60 + 80 = 140 (> 120 task budget!).
        return {
          content:
            '{"goal_met":false,"keep_running":true,"next_plan":"click 60 60"}',
          usage: { promptTokens: 150, cachedTokens: 100, completionTokens: 30 },
          elapsedMs: 5,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      tokenBudgetGuard: guard,
      clock: clock.fn,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
    });

    const task1 = await loop.submitTask("Run step 1 and exceed task cap in Slow");
    expect(task1.status).toBe("failed");
    expect(task1.reason).toBe("budget_exceeded");
    expect(guard.checkBudget().dailyTokensUsed).toBe(140);

    // Task 2 resets task counter (0/120), but daily counter is at 140/180 so 60 tokens pushes daily to 200 (> 180).
    step = 0;
    const task2 = await loop.submitTask("Second task hits daily cap");
    expect(task2.status).toBe("failed");
    expect(task2.reason).toBe("budget_exceeded");
    expect(guard.checkBudget().dailyTokensUsed).toBe(200);
    await loop.close();
  });

  it("enforces the HOL-blocking guard and /v1/loads idle probe around preencodeFrame", async () => {
    const clock = new DeterministicClock();
    const frame1: LiveFrame = {
      seq: 1,
      ts: clock.now,
      jpeg: new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]),
      width: 1280,
      height: 720,
      companionSeq: 1,
      frameGen: 1,
    };
    const frame2: LiveFrame = { ...frame1, seq: 2 };
    const frame3: LiveFrame = { ...frame1, seq: 3 };
    const frames: LiveFrameSource = {
      latest: () => frame1,
      waitFresh: async () => ({ frame: frame1, fresh: true }),
      capture: async () => frame1,
    };
    const executor: LiveExecutor = {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command: LiveCommand): Promise<LiveActionResult> {
        return {
          command,
          ok: true,
          startedAt: clock.now,
          finishedAt: clock.advance(5),
        };
      },
    };

    const preencodeCalls: Array<{
      readonly len: number;
      readonly opts?: Record<string, unknown>;
    }> = [];
    let serverIdleValue = false;

    const model: LiveModel & {
      preencodeFrame: (
        bytes: Uint8Array,
        opts?: Record<string, unknown>,
      ) => Promise<{ ok: boolean; status: string }>;
    } = {
      lastTtftMs: 5,
      streamFast() {
        return {
          async *[Symbol.asyncIterator]() {
            yield 'done "ok"\n';
          },
        };
      },
      async completeSlow() {
        return {
          content: '{"goal_met":true,"keep_running":false,"next_plan":""}',
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
      async preencodeFrame(bytes, opts) {
        preencodeCalls.push({ len: bytes.byteLength, opts });
        return { ok: true, status: "ready" };
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: clock.fn,
      isServerIdle: () => serverIdleValue,
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
    });

    // Blocked when speech < 450 ms or diffRatio >= 0.005.
    expect(
      await loop.maybePreencodeIdleFrame(frame1, {
        continuousSpeechMs: 300,
        diffRatio: 0.001,
      }),
    ).toBe(false);
    expect(
      await loop.maybePreencodeIdleFrame(frame1, {
        continuousSpeechMs: 500,
        diffRatio: 0.01,
      }),
    ).toBe(false);

    // Blocked when /v1/loads reports server busy (`serverIdleValue = false`).
    expect(
      await loop.maybePreencodeIdleFrame(frame1, {
        continuousSpeechMs: 500,
        diffRatio: 0.002,
      }),
    ).toBe(false);
    expect(preencodeCalls).toHaveLength(0);

    // Allowed when /v1/loads reports idle and continuous speech >= 450ms + diffRatio < 0.005.
    serverIdleValue = true;
    expect(
      await loop.maybePreencodeIdleFrame(frame1, {
        continuousSpeechMs: 500,
        diffRatio: 0.002,
      }),
    ).toBe(true);
    expect(preencodeCalls).toHaveLength(1);
    expect(preencodeCalls[0]?.opts?.serverIdle).toBe(true);

    // Deduplicated for same seq.
    expect(
      await loop.maybePreencodeIdleFrame(frame1, {
        continuousSpeechMs: 600,
        diffRatio: 0.001,
      }),
    ).toBe(false);

    // Allowed via pushLive on static speech with new seq.
    loop.pushLive({ frame: frame2, ratio: 0.001, continuousSpeechMs: 460 });
    await new Promise((r) => setTimeout(r, 15));
    expect(preencodeCalls).toHaveLength(2);

    // Idle post-settle works when idle, and never fires for secureInput frames.
    expect(
      await loop.maybePreencodeIdleFrame(
        { ...frame3, secureInput: true },
        { idlePostSettle: true },
      ),
    ).toBe(false);
    expect(
      await loop.maybePreencodeIdleFrame(frame3, { idlePostSettle: true }),
    ).toBe(true);
    expect(preencodeCalls).toHaveLength(3);
    await loop.close();
  });

  it("wires LiveSkydiveHost + LiveModelClient HTTP 400 ContextOverflowError to compactForContextOverflow() and retries cleanly", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    let chatCall = 0;

    const { baseUrl } = await startHttpServer((req, res) => {
      void (async () => {
        if (req.method === "GET" && req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen4-test" }] }));
          return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          chatCall += 1;
          const chunks: Buffer[] = [];
          for await (const c of req) {
            chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
          }
          const body = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          ) as Record<string, unknown>;
          receivedBodies.push(body);

          if (chatCall === 3) {
            // Simulate context overflow on turn 2's first attempt!
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message:
                    "This model's maximum context length is 4096 tokens. context_length_exceeded",
                },
              }),
            );
            return;
          }

          const content =
            chatCall === 1
              ? 'say "step1"\ndone "step1"\n'
              : chatCall === 2
                ? 'say "step2"\ndone "step2"\n'
                : 'say "recovered"\ndone "recovered"\n';
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      })();
    });

    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: {
        provider: "openai-compatible",
        baseUrl,
        modelName: "qwen4-test",
      },
      params: {
        reflectMode: "smart",
      },
    });
    await host.start();

    const companion = createCompanionClient();
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9501,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });

    const sendTestFrame = (seq: number, r: number): void => {
      companion.sendEnvelope("media.frame.meta", makeFrameMeta(seq));
      companion.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        seq,
        makeJpeg(160, 90, [r, 40, 80]),
      );
    };

    sendTestFrame(1, 20);
    const r1 = await host.runTurn("Turn 1");
    expect(r1.ok).toBe(true);

    sendTestFrame(2, 90);
    const r2 = await host.runTurn("Turn 2");
    expect(r2.ok).toBe(true);

    sendTestFrame(3, 170);
    const r3 = await host.runTurn("Turn 3 overflows and retries");
    expect(r3.ok).toBe(true);
    expect(r3.doneSummary).toBe("recovered");

    // Attempt 3 hit 400; attempt 4 retried with compacted summary messages!
    expect(chatCall).toBe(4);
    const attempt3Msgs = receivedBodies[2]?.messages as ChatMessage[];
    const attempt4Msgs = receivedBodies[3]?.messages as ChatMessage[];
    expect(attempt4Msgs.length).toBeLessThan(attempt3Msgs.length);
    expect(
      attempt4Msgs.some(
        (m) =>
          typeof m.content === "string" &&
          m.content.includes("Compacted earlier timeline"),
      ),
    ).toBe(true);

    await host.stop("shutdown");
  });

  it("keeps Node's event loop unblocked (50 Hz timer ticks) during worker_threads sampleMotionAsync and compiles dist/live/frames-worker.js", async () => {
    const distWorkerPath = path.resolve(
      import.meta.dirname,
      "../packages/core/dist/live/frames-worker.js",
    );
    expect(existsSync(distWorkerPath)).toBe(true);

    // Verify compiled dist worker responds directly over worker_threads too.
    const distWorker = new Worker(distWorkerPath);
    try {
      const sampleInput = makeJpeg(1280, 720, [40, 80, 120]);
      const distRes = await new Promise<{
        readonly op: string;
        readonly results: ReadonlyArray<{ width: number; height: number }>;
      }>((resolve, reject) => {
        distWorker.once("message", resolve);
        distWorker.once("error", reject);
        distWorker.postMessage({
          id: 1,
          op: "downscaleBatch",
          items: [
            {
              jpeg: sampleInput,
              maxEdge: 640,
              quality: 50,
              width: 1280,
              height: 720,
            },
          ],
        });
      });
      expect(distRes.op).toBe("downscaleBatch");
      expect(distRes.results[0]?.width).toBe(640);
      expect(distRes.results[0]?.height).toBe(360);
    } finally {
      await distWorker.terminate();
    }

    const store = new LiveFrameStore({
      params: resolveLiveParams({
        frameMaxEdge: 1280,
        motionFrameMaxEdge: 640,
        motionFrameJpegQuality: 50,
      }),
    });

    const frames: LiveFrame[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const jpeg = makeJpeg(
        1920,
        1080,
        [20 + i * 30, 50, 100],
        [250, 220, 40],
        60 + i * 160,
      );
      frames.push({
        seq: i,
        ts: 1_000 + i * 80,
        jpeg,
        width: 1920,
        height: 1080,
        companionSeq: i,
        frameGen: 1,
      });
    }

    let timerTicks = 0;
    const interval = setInterval(() => {
      timerTicks += 1;
    }, 10);

    const beforeCompleted = getFramesWorkerPoolStats().completedWorkerJobs;
    const sampled = await store.sampleMotionAsync(frames, 5);
    clearInterval(interval);

    const afterCompleted = getFramesWorkerPoolStats().completedWorkerJobs;
    expect(afterCompleted).toBeGreaterThan(beforeCompleted);
    expect(sampled).toHaveLength(5);
    expect(timerTicks).toBeGreaterThanOrEqual(2);

    // Output dimensions & bytes match synchronous downscaleJpegWithDimensions bit-for-bit.
    const expectedFirst = downscaleJpegWithDimensions(
      frames[0]!.jpeg,
      640,
      50,
      { width: 1920, height: 1080 },
    );
    expect(sampled[0]?.width).toBe(640);
    expect(sampled[0]?.height).toBe(360);
    expect(Buffer.compare(sampled[0]!.jpeg, expectedFirst.jpeg)).toBe(0);
    expect(sampled[4]?.width).toBe(1920);
    expect(sampled[4]?.height).toBe(1080);

    // Verify LiveLedger #pruneImages sets needsPrefill=true when stripped > 0.
    const ledger = new LiveLedger({ systemPrompt: "System" });
    for (let i = 1; i <= 4; i += 1) {
      ledger.appendUser(`Step ${String(i)}`, [
        {
          seq: i,
          ts: 1_000 + i,
          width: 1280,
          height: 720,
          dataUrl: `data:image/jpeg;base64,img${String(i)}`,
        },
      ]);
      ledger.appendAssistant("click 10 10");
    }
    expect(ledger.pruneOldImages(2, 1)).toBe(3);
    expect(ledger.needsPrefill).toBe(true);
  });
});
