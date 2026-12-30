import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import * as jpegJs from "jpeg-js";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_FULL_DUPLEX_TUNING } from "../engine/full-duplex-tuning.js";
import {
  DEFAULT_RECALL_SCAN_LIMIT,
  EpisodicTimelineVault,
} from "../storage/episodic-timeline.js";
import { LiveHistory, parseRecallDirective } from "./history.js";
import { LIVE_PARAMS } from "./params.js";
import {
  FakeModelAdapter,
  type ModelAdapterConfig,
  type PlannerTurnInput,
} from "../models/adapters.js";
import { resolveProviderProfile } from "../models/provider-matrix.js";
import type { MediaFrameMetaData } from "../protocol/types.js";
import { createSkydiveSettingsState } from "../settings/schema.js";
import {
  computeVisualDiffRatio,
  downscaleJpeg,
  drawPointerCrosshair,
  stampPointerCapture,
  getFramesWorkerPoolStats,
  LiveFrameStore,
  LUMA_GRID_64X36_BYTES,
  parseLumaGrid64x36Base64,
  readJpegDimensions,
} from "./frames.js";
import {
  createLiveGrammarParser,
  isLivePaletteColor,
  isLiveSpeculativeSafe,
  LIVE_COLOR_PALETTE,
  liveHeldInputDelta,
  parseLiveCommand,
  parseLiveText,
} from "./grammar.js";
import { LiveLoop } from "./loop.js";
import { LiveMetrics } from "./metrics.js";
import { LiveModelClient, resolveLiveModelConfig } from "./model-client.js";
import { LiveTriggerRouter, type LiveTriggerTarget } from "./triggers.js";
import type {
  ChatMessage,
  LiveCommand,
  LiveFrame,
  LiveLoopState,
  LiveTaskCompletedEvent,
  LiveTaskSource,
} from "./types.js";

// ---------------------------------------------------------------------------
// Helpers: Synthetic valid JPEGs & local HTTP SSE server
// ---------------------------------------------------------------------------

interface RectSpec {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function makeSolidJpeg(
  width: number,
  height: number,
  bg: readonly [number, number, number] = [32, 36, 44],
  rects: readonly RectSpec[] = [],
  quality = 90,
): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const idx = i * 4;
    data[idx] = bg[0];
    data[idx + 1] = bg[1];
    data[idx + 2] = bg[2];
    data[idx + 3] = 255;
  }
  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(height, Math.ceil(rect.y + rect.h));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const idx = (y * width + x) * 4;
        data[idx] = rect.r;
        data[idx + 1] = rect.g;
        data[idx + 2] = rect.b;
        data[idx + 3] = 255;
      }
    }
  }
  const encoded = jpegJs.encode({ width, height, data }, quality);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeFrameMeta(
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  const width = overrides.width ?? 1280;
  const height = overrides.height ?? 720;
  return {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width,
    height,
    scale: 2,
    active_display_rect: [0, 0, width, height],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, width, height],
        scale: 2,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 100, y: 100 },
    frontmost_app: "Finder",
    ...overrides,
  };
}

function makeCompletedEvent(
  overrides: Partial<LiveTaskCompletedEvent> = {},
): LiveTaskCompletedEvent {
  return {
    type: "task.completed",
    taskId: "task-1",
    kind: "task",
    status: "completed",
    steps: 1,
    totalMs: 25,
    cacheHitRatio: 0.8,
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const activeServers: http.Server[] = [];

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ readonly server: http.Server; readonly baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
  };
}

async function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (!srv) continue;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// 1. Spec §16.1 Case 1 — Streaming execution before stream completion
// ---------------------------------------------------------------------------

