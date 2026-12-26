import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { LiveFrameStore } from "../packages/core/src/live/frames.js";
import {
  buildVisionShmUrl,
  isLoopbackBaseUrl,
  LiveModelClient,
} from "../packages/core/src/live/model-client.js";
import type { ChatMessage } from "../packages/core/src/live/types.js";
import { computeFrameBlobKey } from "../packages/core/src/models/frame-dedup.js";
import {
  isValidVisionShmDescriptor,
  isValidVisionShmName,
  type MediaFrameMetaData,
  type VisionShmDescriptor,
} from "../packages/core/src/protocol/types.js";

function sseDoneResponse(content = 'done "ok"\n'): Response {
  const sse =
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeFakeJpeg(seed = 1): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, seed & 0xff, 0xff, 0xd9]);
}

function makeBaseMeta(
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 720,
    scale: 2,
    active_display_rect: [0, 0, 1280, 720],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1280, 720],
        scale: 2,
        is_active: true,
      },
    ],
    cursor: { x: 100, y: 100 },
    luma_grid_64x36_b64: Buffer.alloc(64 * 36, 120).toString("base64"),
    ...overrides,
  };
}

describe("Phase 2 M2-2 Local vision_shm Producer Seam & Zero-Copy Integration", () => {
  describe("Descriptor validation, URL formatting, and loopback gating", () => {
    it("validates POSIX (<=30 chars) and Windows (Local\\...) SHM names and bounds", () => {
      expect(isValidVisionShmName("/sv_in_1a2b_1_0011")).toBe(true);
      expect(isValidVisionShmName(`/${"a".repeat(29)}`)).toBe(true);
      expect(isValidVisionShmName(`/${"a".repeat(30)}`)).toBe(false);
      expect(isValidVisionShmName("sv_no_slash")).toBe(false);
      expect(isValidVisionShmName("/bad:colon")).toBe(false);
      expect(isValidVisionShmName("/bad/slash")).toBe(false);

      expect(isValidVisionShmName("Local\\sv_in_1a2b_1_abcd")).toBe(true);
      expect(isValidVisionShmName("Global\\sv_in_1a2b_1")).toBe(false);
      expect(isValidVisionShmName("Local\\")).toBe(false);

      const good: VisionShmDescriptor = {
        name: "/sv_in_1a2b_1_0011",
        len: 4096,
        width: 1280,
        height: 720,
        fmt: "jpeg",
      };
      expect(isValidVisionShmDescriptor(good)).toBe(true);
      expect(buildVisionShmUrl(good)).toBe(
        "vision_shm:///sv_in_1a2b_1_0011?w=1280&h=720&fmt=jpeg&len=4096",
      );

      expect(
        isValidVisionShmDescriptor({ ...good, len: 4 * 1024 * 1024 + 1 }),
      ).toBe(false);
      expect(isValidVisionShmDescriptor({ ...good, len: 0 })).toBe(false);
      expect(
        isValidVisionShmDescriptor({ ...good, fmt: "png" as unknown as "jpeg" }),
      ).toBe(false);

      expect(isLoopbackBaseUrl("http://127.0.0.1:8080/v1")).toBe(true);
      expect(isLoopbackBaseUrl("http://localhost:3425/v1")).toBe(true);
      expect(isLoopbackBaseUrl("http://[::1]:8080/v1")).toBe(true);
      expect(isLoopbackBaseUrl("http://192.168.10.118:3425/v1")).toBe(false);
      expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
    });
  });

  describe("LiveFrameStore vision_shm preservation", () => {
    it("preserves valid vision_shm on un-downscaled zero-decode frames and drops on secure_input or invalid descriptors", () => {
      const store = new LiveFrameStore();
      const jpeg1 = makeFakeJpeg(1);
      const shm1: VisionShmDescriptor = {
        name: "/sv_in_100_1_aaaa",
        len: jpeg1.byteLength,
        width: 1280,
        height: 720,
        fmt: "jpeg",
      };

      const res1 = store.ingestCompanionFrame(
        makeBaseMeta({ seq: 1, vision_shm: shm1 }),
        jpeg1,
      );
      expect(store.getVisionShm(res1.frame)).toEqual(shm1);
      expect(store.latestVisionShm()).toEqual(shm1);

      // Identical raw JPEG deduplication refreshes descriptor cleanly
      const shm1Dup: VisionShmDescriptor = {
        name: "/sv_in_100_2_bbbb",
        len: jpeg1.byteLength,
        width: 1280,
        height: 720,
        fmt: "jpeg",
      };
      const resDup = store.ingestCompanionFrame(
        makeBaseMeta({ seq: 2, vision_shm: shm1Dup }),
        jpeg1,
      );
      expect(resDup.deduplicated).toBe(true);
      expect(store.getVisionShm(resDup.frame)).toEqual(shm1Dup);

      // secure_input MUST suppress vision_shm exposure
      const jpeg2 = makeFakeJpeg(2);
      const resSec = store.ingestCompanionFrame(
        makeBaseMeta({
          seq: 3,
          secure_input: true,
          vision_shm: {
            name: "/sv_in_100_3_cccc",
            len: jpeg2.byteLength,
            width: 1280,
            height: 720,
            fmt: "jpeg",
          },
        }),
        jpeg2,
      );
      expect(store.getVisionShm(resSec.frame)).toBeUndefined();
      expect(store.latestVisionShm()).toBeUndefined();

      // Invalid descriptor is ignored safely
      const jpeg3 = makeFakeJpeg(3);
      const resBad = store.ingestCompanionFrame(
        makeBaseMeta({
          seq: 4,
          vision_shm: {
            name: "/too_long_invalid_posix_shm_name_over_30_chars",
            len: jpeg3.byteLength,
            width: 1280,
            height: 720,
            fmt: "jpeg",
          },
        }),
        jpeg3,
      );
      expect(store.getVisionShm(resBad.frame)).toBeUndefined();
    });
  });

  describe("LiveModelClient vision_shm transport and transparent fallback", () => {
    it("sends X-Skydive-Vision-Shm: 1 + vision_shm:// on loopback preencode and falls back on 400/403/404", async () => {
      const seen: Array<{
        readonly url: string;
        readonly headers: Record<string, string>;
        readonly body: Record<string, unknown>;
      }> = [];
      const jpeg = makeFakeJpeg(7);
      const inlineUrl = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
      const expectedKey = computeFrameBlobKey(inlineUrl);

      let mode: "ok" | "400" | "403" = "ok";
      const fetchMock: typeof fetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          const body = JSON.parse(rawBody) as Record<string, unknown>;
          seen.push({ url, headers, body });

          if (
            headers["x-skydive-vision-shm"] === "1" &&
            (mode === "400" || mode === "403")
          ) {
            return new Response(
              JSON.stringify({ error: { message: `shm_${mode}` } }),
              { status: mode === "400" ? 400 : 403 },
            );
          }
          return new Response(
            JSON.stringify({
              status: "ready",
              image_id: expectedKey,
              tokens: 32,
              cached: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      );

      const client = new LiveModelClient({
        provider: "local-vllm",
        wireProtocol: "openai-chat",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKey: "test-key",
        model: "qwen4-35b",
        frameDedup: true,
        visionShm: true,
        fetchFn: fetchMock,
      });

      const desc: VisionShmDescriptor = {
        name: "/sv_in_42_1_abcd",
        len: jpeg.byteLength,
        width: 1280,
        height: 720,
        fmt: "jpeg",
      };

      // 1) Happy loopback SHM preencode
      const okRes = await client.preencodeFrame(jpeg, { visionShm: desc });
      expect(okRes.ok).toBe(true);
      expect(okRes.usedVisionShm).toBe(true);
      expect(okRes.imageId).toBe(expectedKey);
      expect(seen[0]?.headers["x-skydive-vision-shm"]).toBe("1");
      expect(seen[0]?.body.image_url).toBe(
        `vision_shm:///sv_in_42_1_abcd?w=1280&h=720&fmt=jpeg&len=${String(jpeg.byteLength)}`,
      );

      // 2) HTTP 400 on SHM -> transparent single-request fallback to inline Base64 without tripping origin
      seen.length = 0;
      mode = "400";
      const fb400 = await client.preencodeFrame(jpeg, { visionShm: desc });
      expect(fb400.ok).toBe(true);
      expect(fb400.usedVisionShm).toBeUndefined();
      expect(seen).toHaveLength(2);
      expect(seen[0]?.headers["x-skydive-vision-shm"]).toBe("1");
      expect(seen[1]?.headers["x-skydive-vision-shm"]).toBeUndefined();
      expect(seen[1]?.body.image_url).toBe(inlineUrl);

      // 3) HTTP 403 on SHM -> transparent fallback + circuit-breaks vision_shm on origin
      seen.length = 0;
      mode = "403";
      const fb403 = await client.preencodeFrame(jpeg, { visionShm: desc });
      expect(fb403.ok).toBe(true);
      expect(seen).toHaveLength(2);
      expect(seen[1]?.body.image_url).toBe(inlineUrl);

      // Subsequent preencode goes straight to inline Base64
      seen.length = 0;
      const after403 = await client.preencodeFrame(jpeg, { visionShm: desc });
      expect(after403.ok).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.headers["x-skydive-vision-shm"]).toBeUndefined();
      expect(seen[0]?.body.image_url).toBe(inlineUrl);
    });

    it("never sends vision_shm:// to non-loopback endpoints and strips descriptor from wire JSON", async () => {
      const seenBodies: Array<{
        readonly headers: Record<string, string>;
        readonly body: Record<string, unknown>;
      }> = [];
      const jpeg = makeFakeJpeg(9);
      const inlineUrl = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;

      const fetchMock: typeof fetch = vi.fn(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          seenBodies.push({
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: JSON.parse(rawBody) as Record<string, unknown>,
          });
          return sseDoneResponse();
        },
      );

      const remoteClient = new LiveModelClient({
        provider: "local-vllm",
        wireProtocol: "openai-chat",
        baseUrl: "http://192.168.10.118:3425/v1",
        apiKey: "k",
        model: "qwen4-35b",
        visionShm: true,
        fetchFn: fetchMock,
      });

      const desc: VisionShmDescriptor = {
        name: "/sv_in_remote_1_abcd",
        len: jpeg.byteLength,
        width: 1280,
        height: 720,
        fmt: "jpeg",
      };

      const msgs = [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "image_url",
              image_url: { url: inlineUrl, vision_shm: desc },
            },
          ],
        },
      ] as unknown as ChatMessage[];

      const result = await remoteClient.collectFast(
        msgs,
        new AbortController().signal,
      );
      expect(result.content).toContain("done");
      expect(seenBodies).toHaveLength(1);
      expect(seenBodies[0]?.headers["x-skydive-vision-shm"]).toBeUndefined();
      const wireMessages = seenBodies[0]?.body.messages as Array<{
        content: Array<{ type: string; image_url?: Record<string, unknown> }>;
      }>;
      expect(wireMessages[0]?.content[1]?.image_url).toEqual({ url: inlineUrl });
    });

    it("falls back cleanly from vision_shm:// to inline data URL or linger-blob:// on chat 400/404", async () => {
      const seen: Array<{
        readonly headers: Record<string, string>;
        readonly urlSent: string;
      }> = [];
      const jpeg = makeFakeJpeg(11);
      const inlineUrl = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;

      let failFirstShm = true;
      const fetchMock: typeof fetch = vi.fn(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          const body = JSON.parse(rawBody) as {
            messages: Array<{
              content: Array<{ type: string; image_url?: { url: string } }>;
            }>;
          };
          const urlSent = body.messages[0]?.content[0]?.image_url?.url ?? "";
          seen.push({ headers, urlSent });

          if (failFirstShm && headers["x-skydive-vision-shm"] === "1") {
            failFirstShm = false;
            return new Response(JSON.stringify({ error: { message: "not found" } }), {
              status: 404,
            });
          }
          return sseDoneResponse();
        },
      );

      const client = new LiveModelClient({
        provider: "local-vllm",
        wireProtocol: "openai-chat",
        baseUrl: "http://localhost:8080/v1",
        apiKey: "k",
        model: "qwen4-35b",
        visionShm: true,
        fetchFn: fetchMock,
      });

      const desc: VisionShmDescriptor = {
        name: "/sv_in_chat_1_abcd",
        len: jpeg.byteLength,
        width: 1280,
        height: 720,
        fmt: "jpeg",
      };
      const msgs = [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: inlineUrl, vision_shm: desc },
            },
          ],
        },
      ] as unknown as ChatMessage[];

      const out = await client.collectFast(msgs, new AbortController().signal);
      expect(out.content).toContain("done");
      expect(seen).toHaveLength(2);
      expect(seen[0]?.headers["x-skydive-vision-shm"]).toBe("1");
      expect(seen[0]?.urlSent).toMatch(/^vision_shm:\/\/\/sv_in_chat_1_abcd/);
      expect(seen[1]?.headers["x-skydive-vision-shm"]).toBeUndefined();
      expect(seen[1]?.urlSent).toBe(inlineUrl);
    });

    it("auto-detects vision_shm from loopback /health advertisement over real HTTP", async () => {
      const seenRequests: Array<{
        readonly path: string;
        readonly shmHeader: string | undefined;
        readonly imageUrl: string | undefined;
      }> = [];

      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const urlPath = req.url ?? "/";
          if (req.method === "GET" && urlPath === "/health") {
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
          if (req.method === "GET" && urlPath === "/v1/models") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                data: [{ id: "qwen4-35b", max_model_len: 32768 }],
              }),
            );
            return;
          }
          const rawBody = Buffer.concat(chunks).toString("utf8");
          const parsed = JSON.parse(rawBody || "{}") as {
            image_url?: string;
          };
          seenRequests.push({
            path: urlPath,
            shmHeader: req.headers["x-skydive-vision-shm"] as
              | string
              | undefined,
            imageUrl: parsed.image_url,
          });
          if (urlPath === "/v1/vision/preencode") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                status: "ready",
                image_id: "a".repeat(24),
                tokens: 16,
                cached: false,
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'done "ok"\n' } }] })}\n\ndata: [DONE]\n\n`,
          );
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });

      try {
        const { port } = server.address() as AddressInfo;
        const client = new LiveModelClient({
          provider: "local-vllm",
          wireProtocol: "openai-chat",
          baseUrl: `http://127.0.0.1:${String(port)}/v1`,
          apiKey: "secret",
          model: "qwen4-35b",
        });

        // Trigger /health discovery via detectMaxModelLen and wait briefly for background probe.
        await client.detectMaxModelLen();
        await new Promise((r) => setTimeout(r, 40));

        const jpeg = makeFakeJpeg(15);
        const res = await client.preencodeFrame(jpeg, {
          visionShm: {
            name: "/sv_in_auto_1_abcd",
            len: jpeg.byteLength,
            width: 1280,
            height: 720,
            fmt: "jpeg",
          },
        });
        expect(res.ok).toBe(true);
        expect(res.usedVisionShm).toBe(true);
        const preReq = seenRequests.find(
          (r) => r.path === "/v1/vision/preencode",
        );
        expect(preReq?.shmHeader).toBe("1");
        expect(preReq?.imageUrl).toMatch(/^vision_shm:\/\/\/sv_in_auto_1_abcd/);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
