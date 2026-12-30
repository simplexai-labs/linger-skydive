import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { TokenBudgetGuard } from "../packages/core/src/models/provider-matrix.js";
import {
  LiveFrameStore,
  readJpegDimensions,
} from "../packages/core/src/live/frames.js";
import { LiveSkydiveHost } from "../packages/core/src/live/host.js";
import {
  LiveLedger,
  type LedgerImage,
} from "../packages/core/src/live/ledger.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import { LiveModelClient } from "../packages/core/src/live/model-client.js";
import { resolveLiveParams } from "../packages/core/src/live/params.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveModel,
  LiveSlowCompletion,
} from "../packages/core/src/live/types.js";
import { createInMemoryCompanionTransportPair } from "../packages/core/src/transport/companion-transport.js";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality?: number,
  ) => { data: Buffer; width: number; height: number };
};

function makeRealJpeg(
  width: number,
  height: number,
  rgb: readonly [number, number, number] = [42, 96, 168],
  quality = 75,
): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      data[idx] = (rgb[0] + (x % 37)) & 0xff;
      data[idx + 1] = (rgb[1] + (y % 41)) & 0xff;
      data[idx + 2] = rgb[2];
      data[idx + 3] = 255;
    }
  }
  const encoded = jpegJs.encode({ width, height, data }, quality);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeJpegLedgerImage(
  seq: number,
  width: number,
  height: number,
  rgb?: readonly [number, number, number],
): LedgerImage {
  const bytes = makeRealJpeg(width, height, rgb);
  return {
    seq,
    ts: 1_700_000_000_000 + seq * 100,
    width,
    height,
    dataUrl: `data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`,
  };
}

function makeFrame(
  seq: number,
  width: number,
  height: number,
  rgb?: readonly [number, number, number],
): LiveFrame {
  return {
    seq,
    ts: 1_700_000_000_000 + seq * 100,
    jpeg: makeRealJpeg(width, height, rgb),
    width,
    height,
    companionSeq: seq,
    frameGen: 1,
  };
}

function makeScriptedExecutor(): LiveExecutor {
  return {
    beginTask() {},
    endTask: () => Promise.resolve(),
    releaseAll: () => Promise.resolve(),
    execute: (cmd: LiveCommand): Promise<LiveActionResult> => {
      const now = Date.now();
      return Promise.resolve({
        command: cmd,
        ok: true,
        startedAt: now,
        finishedAt: now + 5,
      });
    },
  };
}

