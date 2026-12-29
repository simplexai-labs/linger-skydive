/**
 * WHI-2013 regression & E2E verification suite:
 * 1. Grounding wrapper prompt ("do NOT click anything" refusal boilerplate)
 *    no longer silently disables 4K 2x2 quadrant rescue in `LiveLoop`.
 * 2. Per-step Fast TTFT distribution (all / firstStep / continuation /
 *    visionJoined / cold) and 7-stage latency breakdown in `LiveMetrics`.
 * 3. Real loopback `vision_shm://` E2E pipeline: zero eager Base64 on
 *    `VisionQueue` -> `/v1/vision/preencode`, bounded `joinVisionFrame`
 *    completing a 40ms preencode without duplicate upload, early
 *    `prepareActionVision` overlap during GUI action execution, and strict
 *    rejection of invalid/pending SHM receipts.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as jpegJs from "jpeg-js";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { computeFrameBlobKey } from "../models/frame-dedup.js";
import type {
  MediaFrameMetaData,
  VisionShmDescriptor,
} from "../protocol/types.js";
import { LiveFrameStore } from "./frames.js";
import { LiveLoop } from "./loop.js";
import { LiveMetrics } from "./metrics.js";
import { LiveModelClient } from "./model-client.js";
import { ObservationStore } from "./observation-store.js";
import type {
  LiveCommand,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
} from "./types.js";
import { captureVisionReason } from "./vision-queue.js";

function makeJpeg(
  w: number,
  h: number,
  rgb: readonly [number, number, number],
): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgb[0];
    data[i + 1] = rgb[1];
    data[i + 2] = rgb[2];
    data[i + 3] = 255;
  }
  const encoded = jpegJs.encode({ width: w, height: h, data }, 85);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeMeta(
  seq: number,
  w: number,
  h: number,
  extra?: Partial<MediaFrameMetaData>,
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: w,
    height: h,
    scale: 1,
    active_display_rect: [0, 0, w, h],
    displays: [],
    cursor: { x: 10, y: 10 },
    capture_pid: 100,
    capture_bundle_id: "com.test.app",
    capture_monotonic_ms: 1000 + seq * 10,
    luma_grid_64x36_b64: Buffer.alloc(2304, seq % 250).toString("base64"),
    ...extra,
  };
}

describe("WHI-2013: 4K quadrantRescue fix, Fast step profiling, and loopback vision_shm E2E", () => {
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

  async function runGrounding(
    overview: string,
    quadrant: string,
    crop: string | readonly string[] | (() => AsyncIterable<string>),
    space: "norm1000" | "pixels" = "norm1000",
    goal = "Click the tiny Extensions icon.",
    plan = "Verify the icon.",
  ) {
    const cropPrompts: string[] = [];
    const frame: LiveFrame = {
      seq: 1,
      companionSeq: 1,
      frameGen: 1,
      ts: 1000,
      width: 1280,
      height: 720,
      sourceWidth: space === "pixels" ? 1920 : 3840,
      sourceHeight: space === "pixels" ? 1080 : 2160,
      jpeg: makeJpeg(1280, 720, [20, 30, 40]),
    };
    const roiJpeg = makeJpeg(512, 512, [60, 70, 80]);
    const dispatched: LiveCommand[] = [];
    let fastCalls = 0;
    let inspectCalls = 0;

    const frames: LiveFrameSource = {
      latest: () => frame,
      capture: async () => frame,
      waitFresh: async () => ({ frame, fresh: true }),
    };

    const model: LiveModel = {
      async *streamFast(messages) {
        fastCalls += 1;
        const sys =
          typeof messages[0]?.content === "string" ? messages[0].content : "";
        if (fastCalls === 1) {
          yield overview + "\n";
          return;
        }
        if (
          sys.includes("quadrant") ||
          sys.includes("zoomed screenshot crop")
        ) {
          const content = messages[1]?.content;
          if (Array.isArray(content)) {
            for (const part of content) {
              if (part.type === "text") cropPrompts.push(part.text);
            }
          }
        }
        if (sys.includes("quadrant")) {
          yield fastCalls === 2 ? quadrant + "\n" : "noop\n";
          return;
        }
        if (sys.includes("zoomed screenshot crop")) {
          if (typeof crop === "string") yield crop + "\n";
          else yield* typeof crop === "function" ? crop() : crop;
          return;
        }
        // Only Fast can choose a click after inspecting the candidate.
        yield JSON.stringify(messages.at(-1)).includes("Candidate location")
          ? 'click 276 274\ndone "clicked"\n'
          : 'done "clicked"\n';
      },
      async completeSlow() {
        const search = fastCalls === 1 && overview.startsWith("escalate");
        return {
          content: JSON.stringify(
            search
              ? {
                  goal_met: false,
                  keep_running: true,
                  reason: "target_not_found",
                  next_plan: plan,
                }
              : { goal_met: true, keep_running: false },
          ),
          elapsedMs: 12,
        };
      },
      prefill: async () => undefined,
      detectMaxModelLen: async () => 131072,
    };

    const loop = new LiveLoop({
      model,
      frames,
      inspectRoi: async () => {
        inspectCalls += 1;
        return {
          jpeg: roiJpeg,
          width: 512,
          height: 512,
          ...(space === "pixels"
            ? { actualRect: [0, 0, 512 / 1.5, 512 / 1.5] as const }
            : {}),
          source: "companion_inspect",
        };
      },
      executor: {
        beginTask: () => undefined,
        endTask: async () => undefined,
        releaseAll: async () => undefined,
        execute: async (command) => {
          dispatched.push(command);
          return { ok: true, command, startedAt: 1000, finishedAt: 1010 };
        },
      },
      getCoordinateSpace: () => space,
      params: {
        maxStepsPerTask: 3,
        postActionSettleMs: 0,
        reflectMode: "smart",
      },
    });

    try {
      const result = await loop.submitTask(goal);
      return {
        status: result.status,
        fastCalls,
        cropPrompts,
        inspectCalls,
        clicks: dispatched.filter((c) => c.verb === "click"),
      };
    } finally {
      await loop.close();
    }
  }

  it("does not reopen a stopped task based on the summary", async () => {
    const result = await runGrounding(
      'done "not found"',
      "click 500 500",
      "click 505 495",
    );
    expect(result).toMatchObject({
      status: "paused",
      fastCalls: 1,
      inspectCalls: 0,
      clicks: [],
    });
  });
  it.each([
    "Click the tiny Extensions icon in the top toolbar.",
    "Click the tiny Extensions icon.\nTarget: the one in the top toolbar.",
  ])(
    "keeps the full request in quadrant and zoom prompts for %s",
    async (goal) => {
      const result = await runGrounding(
        'escalate "target_not_found"',
        "click 500 500",
        "click 505 495",
        "norm1000",
        goal,
      );
      expect(result.cropPrompts).toEqual(Array(7).fill("Locate: " + goal));
      expect(result.inspectCalls).toBe(7);
      expect(result.status).toBe("completed");
      expect(result.clicks).toHaveLength(1);
    },
  );

  it.each([
    "Verify the icon.",
    "Verify the icon!",
    "Verify it?",
    "查看图标。",
    "Check the icon.\nConfirm its identity.",
  ])(
    "withholds a search candidate when the final point fails verification after %s",
    async (plan) => {
      let crops = 0;
      const result = await runGrounding(
        'escalate "target_not_found"',
        "click 500 500",
        async function* () {
          yield ++crops === 1 ? "click 505 495\n" : "noop\n";
        },
        "norm1000",
        "Click the tiny Extensions icon.",
        plan,
      );
      expect(result.inspectCalls).toBe(7);
      expect(result.clicks).toHaveLength(0);
      expect(result.status).toBe("paused");
    },
  );

  it.each([
    ["move 500 500", "click 505 495", 4],
    ["click 500 500", "scroll 505 495 0 360", 5],
  ] as const)(
    "rejects a non-click rescue proposal (%s, %s)",
    async (quadrant, crop, inspections) => {
      const result = await runGrounding(
        'escalate "target_not_found"',
        quadrant,
        crop,
      );
      expect(result.clicks).toHaveLength(0);
      expect(result.inspectCalls).toBe(inspections);
    },
  );

  it("withholds the original point without retrying a non-click crop response", async () => {
    const result = await runGrounding(
      "click 400 600",
      "noop",
      "mouse_down 540 580",
    );
    expect(result.clicks).toHaveLength(0);
    expect(result.status).toBe("paused");
    expect(result.inspectCalls).toBe(1);
  });

  it.each([
    { reply: "right_click 540 580" },
    { reply: "double_click 540 580" },
    { reply: "click 540 580 right" },
    { reply: "click 0.54 0.58" },
    { reply: "right_click [540,580]" },
    { reply: "click 540 580\nclick 300 400" },
    { reply: ["click 540 580\n", "move 300 400"] },
  ])(
    "ignores incompatible or multiple crop commands without a retry: $reply",
    async ({ reply }) => {
      const result = await runGrounding("click 400 600", "noop", reply);
      expect(result.clicks).toHaveLength(0);
      expect(result.status).toBe("paused");
      expect(result.inspectCalls).toBe(1);
    },
  );

  it("withholds the original pixel point when the crop returns ambiguous fractions", async () => {
    const result = await runGrounding(
      "click 40 40",
      "noop",
      "click 0.54 0.58",
      "pixels",
    );
    expect(result.clicks).toHaveLength(0);
    expect(result.status).toBe("paused");
    expect(result.inspectCalls).toBe(1);
  });

  it("accepts the same crop point when the stream finishes normally", async () => {
    const result = await runGrounding("click 400 600", "noop", [
      "click 540 580\n",
      " ",
    ]);
    expect(result.clicks.map((c) => [c.args.x, c.args.y])).toEqual([
      [413, 647],
    ]);
  });

  it.each(["timeout", "error"])(
    "withholds the original point on an incomplete crop stream (%s)",
    async (stop) => {
      async function* partialReply() {
        yield "click 540 580\n";
        if (stop === "error") throw new Error("interrupted");
        await new Promise((resolve) => setTimeout(resolve, 220));
        yield "click 300 400\n";
      }
      const result = await runGrounding("click 400 600", "noop", partialReply);
      expect(result.clicks).toHaveLength(0);
      expect(result.status).toBe("paused");
      expect(result.inspectCalls).toBe(1);
    },
  );

  it("records per-step Fast TTFT distribution and 7-stage profiling breakdown in LiveMetrics", async () => {
    let now = 10_000;
    const clock = () => now;
    const metrics = new LiveMetrics();
    const store = new LiveFrameStore({ clock, metrics });
    const observations = new ObservationStore(clock);

    const f1Ingested = store.ingestCompanionFrame(
      makeMeta(1, 320, 180),
      makeJpeg(320, 180, [10, 20, 30]),
    );
    observations.record(f1Ingested.frame, makeMeta(1, 320, 180));

    let stepNum = 0;
    const model: LiveModel = {
      async joinVisionFrame(_session, jpeg) {
        now += 15;
        return jpeg !== f1Ingested.frame.jpeg;
      },
      isVisionFramePreencoded(_session, jpeg) {
        return jpeg !== f1Ingested.frame.jpeg;
      },
      async *streamFast() {
        stepNum += 1;
        if (stepNum === 1) {
          now += 240; // TTFT = 240ms (cold firstStep)
          yield "click 500 500\n";
          now += 25; // decode = 25ms
          return;
        }
        now += 90; // TTFT = 90ms (preencoded continuation)
        yield 'done "ok"\n';
        now += 15; // decode = 15ms
      },
      async completeSlow() {
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 30,
        };
      },
      prefill: async () => undefined,
      detectMaxModelLen: async () => 131072,
    };

    const loop = new LiveLoop({
      clock,
      metrics,
      frames: {
        latest: () => store.latest(),
        capture: async () => store.latest(),
        waitFresh: async () => {
          now += 45; // settle wait = 45ms
          const f2Meta = makeMeta(2, 320, 180);
          const f2 = store.ingestCompanionFrame(
            f2Meta,
            makeJpeg(320, 180, [80, 90, 100]),
          );
          observations.record(f2.frame, f2Meta);
          return { frame: f2.frame, fresh: true };
        },
      },
      observations,
      model,
      executor: {
        beginTask: () => undefined,
        endTask: async () => undefined,
        releaseAll: async () => undefined,
        execute: async (command) => {
          const startedAt = now;
          now += 35; // action exec = 35ms
          return { ok: true, command, startedAt, finishedAt: now };
        },
      },
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });

    try {
      await loop.submitTask("Click button");
      const snap = metrics.snapshot();
      expect(snap.fastTtft?.all).toEqual({
        count: 2,
        p50Ms: 90,
        p90Ms: 240,
        p99Ms: 240,
        avgMs: 165,
        maxMs: 240,
      });
      expect(snap.fastTtft?.firstStep?.p50Ms).toBe(240);
      expect(snap.fastTtft?.continuation?.p50Ms).toBe(90);
      expect(snap.fastTtft?.cold?.p50Ms).toBe(240);
      expect(snap.fastTtft?.visionJoined?.p50Ms).toBe(90);
      expect(snap.fastTtft?.stages?.captureResize?.count).toBe(2);
      expect(snap.fastTtft?.stages?.visionJoin?.p50Ms).toBe(15);
      expect(snap.fastTtft?.stages?.modelTtft?.p50Ms).toBe(90);
      expect(snap.fastTtft?.stages?.modelDecode?.p50Ms).toBe(15);
      expect(snap.fastTtft?.stages?.actionExec?.p50Ms).toBe(35);
      expect(snap.fastTtft?.stages?.settleWait?.p50Ms).toBe(45);

      metrics.reset();
      expect(metrics.snapshot().fastTtft).toBeUndefined();
    } finally {
      await loop.close();
    }
  });

  it("runs loopback vision_shm:// preencode with zero eager Base64, joins 40ms in-flight preencode, and hits linger-blob:// on chat", async () => {
    const f1Jpeg = makeJpeg(160, 90, [15, 25, 35]);
    const f2Jpeg = makeJpeg(160, 90, [140, 60, 20]);
    const f2DataUrl =
      "data:image/jpeg;base64," + Buffer.from(f2Jpeg).toString("base64");
    const f2BlobKey = computeFrameBlobKey(f2DataUrl);
    const shmByName = new Map<string, string>([["/sv_in_e2e_2", f2BlobKey]]);

    const preencodeUrls: string[] = [];
    const preencodeShmHeaders: Array<string | undefined> = [];
    const chatBodies: string[] = [];
    let loadsCount = 0;
    let chatTurn = 0;
    let preencodeReachedServer!: () => void;
    const preencodeStarted = new Promise<void>((resolve) => {
      preencodeReachedServer = resolve;
    });
    let releasePreencodeResponse!: () => void;
    const preencodeGate = new Promise<void>((resolve) => {
      releasePreencodeResponse = resolve;
    });

    const server = http.createServer((req, res) => {
      void (async () => {
        if (req.method === "GET" && req.url === "/health") {
          res.writeHead(200, {
            "content-type": "application/json",
            "x-linger-frame-dedup": "1",
            "x-skydive-vision-shm": "1",
          });
          res.end(
            JSON.stringify({
              status: "ok",
              linger_frame_dedup: true,
              vision_shm: true,
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/v1/loads") {
          loadsCount += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ idle: true }));
          return;
        }
        if (req.method === "POST" && req.url === "/v1/vision/preencode") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            image_url: string;
          };
          preencodeUrls.push(body.image_url);
          preencodeShmHeaders.push(
            req.headers["x-skydive-vision-shm"] as string | undefined,
          );
          preencodeReachedServer();
          // Hold until foreground Turn 2 enters joinVisionFrame (deterministic, CI-load immune).
          await preencodeGate;
          const shmName = body.image_url.startsWith("vision_shm://")
            ? body.image_url.slice("vision_shm://".length).split("?")[0]
            : undefined;
          const imageId = shmName
            ? shmByName.get(shmName)
            : computeFrameBlobKey(body.image_url);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ready",
              image_id: imageId,
              tokens: 64,
              cached: false,
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          chatTurn += 1;
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          chatBodies.push(Buffer.concat(chunks).toString("utf8"));
          const content =
            chatTurn === 1
              ? "click 500 500\n"
              : chatTurn === 2
                ? 'done "clicked"\n'
                : '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}';
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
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

    const metrics = new LiveMetrics();
    const frameStore = new LiveFrameStore({ metrics });
    const observations = new ObservationStore();
    const client = new LiveModelClient({
      baseUrl: `http://127.0.0.1:${String(port)}/v1`,
      apiKey: "local-test",
      model: "qwen4-local",
      sessionId: "shm-e2e",
      frameDedup: true,
      visionShm: true,
      onObservation: (evt) => metrics.recordObservation(evt),
    });

    let b64Spy: MockInstance | undefined;
    let b64CallsDuringPreencodeAndReceipt = -1;
    const origJoin = client.joinVisionFrame.bind(client);
    vi.spyOn(client, "joinVisionFrame").mockImplementation(
      async (sessionId, jpeg, signal) => {
        if (jpeg === f2Jpeg) {
          // Release server response while Turn 2 is actively waiting inside joinVisionFrame.
          setTimeout(() => releasePreencodeResponse(), 25);
        }
        const joined = await origJoin(sessionId, jpeg, signal);
        if (jpeg === f2Jpeg && b64Spy) {
          // Measure Base64 calls across BOTH preencode dispatch AND receipt processing.
          b64CallsDuringPreencodeAndReceipt = b64Spy.mock.calls.filter(
            (c: unknown[]) => c[0] === "base64",
          ).length;
          b64Spy.mockRestore();
          b64Spy = undefined;
        }
        return joined;
      },
    );

    const f1Meta = makeMeta(1, 160, 90);
    const f1Ingested = frameStore.ingestCompanionFrame(f1Meta, f1Jpeg);
    observations.record(f1Ingested.frame, f1Meta);

    const f2Shm: VisionShmDescriptor = {
      name: "/sv_in_e2e_2",
      width: 160,
      height: 90,
      fmt: "jpeg",
      len: f2Jpeg.byteLength,
    };

    const loop = new LiveLoop({
      model: client,
      frames: frameStore,
      observations,
      metrics,
      sessionId: "shm-e2e",
      executor: {
        beginTask: () => undefined,
        endTask: async () => undefined,
        releaseAll: async () => undefined,
        execute: async (command) => {
          const startedAt = Date.now();
          // Simulate ActionSettler emitting a settled SHM frame while execute is in progress.
          await new Promise((r) => setTimeout(r, 15));
          const f2Meta = makeMeta(2, 160, 90, {
            verification_cmd_id: "cmd-1",
            vision_shm: f2Shm,
          });
          const f2Ingested = frameStore.ingestCompanionFrame(f2Meta, f2Jpeg);
          observations.record(f2Ingested.frame, f2Meta);
          const reason = captureVisionReason(f2Meta, f2Ingested);
          b64Spy = vi.spyOn(Buffer.prototype, "toString");
          if (reason) {
            loop.offerVisionFrame(f2Ingested.frame, reason);
          }
          await preencodeStarted;
          return {
            ok: true,
            command,
            startedAt,
            finishedAt: Date.now(),
            settledFrameSeq: 2,
          };
        },
      },
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });

    try {
      await loop.submitTask("Click the target button");
      // 1) Zero eager Base64 during BOTH VisionQueue dispatch AND SHM receipt processing.
      expect(b64CallsDuringPreencodeAndReceipt).toBe(0);
      expect(
        preencodeUrls.some((u) => u.startsWith("vision_shm:///sv_in_e2e_2?")),
      ).toBe(true);
      expect(preencodeShmHeaders[0]).toBe("1");
      // 2) Early prepareActionVision overlapped execute + ActionSettler (single /loads check).
      expect(loadsCount).toBe(1);
      // 3) Foreground Turn 2 joined the in-flight preencode and sent linger-blob://<key>.
      const snap = metrics.snapshot();
      expect(snap.observations?.visionReady).toBeGreaterThanOrEqual(1);
      expect(snap.observations?.visionJoined).toBeGreaterThanOrEqual(1);
      expect(chatBodies.length).toBeGreaterThanOrEqual(2);
      expect(chatBodies[1]).toContain(`linger-blob://${f2BlobKey}`);
      expect(chatBodies[1]).not.toContain(f2DataUrl);
      // 4) Profiling snapshot splits cold Step 1 vs preencoded Step 2.
      expect(snap.fastTtft?.all?.count).toBe(2);
      expect(snap.fastTtft?.firstStep?.count).toBe(1);
      expect(snap.fastTtft?.continuation?.count).toBe(1);
      expect(snap.fastTtft?.visionJoined?.count).toBe(1);
    } finally {
      b64Spy?.mockRestore();
      releasePreencodeResponse();
      await loop.close();
    }
  });

  it("rejects pending or missing-id observation receipts on the vision_shm:// path", async () => {
    let mode: "pending" | "missing_id" = "pending";
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/vision/preencode") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            mode === "pending"
              ? { status: "pending", image_id: "0123456789abcdef01234567" }
              : { status: "ready" },
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    const client = new LiveModelClient({
      baseUrl: `http://127.0.0.1:${String(port)}/v1`,
      apiKey: "local-test",
      model: "qwen4-local",
      sessionId: "shm-guard",
      frameDedup: true,
      visionShm: true,
    });
    const jpeg = makeJpeg(64, 64, [10, 20, 30]);
    const shm: VisionShmDescriptor = {
      name: "/sv_in_guard_1",
      width: 64,
      height: 64,
      fmt: "jpeg",
      len: jpeg.byteLength,
    };

    const r1 = await client.preencodeFrame(jpeg, {
      observation: true,
      visionShm: shm,
    });
    expect(r1.ok).toBe(false);
    expect(r1.status).toBe("error");

    mode = "missing_id";
    const r2 = await client.preencodeFrame(jpeg, {
      observation: true,
      visionShm: shm,
    });
    expect(r2.ok).toBe(false);
    expect(r2.status).toBe("error");
  });

  it("records fastTtft, roiZoomMs, and actionExecMs even when interrupted by user_stop immediately after click", async () => {
    const frames = new LiveFrameStore();
    const metrics = new LiveMetrics();
    const img4k = makeJpeg(3840, 2160, [40, 90, 140]);
    frames.ingestCompanionFrame(makeMeta(1, 3840, 2160), img4k);

    let nowMs = 1_000;
    let fastCalls = 0;
    const loopRef: { current?: LiveLoop } = {};

    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls === 1) {
          nowMs += 210;
          yield "click 500 500\n";
          nowMs += 15;
          return;
        }
        // Conditional 4K ROI crop pass
        nowMs += 420;
        yield "click 502 498\n";
      },
      async completeSlow() {
        return { content: "{}", elapsedMs: 1 };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 65536;
      },
    };

    const loop = new LiveLoop({
      // The synthetic 502/498 crop response uses thousandths, not pixels.
      getCoordinateSpace: () => "norm1000",
      frames,
      model,
      metrics,
      clock: () => nowMs,
      executor: {
        beginTask: () => undefined,
        endTask: async () => undefined,
        releaseAll: async () => undefined,
        execute: async (command) => {
          const startedAt = nowMs;
          nowMs += 12;
          // Mirror grounding evaluator (`run-live-uds.mjs`) stopping immediately
          // after receiving the first click action.
          void loopRef.current?.stop("user_stop");
          return { ok: true, command, startedAt, finishedAt: nowMs };
        },
      },
      params: { postActionSettleMs: 0, reflectMode: "smart" },
    });
    loopRef.current = loop;

    try {
      const done = await loop.submitTask("Click the tiny toolbar icon");
      expect(done.status).toBe("cancelled");
      expect(done.reason).toBe("user_stop");
      // 1 overview pass + 2-stage 4K ROI crop refinement passes before click.
      expect(fastCalls).toBe(3);

      const snap = metrics.snapshot();
      expect(snap.fastTtft?.all?.count).toBe(1);
      expect(snap.fastTtft?.firstStep?.count).toBe(1);
      expect(snap.fastTtft?.all?.p50Ms).toBe(210);
      expect(snap.fastTtft?.stages?.modelTtft?.p50Ms).toBe(210);
      expect(snap.fastTtft?.stages?.roiZoom?.count).toBe(1);
      expect(snap.fastTtft?.stages?.roiZoom?.p50Ms).toBe(840);
      expect(snap.fastTtft?.stages?.actionExec?.count).toBe(1);
      expect(snap.fastTtft?.stages?.actionExec?.p50Ms).toBe(12);
    } finally {
      await loop.close();
    }
  });
});