describe("Spec §16.1 Case 1: Streaming execution & SSE usage/thinking flags", () => {
  it("dispatches the first streamed command before the final SSE delta arrives", async () => {
    const receivedBodies: Record<string, unknown>[] = [];
    const { baseUrl } = await startLocalServer((req, res) => {
      void (async () => {
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          receivedBodies.push(await readJsonBody(req));
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: "click 320 480\n" } }],
            })}\n\n`,
          );
          await sleep(90);
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'done "clicked target"\n' } }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 1400,
                completion_tokens: 16,
                prompt_tokens_details: { cached_tokens: 1120 },
              },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      })();
    });

    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl,
      model: "qwen-vl-live",
    });
    expect(client.providerProfile.key).toBe("local-vllm");

    const parser = createLiveGrammarParser();
    const dispatched: Array<{
      readonly cmd: LiveCommand;
      readonly at: number;
    }> = [];
    let lastDeltaAt = 0;

    const messages: ChatMessage[] = [
      { role: "system", content: "System prompt" },
      { role: "user", content: "[GEAR: REFLEX]\nClick target" },
    ];

    const ac = new AbortController();
    for await (const delta of client.streamFast(messages, ac.signal)) {
      lastDeltaAt = performance.now();
      for (const cmd of parser.feed(delta)) {
        dispatched.push({ cmd, at: performance.now() });
      }
    }
    for (const cmd of parser.flush()) {
      dispatched.push({ cmd, at: performance.now() });
    }

    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]?.cmd.verb).toBe("click");
    expect(dispatched[0]?.cmd.args).toEqual({
      x: 320,
      y: 480,
      button: "left",
    });
    expect(dispatched[1]?.cmd.verb).toBe("done");

    // Critical streaming invariant: command 1 dispatched strictly before stream ended!
    expect(dispatched[0]!.at).toBeLessThan(lastDeltaAt - 30);

    expect(client.lastTtftMs).toBeDefined();
    expect(client.lastUsage).toEqual({
      promptTokens: 1400,
      completionTokens: 16,
      cachedTokens: 1120,
    });

    expect(receivedBodies[0]).toMatchObject({
      model: "qwen-vl-live",
      stream: true,
      max_tokens: 768,
      temperature: 0,
      stream_options: { include_usage: true },
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(receivedBodies[0]).not.toHaveProperty("reasoning_effort");
  });
});

// ---------------------------------------------------------------------------
// 2. Spec §16.1 Case 4 — Speculative instant open, partial probe & supersede
// ---------------------------------------------------------------------------

describe("Spec §16.1 Case 4: Speculative partial routing & safe verb filtering", () => {
  it("executes instant open without LLM, runs speculative partial, defers unsafe verbs, and supersedes on final speech", async () => {
    const metrics = new LiveMetrics();
    const instantDispatched: LiveCommand[] = [];
    const partialSubmissions: string[] = [];
    const taskSubmissions: Array<{ text: string; source?: LiveTaskSource }> =
      [];
    const liveUpdates: Array<{
      speech?: string;
      frame?: LiveFrame;
      ratio?: number;
    }> = [];

    let currentState: LiveLoopState = "idle";
    let resolveSpeculativeStep:
      | ((evt: LiveTaskCompletedEvent) => void)
      | undefined;

    const fakeLoop: LiveTriggerTarget = {
      get state() {
        return currentState;
      },
      lastActionFinishedAt: 0,
      async submitTask(text, source) {
        currentState = "running";
        taskSubmissions.push({ text, ...(source ? { source } : {}) });
        // Supersede any in-flight speculative run.
        resolveSpeculativeStep?.(
          makeCompletedEvent({
            kind: "speculative",
            status: "superseded",
          }),
        );
        resolveSpeculativeStep = undefined;
        currentState = "idle";
        return makeCompletedEvent({ kind: "task", status: "completed" });
      },
      submitPartial(text) {
        partialSubmissions.push(text);
        currentState = "speculative";
        return new Promise<LiveTaskCompletedEvent>((resolve) => {
          resolveSpeculativeStep = (evt) => {
            if (currentState === "speculative") {
              currentState = "idle";
            }
            resolve(evt);
          };
        });
      },
      async submitScreenWatch() {
        return makeCompletedEvent({ kind: "watch", status: "noop" });
      },
      pushLive(update) {
        liveUpdates.push(update);
      },
    };

    const router = new LiveTriggerRouter({
      loop: fakeLoop,
      platform: "macos",
      metrics,
      instantExecutor: (cmd) => {
        instantDispatched.push(cmd);
      },
    });

    // Voice fillers and < 3 char fragments must be ignored.
    expect((await router.onPartialTranscript("um")).action).toBe(
      "ignored_filler_or_short",
    );
    expect(
      (await router.onPartialTranscript("\u55ef\uff0c\u554a")).action,
    ).toBe("ignored_filler_or_short");
    expect((await router.onPartialTranscript("ab")).action).toBe(
      "ignored_filler_or_short",
    );

    // 1) Mandarin open-calculator phrase -> zero-model instant open_app "Calculator", deduplicated per utterance.
    const r1 = await router.onPartialTranscript(
      "\u6253\u5f00\u8ba1\u7b97\u5668",
    );
    expect(r1.action).toBe("executed_instant");
    expect(instantDispatched).toHaveLength(1);
    expect(instantDispatched[0]).toMatchObject({
      verb: "open_app",
      kind: "gui",
      args: { app: "Calculator" },
    });
    expect(partialSubmissions).toHaveLength(0);
    expect(metrics.counter("speculativePrefetches")).toBe(0);

    const r1Dup = await router.onPartialTranscript(
      "\u55ef \u6253\u5f00\u8ba1\u7b97\u5668",
    );
    expect(r1Dup.action).toBe("deduplicated_instant");
    expect(instantDispatched).toHaveLength(1);

    // Also check English instant open & overlay clear on a new utterance.
    router.onUtteranceStart();
    const rSafari = await router.onPartialTranscript("open Safari");
    expect(rSafari.action).toBe("executed_instant");
    expect(rSafari.command?.args.app).toBe("Safari");

    const rClear = await router.onPartialTranscript("\u6e05\u9664\u6807\u6ce8");
    expect(rClear.action).toBe("executed_instant");
    expect(rClear.command?.verb).toBe("clear");

    // 2) Non-tier0 partial "click the blue" -> runs one speculative fast step.
    router.onUtteranceStart();
    const specOut = await router.onPartialTranscript("click the blue");
    expect(specOut.action).toBe("started_speculative");
    expect(partialSubmissions).toEqual(["click the blue"]);
    expect(metrics.counter("speculativePrefetches")).toBe(1);

    // Safe vs unsafe verb classification for speculative worker (§9.3.3).
    expect(isLiveSpeculativeSafe(parseLiveCommand('open_app "Notes"')!)).toBe(
      true,
    );
    expect(
      isLiveSpeculativeSafe(parseLiveCommand("scroll 400 300 0 240")!),
    ).toBe(true);
    expect(
      isLiveSpeculativeSafe(parseLiveCommand("circle 200 200 40 color=sky")!),
    ).toBe(true);
    // Unsafe GUI actions must be deferred until final speech!
    expect(isLiveSpeculativeSafe(parseLiveCommand("click 200 200")!)).toBe(
      false,
    );
    expect(isLiveSpeculativeSafe(parseLiveCommand('type "rm -rf"')!)).toBe(
      false,
    );
    expect(isLiveSpeculativeSafe(parseLiveCommand("press Return")!)).toBe(
      false,
    );
    expect(isLiveSpeculativeSafe(parseLiveCommand("circle 200 200 40")!)).toBe(
      false,
    );

    // 3) Rapid follow-up partials while speculative is running coalesce to newest only.
    const q1 = await router.onPartialTranscript("click the blue button");
    const q2 = await router.onPartialTranscript("click the blue button now");
    expect(q1.action).toBe("queued_speculative");
    expect(q2.action).toBe("queued_speculative");
    expect(router.queuedPartial).toBe("click the blue button now");
    expect(partialSubmissions).toHaveLength(1);

    // 4) Final transcript supersedes speculative queue and submits the real voice task.
    const finalEvt = await router.onFinalTranscript(
      "click the blue button now",
    );
    expect(finalEvt?.status).toBe("completed");
    expect(router.queuedPartial).toBeUndefined();
    expect(taskSubmissions).toEqual([
      { text: "click the blue button now", source: "voice" },
    ]);
    const specCompleted = await specOut.taskPromise;
    expect(specCompleted?.status).toBe("superseded");

    // While a task is running, partials become live notes instead of speculative runs.
    currentState = "running";
    const noteOut = await router.onPartialTranscript("actually the green one");
    expect(noteOut.action).toBe("pushed_live_note");
    expect(liveUpdates).toEqual([{ speech: "actually the green one" }]);
  });
});

// ---------------------------------------------------------------------------
// 3. Spec §16.1 Case 5 — Live frame push wakes `wait 2000` + motion sampling
// ---------------------------------------------------------------------------

describe("Spec §16.1 Case 5: Live frame push wakes wait & samples <=5 motion frames (640px intermediates)", () => {
  it("wakes an active wait 2000 within < 200ms on ratio >= 0.012 and downscales intermediates to 640px", async () => {
    let fakeClock = 10_000;
    const metrics = new LiveMetrics();
    const frameStore = new LiveFrameStore({
      metrics,
      clock: () => fakeClock,
    });
    frameStore.setIdleMode(false);

    const liveFrames: LiveFrame[] = [];
    let wakeWait: (() => void) | undefined;

    const activeLoop: LiveTriggerTarget = {
      state: "running",
      lastActionFinishedAt: 9_000,
      async submitTask() {
        return makeCompletedEvent();
      },
      async submitPartial() {
        return makeCompletedEvent({ kind: "speculative" });
      },
      async submitScreenWatch() {
        return makeCompletedEvent({ kind: "watch", status: "noop" });
      },
      pushLive(update) {
        if (update.frame) {
          liveFrames.push(update.frame);
          wakeWait?.();
        }
      },
    };

    const router = new LiveTriggerRouter({
      loop: activeLoop,
      metrics,
      clock: () => fakeClock,
    });

    // Baseline initial frame (1280x720) + 6 pre-encoded companion motion frames.
    const baseJpeg = makeSolidJpeg(1280, 720, [24, 28, 36]);
    const motionJpegs = Array.from({ length: 6 }, (_, i) =>
      makeSolidJpeg(
        1280,
        720,
        [24, 28, 36],
        [
          {
            x: 100 + i * 160,
            y: 220,
            w: 220,
            h: 200,
            r: 240,
            g: 240,
            b: 245,
          },
        ],
      ),
    );

    const initial = frameStore.ingestCompanionFrame(
      makeFrameMeta({ seq: 1, capture_monotonic_ms: fakeClock }),
      baseJpeg,
    );
    expect(initial.frame.width).toBe(1280);
    expect(initial.frame.height).toBe(720);

    // Simulate `wait 2000` that wakes early when `pushLive` delivers a frame.
    const waitStartWall = performance.now();
    let wokenWall = 0;
    const wait2000 = new Promise<"woken" | "timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), 2000);
      wakeWait = () => {
        if (wokenWall === 0) {
          wokenWall = performance.now();
        }
        clearTimeout(timer);
        resolve("woken");
      };
    });

    // Stream 6 motion frames (>= 120ms apart on fakeClock) while `wait 2000` is active.
    await sleep(10);
    for (let i = 0; i < motionJpegs.length; i += 1) {
      fakeClock += 140;
      const ingested = frameStore.ingestCompanionFrame(
        makeFrameMeta({
          seq: i + 2,
          capture_monotonic_ms: fakeClock,
        }),
        motionJpegs[i]!,
      );
      expect(ingested.diffRatio).toBeGreaterThanOrEqual(0.012);
      const route = router.onIngestedFrame(ingested);
      expect(route.action).toBe("pushed_live");
    }

    const waitOutcome = await wait2000;
    const waitElapsedMs = wokenWall - waitStartWall;
    expect(waitOutcome).toBe("woken");
    expect(waitElapsedMs).toBeLessThan(200);
    expect(metrics.counter("liveFramePushes")).toBe(6);
    expect(liveFrames).toHaveLength(6);

    // Sample motion sequence: 6 frames -> capped to 5, intermediates 640x360, final 1280x720.
    const sampled = frameStore.sampleMotion(liveFrames, 5);
    expect(sampled).toHaveLength(5);
    expect(sampled[0]?.seq).toBe(liveFrames[0]?.seq);
    expect(sampled[4]?.seq).toBe(liveFrames[5]?.seq);

    for (let i = 0; i < 4; i += 1) {
      const mid = sampled[i]!;
      expect(mid.width).toBe(640);
      expect(mid.height).toBe(360);
      const decodedMid = jpegJs.decode(mid.jpeg, { useTArray: true });
      expect(decodedMid.width).toBe(640);
      expect(decodedMid.height).toBe(360);
    }

    const finalFrame = sampled[4]!;
    expect(finalFrame.width).toBe(1280);
    expect(finalFrame.height).toBe(720);
    const decodedFinal = jpegJs.decode(finalFrame.jpeg, { useTArray: true });
    expect(decodedFinal.width).toBe(1280);
    expect(decodedFinal.height).toBe(720);

    expect(metrics.counter("motionSamplesRecorded")).toBe(5);
  });

  it("integrates LiveLoop + LiveFrameStore + LiveTriggerRouter + LiveModelClient end-to-end on wait 2000 wakeup", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    let callCount = 0;
    const { baseUrl } = await startLocalServer((req, res) => {
      void (async () => {
        if (req.method === "GET" && req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ id: "qwen-live", max_model_len: 131072 }],
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          callCount += 1;
          turnBodies.push(await readJsonBody(req));
          res.writeHead(200, { "content-type": "text/event-stream" });
          const line =
            callCount === 1
              ? "wait 2000\n"
              : 'say "motion seen"\ndone "observed"\n';
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: line } }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      })();
    });

    const metrics = new LiveMetrics();
    const frameStore = new LiveFrameStore({
      metrics,
      params: { frameMaxEdge: 800, motionFrameMaxEdge: 640 },
    });
    frameStore.setIdleMode(false);
    const model = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl,
      model: "qwen-live",
    });

    const loop = new LiveLoop({
      model,
      frames: frameStore,
      metrics,
      params: { waitFrameCoalesceMs: 40 },
      diffRatio: (a, b) => frameStore.diffRatio(a, b),
      sampleMotion: (frames, max) => frameStore.sampleMotion(frames, max),
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(command) {
          const now = Date.now();
          return { command, ok: true, startedAt: now, finishedAt: now };
        },
      },
    });

    const router = new LiveTriggerRouter({
      loop,
      metrics,
      params: { activeStreamMinIntervalMs: 5 },
    });

    const base = makeSolidJpeg(800, 450, [20, 24, 30]);
    const motion = Array.from({ length: 6 }, (_, i) =>
      makeSolidJpeg(
        800,
        450,
        [20, 24, 30],
        [{ x: 40 + i * 110, y: 120, w: 120, h: 120, r: 235, g: 235, b: 245 }],
      ),
    );
    frameStore.ingestCompanionFrame(
      makeFrameMeta({ seq: 1, width: 800, height: 450 }),
      base,
    );

    const taskPromise = router.onTypedText("watch the moving box");

    // Wait for step 1 (`wait 2000`) to stream before pushing 6 motion frames.
    const waitDeadline = performance.now() + 2_000;
    while (callCount < 1 && performance.now() < waitDeadline) {
      await sleep(5);
    }
    await sleep(20);
    const motionPushStart = performance.now();
    for (let i = 0; i < motion.length; i += 1) {
      await sleep(6);
      const ing = frameStore.ingestCompanionFrame(
        makeFrameMeta({ seq: i + 2, width: 800, height: 450 }),
        motion[i]!,
      );
      router.onIngestedFrame(ing);
    }

    const completed = await taskPromise;
    const wakeElapsed = performance.now() - motionPushStart;
    expect(completed?.status).toBe("completed");
    // Woke well before the 2000ms wait timeout (allows pure-JS JPEG downscale headroom on CI VMs).
    expect(wakeElapsed).toBeLessThan(1_500);
    expect(callCount).toBe(2);

    // Inspect turn 2 request messages: final user turn carries <= 5 motion images, intermediates 640px!
    const secondReqMessages = turnBodies[1]?.messages as ChatMessage[];
    const lastUserMsg = secondReqMessages[secondReqMessages.length - 1]!;
    expect(Array.isArray(lastUserMsg.content)).toBe(true);
    const imgParts = (
      lastUserMsg.content as Array<{
        type: string;
        image_url?: { url: string };
      }>
    ).filter((p) => p.type === "image_url");
    expect(imgParts.length).toBeGreaterThanOrEqual(2);
    expect(imgParts.length).toBeLessThanOrEqual(5);

    for (let i = 0; i < imgParts.length - 1; i += 1) {
      const b64 = imgParts[i]!.image_url!.url.split(",")[1]!;
      const decoded = jpegJs.decode(Buffer.from(b64, "base64"), {
        useTArray: true,
      });
      expect(decoded.width).toBe(640);
    }
    const lastB64 =
      imgParts[imgParts.length - 1]!.image_url!.url.split(",")[1]!;
    const lastDecoded = jpegJs.decode(Buffer.from(lastB64, "base64"), {
      useTArray: true,
    });
    expect(lastDecoded.width).toBe(800);
  });
});

// ---------------------------------------------------------------------------
// 4. Spec §16.1 Case 11 — Provider profile (`http://192.168.10.118:3425/v1` => `local-vllm`)
// ---------------------------------------------------------------------------

describe("Spec §16.1 Case 11: Provider profile resolution for LAN vLLM & BYOK", () => {
  it("resolves http://192.168.10.118:3425/v1 to local-vllm even when settings.baseUrl is empty", () => {
    const lanUrl = "http://192.168.10.118:3425/v1";

    expect(resolveProviderProfile("openai-compatible", lanUrl).key).toBe(
      "local-vllm",
    );
    expect(resolveProviderProfile("openai", lanUrl).key).toBe("local-vllm");
    expect(resolveProviderProfile("byok", lanUrl).key).toBe("local-vllm");
    expect(resolveProviderProfile("xai", lanUrl).key).toBe("local-vllm");

    // Simulate Linger desktop BYOK: settings.baseUrl is "", while modelConfigResolver holds the LAN URL.
    const desktopSettings = createSkydiveSettingsState({
      provider: "openai-compatible",
      modelName: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      baseUrl: "",
    });
    const modelConfigResolver = (): ModelAdapterConfig => ({
      provider: "openai-compatible",
      model: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      baseUrl: lanUrl,
      apiKey: "local-token",
    });

    const resolvedViaCallback = resolveLiveModelConfig({
      settings: desktopSettings,
      modelConfigResolver,
    });
    expect(resolvedViaCallback.baseUrl).toBe(lanUrl);
    expect(resolvedViaCallback.providerProfile.key).toBe("local-vllm");

    const client = new LiveModelClient({
      settings: desktopSettings,
      adapterConfig: modelConfigResolver(),
    });
    expect(client.providerProfile.key).toBe("local-vllm");

    // Other RFC1918 / loopback vs cloud endpoints.
    expect(
      resolveProviderProfile("openai-compatible", "http://10.0.4.12:8000/v1")
        .key,
    ).toBe("local-vllm");
    expect(
      resolveProviderProfile("openai-compatible", "http://172.20.1.9:8000/v1")
        .key,
    ).toBe("local-vllm");
    expect(
      resolveProviderProfile("openai", "https://api.openai.com/v1").key,
    ).toBe("openai");
    expect(
      resolveProviderProfile("openai-compatible", "https://api.x.ai/v1").key,
    ).toBe("openai-compatible");
  });
});

// ---------------------------------------------------------------------------
// 5. Grammar parser comprehensive suite (`grammar.ts`)
// ---------------------------------------------------------------------------

describe("Live action grammar parser (spec §5)", () => {
  it("parses all §5 verbs, aliases, colour palette, tolerances, and preserves HTML inside quotes", () => {
    for (const color of LIVE_COLOR_PALETTE) {
      expect(isLivePaletteColor(color)).toBe(true);
    }
    expect(LIVE_COLOR_PALETTE).toEqual([
      "coral",
      "rose",
      "amber",
      "gold",
      "sky",
      "mint",
      "violet",
      "white",
      "ink",
    ]);

    const rawReply = [
      "```plaintext",
      "<think>",
      "click 999 999",
      "</think>",
      "# state: step=1",
      '- `say "Hello \\"world\\""`',
      '1. open_app "Calculator"',
      '2) openurl "https://example.com/path?a=1&b=2"',
      "move 10 20",
      "click 100 200 right",
      "dblclick 110 210",
      "right_click 120 220",
      "drag 10 10 90 90",
      "mouse_down 50 60",
      "mouse_up 50 60",
      "scroll 300 400 0 180",
      '<action>type "<div class=\\"box\\">a=1</div>"</action>',
      "press Return",
      "hotkey cmd+shift+p",
      "wait 5",
      "sleep 9000",
      "stroke 10 10 20 20 30 30",
      "circle 200 200 50 24",
      "circle 200 200 50 color=mint",
      "ellipse 300 300 60 30",
      "ellipse 300 300 60 30 45 color=violet",
      "pen 1 2 3 4 color=sky width=3 ttl=4",
      "marker 5 6 7 8 color=gold ttl=1500ms",
      'label 100,200 "Target" color=rose bg=on ttl=3',
      'caption "Working…" ttl=2',
      "clear",
      'escalate "need shell"',
      "noop",
      'done "all set"<|im_end|>',
      "```",
    ].join("\r\n");

    // Feed 3 characters at a time to exercise arbitrary chunk boundaries.
    const parser = createLiveGrammarParser();
    const commands: LiveCommand[] = [];
    for (let i = 0; i < rawReply.length; i += 3) {
      commands.push(...parser.feed(rawReply.slice(i, i + 3)));
    }
    commands.push(...parser.flush());

    expect(parser.drainErrors()).toEqual([]);
    expect(parser.drainComments()).toEqual(["# state: step=1"]);

    const byVerb = new Map<string, LiveCommand[]>();
    for (const cmd of commands) {
      const list = byVerb.get(cmd.verb) ?? [];
      list.push(cmd);
      byVerb.set(cmd.verb, list);
    }

    expect(byVerb.get("say")?.[0]?.args.text).toBe('Hello "world"');
    expect(byVerb.get("open_app")?.[0]?.args.app).toBe("Calculator");
    expect(byVerb.get("open_url")?.[0]?.args.url).toBe(
      "https://example.com/path?a=1&b=2",
    );
    expect(byVerb.get("click")?.[0]?.args).toEqual({
      x: 100,
      y: 200,
      button: "right",
    });
    expect(byVerb.get("double_click")?.[0]?.args).toEqual({ x: 110, y: 210 });
    expect(byVerb.get("type")?.[0]?.args.text).toBe(
      '<div class="box">a=1</div>',
    );
    expect(byVerb.get("hotkey")?.[0]?.args.keys).toBe("cmd+shift+p");

    // Wait clamping 50..2500 ms.
    const waits = byVerb.get("wait") ?? [];
    expect(waits[0]?.args.ms).toBe(50);
    expect(waits[1]?.args.ms).toBe(2500);

    // Circle / ellipse without color= -> gui; with color= -> overlay.
    const circles = byVerb.get("circle") ?? [];
    expect(circles[0]?.kind).toBe("gui");
    expect(circles[1]?.kind).toBe("overlay");
    expect(circles[1]?.args.color).toBe("mint");

    const ellipses = byVerb.get("ellipse") ?? [];
    expect(ellipses[0]?.kind).toBe("gui");
    expect(ellipses[1]?.kind).toBe("overlay");
    expect(ellipses[1]?.args.color).toBe("violet");

    expect(byVerb.get("label")?.[0]?.args).toEqual({
      x: 100,
      y: 200,
      text: "Target",
      color: "rose",
      bg: true,
      ttlMs: 3000,
    });

    expect(liveHeldInputDelta(byVerb.get("mouse_down")![0]!)).toBe(1);
    expect(liveHeldInputDelta(byVerb.get("mouse_up")![0]!)).toBe(-1);
    expect(byVerb.get("done")?.[0]?.args.summary).toBe("all set");
  });

  it("collects unknown lines and unterminated quotes via drainErrors without throwing", () => {
    const parsed = parseLiveText(
      'teleport 100 200\nsay "unterminated\nclick 10 20\n',
    );
    expect(parsed.commands).toHaveLength(1);
    expect(parsed.commands[0]?.verb).toBe("click");
    expect(parsed.errors.map((e) => e.reason)).toEqual([
      "unknown_verb",
      "unterminated_quote",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 6. Frame store, diff masking, crosshair & persistent motion (`frames.ts`)
// ---------------------------------------------------------------------------

describe("LiveFrameStore, masked diffRatio, waitFresh & persistent motion (spec §8 & §15)", () => {
  it("masks top menu bar (row 0) and bottom-center capsule HUD while detecting content changes", () => {
    const w = 640;
    const h = 360;
    const base = makeSolidJpeg(w, h, [40, 40, 40], [], 95);

    // Top menu bar strictly inside row 0 (y in 0..8, since 360 / 36 = 10px, staying inside 8px DCT block).
    const menuBarChanged = makeSolidJpeg(
      w,
      h,
      [40, 40, 40],
      [{ x: 0, y: 0, w, h: 8, r: 240, g: 240, b: 240 }],
      95,
    );
    expect(computeVisualDiffRatio(base, menuBarChanged)).toBe(0);

    // Bottom-center HUD strictly inside rows >= 28 (y >= 288) and cols 16..47 (x in 160..472).
    const hudChanged = makeSolidJpeg(
      w,
      h,
      [40, 40, 40],
      [{ x: 168, y: 288, w: 296, h: 64, r: 240, g: 240, b: 240 }],
      95,
    );
    expect(computeVisualDiffRatio(base, hudChanged)).toBe(0);

    // Center content area change -> positive ratio > 0.03.
    const centerChanged = makeSolidJpeg(
      w,
      h,
      [40, 40, 40],
      [{ x: 160, y: 100, w: 240, h: 120, r: 240, g: 240, b: 240 }],
      95,
    );
    expect(computeVisualDiffRatio(base, centerChanged)).toBeGreaterThan(0.05);
  });

  it("downscales >1280px frames, deduplicates bytes, resolves wall-clock vs monotonic waitFresh, and draws crosshair", async () => {
    let wallClock = 1_766_500_000_000;
    const metrics = new LiveMetrics();
    const store = new LiveFrameStore({
      metrics,
      clock: () => wallClock,
    });

    const largeJpeg = makeSolidJpeg(1920, 1080, [30, 50, 70]);
    const first = store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 10,
        width: 1920,
        height: 1080,
        capture_monotonic_ms: 50_000,
        last_pointer_marker: [960, 540],
      }),
      largeJpeg,
    );
    expect(first.deduplicated).toBe(false);
    expect(first.frame.width).toBe(1280);
    expect(first.frame.height).toBe(720);
    expect(first.frame.pointerMarker).toEqual([640, 360]);
    expect(metrics.counter("framesIngested")).toBe(1);

    // Duplicate bytes do not increment framesIngested.
    wallClock += 50;
    const dup = store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 11,
        width: 1920,
        height: 1080,
        capture_monotonic_ms: 50_050,
      }),
      largeJpeg,
    );
    expect(dup.deduplicated).toBe(true);
    expect(dup.diffRatio).toBe(0);
    expect(metrics.counter("framesIngested")).toBe(1);

    // waitFresh with wall-clock `afterTs` while companion uses boot-relative `captureMonotonicMs`.
    const actionFinishedWall = wallClock;
    const freshPromise = store.waitFresh(actionFinishedWall, 300);
    setTimeout(() => {
      wallClock += 80;
      const nextJpeg = makeSolidJpeg(
        1920,
        1080,
        [30, 50, 70],
        [{ x: 400, y: 300, w: 300, h: 200, r: 220, g: 180, b: 60 }],
      );
      store.ingestCompanionFrame(
        makeFrameMeta({
          seq: 12,
          width: 1920,
          height: 1080,
          capture_monotonic_ms: 50_130,
        }),
        nextJpeg,
      );
    }, 20);

    const freshRes = await freshPromise;
    expect(freshRes.fresh).toBe(true);
    expect(freshRes.frame?.companionSeq).toBe(12);

    // Timeout returns latest with fresh=false.
    const staleRes = await store.waitFresh(wallClock + 5_000, 30);
    expect(staleRes.fresh).toBe(false);
    expect(staleRes.frame?.companionSeq).toBe(12);

    // Crosshair helper paints high-red pixels at target and survives synthetic bytes.
    const marked = drawPointerCrosshair(first.frame.jpeg, 200, 150);
    const decodedMarked = jpegJs.decode(marked, { useTArray: true });
    const centerIdx = (150 * decodedMarked.width + 200) * 4;
    expect(decodedMarked.data[centerIdx]!).toBeGreaterThan(170);
    expect(decodedMarked.data[centerIdx + 1]!).toBeLessThan(90);

    const synthetic = new Uint8Array([1, 2, 3, 4]);
    expect(downscaleJpeg(synthetic, 640, 50)).toBe(synthetic);
    expect(drawPointerCrosshair(synthetic, 10, 10)).toBe(synthetic);
  });

  it("masks localized persistent idle motion (blinking cursor/clock) after > 3s (spec §15)", () => {
    let mono = 1_000;
    const store = new LiveFrameStore({ clock: () => mono });

    const frameA = makeSolidJpeg(640, 360, [30, 30, 30], [], 95);
    const frameB = makeSolidJpeg(
      640,
      360,
      [30, 30, 30],
      [{ x: 200, y: 120, w: 32, h: 32, r: 245, g: 245, b: 245 }],
      95,
    );

    store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 1,
        width: 640,
        height: 360,
        capture_monotonic_ms: mono,
      }),
      frameA,
    );

    let lastDiff = 1;
    for (let step = 1; step <= 8; step += 1) {
      mono += 500;
      const res = store.ingestCompanionFrame(
        makeFrameMeta({
          seq: step + 1,
          width: 640,
          height: 360,
          capture_monotonic_ms: mono,
        }),
        step % 2 === 1 ? frameB : frameA,
      );
      lastDiff = res.diffRatio;
    }

    expect(store.persistentMaskedCellCount).toBeGreaterThan(0);
    expect(lastDiff).toBe(0);
  });

  it("reuses local crosshair pixels for the grid and never sends the unmarked SHM image", () => {
    const store = new LiveFrameStore();
    const jpeg = makeSolidJpeg(320, 180, [30, 30, 30]);
    const meta = makeFrameMeta({
      width: 320,
      height: 180,
      seq: 1,
      vision_shm: {
        name: "/unmarked",
        width: 320,
        height: 180,
        fmt: "jpeg",
        len: jpeg.byteLength,
      },
    });
    const stamped = stampPointerCapture(meta, jpeg, 100, 90);
    expect(stamped.jpeg).toEqual(drawPointerCrosshair(jpeg, 100, 90));
    expect(stamped.meta.vision_shm).toBeUndefined();
    expect(meta.vision_shm?.name).toBe("/unmarked");
    const got = store.ingestCompanionFrame(stamped.meta, stamped.jpeg);
    expect(got.frame.pointerMarker).toEqual([100, 90]);
    expect(store.getVisionShm(got.frame)).toBeUndefined();
    expect(store.zeroDecodeIngests).toBe(1);
    expect(store.jpegDecodeIngests).toBe(0);
    const other = stampPointerCapture({ ...meta, width: 321 }, jpeg, 10, 10);
    expect(other.meta.luma_grid_64x36_b64).toBeUndefined();
    const nativeGrid = Buffer.alloc(LUMA_GRID_64X36_BYTES, 25).toString(
      "base64",
    );
    expect(
      stampPointerCapture(
        { ...meta, luma_grid_64x36_b64: nativeGrid },
        jpeg,
        10,
        10,
      ).meta.luma_grid_64x36_b64,
    ).toBe(nativeGrid);
    const bad = Uint8Array.of(1, 2);
    expect(stampPointerCapture(meta, bad, 10, 10).jpeg).toBe(bad);
  });

  it("takes the zero-decode fast path when companion provides luma_grid_64x36_b64 and caches grids for diffRatio", () => {
    const store = new LiveFrameStore({ clock: () => 5_000 });
    const makeGridB64 = (
      fill: number,
      patch?: {
        rowStart: number;
        rowEnd: number;
        colStart: number;
        colEnd: number;
        val: number;
      },
    ): string => {
      const bytes = new Uint8Array(LUMA_GRID_64X36_BYTES).fill(fill);
      if (patch) {
        for (let r = patch.rowStart; r < patch.rowEnd; r += 1) {
          for (let c = patch.colStart; c < patch.colEnd; c += 1) {
            bytes[r * 64 + c] = patch.val;
          }
        }
      }
      return Buffer.from(bytes).toString("base64");
    };

    // Valid JPEG bytes (1280x800 fits within frameMaxEdge=1280)
    const jpegA = makeSolidJpeg(640, 360, [30, 30, 30], [], 65);
    const jpegB = makeSolidJpeg(
      640,
      360,
      [30, 30, 30],
      [{ x: 100, y: 100, w: 64, h: 64, r: 240, g: 240, b: 240 }],
      65,
    );
    expect(readJpegDimensions(jpegA)).toEqual({ width: 640, height: 360 });
    expect(readJpegDimensions(new Uint8Array([1, 2, 3]))).toBeUndefined();

    // 1. First frame ingested purely via luma_grid_64x36_b64 (0 JPEG decodes)
    const gridBase = makeGridB64(30);
    const res1 = store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 1,
        width: 640,
        height: 360,
        luma_grid_64x36_b64: gridBase,
      }),
      jpegA,
    );
    expect(res1.deduplicated).toBe(false);
    expect(res1.diffRatio).toBe(1);
    expect(store.zeroDecodeIngests).toBe(1);
    expect(store.jpegDecodeIngests).toBe(0);

    // 2. Menu-bar-only change (row 0) is masked to diffRatio === 0 without JPEG decode
    const gridMenuOnly = makeGridB64(30, {
      rowStart: 0,
      rowEnd: 1,
      colStart: 0,
      colEnd: 64,
      val: 240,
    });
    const opaqueJpegMenu = new Uint8Array([0xff, 0xd8, 0x01, 0x02]);
    const resMenu = store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 2,
        width: 640,
        height: 360,
        luma_grid_64x36_b64: gridMenuOnly,
      }),
      opaqueJpegMenu,
    );
    expect(resMenu.diffRatio).toBe(0);
    expect(store.zeroDecodeIngests).toBe(2);
    expect(store.jpegDecodeIngests).toBe(0);

    // 3. Content-region change yields exact expected tile fraction (10x10 = 100 / (35*64))
    const gridChanged = makeGridB64(30, {
      rowStart: 5,
      rowEnd: 15,
      colStart: 10,
      colEnd: 20,
      val: 240,
    });
    const resChanged = store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 3,
        width: 640,
        height: 360,
        luma_grid_64x36_b64: gridChanged,
      }),
      jpegB,
    );
    expect(resChanged.diffRatio).toBeCloseTo(100 / (35 * 64), 5);
    expect(store.zeroDecodeIngests).toBe(3);
    expect(store.jpegDecodeIngests).toBe(0);

    // 4. Subsequent computeVisualDiffRatio reuses WeakMap-cached grids with 0 JPEG decodes
    expect(computeVisualDiffRatio(jpegA, jpegB)).toBeCloseTo(
      100 / (35 * 64),
      5,
    );

    // 5. Malformed base64 / wrong byte length safely falls back to JPEG decode
    expect(parseLumaGrid64x36Base64("not-valid!!!")).toBeUndefined();
    expect(
      parseLumaGrid64x36Base64(Buffer.alloc(100).toString("base64")),
    ).toBeUndefined();
    const jpegC = makeSolidJpeg(640, 360, [90, 90, 90], [], 65);
    store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 4,
        width: 640,
        height: 360,
        luma_grid_64x36_b64: "short",
      }),
      jpegC,
    );
    expect(store.jpegDecodeIngests).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 7. Trigger router adaptive idle watch backoff (`triggers.ts`)
