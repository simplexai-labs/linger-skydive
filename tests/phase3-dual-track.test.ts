import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BackgroundPhysicalLockError,
  DualTrackScheduler,
} from "../packages/core/src/live/dual-track-scheduler.js";
import { LiveFrameStore } from "../packages/core/src/live/frames.js";
import { LiveSkydiveHost } from "../packages/core/src/live/host.js";
import {
  LiveModelClient,
  type LiveModelCallMetrics,
} from "../packages/core/src/live/model-client.js";
import { DesktopActuatorLeaseManager } from "../packages/core/src/protocol/contracts.js";
import { AccountDatabase } from "../packages/core/src/storage/account-database.js";
import { createInMemoryCompanionTransportPair } from "../packages/core/src/transport/companion-transport.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
} from "../packages/core/src/live/types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skydive-phase3-dual-track-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createSseStreamResponse(
  chunks: readonly { readonly delayMs: number; readonly data: string }[],
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (chunk.delayMs > 0) {
          await new Promise<void>((r) => setTimeout(r, chunk.delayMs));
        }
        controller.enqueue(encoder.encode(chunk.data));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeDummyFrameSource(seqStart = 1): LiveFrameSource {
  let seq = seqStart;
  const store = new LiveFrameStore();
  const frame: LiveFrame = {
    seq,
    ts: Date.now(),
    jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    width: 1280,
    height: 720,
    companionSeq: seq,
    frameGen: 1,
  };
  return {
    latest: () => frame,
    waitFresh: async () => ({ frame, fresh: true }),
    capture: async () => {
      seq += 1;
      return { ...frame, seq, ts: Date.now() };
    },
    ...(store ? {} : {}),
  };
}

function makeRecordingExecutor(
  log: string[],
  delayMs = 0,
): LiveExecutor {
  return {
    beginTask() {},
    endTask: () => Promise.resolve(),
    releaseAll: () => Promise.resolve(),
    execute: async (cmd: LiveCommand): Promise<LiveActionResult> => {
      const startedAt = Date.now();
      if (delayMs > 0) {
        await new Promise<void>((r) => setTimeout(r, delayMs));
      }
      log.push(cmd.raw);
      return {
        command: cmd,
        ok: true,
        startedAt,
        finishedAt: Date.now(),
      };
    },
  };
}