describe("Phase 2 M2-1: Client AOT Idle-Slice Frame Compaction (640x352)", () => {
  it("skips compaction below 75% watermark and downscales older unpinned frames to <= 640x352 at >= 75%", async () => {
    const params = resolveLiveParams({
      contextWindowTokens: 11_000,
      slowMaxTokens: 1_000,
      rolloverIdleRatio: 0.85,
      evictHighRatio: 0.9,
      evictTargetRatio: 0.5,
      motionFrameJpegQuality: 50,
    });
    const ledger = new LiveLedger({
      systemPrompt: "System prompt",
      params,
      reserveOutputTokens: 1_000,
    });
    expect(ledger.inputBudget).toBe(10_000);

    // Pinned Turn 0 (1280x704 -> 1501 tok) + 2 turns -> well below 75% (7500).
    ledger.appendUser("Pinned opening task", [makeJpegLedgerImage(1, 1280, 704)], {
      pinned: true,
      tag: "first_task",
    });
    ledger.appendAssistant('open_app "Notes"');

    ledger.appendUser("Step 2", [makeJpegLedgerImage(2, 1280, 720)]);
    ledger.appendAssistant("click 100 100");

    const below = await ledger.compactOlderFramesAot();
    expect(below.compactedImages).toBe(0);
    expect(below.needsPrefill).toBe(false);

    // Push tokens >= 75% (7,500) and < 85% (8,500) with 3 more image turns.
    ledger.appendUser("Step 3", [makeJpegLedgerImage(3, 1280, 704)]);
    ledger.appendAssistant("click 200 200");
    ledger.appendUser("Step 4", [makeJpegLedgerImage(4, 1280, 720)]);
    ledger.appendAssistant("click 300 300");
    ledger.appendUser("Step 5 active", [makeJpegLedgerImage(5, 1280, 720)]);
    ledger.appendAssistant('done "ok"');

    const tokensBefore = ledger.estimateTokens();
    expect(tokensBefore).toBeGreaterThanOrEqual(7_500);
    expect(tokensBefore).toBeLessThan(8_500);

    const res = await ledger.compactOlderFramesAot({
      keepRecentTurns: 1,
      sliceBudgetMs: 20,
    });

    expect(res.aborted).toBe(false);
    expect(res.compactedImages).toBe(3);
    expect(res.compactedTurns).toBe(3);
    expect(res.tokensBefore).toBe(tokensBefore);
    expect(res.tokensAfter).toBeLessThan(tokensBefore);
    expect(res.needsPrefill).toBe(true);
    expect(ledger.needsPrefill).toBe(true);
    expect(ledger.prefixEpoch).toBe(1);

    // Pinned Turn 0 remains untouched at 1280x704.
    expect(ledger.turns[0]?.images[0]?.width).toBe(1280);
    expect(ledger.turns[0]?.images[0]?.height).toBe(704);

    // Older unpinned turns (seq 2, 3, 4) are downscaled <= 640x352 (640x352 for 1280x704, 625x352 for 1280x720).
    const img2 = ledger.turns[2]?.images[0];
    const img3 = ledger.turns[4]?.images[0];
    const img4 = ledger.turns[6]?.images[0];
    expect(img2).toBeDefined();
    expect(img3).toBeDefined();
    expect(img4).toBeDefined();
    expect(img2!.width).toBeLessThanOrEqual(640);
    expect(img2!.height).toBeLessThanOrEqual(352);
    expect(img3!.width).toBe(640);
    expect(img3!.height).toBe(352);
    expect(img4!.width).toBeLessThanOrEqual(640);
    expect(img4!.height).toBeLessThanOrEqual(352);

    // Verify actual encoded JPEG bytes match compacted dimensions.
    const b64_3 = img3!.dataUrl.split(",")[1]!;
    expect(readJpegDimensions(Buffer.from(b64_3, "base64"))).toEqual({
      width: 640,
      height: 352,
    });

    // Latest unpinned turn (seq 5) stays full-resolution.
    expect(ledger.turns[8]?.images[0]?.width).toBe(1280);
    expect(ledger.turns[8]?.images[0]?.height).toBe(720);

    // Idempotent second call compacts 0 additional images.
    const second = await ledger.compactOlderFramesAot({ force: true });
    expect(second.compactedImages).toBe(0);
  });

  it("yields in ~20ms idle slices and aborts cleanly when foreground signal fires", async () => {
    const ledger = new LiveLedger({
      systemPrompt: "Sys",
      params: resolveLiveParams({ contextWindowTokens: 12_000 }),
      reserveOutputTokens: 1_000,
    });
    for (let i = 1; i <= 5; i += 1) {
      ledger.appendUser(`Step ${String(i)}`, [
        makeJpegLedgerImage(i, 1280, 704),
      ]);
      ledger.appendAssistant("noop");
    }

    const ac = new AbortController();
    let downscaleCalls = 0;
    const res = await ledger.compactOlderFramesAot({
      force: true,
      keepRecentTurns: 1,
      sliceBudgetMs: 0,
      signal: ac.signal,
      downscale: async (jpeg) => {
        downscaleCalls += 1;
        if (downscaleCalls === 2) {
          ac.abort();
        }
        return {
          jpeg,
          width: 640,
          height: 352,
        };
      },
    });

    expect(res.aborted).toBe(true);
    expect(downscaleCalls).toBe(2);
    expect(res.compactedImages).toBe(1);
  });

  it("LiveLoop triggers AOT compaction & background prefill only when watermark >= 75% and GET /v1/loads is idle", async () => {
    let loadsIdle = false;
    let loadsProbes = 0;
    const prefillCalls: Array<{
      readonly priority: string | null;
      readonly messages: readonly ChatMessage[];
    }> = [];

    const client = new LiveModelClient({
      baseUrl: "http://127.0.0.1:18899/v1",
      model: "qwen4-test",
      fetchFn: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("/v1/loads")) {
          loadsProbes += 1;
          return new Response(
            JSON.stringify({
              idle: loadsIdle,
              busy: !loadsIdle,
              in_flight: loadsIdle ? 0 : 1,
              queued: 0,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/chat/completions")) {
          const headers = new Headers(init?.headers);
          const rawBody =
            typeof init?.body === "string" ? init.body : "{}";
          const body = JSON.parse(rawBody) as {
            readonly messages: ChatMessage[];
          };
          prefillCalls.push({
            priority: headers.get("x-skydive-priority"),
            messages: body.messages,
          });
          const sse =
            'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":90}}}\n\n' +
            "data: [DONE]\n\n";
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const params = resolveLiveParams({
      contextWindowTokens: 11_000,
      slowMaxTokens: 1_000,
      rolloverIdleRatio: 0.85,
      evictHighRatio: 0.9,
      prefillOnRollover: true,
    });
    const ledger = new LiveLedger({
      systemPrompt: "System prompt",
      params,
      reserveOutputTokens: 1_000,
    });
    for (let i = 1; i <= 5; i += 1) {
      ledger.appendUser(`Step ${String(i)}`, [
        makeJpegLedgerImage(i, 1280, 704),
      ]);
      ledger.appendAssistant(`click ${String(i * 10)} 100`);
    }
    expect(ledger.estimateTokens()).toBeGreaterThanOrEqual(7_500);

    const prefillsCount = { count: 0 };
    const loop = new LiveLoop({
      model: client,
      executor: makeScriptedExecutor(),
      frames: new LiveFrameStore(),
      ledger,
      params,
      metrics: {
        increment(counter) {
          if (counter === "prefills") prefillsCount.count += 1;
        },
      },
    });

    // 1. Server busy (`/v1/loads` -> idle: false) => AOT compaction MUST NOT run.
    expect(await loop.maybeRunAotIdleCompaction()).toBe(false);
    expect(loadsProbes).toBe(1);
    expect(prefillCalls).toHaveLength(0);
    expect(ledger.turns[0]?.images[0]?.width).toBe(1280);

    // 2. Server idle (`/v1/loads` -> idle: true) => AOT compacts older frames to 640x352 and schedules background prefill.
    loadsIdle = true;
    expect(await loop.maybeRunAotIdleCompaction()).toBe(true);
    expect(loadsProbes).toBe(2);
    expect(ledger.turns[0]?.images[0]?.width).toBe(640);
    expect(ledger.turns[0]?.images[0]?.height).toBe(352);

    // Wait briefly for the async background prefill microtask/fetch to complete.
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    expect(prefillCalls.length).toBeGreaterThanOrEqual(1);
    expect(prefillCalls.every((c) => c.priority === "background")).toBe(true);
    expect(ledger.needsPrefill).toBe(false);
    expect(prefillsCount.count).toBe(1);

    await loop.close();
  });

  it("cancels in-flight AOT idle compaction immediately when a foreground task is submitted", async () => {
    const params = resolveLiveParams({
      contextWindowTokens: 10_000,
      slowMaxTokens: 1_000,
      rolloverIdleRatio: 0.85,
      prefillOnRollover: false,
    });
    const budget = new TokenBudgetGuard({
      taskTokenBudget: 1_000,
      dailyTokenBudget: 10_000,
    });
    budget.recordTokens(800); // 80% TokenBudgetGuard watermark

    const ledger = new LiveLedger({
      systemPrompt: "Sys",
      params,
      reserveOutputTokens: 1_000,
    });
    ledger.appendUser("Step 1", [makeJpegLedgerImage(1, 1280, 704)]);
    ledger.appendAssistant("click 10 10");
    ledger.appendUser("Step 2", [makeJpegLedgerImage(2, 1280, 704)]);
    ledger.appendAssistant("click 20 20");

    let idleProbeResolved = false;
    let releaseIdleProbe!: (val: boolean) => void;
    let fastCalls = 0;

    const model: LiveModel = {
      async *streamFast(_m, _s): AsyncIterable<string> {
        fastCalls += 1;
        yield 'answer "ok"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };

    const loop = new LiveLoop({
      model,
      executor: makeScriptedExecutor(),
      frames: new LiveFrameStore(),
      ledger,
      params,
      tokenBudgetGuard: budget,
      isServerIdle: () =>
        new Promise<boolean>((resolve) => {
          releaseIdleProbe = (val: boolean) => {
            idleProbeResolved = true;
            resolve(val);
          };
        }),
    });

    const aotPromise = loop.maybeRunAotIdleCompaction();
    // Foreground task arrives immediately while AOT idle probe is still pending.
    const completed = await loop.submitTask("Quick foreground request", "text");
    expect(completed.status).toBe("completed");
    expect(fastCalls).toBe(1);

    // Resolve the stale probe after foreground started -> must abort AOT compaction cleanly.
    if (!idleProbeResolved) {
      releaseIdleProbe(true);
    }
    expect(await aotPromise).toBe(false);
    // Older frame remained untouched because AOT yielded to foreground turn.
    expect(ledger.turns[0]?.images[0]?.width).toBe(1280);

    await loop.close();
  });

  it.each(["success", "failed", "disabled"])(
    "counts only successful prefill batches after host AOT compaction (%s)",
    async (mode) => {
      let attempts = 0;
      const { hostTransport } = createInMemoryCompanionTransportPair();
      const host = new LiveSkydiveHost({
        transport: hostTransport,
        liveModel: {
          async *streamFast(): AsyncIterable<string> {
            yield 'say "ok"\ndone "done"\n';
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {
            attempts++;
            if (mode === "failed") throw new Error("prefill failed");
          },
          async detectMaxModelLen() {
            return undefined;
          },
        },
        params: {
          contextWindowTokens: 10_000,
          slowMaxTokens: 1_000,
          rolloverIdleRatio: 0.9,
          prefillOnRollover: mode !== "disabled",
        },
      });
      await host.start();
      try {
        host.loop.ledger.setMaxModelLen(10_000);
        const image = makeJpegLedgerImage(1, 1280, 704);
        for (let i = 1; i <= 6; i += 1) {
          host.loop.ledger.appendUser(`Step ${String(i)}`, [
            { ...image, seq: i, ts: image.ts + (i - 1) * 100 },
          ]);
          host.loop.ledger.appendAssistant("noop");
        }

        expect(await host.triggerAotIdleMaintenance()).toBe(true);
        expect(host.loop.ledger.turns[0]?.images[0]?.width).toBe(640);
        expect(host.loop.ledger.turns[0]?.images[0]?.height).toBe(352);
        expect(makeFrame(1, 640, 352).width).toBe(640);

        expect(attempts).toBe(mode === "disabled" ? 0 : 1);
        expect(host.metrics.counter("prefills")).toBe(
          mode === "success" ? 1 : 0,
        );
      } finally {
        await host.stop("shutdown");
      }
    },
  );
});