// ---------------------------------------------------------------------------

describe("LiveTriggerRouter idle screen watch & adaptive backoff (spec §3 & §11.1)", () => {
  it("enforces 3-noop backoff, 6-noop archive-only mode, and resets on user input", async () => {
    let now = 10_000;
    const metrics = new LiveMetrics();
    const archived: Array<{ seq: number; ratio: number }> = [];
    let watchCalls = 0;

    const loop: LiveTriggerTarget = {
      state: "idle",
      lastActionFinishedAt: 9_000,
      async submitTask() {
        return makeCompletedEvent();
      },
      async submitPartial() {
        return makeCompletedEvent({ kind: "speculative" });
      },
      async submitScreenWatch() {
        watchCalls += 1;
        return makeCompletedEvent({ kind: "watch", status: "noop" });
      },
      pushLive() {},
    };

    const router = new LiveTriggerRouter({
      loop,
      metrics,
      clock: () => now,
      onArchiveOnlyFrame: (frame, ratio) => {
        archived.push({ seq: frame.seq, ratio });
      },
    });

    const dummyFrame = (seq: number): LiveFrame => ({
      seq,
      ts: now,
      jpeg: new Uint8Array([0xff, 0xd8, seq]),
      width: 1280,
      height: 720,
      companionSeq: seq,
      frameGen: 1,
    });

    // First 3 watches succeed at ratio 0.04 and >= 600ms interval.
    for (let i = 1; i <= 3; i += 1) {
      now += 700;
      const out = router.onFrame(dummyFrame(i), 0.04);
      expect(out.action).toBe("submitted_watch");
      await out.watchPromise;
    }
    expect(router.consecutiveWatchNoops).toBe(3);
    expect(watchCalls).toBe(3);

    // In 3-noop backoff: ratio 0.08 or interval 2000ms is skipped; requires >= 0.15 and >= 6000ms.
    now += 2000;
    expect(router.onFrame(dummyFrame(4), 0.2).action).toBe("skipped_backoff");
    now += 5000;
    expect(router.onFrame(dummyFrame(5), 0.08).action).toBe("skipped_backoff");

    // Advance 3 more noop watches at ratio 0.16 & >= 6000ms to hit 6 noops.
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) now += 6100;
      const out = router.onFrame(dummyFrame(10 + i), 0.16);
      expect(out.action).toBe("submitted_watch");
      await out.watchPromise;
    }
    expect(router.consecutiveWatchNoops).toBe(6);
    expect(watchCalls).toBe(6);

    // After 6 noops: zero model call, archive-only at ratio >= 0.18 max every 5000ms.
    now += 6500;
    expect(router.onFrame(dummyFrame(20), 0.2).action).toBe("archive_only");
    expect(watchCalls).toBe(6);
    expect(archived).toHaveLength(1);

    now += 2000;
    expect(router.onFrame(dummyFrame(21), 0.25).action).toBe("skipped_backoff");
    expect(archived).toHaveLength(1);

    // User input resets watch noops back to 0!
    await router.onTypedText("check status");
    expect(router.consecutiveWatchNoops).toBe(0);
    now += 1000;
    const postReset = router.onFrame(dummyFrame(22), 0.04);
    expect(postReset.action).toBe("submitted_watch");
    await postReset.watchPromise;
    expect(metrics.counter("proactiveWatchChecks")).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// 8. Model client slow gear, detectMaxModelLen, failover & adapter bridge
// ---------------------------------------------------------------------------

describe("LiveModelClient slow gear, detectMaxModelLen, failover & ModelAdapter bridge (spec §7)", () => {
  it.each([false, true])(
    "warms the local Fast prefix first and skips Slow on interruption (interrupt=%s)",
    async (interrupt) => {
      const ac = new AbortController();
      const events: string[] = [];
      const client = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen4-35b",
        fetchFn: async (_url, init) => {
          if (typeof init?.body !== "string") {
            return new Response(null, { status: 404 });
          }
          const body = JSON.parse(init.body) as {
            max_tokens: number;
            chat_template_kwargs: { enable_thinking: boolean };
          };
          expect(body.max_tokens).toBe(1);
          const slow = body.chat_template_kwargs.enable_thinking;
          events.push(slow ? "slow" : "fast");
          if (!slow) {
            // Hold Fast across a turn of the event loop to detect concurrent dispatch.
            await new Promise<void>((resolve) => setImmediate(resolve));
            events.push("fast response");
            if (interrupt) ac.abort();
          }
          return new Response("data: [DONE]\n\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
      const batch = client.prefill(
        [{ role: "system", content: "sys" }],
        ac.signal,
        { priority: "background" },
      );
      if (interrupt) {
        await expect(batch).rejects.toMatchObject({ name: "AbortError" });
        expect(events).toEqual(["fast", "fast response"]);
      } else {
        await batch;
        expect(events).toEqual(["fast", "fast response", "slow"]);
      }
    },
  );

  it("does not warm the same template twice after Fast discovers a single-template endpoint", async () => {
    const attempts: boolean[] = [];
    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "qwen4-35b",
      fetchFn: async (_url, init) => {
        if (typeof init?.body !== "string") {
          return new Response(null, { status: 404 });
        }
        const body = JSON.parse(init.body) as Record<string, unknown>;
        const hasTemplate = "chat_template_kwargs" in body;
        attempts.push(hasTemplate);
        if (hasTemplate) {
          return new Response("unknown field chat_template_kwargs", {
            status: 400,
          });
        }
        return new Response("data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    await client.prefill(
      [{ role: "system", content: "sys" }],
      new AbortController().signal,
      { priority: "background" },
    );
    expect(attempts).toEqual([true, false]);
  });

  it("runs completeSlow with enable_thinking=true, rescues JSON from reasoning, and detects max_model_len", async () => {
    let modelsHits = 0;
    const bodies: Record<string, unknown>[] = [];
    const { baseUrl } = await startLocalServer((req, res) => {
      void (async () => {
        if (req.method === "GET" && req.url === "/v1/models") {
          modelsHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ id: "qwen-35b", max_model_len: 65536 }],
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          bodies.push(await readJsonBody(req));
          res.writeHead(200, { "content-type": "text/event-stream" });
          // Emit JSON inside reasoning_content while content is empty.
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content:
                      'Thinking... {"task_completed": true, "should_continue": false, "next_action_plan": "done"}',
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      })();
    });

    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl,
      model: "qwen-35b",
    });

    expect(await client.detectMaxModelLen()).toBe(65536);
    expect(await client.detectMaxModelLen()).toBe(65536);
    expect(modelsHits).toBe(1);

    const slow = await client.completeSlow(
      [{ role: "user", content: "[GEAR: ARBITER]" }],
      new AbortController().signal,
    );
    expect(JSON.parse(slow.content)).toEqual({
      task_completed: true,
      should_continue: false,
      next_action_plan: "done",
    });
    expect(slow.reasoning).toContain("Thinking...");
    expect(bodies[0]).toMatchObject({
      max_tokens: 6144,
      temperature: 0.4,
      chat_template_kwargs: { enable_thinking: true },
      reasoning_effort: "low",
    });
  });

  it("retries completeSlow once without reasoning_effort when an older local-vllm server returns HTTP 400", async () => {
    const slowBodies: Record<string, unknown>[] = [];
    const { baseUrl } = await startLocalServer((req, res) => {
      void (async () => {
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          const body = await readJsonBody(req);
          slowBodies.push(body);
          if ("reasoning_effort" in body) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message:
                    "Extra inputs are not permitted: unknown field reasoning_effort",
                },
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content:
                      '{"task_completed": true, "should_continue": false, "next_action_plan": "done"}',
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      })();
    });

    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl,
      model: "qwen-35b-legacy",
    });
    expect(client.providerProfile.key).toBe("local-vllm");

    const slowFirst = await client.completeSlow(
      [{ role: "user", content: "[GEAR: ARBITER]" }],
      new AbortController().signal,
    );
    expect(JSON.parse(slowFirst.content)).toEqual({
      task_completed: true,
      should_continue: false,
      next_action_plan: "done",
    });

    // Attempt 1 sent response_format=json_object, chat_template_kwargs.{enable_thinking,reasoning_effort}, and top-level reasoning_effort="low".
    expect(slowBodies).toHaveLength(2);
    expect(slowBodies[0]).toMatchObject({
      temperature: 0.4,
      response_format: { type: "json_object" },
      chat_template_kwargs: {
        enable_thinking: true,
        reasoning_effort: "low",
      },
      reasoning_effort: "low",
    });
    // Automatic HTTP 400 retry stripped reasoning_effort (both top-level and inside chat_template_kwargs) while preserving response_format and enable_thinking=true.
    expect(slowBodies[1]).toMatchObject({
      temperature: 0.4,
      response_format: { type: "json_object" },
      chat_template_kwargs: { enable_thinking: true },
    });
    expect(slowBodies[1]).not.toHaveProperty("reasoning_effort");
    expect(
      (slowBodies[1]?.chat_template_kwargs as Record<string, unknown>)
        ?.reasoning_effort,
    ).toBeUndefined();

    // Subsequent slow calls on the same endpoint remember that reasoning_effort is unsupported.
    const slowSecond = await client.completeSlow(
      [{ role: "user", content: "[GEAR: ARBITER]" }],
      new AbortController().signal,
    );
    expect(JSON.parse(slowSecond.content).task_completed).toBe(true);
    expect(slowBodies).toHaveLength(3);
    expect(slowBodies[2]).not.toHaveProperty("reasoning_effort");
  });

  it("fails over from 503 primary to fallback before tokens are yielded, and bridges non-HTTP ModelAdapters", async () => {
    const { baseUrl: primaryUrl } = await startLocalServer((_req, res) => {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("Service Unavailable");
    });

    let seenTurnInput: PlannerTurnInput | undefined;
    const fakeFallback = new FakeModelAdapter({
      model: "fake-fallback",
      scriptedLines: (input) => {
        seenTurnInput = input;
        return ['say "from fallback"', 'done "ok"'];
      },
    });

    const failovers: string[] = [];
    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: primaryUrl,
      model: "primary-down",
      fallbackAdapters: [fakeFallback],
      onFailover: (reason) => failovers.push(reason),
    });

    const sampleJpeg = makeSolidJpeg(64, 36, [10, 20, 30]);
    const dataUrl = `data:image/jpeg;base64,${Buffer.from(sampleJpeg).toString("base64")}`;

    const chunks: string[] = [];
    for await (const delta of client.streamFast(
      [
        { role: "system", content: "Shared live prompt" },
        {
          role: "user",
          content: [
            { type: "text", text: "[GEAR: REFLEX]\nCheck screen" },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
      new AbortController().signal,
    )) {
      chunks.push(delta);
    }

    expect(client.isUsingFallback).toBe(true);
    expect(failovers).toHaveLength(1);
    expect(chunks.join("")).toContain('say "from fallback"');
    expect(seenTurnInput?.systemPrompt).toBe("Shared live prompt");
    expect(seenTurnInput?.frameJpeg).toBeDefined();
    expect(Buffer.compare(seenTurnInput!.frameJpeg!, sampleJpeg)).toBe(0);
  });

  it("retries completeSlow without response_format when an endpoint rejects json_object with HTTP 400 and caches the fallback", async () => {
    const slowBodies: Array<Record<string, unknown>> = [];
    const { baseUrl } = await startLocalServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        slowBodies.push(body);
        if ("response_format" in body) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "Unsupported parameter: response_format json_object",
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    task_completed: true,
                    should_continue: false,
                    next_action_plan: "",
                  }),
                },
              },
            ],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl,
      model: "qwen4-35b-a3b-ud-q4_k_xl",
    });

    const first = await client.completeSlow(
      [{ role: "user", content: "[GEAR: ARBITER]" }],
      new AbortController().signal,
    );
    expect(JSON.parse(first.content).task_completed).toBe(true);
    expect(slowBodies).toHaveLength(2);
    expect(slowBodies[0]).toMatchObject({
      response_format: { type: "json_object" },
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" },
      reasoning_effort: "low",
    });
    expect(slowBodies[1]).not.toHaveProperty("response_format");
    expect(slowBodies[1]).toMatchObject({
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" },
      reasoning_effort: "low",
    });

    const second = await client.completeSlow(
      [{ role: "user", content: "[GEAR: ARBITER]" }],
      new AbortController().signal,
    );
    expect(JSON.parse(second.content).task_completed).toBe(true);
    expect(slowBodies).toHaveLength(3);
    expect(slowBodies[2]).not.toHaveProperty("response_format");
  });

  it("sends x-linger-skydive-session-id, sets DeepSeek thinking_mode kwargs, and rescues <think>-overflow or single-endpoint 502 via no-think JSON call", async () => {
    const requests: Array<{
      readonly headers: Record<string, string | string[] | undefined>;
      readonly body: Record<string, unknown>;
    }> = [];
    let callNum = 0;

    const { baseUrl } = await startLocalServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        requests.push({ headers: req.headers, body });
        callNum += 1;

        if (callNum === 1) {
          // 1. Slow call overflows inside <think> with empty visible content -> triggers no-think rescue (#2)
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content:
                      "Long reasoning checking button at (420, 310) without closing JSON...",
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (callNum === 2) {
          // 2. No-think rescue call returns strict JSON
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content: JSON.stringify({
                      task_completed: false,
                      should_continue: true,
                      next_action_plan: "click 420 310",
                    }),
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (callNum === 3) {
          // 3. Single-endpoint HTTP 502 gateway repetition loop-stopper -> triggers no-think rescue (#4)
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("Bad Gateway: repetition loop stopped at 8192 chars");
          return;
        }

        // 4. Rescue for HTTP 502 succeeds cleanly
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    task_completed: true,
                    should_continue: false,
                    next_action_plan: "",
                  }),
                },
              },
            ],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl,
      model: "deepseek-vl2-live",
      sessionId: "sess_test_parity",
      apiKey: "sk-clean-token\u00a0",
    });

    const overflowRescued = await client.completeSlow(
      [{ role: "user", content: "[GEAR: ARBITER]" }],
      new AbortController().signal,
    );
    expect(JSON.parse(overflowRescued.content)).toEqual({
      task_completed: false,
      should_continue: true,
      next_action_plan: "click 420 310",
    });
    expect(requests[0]?.headers["x-linger-skydive-session-id"]).toBe(
      "sess_test_parity",
    );
    expect(requests[0]?.headers.authorization).toBe("Bearer sk-clean-token");
    expect(requests[0]?.body.chat_template_kwargs).toEqual({
      enable_thinking: true,
      thinking_mode: "thinking",
      reasoning_effort: "low",
    });
    // Rescue payload disabled thinking, capped max_tokens=512, requested json_object, and included reasoning excerpt.
    expect(requests[1]?.body).toMatchObject({
      max_tokens: 512,
      response_format: { type: "json_object" },
      chat_template_kwargs: {
        enable_thinking: false,
        thinking_mode: "chat",
      },
    });
    expect(JSON.stringify(requests[1]?.body.messages)).toContain(
      "[Completed reasoning excerpt]",
    );

    const gateway502Rescued = await client.completeSlow(
      [{ role: "user", content: "[GEAR: ARBITER]" }],
      new AbortController().signal,
    );
    expect(JSON.parse(gateway502Rescued.content).task_completed).toBe(true);
    expect(requests).toHaveLength(4);
  });

  it("enforces Fast reasoning_effort='none' with 400 retry, visible-content TTFT + streaming <think> stripping, requestTimeoutMs failover, loopback dedup auto-probe, ModelAdapter slow vision, nativeSelfExcluded diff, and extended history/vault parity", async () => {
    // 1.LIVE_PARAMS & DEFAULT_FULL_DUPLEX_TUNING alignment
    expect(LIVE_PARAMS.receiptTimeoutMs).toBe(5000);
    expect(LIVE_PARAMS.receiptTimeoutMs).toBeGreaterThan(LIVE_PARAMS.waitMaxMs);
    expect(LIVE_PARAMS.postActionSettleMs).toBe(180);
    expect(LIVE_PARAMS.postActionSettleMs).toBe(
      DEFAULT_FULL_DUPLEX_TUNING.postActionSettleMs,
    );
    expect(DEFAULT_RECALL_SCAN_LIMIT).toBe(5000);

    // 2. Fast gear CoT leak fix (reasoning_effort="none" + 400 fallback) & streaming <think> stripping + accurate TTFT
    const cloudBodies: Array<Record<string, unknown>> = [];
    let clockNow = 1_000;
    const { baseUrl: cloudSimUrl } = await startLocalServer((req, res) => {
      void (async () => {
        if (req.method !== "POST") {
          res.writeHead(404).end();
          return;
        }
        const body = await readJsonBody(req);
        cloudBodies.push(body);
        if (cloudBodies.length === 1 && body.reasoning_effort === "none") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: "unsupported_value: reasoning_effort none" },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        clockNow = 1_050;
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning_content: "hidden reasoning..." } }],
          })}\n\n`,
        );
        clockNow = 1_120;
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "<thi" } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [
              { delta: { content: "nk>do not leak click 999 999</th" } },
            ],
          })}\n\n`,
        );
        clockNow = 1_260;
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "ink>click 300 400\n" } }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      })();
    });

    const cloudClient = new LiveModelClient({
      provider: "gemini",
      baseUrl: cloudSimUrl,
      model: "gemini-2.5-flash",
      clock: () => clockNow,
    });
    const fastOut: string[] = [];
    for await (const delta of cloudClient.streamFast(
      [{ role: "user", content: "[GEAR: REFLEX]" }],
      new AbortController().signal,
    )) {
      fastOut.push(delta);
    }
    expect(cloudBodies).toHaveLength(2);
    expect(cloudBodies[0]?.reasoning_effort).toBe("none");
    expect(cloudBodies[1]).not.toHaveProperty("reasoning_effort");
    expect(fastOut.join("")).toBe("click 300 400\n");
    // TTFT recorded strictly at clockNow=1260 (260ms after 1000), NOT at 1050 (reasoning_content) or 1120 (<think>)!
    expect(cloudClient.lastTtftMs).toBe(260);

    // 3. Bounded requestTimeoutMs fails over cleanly from stalled primary
    const { baseUrl: stalledUrl } = await startLocalServer((_req, _res) => {
      // Intentionally hang without writing headers
    });
    const fallbackFake = new FakeModelAdapter({
      model: "fake-after-timeout",
      scriptedLines: () => ['done "recovered"'],
    });
    const timedClient = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: stalledUrl,
      model: "stalled-vllm",
      requestTimeoutMs: 60,
      fallbackAdapters: [fallbackFake],
    });
    const timeoutChunks: string[] = [];
    for await (const delta of timedClient.streamFast(
      [{ role: "user", content: "ping" }],
      new AbortController().signal,
    )) {
      timeoutChunks.push(delta);
    }
    expect(timedClient.isUsingFallback).toBe(true);
    expect(timeoutChunks.join("")).toContain('done "recovered"');

    // 4. Non-HTTP ModelAdapter completeSlow with attached frameJpeg does NOT throw "An answer-only turn cannot contain desktop data"
    const slowVisionAdapter = new FakeModelAdapter({
      model: "fake-slow-vision",
      scriptedLines: (input) => {
        expect(input.frameJpeg).toBeDefined();
        expect(input.purpose).toBe("read_screen");
        return ['done "verified"'];
      },
    });
    const adapterClient = new LiveModelClient({ adapter: slowVisionAdapter });
    const sampleImg = makeSolidJpeg(64, 36, [20, 40, 60]);
    const sampleDataUrl = `data:image/jpeg;base64,${Buffer.from(sampleImg).toString("base64")}`;
    const slowAdapterRes = await adapterClient.completeSlow(
      [
        { role: "system", content: "sys" },
        {
          role: "user",
          content: [
            { type: "text", text: "[GEAR: ARBITER]" },
            { type: "image_url", image_url: { url: sampleDataUrl } },
          ],
        },
      ],
      new AbortController().signal,
    );
    expect(JSON.parse(slowAdapterRes.content).goal_met).toBe(true);

    // 5. Loopback FrameDedup auto-probe via GET /health + dual-template prefill on local-vllm
    const dedupBodies: Array<Record<string, unknown>> = [];
    const { baseUrl: gatewayUrl } = await startLocalServer((req, res) => {
      void (async () => {
        if (req.method === "GET" && req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, linger_frame_dedup: true }));
          return;
        }
        if (req.method === "GET" && req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ id: "qwen4-35b", max_model_len: 131072 }],
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          dedupBodies.push(await readJsonBody(req));
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('data: {"choices":[{"delta":{"content":"noop\\n"}}]}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      })();
    });
    const autoDedupClient = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: gatewayUrl,
      model: "qwen4-35b",
    });
    await autoDedupClient.detectMaxModelLen();
    await sleep(30); // allow background /health probe to resolve
    // Dual-template prefill on local-vllm Qwen warms both enable_thinking:false and enable_thinking:true
    await autoDedupClient.prefill(
      [{ role: "system", content: "sys" }],
      new AbortController().signal,
    );
    expect(dedupBodies).toHaveLength(2);
    expect(
      dedupBodies
        .map(
          (b) =>
            (b.chat_template_kwargs as { enable_thinking?: boolean })
              ?.enable_thinking,
        )
        .sort(),
    ).toEqual([false, true]);

    dedupBodies.length = 0;
    const imgTurn: ChatMessage = {
      role: "user",
      content: [
        { type: "text", text: "step" },
        { type: "image_url", image_url: { url: sampleDataUrl } },
      ],
    };
    for await (const _ of autoDedupClient.streamFast(
      [imgTurn],
      new AbortController().signal,
    )) {
      // turn 1 uploads blob_key
    }
    for await (const _ of autoDedupClient.streamFast(
      [imgTurn],
      new AbortController().signal,
    )) {
      // turn 2 reuses linger-blob://
    }
    const secondImgUrl = (
      dedupBodies[1]?.messages as Array<{
        content: Array<{ image_url?: { url: string } }>;
      }>
    )[0]?.content[1]?.image_url?.url;
    expect(secondImgUrl?.startsWith("linger-blob://")).toBe(true);

    // 6. nativeSelfExcluded detects bottom-center Dock / terminal bar changes
    const base640 = makeSolidJpeg(640, 360, [40, 40, 40], [], 95);
    const bottomDockChanged = makeSolidJpeg(
      640,
      360,
      [40, 40, 40],
      [{ x: 180, y: 292, w: 260, h: 56, r: 240, g: 240, b: 240 }],
      95,
    );
    expect(computeVisualDiffRatio(base640, bottomDockChanged)).toBe(0);
    expect(
      computeVisualDiffRatio(base640, bottomDockChanged, {
        nativeSelfExcluded: true,
      }),
    ).toBeGreaterThan(0.03);

    // 7. Extended parseRecallDirective + storagePath filename unification + 200-insert auto-prune
    expect(parseRecallDirective("recall_history\n(extra note)")).toEqual({
      mode: "last_duration",
      raw: "recall_history",
      lastSeconds: 300,
    });
    expect(parseRecallDirective("recall_history 5m")).toEqual({
      mode: "last_duration",
      raw: "recall_history 5m",
      lastSeconds: 300,
    });
    expect(parseRecallDirective("recall_history 2d deploy")).toEqual({
      mode: "last_duration",
      raw: "recall_history 2d deploy",
      lastSeconds: 172_800,
      keyword: "deploy",
    });
    expect(
      parseRecallDirective("recall_history 2026-04-19 09:00 17:30 build"),
    ).toEqual({
      mode: "time_range",
      raw: "recall_history 2026-04-19 09:00 17:30 build",
      startClock: "2026-04-19 09:00",
      endClock: "2026-04-19 17:30",
      keyword: "build",
    });
    expect(parseRecallDirective("recall_history 09:30:00")).toEqual({
      mode: "time_range",
      raw: "recall_history 09:30:00",
      startClock: "09:30:00",
    });
    expect(parseRecallDirective("recall_history entries 5-15")).toEqual({
      mode: "entries",
      raw: "recall_history entries 5-15",
      entries: [5, 15],
    });
    expect(parseRecallDirective("recall_history steps 2..4")).toEqual({
      mode: "turns",
      raw: "recall_history steps 2..4",
      turns: [2, 4],
    });
    expect(parseRecallDirective("recall_history frames 10-12")).toEqual({
      mode: "seq",
      raw: "recall_history frames 10-12",
      seq: [10, 12],
    });

    const tmpDirA = mkdtempSync(
      path.join(os.tmpdir(), "skydive-vault-unify-a-"),
    );
    const tmpDirB = mkdtempSync(
      path.join(os.tmpdir(), "skydive-vault-unify-b-"),
    );
    try {
      const vaultNew = new EpisodicTimelineVault({
        storagePath: tmpDirA,
        retentionMs: 1_000,
        now: () => 5_000,
      });
      expect(path.basename(vaultNew.path)).toBe("episodic-timeline.sqlite3");
      // Insert 10 expired entries at ts=1000, then 190 entries at ts=5000 -> 200th insert auto-prunes the 10 expired entries!
      for (let i = 0; i < 10; i += 1) {
        vaultNew.recordUserInput(`old-${String(i)}`, "text", 1_000);
      }
      for (let i = 0; i < 190; i += 1) {
        vaultNew.recordUserInput(`fresh-${String(i)}`, "text", 5_000);
      }
      expect(vaultNew.getStats().entryCount).toBe(190);
      expect(
        vaultNew.recallWindow({ sinceMs: 4_500, untilMs: 5_500 })
          .totalMatchedEntries,
      ).toBe(190);
      vaultNew.close();

      // Legacy fallback: if an existing episodic-timeline.sqlite exists, open it seamlessly.
      const legacyFile = path.join(tmpDirB, "episodic-timeline.sqlite");
      const seedLegacy = new EpisodicTimelineVault({
        dbPath: legacyFile,
        now: () => 10_000,
      });
      seedLegacy.recordUserInput("legacy-record", "text", 10_000);
      seedLegacy.close();

      const reopenedLegacy = new LiveHistory({
        storagePath: tmpDirB,
        clock: () => 10_000,
      });
      expect(path.basename(reopenedLegacy.vault.path)).toBe(
        "episodic-timeline.sqlite",
      );
      expect(reopenedLegacy.stats().entryCount).toBe(1);
      reopenedLegacy.close();
    } finally {
      rmSync(tmpDirA, { recursive: true, force: true });
      rmSync(tmpDirB, { recursive: true, force: true });
    }
  });

  it("offloads sampleMotionAsync JPEG decode/Lanczos-3 to worker_threads and falls back cleanly on synthetic fixtures", async () => {
    const store = new LiveFrameStore({
      params: { frameMaxEdge: 1280, motionFrameMaxEdge: 640 },
    });
    const baseFrames: LiveFrame[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const jpeg = makeSolidJpeg(
        1280,
        720,
        [20 + i * 20, 40, 80],
        [{ x: i * 100, y: 100, w: 220, h: 160, r: 240, g: 200, b: 40 }],
      );
      baseFrames.push({
        seq: i,
        ts: 1_000 + i * 100,
        jpeg,
        width: 1280,
        height: 720,
        companionSeq: i,
        frameGen: 1,
      });
    }

    const beforeStats = getFramesWorkerPoolStats();
    const sampledAsync = await store.sampleMotionAsync(baseFrames, 4);
    const afterStats = getFramesWorkerPoolStats();

    expect(afterStats.completedWorkerJobs).toBeGreaterThan(
      beforeStats.completedWorkerJobs,
    );
    expect(sampledAsync).toHaveLength(4);
    for (let i = 0; i < 3; i += 1) {
      expect(sampledAsync[i]?.width).toBe(640);
      expect(sampledAsync[i]?.height).toBe(360);
    }
    expect(sampledAsync[3]?.width).toBe(1280);
    expect(sampledAsync[3]?.height).toBe(720);

    // Synthetic non-JPEG tiny fixtures fall back synchronously without failing.
    const tinyFrames: LiveFrame[] = [1, 2, 3].map((seq) => ({
      seq: 100 + seq,
      ts: 2_000 + seq * 50,
      jpeg: new Uint8Array([0xff, 0xd8, seq, 0xff, 0xd9]),
      width: 1280,
      height: 720,
      companionSeq: 100 + seq,
      frameGen: 1,
    }));
    const beforeFallback = getFramesWorkerPoolStats().syncFallbackJobs;
    const sampledTiny = await store.sampleMotionAsync(tinyFrames, 3);
    const afterFallback = getFramesWorkerPoolStats().syncFallbackJobs;
    expect(sampledTiny).toHaveLength(3);
    expect(afterFallback).toBeGreaterThan(beforeFallback);
  });
});
