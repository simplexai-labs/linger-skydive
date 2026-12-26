import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { MultiDisplayComposition } from "../packages/core/src/display/composition.js";
import {
  ContextOverflowError,
  isLiveFailoverError,
  LiveModelClient,
  shouldTriggerPreencode,
} from "../packages/core/src/live/model-client.js";
import { createSafeBashRunner } from "../packages/core/src/live/safe-bash.js";
import type { ChatMessage } from "../packages/core/src/live/types.js";
import { StdioCompanionTransport } from "../packages/core/src/transport/stdio-companion-transport.js";

function sseDoneResponse(content = 'done "ok"\n'): Response {
  const sse =
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Phase 0A M0A-1 Foundation Fixes", () => {
  describe("LiveModelClient frame dedup probing, X-Skydive-Frames, /v1/vision/preencode, and 409 circuit-breaker", () => {
    it("probes /health on non-loopback non-cloud origins, skips public cloud hosts, and emits X-Skydive-Frames: 1", async () => {
      const seenRequests: Array<{
        readonly url: string;
        readonly method: string;
        readonly headers: Record<string, string>;
      }> = [];

      const fetchMock: typeof fetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const headers = (init?.headers ?? {}) as Record<string, string>;
          seenRequests.push({
            url,
            method: init?.method ?? "GET",
            headers,
          });
          if (url.endsWith("/health")) {
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-linger-frame-dedup": "1",
              },
            });
          }
          return sseDoneResponse();
        },
      );

      vi.stubGlobal("fetch", fetchMock);
      try {
        const lanClient = new LiveModelClient({
          provider: "openai-compatible",
          baseUrl: "http://192.168.10.118:3425/v1",
          model: "qwen4-35b-a3b",
          sessionId: "sess-lan-1",
        });

        const img = "data:image/jpeg;base64,LAN_FRAME_1";
        const msgs: ChatMessage[] = [
          {
            role: "user",
            content: [
              { type: "text", text: "inspect" },
              { type: "image_url", image_url: { url: img } },
            ],
          },
        ];

        // Turn 1 triggers background /health probe for non-loopback origin.
        for await (const _ of lanClient.streamFast(
          msgs,
          new AbortController().signal,
        )) {
          // drain
        }
        await new Promise((r) => setTimeout(r, 20));
        expect(
          seenRequests.some(
            (r) => r.url === "http://192.168.10.118:3425/health",
          ),
        ).toBe(true);

        // Turn 2 & Turn 3 now have dedupActive=true and MUST emit X-Skydive-Frames: 1!
        for await (const _ of lanClient.streamFast(
          msgs,
          new AbortController().signal,
        )) {
          // drain
        }
        for await (const _ of lanClient.streamFast(
          msgs,
          new AbortController().signal,
        )) {
          // drain
        }

        const chatReqs = seenRequests.filter((r) =>
          r.url.endsWith("/chat/completions"),
        );
        expect(chatReqs).toHaveLength(3);
        expect(chatReqs[1]?.headers["x-skydive-frames"]).toBe("1");
        expect(chatReqs[1]?.headers["x-linger-skydive-session-id"]).toBe(
          "sess-lan-1",
        );
        expect(chatReqs[2]?.headers["x-skydive-frames"]).toBe("1");

        // Public cloud host MUST NOT probe /health or emit X-Skydive-Frames.
        seenRequests.length = 0;
        const cloudClient = new LiveModelClient({
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test",
          model: "gpt-4.1",
        });
        for await (const _ of cloudClient.streamFast(
          msgs,
          new AbortController().signal,
        )) {
          // drain
        }
        await new Promise((r) => setTimeout(r, 20));
        expect(seenRequests.some((r) => r.url.endsWith("/health"))).toBe(false);
        expect(seenRequests[0]?.headers["x-skydive-frames"]).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("enforces HOL-blocking guard on preencodeFrame, marks 200 ready in FrameDedupClient, skips 429 silently, and circuit-breaks 404/403/503", async () => {
      expect(shouldTriggerPreencode({})).toBe(false);
      expect(shouldTriggerPreencode({ idlePostSettle: true })).toBe(true);
      expect(
        shouldTriggerPreencode({
          idlePostSettle: true,
          serverIdle: false,
        }),
      ).toBe(false);
      expect(
        shouldTriggerPreencode({
          continuousSpeechMs: 450,
          diffRatio: 0.004,
        }),
      ).toBe(true);
      expect(
        shouldTriggerPreencode({
          continuousSpeechMs: 449,
          diffRatio: 0.001,
        }),
      ).toBe(false);
      expect(
        shouldTriggerPreencode({
          continuousSpeechMs: 600,
          diffRatio: 0.005,
        }),
      ).toBe(false);

      let nextPreencodeStatus = 200;
      let preencodeCalls = 0;
      const chatBodies: Array<Record<string, unknown>> = [];

      const fetchFn: typeof fetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as Record<string, unknown>;
          if (url.endsWith("/v1/vision/preencode")) {
            preencodeCalls += 1;
            if (nextPreencodeStatus === 200) {
              return new Response(
                JSON.stringify({
                  status: "ready",
                  tokens: 512,
                  cached: false,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response("", { status: nextPreencodeStatus });
          }
          chatBodies.push(body);
          return sseDoneResponse();
        },
      );

      const client = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://10.0.0.25:3425/v1",
        apiKey: "staging-key",
        model: "qwen4-35b-a3b",
        frameDedup: true,
        fetchFn,
      });

      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
      const dataUrl = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;

      // HOL guard rejects active motion during speech < 450 ms.
      const holSkip = await client.preencodeFrame(jpeg, {
        idlePostSettle: false,
        continuousSpeechMs: 250,
        diffRatio: 0.001,
      });
      expect(holSkip).toEqual({ ok: false, status: "skipped_hol_guard" });
      expect(preencodeCalls).toBe(0);

      // 429 busy -> silent skip without tripping circuit-breaker.
      nextPreencodeStatus = 429;
      const busyRes = await client.preencodeFrame(jpeg, {
        continuousSpeechMs: 500,
        diffRatio: 0.002,
      });
      expect(busyRes).toEqual({
        ok: false,
        status: "skipped_busy",
        httpStatus: 429,
      });
      expect(preencodeCalls).toBe(1);

      // 200 ready -> marks key confirmed so next chat turn sends linger-blob:// directly!
      nextPreencodeStatus = 200;
      const readyRes = await client.preencodeFrame(jpeg, {
        idlePostSettle: true,
      });
      expect(readyRes.ok).toBe(true);
      expect(readyRes.status).toBe("ready");
      expect(preencodeCalls).toBe(2);

      for await (const _ of client.streamFast(
        [
          {
            role: "user",
            content: [
              { type: "text", text: "click" },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
        new AbortController().signal,
      )) {
        // drain
      }
      const sentPart = (
        chatBodies[0]?.messages as Array<{
          content: Array<{ image_url?: { url: string } }>;
        }>
      )[0]?.content[1]?.image_url?.url;
      expect(sentPart).toBe(`linger-blob://${readyRes.imageId}`);

      // 503 trips preencode origin circuit-breaker -> subsequent calls skip without fetch.
      nextPreencodeStatus = 503;
      const res503 = await client.preencodeFrame(jpeg, { idlePostSettle: true });
      expect(res503).toEqual({
        ok: false,
        status: "circuit_broken",
        httpStatus: 503,
      });
      expect(preencodeCalls).toBe(3);

      nextPreencodeStatus = 200;
      const afterBreak = await client.preencodeFrame(jpeg, {
        idlePostSettle: true,
      });
      expect(afterBreak).toEqual({ ok: false, status: "circuit_broken" });
      expect(preencodeCalls).toBe(3);
    });

    it("trips origin dedup circuit-breaker and strips X-Skydive-Frames + blob_key on 409 missingKeys: []", async () => {
      const seenReqs: Array<{
        readonly headers: Record<string, string>;
        readonly body: Record<string, unknown>;
      }> = [];
      let return409Empty = true;

      const fetchFn: typeof fetch = vi.fn(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as Record<string, unknown>;
          seenReqs.push({ headers, body });
          if (return409Empty) {
            return new Response(JSON.stringify({ missingKeys: [] }), {
              status: 409,
              headers: { "content-type": "application/json" },
            });
          }
          return sseDoneResponse();
        },
      );

      const client = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://10.0.0.99:3425/v1",
        model: "qwen4-35b-a3b",
        frameDedup: true,
        fetchFn,
      });

      const dataUrl = "data:image/jpeg;base64,INLINE_DATA_URL";
      const msgs: ChatMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "step" },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ];

      // Attempt 0 sends X-Skydive-Frames: 1 + blob_key, gets 409 missingKeys: [].
      // Retry flips return409Empty=false on second call? Wait: let's return 409 only once:
      return409Empty = true;
      let calls = 0;
      const clientOnce = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://10.0.0.99:3425/v1",
        model: "qwen4-35b-a3b",
        frameDedup: true,
        fetchFn: async (_input, init) => {
          calls += 1;
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as Record<string, unknown>;
          seenReqs.push({ headers, body });
          if (calls === 1) {
            return new Response(JSON.stringify({ missingKeys: [] }), {
              status: 409,
              headers: { "content-type": "application/json" },
            });
          }
          return sseDoneResponse();
        },
      });
      void client;

      for await (const _ of clientOnce.streamFast(
        msgs,
        new AbortController().signal,
      )) {
        // drain turn 1 (409 empty + raw retry)
      }
      // Turn 2: circuit-breaker must keep dedup disabled (no X-Skydive-Frames, no blob_key, no linger-blob://).
      for await (const _ of clientOnce.streamFast(
        msgs,
        new AbortController().signal,
      )) {
        // drain turn 2
      }

      expect(seenReqs).toHaveLength(3);
      // Call 0 had X-Skydive-Frames: 1 and blob_key
      expect(seenReqs[0]?.headers["x-skydive-frames"]).toBe("1");
      const img0 = (
        seenReqs[0]?.body.messages as Array<{
          content: Array<{ image_url?: { url: string; blob_key?: string } }>;
        }>
      )[0]?.content[1]?.image_url;
      expect(img0?.blob_key).toMatch(/^[0-9a-f]{24}$/);

      // Call 1 (409 missingKeys: [] fallback) stripped X-Skydive-Frames AND stripped blob_key!
      expect(seenReqs[1]?.headers["x-skydive-frames"]).toBeUndefined();
      const img1 = (
        seenReqs[1]?.body.messages as Array<{
          content: Array<{ image_url?: { url: string; blob_key?: string } }>;
        }>
      )[0]?.content[1]?.image_url;
      expect(img1?.url).toBe(dataUrl);
      expect(img1?.blob_key).toBeUndefined();

      // Call 2 (subsequent turn) stays circuit-broken (never sends X-Skydive-Frames or linger-blob://).
      expect(seenReqs[2]?.headers["x-skydive-frames"]).toBeUndefined();
      const img2 = (
        seenReqs[2]?.body.messages as Array<{
          content: Array<{ image_url?: { url: string; blob_key?: string } }>;
        }>
      )[0]?.content[1]?.image_url;
      expect(img2?.url).toBe(dataUrl);
      expect(img2?.blob_key).toBeUndefined();
    });
  });

  describe("Qwen4 preserve_thinking, detail: high, Anthropic caching, and ContextOverflowError recovery", () => {
    it("defaults preserve_thinking: false on Qwen4 openai-chat, supports imageDetail: high, and emits Anthropic cache_control breakpoints", async () => {
      const openaiBodies: Array<Record<string, unknown>> = [];
      const qwenClient = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:3425/v1",
        model: "qwen4-35b-a3b-ud-q4_k_xl",
        imageDetail: "high",
        fetchFn: async (_input, init) => {
          openaiBodies.push(
            JSON.parse(
              typeof init?.body === "string" ? init.body : "{}",
            ) as Record<string, unknown>,
          );
          return sseDoneResponse(
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          );
        },
      });

      const msgs: ChatMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "click" },
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64,AAAA" },
            },
          ],
        },
      ];
      for await (const _ of qwenClient.streamFast(
        msgs,
        new AbortController().signal,
      )) {
        // drain
      }
      await qwenClient.completeSlow(msgs, new AbortController().signal);

      expect(openaiBodies[0]?.chat_template_kwargs).toEqual({
        enable_thinking: false,
        preserve_thinking: false,
      });
      expect(openaiBodies[1]?.chat_template_kwargs).toEqual({
        enable_thinking: true,
        preserve_thinking: false,
        reasoning_effort: "low",
      });
      const sentImg = (
        openaiBodies[0]?.messages as Array<{
          content: Array<{ image_url?: { url: string; detail?: string } }>;
        }>
      )[0]?.content[1]?.image_url;
      expect(sentImg?.detail).toBe("high");

      // Anthropic caching: system array with ephemeral cache_control + stable prefix breakpoint
      const anthropicBodies: Array<Record<string, unknown>> = [];
      const anthropicClient = new LiveModelClient({
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-test",
        model: "claude-sonnet-4-20250514",
        fetchFn: async () => {
          throw new Error("unexpected");
        },
      });
      void anthropicClient;

      const antClient = new LiveModelClient({
        provider: "anthropic",
        baseUrl: "https://anthropic-test.example.com/v1",
        apiKey: "sk-ant-test",
        model: "claude-sonnet-4-20250514",
        fetchFn: async (_input, init) => {
          anthropicBodies.push(
            JSON.parse(
              typeof init?.body === "string" ? init.body : "{}",
            ) as Record<string, unknown>,
          );
          const sse = [
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":50}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"done ok"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join("");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      });

      for await (const _ of antClient.streamFast(
        [
          { role: "system", content: "Immutable system instructions" },
          { role: "user", content: "Turn 1 user" },
          { role: "assistant", content: "Turn 1 assistant" },
          { role: "user", content: "Turn 2 user" },
        ],
        new AbortController().signal,
      )) {
        // drain
      }

      expect(anthropicBodies[0]?.system).toEqual([
        {
          type: "text",
          text: "Immutable system instructions",
          cache_control: { type: "ephemeral" },
        },
      ]);
      const antMsgs = anthropicBodies[0]?.messages as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
      // Turn 1 assistant (index 1, second-to-last) carries the stable prefix breakpoint!
      expect(antMsgs[1]?.content[0]).toEqual({
        type: "text",
        text: "Turn 1 assistant",
        cache_control: { type: "ephemeral" },
      });
      // Current volatile turn (index 2) does NOT carry cache_control.
      expect(antMsgs[2]?.content[0]).toEqual({
        type: "text",
        text: "Turn 2 user",
      });
    });

    it("throws ContextOverflowError (non-failover) and supports onContextOverflow emergency compaction retry", async () => {
      const noHookClient = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:3425/v1",
        model: "qwen4-35b",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              error: {
                message:
                  "This model's maximum context length is 32768 tokens. However, your messages resulted in 35000 tokens.",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          ),
      });

      let caught: unknown;
      try {
        for await (const _ of noHookClient.streamFast(
          [{ role: "user", content: "long prompt" }],
          new AbortController().signal,
        )) {
          // drain
        }
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ContextOverflowError);
      expect(isLiveFailoverError(caught)).toBe(false);

      let attempt = 0;
      const hookCalls: number[] = [];
      const hookClient = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:3425/v1",
        model: "qwen4-35b",
        onContextOverflow: async (info) => {
          hookCalls.push(info.status);
          return [{ role: "user", content: "compacted prompt" }];
        },
        fetchFn: async () => {
          attempt += 1;
          if (attempt === 1) {
            return new Response(
              JSON.stringify({
                error: { message: "context_length_exceeded: prompt is too long" },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return sseDoneResponse("click 100 200\n");
        },
      });

      let out = "";
      for await (const delta of hookClient.streamFast(
        [{ role: "user", content: "huge prompt" }],
        new AbortController().signal,
      )) {
        out += delta;
      }
      expect(hookCalls).toEqual([400]);
      expect(attempt).toBe(2);
      expect(out).toBe("click 100 200\n");
    });
  });

  describe("MultiDisplayComposition.toGlobalPoint unconditional clamping", () => {
    it("clamps single-display and multi-display coordinates within [rx, rx + rw - 1] x [ry, ry + rh - 1]", () => {
      const single = new MultiDisplayComposition();
      single.updateFromMeta({
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1920,
        height: 1080,
        scale: 1,
        active_display_rect: [0, 0, 1920, 1080],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1920, 1080],
            scale: 1,
            is_active: true,
          },
        ],
        cursor: { x: 100, y: 100 },
      });

      expect(single.toGlobalPoint(1000, 1000, "norm1000")).toEqual({
        x: 1919,
        y: 1079,
        displayId: 1,
      });
      expect(single.toGlobalPoint(1920, 1080, "pixels")).toEqual({
        x: 1919,
        y: 1079,
        displayId: 1,
      });
      expect(single.toGlobalPoint(-50, -25, "norm1000")).toEqual({
        x: 0,
        y: 0,
        displayId: 1,
      });

      const offset = new MultiDisplayComposition();
      offset.updateFromMeta({
        seq: 1,
        frame_gen: 1,
        display_id: 2,
        width: 1920,
        height: 1080,
        scale: 1,
        active_display_rect: [1440, 200, 1920, 1080],
        displays: [
          { display_id: 1, rect: [0, 0, 1440, 900], scale: 1 },
          {
            display_id: 2,
            rect: [1440, 200, 1920, 1080],
            scale: 1,
            is_active: true,
          },
        ],
        cursor: { x: 1500, y: 300 },
      });
      expect(offset.toGlobalPoint(1000, 1000, "norm1000")).toEqual({
        x: 3359,
        y: 1279,
        displayId: 2,
      });
      expect(offset.toGlobalPoint(-10, -10, "norm1000")).toEqual({
        x: 1440,
        y: 200,
        displayId: 2,
      });
    });
  });

  describe("safe-bash POSIX process-group timeout & orphan pipe handling", () => {
    it.skipIf(process.platform === "win32")(
      "settles immediately on timeout even when a grandchild holds stdout open, and kills the process group",
      async () => {
        const runner = createSafeBashRunner();
        const startedAt = Date.now();
        // Background grandchild keeps stdout open and ignores SIGTERM for 20s;
        // safe-bash MUST still settle near timeoutMs (500ms) and SIGKILL the group.
        const res = await runner(
          "trap '' TERM; sleep 20 & echo started; wait",
          {
            timeoutMs: 500,
            signal: new AbortController().signal,
          },
        );
        const elapsedMs = Date.now() - startedAt;

        expect(res.ok).toBe(false);
        expect(res.timedOut).toBe(true);
        expect(res.reason).toBe("timeout");
        expect(res.stdout).toContain("started");
        expect(elapsedMs).toBeLessThan(2_500);
      },
    );
  });

  describe("StdioCompanionTransport Windows taskkill escalation", () => {
    it("escalates close() timeout to taskkill.exe /F /T /PID <pid> on win32 before settling", async () => {
      class FakeChild extends EventEmitter {
        pid: number | undefined;
        exitCode: number | null = null;
        signalCode: NodeJS.Signals | null = null;
        stdin = Object.assign(new EventEmitter(), {
          destroyed: false,
          write: vi.fn(() => true),
          end: vi.fn(() => undefined),
        });
        stdout = new EventEmitter();
        stderr = Object.assign(new EventEmitter(), {
          setEncoding: vi.fn(),
        });
        kill = vi.fn(() => true);
      }

      const helperChild = new FakeChild();
      helperChild.pid = 43210;
      const killerChild = new FakeChild();
      killerChild.pid = 43211;

      const spawnCalls: Array<{
        readonly cmd: string;
        readonly args: readonly string[];
      }> = [];

      const spawnFn = vi.fn((cmd: string, args: readonly string[]) => {
        spawnCalls.push({ cmd, args: [...args] });
        if (cmd === "taskkill.exe") {
          queueMicrotask(() => {
            killerChild.emit("close", 0);
          });
          return killerChild as unknown as ChildProcess;
        }
        return helperChild as unknown as ChildProcess;
      });

      const transport = new StdioCompanionTransport({
        executablePath: "C:\\Program Files\\Linger\\skydive-helper.exe",
        platform: "win32",
        spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
      });

      await transport.start();
      await transport.close(20);

      expect(spawnCalls).toHaveLength(2);
      expect(spawnCalls[1]).toEqual({
        cmd: "taskkill.exe",
        args: ["/F", "/T", "/PID", "43210"],
      });
    });
  });
});
