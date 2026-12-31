/**
 * Round 4 regression tests:
 * 1. Bounded decoded-RGBA LRU cache in `frames.ts` avoids redundant 4K JPEG decodes.
 * 2. `LiveModelClient.preencodeFrame` awaits an in-flight `/health` capability probe on Turn 1
 *    and skips eager Base64 encoding on the zero-copy `vision_shm://` fast path (still falling
 *    back cleanly to inline Base64 on 400/403/404).
 * 3. `LiveLoop.maybePreencodeIdleFrame` supports `activeSettle` strictly while `#waitWaker` is
 *    armed and `serverIdle !== false`, skipping busy servers and `secureInput` frames.
 * 4. `LiveLoop.#runHighResQuadrantRescue` pipelines `preencodeFrame` for `Q(i+1)` concurrently
 *    with `Q(i)`'s LLM call and aborts in-flight preencode on completion/abort.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const decodeCalls = { count: 0 };
vi.mock("./jpeg-codec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./jpeg-codec.js")>();
  return {
    ...actual,
    decode: (...args: Parameters<typeof actual.decode>) => {
      decodeCalls.count += 1;
      return actual.decode(...args);
    },
  };
});

import * as jpegCodec from "./jpeg-codec.js";
import { cropJpegRegion } from "./frames.js";
import { LiveLoop } from "./loop.js";
import { LiveModelClient, shouldTriggerPreencode } from "./model-client.js";
import type { LiveFrame, LiveFrameSource, LiveModel } from "./types.js";

function makeSolidJpeg(w: number, h: number, r: number, g: number, b: number): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  const encoded = jpegCodec.encode({ width: w, height: h, data }, 90);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

describe("Round 4: vision_shm + pipelined /v1/vision/preencode + RGBA decode cache", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it("reuses decoded RGBA buffers across repeated cropJpegRegion calls and preserves output bytes", () => {
    decodeCalls.count = 0;
    const jpeg = makeSolidJpeg(320, 240, 12, 120, 220);

    const q0 = cropJpegRegion(jpeg, [0, 0, 160, 120], "pixels");
    const q1 = cropJpegRegion(jpeg, [160, 0, 160, 120], "pixels");
    const q2 = cropJpegRegion(jpeg, [0, 120, 160, 120], "pixels");
    const q3 = cropJpegRegion(jpeg, [160, 120, 160, 120], "pixels");
    const q0Copy = cropJpegRegion(new Uint8Array(jpeg), [0, 0, 160, 120], "pixels");

    expect(q0).toBeDefined();
    expect(q1).toBeDefined();
    expect(q2).toBeDefined();
    expect(q3).toBeDefined();
    expect(q0Copy?.jpeg).toEqual(q0?.jpeg);
    // 5 crop calls on identical bytes (including a copied Uint8Array) decode only once.
    expect(decodeCalls.count).toBe(1);

    // LRU cap is 2 entries: two new JPEGs evict the first.
    const j2 = makeSolidJpeg(320, 240, 200, 30, 40);
    const j3 = makeSolidJpeg(320, 240, 50, 210, 80);
    cropJpegRegion(j2, [0, 0, 100, 100], "pixels");
    cropJpegRegion(j3, [0, 0, 100, 100], "pixels");
    expect(decodeCalls.count).toBe(3);
    cropJpegRegion(jpeg, [0, 0, 160, 120], "pixels");
    expect(decodeCalls.count).toBe(4);
  });

  it("resizes downscaled cropJpegRegion outputs directly without re-decoding or evicting source cache", () => {
    decodeCalls.count = 0;
    const jpeg = makeSolidJpeg(320, 240, 25, 140, 90);

    const a = cropJpegRegion(jpeg, [0, 0, 200, 160], "pixels", {
      maxEdge: 100,
    });
    const b = cropJpegRegion(jpeg, [120, 80, 200, 160], "pixels", {
      maxEdge: 100,
    });

    expect(a?.width).toBe(100);
    expect(a?.height).toBe(80);
    expect(b?.width).toBe(100);
    expect(b?.height).toBe(80);
    // Both downscaled crops share the single cached source decode.
    expect(decodeCalls.count).toBe(1);
  });

  it("awaits in-flight /health capability probe on Turn 1 preencodeFrame", async () => {
    const preencodeBodies: Array<Record<string, unknown>> = [];
    let healthCalls = 0;
    const server = http.createServer((req, res) => {
      void (async () => {
        if (req.method === "GET" && req.url === "/health") {
          healthCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              linger_frame_dedup: true,
              vision_shm: true,
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/v1/vision/preencode") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          preencodeBodies.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ready",
              image_id: "0123456789abcdef01234567",
              tokens: 920,
              cached: false,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    const client = new LiveModelClient({
      baseUrl: `http://127.0.0.1:${String(port)}/v1`,
      apiKey: "test-key",
      model: "qwen4-test",
    });

    const jpeg = makeSolidJpeg(64, 64, 40, 80, 120);
    const result = await client.preencodeFrame(jpeg, { idlePostSettle: true });

    expect(healthCalls).toBe(1);
    expect(result.ok).toBe(true);
    expect(result.status).toBe("ready");
    expect(result.imageId).toBe("0123456789abcdef01234567");
    expect(preencodeBodies).toHaveLength(1);
    expect(String(preencodeBodies[0]?.image_url)).toMatch(/^data:image\/jpeg;base64,/);

    // Also verify Turn-1 vision_shm auto-activation when visionShm option is omitted.
    const shmClient = new LiveModelClient({
      baseUrl: `http://127.0.0.1:${String(port)}/v1`,
      apiKey: "test-key",
      model: "qwen4-test",
    });
    const shmResult = await shmClient.preencodeFrame(jpeg, {
      visionShm: {
        name: "/sv_in_turn1_auto",
        width: 64,
        height: 64,
        fmt: "jpeg",
        len: jpeg.byteLength,
      },
    });
    expect(healthCalls).toBe(2);
    expect(shmResult.ok).toBe(true);
    expect(shmResult.usedVisionShm).toBe(true);
    expect(String(preencodeBodies[1]?.image_url)).toMatch(/^vision_shm:\/\/\/sv_in_turn1_auto\?/);
  });

  it("uses vision_shm:// without eager Base64 encoding and falls back to inline Base64 on 400", async () => {
    const seenUrls: string[] = [];
    const seenShmHeaders: Array<string | undefined> = [];
    let attempt = 0;
    const server = http.createServer((req, res) => {
      void (async () => {
        if (req.method === "POST" && req.url === "/v1/vision/preencode") {
          attempt += 1;
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            image_url: string;
          };
          seenUrls.push(body.image_url);
          seenShmHeaders.push(req.headers["x-skydive-vision-shm"] as string | undefined);
          // Attempt 1 (SHM ok), Attempt 2 (SHM rejected 400 -> fallback to inline Base64)
          if (attempt === 2) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "stale shm slot" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ready",
              image_id: "abcdef0123456789abcdef01",
              tokens: 16,
              cached: false,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    const client = new LiveModelClient({
      baseUrl: `http://127.0.0.1:${String(port)}/v1`,
      apiKey: "test-key",
      model: "qwen4-test",
      frameDedup: true,
      visionShm: true,
    });
    const jpeg = makeSolidJpeg(64, 64, 90, 90, 90);
    const shmDesc = {
      name: "/sv_in_test_01",
      width: 64,
      height: 64,
      fmt: "jpeg" as const,
      len: jpeg.byteLength,
    };

    const toStringSpy = vi.spyOn(Buffer.prototype, "toString");
    const r1 = await client.preencodeFrame(jpeg, { visionShm: shmDesc });
    const b64CallsDuringShm = toStringSpy.mock.calls.filter((c) => c[0] === "base64").length;
    expect(r1.ok).toBe(true);
    expect(r1.usedVisionShm).toBe(true);
    expect(b64CallsDuringShm).toBe(0);
    expect(seenUrls[0]).toMatch(/^vision_shm:\/\/\/sv_in_test_01\?/);
    expect(seenShmHeaders[0]).toBe("1");

    const r2 = await client.preencodeFrame(jpeg, { visionShm: shmDesc });
    expect(r2.ok).toBe(true);
    expect(r2.usedVisionShm).toBeUndefined();
    expect(seenUrls[1]).toMatch(/^vision_shm:\/\//);
    expect(seenUrls[2]).toMatch(/^data:image\/jpeg;base64,/);
    expect(seenShmHeaders[2]).toBeUndefined();
  });

  it("shouldTriggerPreencode honors activeSettle and still rejects serverIdle=false", () => {
    expect(shouldTriggerPreencode({ activeSettle: true, serverIdle: true })).toBe(true);
    expect(shouldTriggerPreencode({ activeSettle: true })).toBe(true);
    expect(shouldTriggerPreencode({ activeSettle: true, serverIdle: false })).toBe(false);
    expect(shouldTriggerPreencode({ activeSettle: false })).toBe(false);
  });

  it("pipelines preencodeFrame for Q(i+1) during Q(i) in high-res 2x2 quadrant rescue", async () => {
    const bigJpeg = makeSolidJpeg(2560, 1440, 100, 100, 100);
    const frame: LiveFrame = {
      seq: 1,
      companionSeq: 1,
      frameGen: 1,
      ts: 1000,
      width: 1280,
      height: 720,
      sourceWidth: 2560,
      sourceHeight: 1440,
      jpeg: bigJpeg,
    };
    const events: string[] = [];
    const quadPreencodeSignals: AbortSignal[] = [];
    let callIdx = 0;

    const frames: LiveFrameSource = {
      latest: () => frame,
      waitFresh: async () => ({ fresh: false }),
      capture: async () => frame,
      getVisionShm: () => undefined,
    };

    const model = {
      lastTtftMs: 10,
      lastUsage: undefined,
      lastFinishReason: "stop",
      detectMaxModelLen: async () => 131072,
      probeLoadsIdle: async () => true,
      preencodeFrame: async (
        _jpeg: Uint8Array,
        opts?: { signal?: AbortSignal; idlePostSettle?: boolean },
      ) => {
        if (!opts?.idlePostSettle) {
          if (opts?.signal) quadPreencodeSignals.push(opts.signal);
          events.push(`preencode:${String(quadPreencodeSignals.length)}`);
        }
        return { ok: true, status: "ready" };
      },
      async *streamFast(messages: ReadonlyArray<{ content: unknown }>) {
        callIdx += 1;
        const idx = callIdx;
        const rawSys = messages[0]?.content;
        const sysText = typeof rawSys === "string" ? rawSys : "";
        events.push(`llm_start:${String(idx)}`);
        await new Promise((r) => setTimeout(r, 25));
        if (sysText.includes("quadrant")) {
          yield "noop\n";
        } else {
          yield 'done "absent"\n';
        }
        events.push(`llm_end:${String(idx)}`);
      },
      completeSlow: async () => ({
        content:
          '{"task_completed": true, "should_continue": false, "next_action_plan": "", "user_reply": "absent"}',
        elapsedMs: 10,
      }),
      prefill: async () => undefined,
    } as unknown as LiveModel;

    const loop = new LiveLoop({
      model,
      frames,
      executor: {
        execute: async (command) => ({
          ok: true,
          command,
          startedAt: 0,
          finishedAt: 0,
        }),
        releaseAll: async () => undefined,
        beginTask: () => undefined,
        endTask: async () => undefined,
      },
      getCoordinateSpace: () => "norm1000",
    });

    await loop.submitTask("Click the tiny absent icon");
    await loop.close();
    // Stage 1 emitted done "absent" -> 4 quadrants ran (Q0..Q3) -> preencode fired 3 times (Q1, Q2, Q3).
    expect(quadPreencodeSignals, JSON.stringify({ events, callIdx })).toHaveLength(3);
    expect(quadPreencodeSignals.every((s) => s.aborted)).toBe(true);
    // Q0 foreground streamFast MUST start BEFORE background preencode(Q1) dispatches (no Vision.lock inversion).
    const firstQuadStartIdx = events.indexOf("llm_start:2");
    const firstPreIdx = events.indexOf("preencode:1");
    const firstQuadEndIdx = events.indexOf("llm_end:2");
    expect(firstQuadStartIdx).toBeGreaterThan(-1);
    expect(firstPreIdx).toBeGreaterThan(firstQuadStartIdx);
    expect(firstQuadEndIdx).toBeGreaterThan(firstPreIdx);
  });

  it("re-validates activeSettle after probeLoadsIdle and skips mid-batch pacing waits", async () => {
    const f1: LiveFrame = {
      seq: 10,
      companionSeq: 10,
      frameGen: 1,
      ts: 1000,
      width: 320,
      height: 240,
      jpeg: makeSolidJpeg(320, 240, 10, 20, 30),
    };
    const f2: LiveFrame = { ...f1, seq: 11, companionSeq: 11, ts: 1050, jpeg: makeSolidJpeg(320, 240, 40, 50, 60) };
    const f3: LiveFrame = { ...f1, seq: 12, companionSeq: 12, ts: 1100, jpeg: makeSolidJpeg(320, 240, 70, 80, 90) };
    let resolveSlowProbe: ((idle: boolean) => void) | undefined;
    let probeCallCount = 0;
    const preencodeSeqs: number[] = [];
    let releaseWait: (() => void) | undefined;
    let fastTurn = 0;
    const queuedStepStarted = new Promise<void>((r) => {
      releaseWait = r;
    });

    const frames: LiveFrameSource = {
      latest: () => f1,
      waitFresh: async () => ({ fresh: false }),
      capture: async () => f1,
      getVisionShm: () => undefined,
    };

    const model = {
      lastTtftMs: 5,
      lastUsage: undefined,
      lastFinishReason: "stop",
      detectMaxModelLen: async () => 131072,
      probeLoadsIdle: () => {
        probeCallCount += 1;
        if (probeCallCount === 1) {
          // Resolve immediately while wait window is still open.
          return Promise.resolve(true);
        }
        // Hold second probe until after wait finishes.
        return new Promise<boolean>((resolve) => {
          resolveSlowProbe = resolve;
        });
      },
      preencodeFrame: async (jpeg: Uint8Array) => {
        preencodeSeqs.push(jpeg === f2.jpeg ? f2.seq : f3.seq);
        return { ok: true, status: "ready" };
      },
      async *streamFast() {
        fastTurn += 1;
        if (fastTurn === 1) {
          yield "click 10 10\nwait 200\n";
          return;
        }
        if (fastTurn === 2) {
          // Mid-batch pacing wait (hasQueuedFollowUps === true)
          yield "click 20 20\nwait 200\nclick 30 30\n";
          return;
        }
        yield 'done "ok"\n';
      },
      completeSlow: async () => ({
        content:
          '{"task_completed": true, "should_continue": false, "next_action_plan": "", "user_reply": "ok"}',
        elapsedMs: 5,
      }),
      prefill: async () => undefined,
    } as unknown as LiveModel;

    const loop = new LiveLoop({
      model,
      frames,
      executor: {
        execute: async (command) => {
          if (command.kind === "gui" && command.verb === "click" && command.args.x === 20) {
            releaseWait?.();
          }
          return { ok: true, command, startedAt: 0, finishedAt: 0 };
        },
        releaseAll: async () => undefined,
        beginTask: () => undefined,
        endTask: async () => undefined,
      },
      getCoordinateSpace: () => "pixels",
    });

    const taskPromise = loop.submitTask("Run wait test");
    // Wait until standalone wait #1 is armed, then push f2 (should preencode) and f3 (probe held until wait closes).
    await new Promise((r) => setTimeout(r, 25));
    expect(await loop.maybePreencodeIdleFrame(f2, { activeSettle: true })).toBe(true);
    const racedPromise = loop.maybePreencodeIdleFrame(f3, { activeSettle: true });
    // Let standalone wait #1 expire and queued wait #2 run.
    await queuedStepStarted;
    resolveSlowProbe?.(true);
    expect(await racedPromise).toBe(false);
    // Mid-batch pacing wait must refuse activeSettle.
    await new Promise((r) => setTimeout(r, 15));
    expect(await loop.maybePreencodeIdleFrame(f3, { activeSettle: true })).toBe(false);

    await taskPromise;
    await loop.close();
    expect(preencodeSeqs).toEqual([f2.seq]);
  });
});