describe("Phase 3 M3-2: Multi-Session Decoupling & Foreground/Background Dual-Track Scheduler", () => {
  it("isolates per-call LiveModelClient metrics and sends X-Skydive-Priority headers across concurrent callers", async () => {
    const capturedRequests: Array<{
      readonly priority: string | null;
      readonly sessionId: string | null;
      readonly modelInput: string;
    }> = [];

    let nowMs = 1_000;
    const client = new LiveModelClient({
      baseUrl: "http://127.0.0.1:19001/v1",
      model: "qwen4-test",
      clock: () => nowMs,
      fetchFn: async (_input, init) => {
        const headers = new Headers(init?.headers);
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as {
          readonly messages: ChatMessage[];
        };
        const lastMsg = body.messages[body.messages.length - 1];
        const text =
          typeof lastMsg?.content === "string" ? lastMsg.content : "";
        const priority = headers.get("x-skydive-priority");
        const sessionId = headers.get("x-linger-skydive-session-id");
        capturedRequests.push({ priority, sessionId, modelInput: text });

        if (sessionId === "fg-session") {
          return createSseStreamResponse([
            {
              delayMs: 5,
              data: 'data: {"choices":[{"delta":{"content":"click 100 200\\n"}}]}\n\n',
            },
            {
              delayMs: 30,
              data:
                'data: {"choices":[{"delta":{"content":"done \\"fg\\"\\n"},"finish_reason":"stop"}],' +
                '"usage":{"prompt_tokens":111,"completion_tokens":11,"prompt_tokens_details":{"cached_tokens":100}}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        }

        if (sessionId === "bg-session-1") {
          return createSseStreamResponse([
            {
              delayMs: 12,
              data:
                'data: {"choices":[{"delta":{"content":"say \\"bg1\\"\\ndone \\"bg1\\"\\n"},"finish_reason":"length"}],' +
                '"usage":{"prompt_tokens":222,"completion_tokens":22,"prompt_tokens_details":{"cached_tokens":20}}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        }

        return createSseStreamResponse([
          {
            delayMs: 8,
            data:
              'data: {"choices":[{"delta":{"content":"{\\"goal_met\\":true,\\"keep_running\\":false,\\"next_plan\\":\\"\\",\\"user_reply\\":\\"bg2\\"}"},"finish_reason":"stop"}],' +
              '"usage":{"prompt_tokens":333,"completion_tokens":33,"prompt_tokens_details":{"cached_tokens":300}}}\n\n' +
              "data: [DONE]\n\n",
          },
        ]);
      },
    });

    const timer = setInterval(() => {
      nowMs += 5;
    }, 5);

    try {
      const ac = new AbortController();
      const fgMetricsList: LiveModelCallMetrics[] = [];
      const bg1MetricsList: LiveModelCallMetrics[] = [];

      const fgHandle = client.streamPlan(
        [{ role: "user", content: "fg prompt" }],
        ac.signal,
        {
          priority: "foreground",
          sessionId: "fg-session",
          onMetrics: (m) => fgMetricsList.push(m),
        },
      );
      const bg1Handle = client.streamFast(
        [{ role: "user", content: "bg1 prompt" }],
        ac.signal,
        {
          priority: "background",
          sessionId: "bg-session-1",
          onMetrics: (m) => bg1MetricsList.push(m),
        },
      );

      const readAll = async (iter: AsyncIterable<string>): Promise<string> => {
        let out = "";
        for await (const chunk of iter) out += chunk;
        return out;
      };

      const [fgText, bg1Text, bg2Slow] = await Promise.all([
        readAll(fgHandle),
        readAll(bg1Handle),
        client.completeSlow(
          [{ role: "user", content: "bg2 slow prompt" }],
          ac.signal,
          { priority: "background", sessionId: "bg-session-2" },
        ),
      ]);

      const fgMetrics = await fgHandle.done;
      const bg1Metrics = await bg1Handle.done;

      expect(fgText).toContain("click 100 200");
      expect(bg1Text).toContain('say "bg1"');

      // Zero cross-session metric contamination despite overlapping SSE chunk arrivals.
      expect(fgMetrics.priority).toBe("foreground");
      expect(fgMetrics.sessionId).toBe("fg-session");
      expect(fgMetrics.usage).toEqual({
        promptTokens: 111,
        completionTokens: 11,
        cachedTokens: 100,
      });
      expect(fgMetrics.finishReason).toBe("stop");
      expect(fgMetricsList).toHaveLength(1);

      expect(bg1Metrics.priority).toBe("background");
      expect(bg1Metrics.sessionId).toBe("bg-session-1");
      expect(bg1Metrics.usage).toEqual({
        promptTokens: 222,
        completionTokens: 22,
        cachedTokens: 20,
      });
      expect(bg1Metrics.finishReason).toBe("length");
      expect(bg1MetricsList).toHaveLength(1);

      expect(bg2Slow.priority).toBe("background");
      expect(bg2Slow.sessionId).toBe("bg-session-2");
      expect(bg2Slow.usage).toEqual({
        promptTokens: 333,
        completionTokens: 33,
        cachedTokens: 300,
      });
      expect(bg2Slow.finishReason).toBe("stop");

      // Prefill defaults to X-Skydive-Priority: background.
      await client.prefill([{ role: "user", content: "prefill" }], ac.signal, {
        sessionId: "bg-prefill",
      });

      expect(capturedRequests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            priority: "foreground",
            sessionId: "fg-session",
          }),
          expect.objectContaining({
            priority: "background",
            sessionId: "bg-session-1",
          }),
          expect.objectContaining({
            priority: "background",
            sessionId: "bg-session-2",
          }),
          expect.objectContaining({
            priority: "background",
            sessionId: "bg-prefill",
          }),
        ]),
      );
    } finally {
      clearInterval(timer);
    }
  });

  it("enables SQLite WAL concurrent multi-session writes without ACCOUNT_WRITER_BUSY or WRITER_EPOCH_STALE", () => {
    const dir = createTempDir();
    const sharedDbPath = join(dir, "shared.sqlite3");

    const fgDb = new AccountDatabase({
      dbPath: sharedDbPath,
      sessionId: "fg-main",
    });
    const bgDb1 = new AccountDatabase({
      dbPath: sharedDbPath,
      sessionId: "bg-pw-1",
    });
    const bgDb2 = new AccountDatabase({
      dbPath: sharedDbPath,
      sessionId: "bg-pw-2",
    });
    const bgDb3 = new AccountDatabase({
      dbPath: sharedDbPath,
      sessionId: "bg-ptc-3",
    });

    try {
      expect(fgDb.journalMode).toBe("wal");
      expect(bgDb1.journalMode).toBe("wal");
      expect(fgDb.previousRunInterrupted).toBe(false);
      expect(bgDb1.previousRunInterrupted).toBe(false);

      // Concurrent interleaved writes across all 4 writers never fail with ACCOUNT_WRITER_BUSY / WRITER_EPOCH_STALE.
      for (let i = 0; i < 10; i += 1) {
        fgDb.saveSessionSetting("step", { i, owner: "fg" });
        bgDb1.saveSessionSetting("step", { i, owner: "bg1" });
        bgDb2.saveSessionSetting("step", { i, owner: "bg2" });
        bgDb3.saveSessionSetting("step", { i, owner: "bg3" });
      }

      expect(fgDb.readSessionSetting("step", "fg-main")).toEqual({
        i: 9,
        owner: "fg",
      });
      expect(fgDb.readSessionSetting("step", "bg-pw-1")).toEqual({
        i: 9,
        owner: "bg1",
      });
      expect(bgDb2.readSessionSetting("step", "bg-pw-2")).toEqual({
        i: 9,
        owner: "bg2",
      });
      expect(bgDb3.readSessionSetting("step", "bg-ptc-3")).toEqual({
        i: 9,
        owner: "bg3",
      });
      expect(fgDb.listActiveWriters()).toHaveLength(4);

      // Session-scoped storagePath partitioning creates isolated session WAL DBs.
      const scopedBg = new AccountDatabase({
        storagePath: dir,
        sessionId: "bg-scoped",
      });
      scopedBg.saveSetting("mode", "headless");
      expect(scopedBg.path).toContain("sessions");
      expect(scopedBg.readSetting("mode")).toBe("headless");
      scopedBg.close();
    } finally {
      bgDb3.close();
      bgDb2.close();
      bgDb1.close();
      fgDb.close();
    }
  });

  it("coordinates 1 foreground physical desktop + 3 background headless workers with zero bleed and strict physical lock enforcement", async () => {
    const dir = createTempDir();
    const sharedDb = new AccountDatabase({
      dbPath: join(dir, "scheduler.sqlite3"),
      sessionId: "scheduler-root",
    });
    const leaseManager = new DesktopActuatorLeaseManager();
    const observedHeaders: Array<{
      readonly sessionId: string | null;
      readonly priority: string | null;
      readonly messageCount: number;
      readonly prompt: string;
    }> = [];

    let ptcGuardAttempt = 0;

    const modelClient = new LiveModelClient({
      baseUrl: "http://127.0.0.1:19002/v1",
      model: "qwen4-test",
      fetchFn: async (_input, init) => {
        const headers = new Headers(init?.headers);
        const sessionId = headers.get("x-linger-skydive-session-id");
        const priority = headers.get("x-skydive-priority");
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as {
          readonly messages: ChatMessage[];
          readonly response_format?: { readonly type?: string };
          readonly chat_template_kwargs?: { readonly enable_thinking?: boolean };
        };
        const last = body.messages[body.messages.length - 1];
        const lastText =
          typeof last?.content === "string"
            ? last.content
            : last?.content
                .filter((p): p is { type: "text"; text: string } => p.type === "text")
                .map((p) => p.text)
                .join("\n") ?? "";

        observedHeaders.push({
          sessionId,
          priority,
          messageCount: body.messages.length,
          prompt: lastText,
        });

        const isSlow =
          body.response_format?.type === "json_object" ||
          body.chat_template_kwargs?.enable_thinking === true;

        if (isSlow) {
          return createSseStreamResponse([
            {
              delayMs: 2,
              data:
                `data: {"choices":[{"delta":{"content":"{\\"goal_met\\":true,\\"keep_running\\":false,\\"next_plan\\":\\"\\",\\"user_reply\\":\\"${String(sessionId)}-ok\\"}"},"finish_reason":"stop"}],` +
                '"usage":{"prompt_tokens":50,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":40}}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        }

        if (sessionId === "fg-desktop") {
          return createSseStreamResponse([
            {
              delayMs: 15,
              data:
                'data: {"choices":[{"delta":{"content":"click 400 300 left\\ndone \\"fg-done\\"\\n"},"finish_reason":"stop"}],' +
                '"usage":{"prompt_tokens":150,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":120}}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        }

        if (sessionId === "bg-ptc-guard-check") {
          const attempt = ptcGuardAttempt++;
          if (attempt === 0) {
            return createSseStreamResponse([
              {
                delayMs: 2,
                data:
                  'data: {"choices":[{"delta":{"content":"click 100 100 left\\n"},"finish_reason":"stop"}],' +
                  '"usage":{"prompt_tokens":90,"completion_tokens":8}}\n\n' +
                  "data: [DONE]\n\n",
              },
            ]);
          }
          return createSseStreamResponse([
            {
              delayMs: 2,
              data:
                'data: {"choices":[{"delta":{"content":"say \\"ptc-guard-ok\\"\\ndone \\"ptc-guard-done\\"\\n"},"finish_reason":"stop"}],' +
                '"usage":{"prompt_tokens":95,"completion_tokens":10}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        }

        if (sessionId === "bg-ptc-3") {
          return createSseStreamResponse([
            {
              delayMs: 5,
              data:
                'data: {"choices":[{"delta":{"content":"say \\"ptc-computed\\"\\ndone \\"bg3-done\\"\\n"},"finish_reason":"stop"}],' +
                '"usage":{"prompt_tokens":300,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":0}}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        }

        return createSseStreamResponse([
          {
            delayMs: 8,
            data:
              `data: {"choices":[{"delta":{"content":"open_url \\"https://example.com/${String(sessionId)}\\"\\ndone \\"${String(sessionId)}-done\\"\\n"},"finish_reason":"stop"}],` +
              '"usage":{"prompt_tokens":200,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":50}}}\n\n' +
              "data: [DONE]\n\n",
          },
        ]);
      },
    });

    const fgActions: string[] = [];
    const bg1Actions: string[] = [];
    const bg2Actions: string[] = [];
    const bg3Actions: string[] = [];

    const scheduler = new DualTrackScheduler({
      model: modelClient,
      leaseManager,
      accountDb: sharedDb,
      maxBackgroundWorkers: 3,
    });

    try {
      // 1. Background sessions are strictly forbidden from acquiring physical desktop locks.
      const forbiddenLease = scheduler.tryAcquirePhysicalLease("bg-pw-1");
      expect(forbiddenLease).toMatchObject({
        ok: false,
        code: "BACKGROUND_PHYSICAL_LOCK_FORBIDDEN",
      });

      // 2. Attaching a physical-desktop-like executor to a background worker is rejected.
      await expect(
        scheduler.submitBackgroundTask({
          sessionId: "bg-illegal-physical",
          workerKind: "headless_worker",
          prompt: "Illegal physical click",
          executor: Object.assign(makeRecordingExecutor([]), {
            isPhysicalDesktop: true,
          }),
        }),
      ).rejects.toBeInstanceOf(BackgroundPhysicalLockError);

      // 3. Pure compute / PTC background worker blocks any GUI action attempt.
      const ptcGuardActions: string[] = [];
      const ptcGuardedExecutor = makeRecordingExecutor(ptcGuardActions);
      const ptcGuiGuardResult = await scheduler.submitBackgroundTask({
        sessionId: "bg-ptc-guard-check",
        workerKind: "ptc",
        prompt: "Check PTC guard",
        allowVirtualGui: false,
        executor: {
          ...ptcGuardedExecutor,
          execute: (cmd, f, s) => ptcGuardedExecutor.execute(cmd, f, s),
        },
        loopOptions: { params: { reflectMode: "off" } },
      });
      expect(ptcGuiGuardResult.priority).toBe("background");
      expect(ptcGuiGuardResult.event.status).toBe("completed");
      expect(ptcGuardActions.some((a) => a.startsWith("click"))).toBe(false);
      expect(ptcGuardActions).toContain('say "ptc-guard-ok"');
      expect(JSON.stringify(ptcGuiGuardResult.ledgerMessages)).toContain(
        "BACKGROUND_PHYSICAL_LOCK_FORBIDDEN",
      );

      // 4. Launch 1 foreground physical desktop + 3 concurrent background headless workers simultaneously.
      const fgPromise = scheduler.runForegroundTask({
        sessionId: "fg-desktop",
        prompt: "Click the foreground submit button",
        executor: makeRecordingExecutor(fgActions, 10),
        frames: makeDummyFrameSource(),
        loopOptions: {
          params: { reflectMode: "smart" },
        },
      });

      const bgPromises = scheduler.runBackgroundTasks([
        {
          sessionId: "bg-pw-1",
          workerKind: "playwright",
          prompt: "Headless Playwright fetch page 1",
          executor: makeRecordingExecutor(bg1Actions, 5),
          loopOptions: { params: { reflectMode: "smart" } },
        },
        {
          sessionId: "bg-pw-2",
          workerKind: "playwright",
          prompt: "Headless Playwright fetch page 2",
          executor: makeRecordingExecutor(bg2Actions, 5),
          loopOptions: { params: { reflectMode: "smart" } },
        },
        {
          sessionId: "bg-ptc-3",
          workerKind: "ptc",
          prompt: "Background PTC data compute",
          allowVirtualGui: false,
          executor: makeRecordingExecutor(bg3Actions, 5),
          loopOptions: { params: { reflectMode: "smart" } },
        },
      ]);

      const [fgRes, bgResults] = await Promise.all([fgPromise, bgPromises]);

      expect(fgRes.event.status).toBe("completed");
      expect(fgRes.priority).toBe("foreground");
      expect(fgActions).toEqual(["click 400 300 left", 'say "fg-desktop-ok"']);

      expect(bgResults).toHaveLength(3);
      for (const bg of bgResults) {
        expect(bg.priority).toBe("background");
        expect(bg.event.status).toBe("completed");
      }

      // Causal prefix isolation: each session's ledger has ONLY its own goal and actions.
      const fgLedgerText = JSON.stringify(fgRes.ledgerMessages);
      expect(fgLedgerText).toContain("Click the foreground submit button");
      expect(fgLedgerText).not.toContain("Headless Playwright fetch page 1");
      expect(fgLedgerText).not.toContain("Background PTC data compute");

      const bg1LedgerText = JSON.stringify(bgResults[0]!.ledgerMessages);
      expect(bg1LedgerText).toContain("Headless Playwright fetch page 1");
      expect(bg1LedgerText).not.toContain("Click the foreground submit button");
      expect(bg1LedgerText).not.toContain("Headless Playwright fetch page 2");

      // Per-session metric isolation (no cross-session metric overwrite).
      expect(fgRes.metrics.promptTokensTotal).toBeGreaterThanOrEqual(150);
      expect(bgResults[2]!.metrics.promptTokensTotal).toBeGreaterThanOrEqual(300);

      // Verify X-Skydive-Priority wire propagation per session.
      const fgWire = observedHeaders.filter((h) => h.sessionId === "fg-desktop");
      const bgWire = observedHeaders.filter((h) => h.sessionId?.startsWith("bg-"));
      expect(fgWire.length).toBeGreaterThan(0);
      expect(fgWire.every((h) => h.priority === "foreground")).toBe(true);
      expect(bgWire.length).toBeGreaterThan(0);
      expect(bgWire.every((h) => h.priority === "background")).toBe(true);

      // Verify WAL AccountDatabase captured isolated per-session state.
      expect(sharedDb.readSessionSetting("dual_track_state", "fg-desktop")).toMatchObject({
        track: "foreground",
        priority: "foreground",
        status: "completed",
      });
      expect(sharedDb.readSessionSetting("dual_track_state", "bg-pw-1")).toMatchObject({
        track: "background",
        workerKind: "playwright",
        priority: "background",
        status: "completed",
      });

      // Verify foreground serialization: two concurrent runForegroundTask calls NEVER overlap physical execution.
      const timeline: string[] = [];
      const fgA = scheduler.runForegroundTask({
        sessionId: "fg-seq-a",
        prompt: "FG A",
        executor: {
          beginTask() {
            timeline.push("start:A");
          },
          endTask: async () => {
            timeline.push("end:A");
          },
          releaseAll: async () => {},
          execute: async (cmd) => {
            await new Promise<void>((r) => setTimeout(r, 25));
            timeline.push(`exec:A:${cmd.raw}`);
            return {
              command: cmd,
              ok: true,
              startedAt: Date.now(),
              finishedAt: Date.now(),
            };
          },
        },
        frames: makeDummyFrameSource(),
        loopOptions: { params: { reflectMode: "smart" } },
      });
      const fgB = scheduler.runForegroundTask({
        sessionId: "fg-seq-b",
        prompt: "FG B",
        executor: {
          beginTask() {
            timeline.push("start:B");
          },
          endTask: async () => {
            timeline.push("end:B");
          },
          releaseAll: async () => {},
          execute: async (cmd) => {
            timeline.push(`exec:B:${cmd.raw}`);
            return {
              command: cmd,
              ok: true,
              startedAt: Date.now(),
              finishedAt: Date.now(),
            };
          },
        },
        frames: makeDummyFrameSource(),
        loopOptions: { params: { reflectMode: "smart" } },
      });
      await Promise.all([fgA, fgB]);
      const endA = timeline.indexOf("end:A");
      const startB = timeline.indexOf("start:B");
      expect(endA).toBeGreaterThanOrEqual(0);
      expect(startB).toBeGreaterThan(endA);
    } finally {
      await scheduler.close();
      sharedDb.close();
      leaseManager.dispose();
    }
  });

  it("LiveSkydiveHost runs foreground turn alongside background headless session tasks with isolated priority", async () => {
    const prioritiesSeen: Array<{
      readonly sessionId: string | null;
      readonly priority: string | null;
    }> = [];
    const { hostTransport } = createInMemoryCompanionTransportPair();

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:19003/v1",
        model: "qwen4-test",
        fetchFn: async (_input, init) => {
          const headers = new Headers(init?.headers);
          prioritiesSeen.push({
            sessionId: headers.get("x-linger-skydive-session-id"),
            priority: headers.get("x-skydive-priority"),
          });
          return createSseStreamResponse([
            {
              delayMs: 5,
              data:
                'data: {"choices":[{"delta":{"content":"say \\"ok\\"\\ndone \\"done\\"\\n"},"finish_reason":"stop"}],' +
                '"usage":{"prompt_tokens":42,"completion_tokens":4}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        },
      }),
      liveExecutor: makeRecordingExecutor([], 10),
    });
    await host.start();

    try {
      const bgExecLog: string[] = [];
      const [fgTurn, bgTurn] = await Promise.all([
        host.runTurn("Foreground answer"),
        host.runBackgroundSessionTask({
          sessionId: "bg-host-worker",
          workerKind: "ptc",
          prompt: "Background check",
          allowVirtualGui: false,
          executor: makeRecordingExecutor(bgExecLog, 5),
        }),
      ]);

      expect(fgTurn.ok).toBe(true);
      expect(bgTurn.event.status).toBe("completed");
      expect(bgTurn.priority).toBe("background");

      const fgReq = prioritiesSeen.find(
        (r) => r.sessionId === host.sessionId,
      );
      const bgReq = prioritiesSeen.find(
        (r) => r.sessionId === "bg-host-worker",
      );
      expect(fgReq?.priority).toBe("foreground");
      expect(bgReq?.priority).toBe("background");
    } finally {
      await host.stop("shutdown");
    }
  });

  it("isolates background HTTP 400 context overflow, tracks foreground runTurn lease exclusivity, and preserves early-abort TTFT", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const requestLog: Array<{
      readonly sessionId: string | null;
      readonly bodyText: string;
    }> = [];
    let bgCalls = 0;
    let releaseFgTurn!: () => void;
    const fgTurnGate = new Promise<void>((resolve) => {
      releaseFgTurn = resolve;
    });
    let notifyFgStarted!: () => void;
    const fgStartedPromise = new Promise<void>((resolve) => {
      notifyFgStarted = resolve;
    });

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:19004/v1",
        model: "qwen4-test",
        fetchFn: async (_input, init) => {
          const headers = new Headers(init?.headers);
          const sessionId = headers.get("x-linger-skydive-session-id");
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          requestLog.push({ sessionId, bodyText: rawBody });
          const parsedBody = JSON.parse(rawBody) as {
            readonly response_format?: { readonly type?: string };
            readonly chat_template_kwargs?: { readonly enable_thinking?: boolean };
          };
          const isSlow =
            parsedBody.response_format?.type === "json_object" ||
            parsedBody.chat_template_kwargs?.enable_thinking === true;

          if (isSlow) {
            const goalMet = sessionId !== "bg-overflow-worker" || bgCalls >= 4;
            return createSseStreamResponse([
              {
                delayMs: 2,
                data:
                  `data: {"choices":[{"delta":{"content":"{\\"goal_met\\":${String(goalMet)},\\"keep_running\\":${String(!goalMet)},\\"next_plan\\":\\"continue\\",\\"user_reply\\":\\"${goalMet ? "slow-ok" : ""}\\"}"},"finish_reason":"stop"}],` +
                  '"usage":{"prompt_tokens":25,"completion_tokens":5}}\n\n' +
                  "data: [DONE]\n\n",
              },
            ]);
          }

          if (sessionId === "bg-overflow-worker") {
            const step = bgCalls++;
            if (step < 3) {
              return createSseStreamResponse([
                {
                  delayMs: 2,
                  data:
                    `data: {"choices":[{"delta":{"content":"say \\"bg-step-${String(step)}\\"\\nwait 1\\n"},"finish_reason":"stop"}],` +
                    '"usage":{"prompt_tokens":50,"completion_tokens":5}}\n\n' +
                    "data: [DONE]\n\n",
                },
              ]);
            }
            if (step === 3) {
              return new Response(
                JSON.stringify({
                  error: {
                    message:
                      "This model's maximum context length is 4096 tokens (context_length_exceeded)",
                  },
                }),
                {
                  status: 400,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return createSseStreamResponse([
              {
                delayMs: 2,
                data:
                  'data: {"choices":[{"delta":{"content":"done \\"bg-recovered\\"\\n"},"finish_reason":"stop"}],' +
                  '"usage":{"prompt_tokens":30,"completion_tokens":4}}\n\n' +
                  "data: [DONE]\n\n",
              },
            ]);
          }

          if (rawBody.includes("Foreground gated turn")) {
            notifyFgStarted();
            await fgTurnGate;
            // Emit `done` immediately while keeping trailing output pending so
            // `abortStreamForTerminalCommand()` aborts the stream mid-response.
            return createSseStreamResponse([
              {
                delayMs: 12,
                data:
                  'data: {"choices":[{"delta":{"content":"done \\"fg-early-done\\"\\n"},"finish_reason":null}]}\n\n',
              },
              {
                delayMs: 500,
                data:
                  'data: {"choices":[{"delta":{"content":"say \\"should-not-run\\"\\n"},"finish_reason":"stop"}]}\n\n' +
                  "data: [DONE]\n\n",
              },
            ]);
          }

          return createSseStreamResponse([
            {
              delayMs: 5,
              data:
                'data: {"choices":[{"delta":{"content":"say \\"fg-note\\"\\ndone \\"fg-ok\\"\\n"},"finish_reason":"stop"}],' +
                '"usage":{"prompt_tokens":40,"completion_tokens":4}}\n\n' +
                "data: [DONE]\n\n",
            },
          ]);
        },
      }),
      liveExecutor: makeRecordingExecutor([], 5),
    });
    await host.start();

    try {
      // Seed foreground LiveLedger with multiple turns so it would visibly change if compacted.
      expect((await host.runTurn("Foreground seed 1")).ok).toBe(true);
      expect((await host.runTurn("Foreground seed 2")).ok).toBe(true);
      expect((await host.runTurn("Foreground seed 3")).ok).toBe(true);
      const fgSnapshotBefore = JSON.stringify(host.loop.ledger.messages());

      // Background HTTP 400 context overflow must compact ONLY the background ledger,
      // never mutating or leaking the foreground LiveLedger.
      const bgRes = await host.runBackgroundSessionTask({
        sessionId: "bg-overflow-worker",
        workerKind: "headless_worker",
        prompt: "Background multi-step overflow check",
        executor: makeRecordingExecutor([], 2),
        loopOptions: { params: { reflectMode: "off" } },
      });
      expect(bgRes.event.status).toBe("completed");
      expect(JSON.stringify(host.loop.ledger.messages())).toBe(
        fgSnapshotBefore,
      );
      const bgReqs = requestLog.filter(
        (r) => r.sessionId === "bg-overflow-worker",
      );
      expect(bgReqs.length).toBeGreaterThanOrEqual(5);
      for (const req of bgReqs) {
        expect(req.bodyText).not.toContain("Foreground seed 1");
      }

      // While host.runTurn(...) is running, DualTrackScheduler must report foregroundActive
      // and reject concurrent tryAcquirePhysicalLease("other-fg") with FOREGROUND_LEASE_HELD.
      const fgTurnPromise = host.runTurn("Foreground gated turn");
      await fgStartedPromise;
      expect(host.dualTrackScheduler.foregroundActive).toBe(true);
      expect(
        host.dualTrackScheduler.tryAcquirePhysicalLease("other-fg"),
      ).toMatchObject({
        ok: false,
        code: "FOREGROUND_LEASE_HELD",
      });

      releaseFgTurn();
      const fgTurnResult = await fgTurnPromise;
      expect(fgTurnResult.ok).toBe(true);
      expect(fgTurnResult.telemetry.firstOutputMs).toBeTypeOf("number");
      expect(fgTurnResult.telemetry.firstOutputMs).toBeGreaterThanOrEqual(5);
      expect(host.loop.lastCallMetrics?.ttftMs).toBeTypeOf("number");
      expect(host.dualTrackScheduler.foregroundActive).toBe(false);
      expect(
        host.dualTrackScheduler.tryAcquirePhysicalLease("other-fg"),
      ).toMatchObject({ ok: true });
    } finally {
      releaseFgTurn?.();
      await host.stop("shutdown");
    }
  });
});
