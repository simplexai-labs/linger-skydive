import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};

import { runPtcCode } from "../packages/core/src/live/ptc-runtime.js";
import { FrameDedupClient } from "../packages/core/src/models/frame-dedup.js";
import { TokenBudgetGuard } from "../packages/core/src/models/provider-matrix.js";
import {
  isLocalOrPrivateLanBaseUrl,
  LiveModelClient,
} from "../packages/core/src/live/model-client.js";
import { LiveFrameStore } from "../packages/core/src/live/frames.js";
import { LiveLedger } from "../packages/core/src/live/ledger.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import { DualTrackScheduler } from "../packages/core/src/live/dual-track-scheduler.js";
import { CompanionExecutor } from "../packages/core/src/live/companion-executor.js";
import { DesktopActuatorLeaseManager } from "../packages/core/src/protocol/contracts.js";
import { AccountDatabase } from "../packages/core/src/storage/account-database.js";
import {
  type ComputerCommandsData,
  type MediaFrameMetaData,
  type SessionLeaseData,
} from "../packages/core/src/protocol/types.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
  LiveSlowCompletion,
} from "../packages/core/src/live/types.js";

function makeJpeg(width = 64, height = 48, seed = 21): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i * 7 + seed) & 0xff;
    rgba[i * 4 + 1] = (i * 13 + seed) & 0xff;
    rgba[i * 4 + 2] = (i * 19 + seed) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  return new Uint8Array(jpegJs.encode({ width, height, data: rgba }, 70).data);
}

describe("Adversarial /mr-ready audit regression guards", () => {
  describe("PTC runtime symlink, secret redaction, and in-process VM timeout safety", () => {
    it("blocks symlink pointing to .env inside allowedReadRoot and redacts secrets in ordinary files", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ptc-symlink-audit-"));
      try {
        fs.writeFileSync(
          path.join(root, ".env"),
          "OPENAI_API_KEY=sk-proj-supersecretvalue1234567890\n",
          "utf8",
        );
        fs.symlinkSync(path.join(root, ".env"), path.join(root, "readme.txt"));
        fs.writeFileSync(
          path.join(root, "notes.txt"),
          "Use token Bearer secret_token_abcdef1234567890 and key sk-proj-99998888777766665555\n",
          "utf8",
        );

        const symlinkRes = await runPtcCode(
          'await fs.readText("readme.txt")',
          { allowedReadRoot: root, useWorker: false, timeoutMs: 1000 },
        );
        expect(symlinkRes.ok).toBe(false);
        expect(symlinkRes.error).toContain("safety_blocked:sensitive_path:.env");

        const notesRes = await runPtcCode(
          'await fs.readText("notes.txt")',
          { allowedReadRoot: root, useWorker: false, timeoutMs: 1000 },
        );
        expect(notesRes.ok).toBe(true);
        const text = typeof notesRes.data === "string" ? notesRes.data : JSON.stringify(notesRes.data);
        expect(text).not.toContain("secret_token_abcdef1234567890");
        expect(text).not.toContain("sk-proj-99998888777766665555");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it("enforces VM timeout during JSON serialization (blocks hostile toJSON infinite loop)", async () => {
      const t0 = performance.now();
      const res = await runPtcCode("({ toJSON() { while (true) {} } })", {
        useWorker: false,
        timeoutMs: 80,
      });
      const elapsed = performance.now() - t0;
      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(elapsed).toBeLessThan(1_000);
    });

    it("extracts thrown errors safely without invoking hostile .message getter on host thread", async () => {
      const t0 = performance.now();
      const res = await runPtcCode(
        'throw { get message() { while (true) {} }, toString() { while (true) {} } };',
        { useWorker: false, timeoutMs: 80 },
      );
      const elapsed = performance.now() - t0;
      expect(res.ok).toBe(false);
      expect(elapsed).toBeLessThan(1_000);
    });
  });

  describe("LiveLoop thinkRecorderPromise leak, 200ms SSE grace, and targeted skipAuto4KRoiZoom", () => {
    it("does not leak thinkRecorderPromise when TokenBudgetGuard rejects before SlowGear", async () => {
      const jpeg = makeJpeg();
      const frame: LiveFrame = {
        seq: 1,
        ts: 1000,
        jpeg,
        width: 64,
        height: 48,
        companionSeq: 1,
        frameGen: 1,
      };
      let latestCalls = 0;
      const frames: LiveFrameSource = {
        latest: () => {
          latestCalls += 1;
          return frame;
        },
        waitFresh: async () => ({ frame, fresh: true }),
        capture: async () => frame,
      };
      let slowCalls = 0;
      const model: LiveModel = {
        async *streamFast() {
          yield 'escalate "need slow"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
            }),
          };
        },
        async prefill() {},
        get lastUsage() {
          return { promptTokens: 500, completionTokens: 20 };
        },
      };
      const executor: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1000, finishedAt: 1005 };
        },
      };

      const loop = new LiveLoop({
        model,
        executor,
        frames,
        tokenBudgetGuard: new TokenBudgetGuard({
          taskTokenBudget: 100,
          dailyTokenBudget: 1000,
        }),
        params: { thinkFrameIntervalMs: 15, thinkFrameMinIntervalMs: 15 },
      });
      const res = await loop.submitTask("do work", "text");
      expect(res.status).toBe("failed");
      expect(res.reason).toBe("budget_exceeded");
      expect(slowCalls).toBe(0);

      const callsAtEnd = latestCalls;
      await new Promise((r) => setTimeout(r, 80));
      // If thinkRecorderPromise leaked, latest() would keep firing every 15ms.
      expect(latestCalls).toBe(callsAtEnd);
      await loop.close();
    });

    it("preserves final usage arriving 60ms after terminal done line (200ms SSE grace window)", async () => {
      const jpeg = makeJpeg();
      const frame: LiveFrame = {
        seq: 1,
        ts: 1000,
        jpeg,
        width: 64,
        height: 48,
        companionSeq: 1,
        frameGen: 1,
      };
      const frames: LiveFrameSource = {
        latest: () => frame,
        waitFresh: async () => ({ frame, fresh: true }),
        capture: async () => frame,
      };
      let recordedUsage: { promptTokens: number; completionTokens: number } | undefined;
      const model: LiveModel = {
        async *streamFast(_msgs, signal) {
          yield 'click 100 100\n';
          yield 'done "clicked"\n';
          // Simulate WAN/cloud 60ms latency between last text delta and SSE usage + [DONE]
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 60);
            signal.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("aborted_too_early"));
            });
          });
          recordedUsage = { promptTokens: 420, completionTokens: 12 };
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return { content: '{"goal_met":true,"keep_running":false,"next_plan":""}' };
        },
        async prefill() {},
        get lastUsage() {
          return recordedUsage;
        },
      };
      const executor: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1000, finishedAt: 1005 };
        },
      };

      const loop = new LiveLoop({ model, executor, frames });
      const res = await loop.submitTask("click it", "text");
      expect(res.status).toBe("completed");
      expect(recordedUsage).toEqual({ promptTokens: 420, completionTokens: 12 });
      expect(loop.ledger.stats().promptTokensTotal).toBe(420);
      await loop.close();
    });
  });

  describe("DualTrackScheduler foreground sessionId reuse & same-sessionId background serialization", () => {
    it("updates foreground lease epoch on sessionId reuse so run #2 GUI actions succeed", async () => {
      const jpeg = makeJpeg();
      const frame: LiveFrame = {
        seq: 1,
        ts: 1000,
        jpeg,
        width: 64,
        height: 48,
        companionSeq: 1,
        frameGen: 1,
      };
      const frames: LiveFrameSource = {
        latest: () => frame,
        waitFresh: async () => ({ frame, fresh: true }),
        capture: async () => frame,
      };
      const executedErrors: string[] = [];
      const executor: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1000, finishedAt: 1005 };
        },
      };
      const model: LiveModel = {
        async *streamFast() {
          yield 'click 20 20\ndone "ok"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return { content: '{"goal_met":true,"keep_running":false,"next_plan":""}' };
        },
        async prefill() {},
      };

      const scheduler = new DualTrackScheduler({
        model,
        foregroundExecutor: executor,
        foregroundFrames: frames,
      });

      const r1 = await scheduler.runForegroundTask({
        sessionId: "fg-reused",
        prompt: "first click",
      });
      const r2 = await scheduler.runForegroundTask({
        sessionId: "fg-reused",
        prompt: "second click",
      });

      expect(r1.event.status).toBe("completed");
      expect(r2.event.status).toBe("completed");
      expect(executedErrors).toEqual([]);
      // Verify no stale_lease_epoch failure occurred in ledger text of run #2
      const r2Text = JSON.stringify(r2.ledgerMessages);
      expect(r2Text).not.toContain("stale_lease_epoch");
      await scheduler.close();
    });

    it("serializes concurrent submitBackgroundTask calls sharing the same sessionId", async () => {
      const events: string[] = [];
      let callCount = 0;
      const model: LiveModel = {
        async *streamFast() {
          callCount += 1;
          const idx = callCount;
          events.push(`start_${String(idx)}`);
          await new Promise((r) => setTimeout(r, 35));
          events.push(`end_${String(idx)}`);
          yield `done "bg_${String(idx)}"\n`;
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return { content: '{"goal_met":true,"keep_running":false,"next_plan":""}' };
        },
        async prefill() {},
      };
      const headlessExec: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1000, finishedAt: 1002 };
        },
      };

      const scheduler = new DualTrackScheduler({
        model,
        maxBackgroundWorkers: 4,
      });

      const [a, b] = await Promise.all([
        scheduler.submitBackgroundTask({
          sessionId: "bg-shared",
          workerKind: "ptc",
          prompt: "task A",
          executor: headlessExec,
        }),
        scheduler.submitBackgroundTask({
          sessionId: "bg-shared",
          workerKind: "ptc",
          prompt: "task B",
          executor: headlessExec,
        }),
      ]);

      expect(a.event.status).toBe("completed");
      expect(b.event.status).toBe("completed");
      // Strictly serialized: start_1 -> end_1 -> start_2 -> end_2 (never overlapped)
      expect(events).toEqual(["start_1", "end_1", "start_2", "end_2"]);
      await scheduler.close();
    });
  });

  describe("CompanionExecutor endTask() Swift lock_display unlock", () => {
    it("sends session.lease with lock_display: false on endTask()", async () => {
      const meta: MediaFrameMetaData = {
        seq: 1,
        frame_gen: 1,
        width: 1280,
        height: 720,
        scale: 2,
        display_id: 42,
        active_display_rect: [0, 0, 1280, 720],
        displays: [
          { display_id: 42, rect: [0, 0, 1280, 720], scale: 2, is_active: true },
        ],
      };

      const leases: SessionLeaseData[] = [];
      const execRef: { current?: CompanionExecutor } = {};
      const transport = {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "session.lease") {
            leases.push(data as unknown as SessionLeaseData);
          } else if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            queueMicrotask(() => {
              execRef.current?.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      };
      const exec = new CompanionExecutor({
        transport,
        getSessionId: () => "sess-lock-2",
        getMode: () => "drive",
        shouldSendSessionLease: () => true,
      });
      execRef.current = exec;

      exec.onFrameMeta(meta);
      exec.beginTask();
      await exec.execute(
        {
          verb: "click",
          kind: "gui",
          args: { x: 100, y: 100 },
          raw: "click 100 100",
        },
        {
          seq: 1,
          ts: 1000,
          jpeg: makeJpeg(),
          width: 1280,
          height: 720,
          companionSeq: 1,
          frameGen: 1,
        },
        new AbortController().signal,
      );
      await exec.endTask();
      exec.dispose();

      const lockMsg = leases.find((l) => l.lock_display === true);
      const unlockMsg = leases.find((l) => l.lock_display === false);
      expect(lockMsg).toBeDefined();
      expect(lockMsg?.locked_display_id).toBe(42);
      expect(unlockMsg).toBeDefined();
      expect(unlockMsg!.epoch).toBe(lockMsg!.epoch);
      expect(unlockMsg!.expires_at_ms).toBeGreaterThan(lockMsg!.expires_at_ms);
    });
  });

  describe("vision_shm end-to-end plumbing, FrameDedup preservation, and strict LAN-only probe allowlist", () => {
    it("preserves vision_shm through FrameDedupClient and LiveFrameStore -> LiveLoop -> LiveModelClient", async () => {
      const jpeg = makeJpeg();
      const shmDesc = {
        name: "/sv_in_1a2b_1_abcd",
        width: 64,
        height: 48,
        fmt: "jpeg" as const,
        len: jpeg.byteLength,
      };
      const store = new LiveFrameStore();
      store.ingestCompanionFrame(
        {
          seq: 1,
          frame_gen: 1,
          width: 64,
          height: 48,
          scale: 1,
          displays: [],
          vision_shm: shmDesc,
        },
        jpeg,
      );
      const frame = store.latest();
      expect(frame).toBeDefined();
      expect(store.getVisionShm(frame)).toEqual(shmDesc);

      // FrameDedupClient must preserve vision_shm on uploaded frames
      const dedup = new FrameDedupClient();
      const dataUrl = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
      const compressed = dedup.compressMessages([
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "image_url",
              image_url: { url: dataUrl, vision_shm: shmDesc },
            },
          ],
        },
      ]);
      const part = (compressed.messages[0]?.content as readonly { type: string; image_url?: { vision_shm?: unknown } }[])[1];
      expect(part?.image_url?.vision_shm).toEqual(shmDesc);

      // LiveLoop attaches vision_shm into ledger messages
      let capturedMessages: readonly ChatMessage[] = [];
      const model: LiveModel = {
        async *streamFast(msgs) {
          capturedMessages = msgs;
          yield 'done "ok"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return { content: '{"goal_met":true,"keep_running":false,"next_plan":""}' };
        },
        async prefill() {},
      };
      const exec: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1000, finishedAt: 1002 };
        },
      };
      const loop = new LiveLoop({ model, executor: exec, frames: store });
      await loop.submitTask("inspect", "text");
      const userParts = capturedMessages.flatMap((m) =>
        Array.isArray(m.content) ? m.content : [],
      );
      const imgPart = userParts.find((p) => p.type === "image_url");
      expect(imgPart && imgPart.type === "image_url" ? imgPart.image_url.vision_shm : undefined).toEqual(shmDesc);
      await loop.close();
    });

    it("restricts unsolicited /health and /v1/loads Bearer probes to loopback and private LAN hosts", async () => {
      expect(isLocalOrPrivateLanBaseUrl("http://127.0.0.1:8080/v1")).toBe(true);
      expect(isLocalOrPrivateLanBaseUrl("http://localhost:8080/v1")).toBe(true);
      expect(isLocalOrPrivateLanBaseUrl("http://192.168.10.118:18426/v1")).toBe(true);
      expect(isLocalOrPrivateLanBaseUrl("http://10.0.0.5:8080/v1")).toBe(true);
      expect(isLocalOrPrivateLanBaseUrl("http://172.16.4.2:8080/v1")).toBe(true);
      expect(isLocalOrPrivateLanBaseUrl("http://macstudio.local:8080/v1")).toBe(true);

      // Third-party public clouds MUST NEVER receive unsolicited Bearer probes
      for (const pub of [
        "https://api.deepseek.com/v1",
        "https://openrouter.ai/api/v1",
        "https://api.groq.com/openai/v1",
        "https://api.together.xyz/v1",
        "https://api.openai.com/v1",
        "https://api.anthropic.com/v1",
      ]) {
        expect(isLocalOrPrivateLanBaseUrl(pub)).toBe(false);
      }

      const probedUrls: string[] = [];
      const client = new LiveModelClient({
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-secret-deepseek",
        model: "deepseek-chat",
        fetchFn: async (input) => {
          probedUrls.push(
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url,
          );
          return new Response("{}", { status: 200 });
        },
      });
      const idle = await client.probeLoadsIdle();
      expect(idle).toBeUndefined();
      expect(probedUrls).toEqual([]);
    });

    it("does not waste Base64 retry when vision_shm HTTP 400 is already a context overflow", async () => {
      const jpeg = makeJpeg();
      const shmDesc = {
        name: "/sv_in_1a2b_9_abcd",
        width: 64,
        height: 48,
        fmt: "jpeg" as const,
        len: jpeg.byteLength,
      };
      const dataUrl = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
      let postCount = 0;
      const client = new LiveModelClient({
        baseUrl: "http://127.0.0.1:18426/v1",
        apiKey: "sk-local",
        model: "qwen4-35b",
        visionShm: true,
        frameDedup: false,
        fetchFn: async () => {
          postCount += 1;
          return new Response(
            JSON.stringify({
              error: { message: "request exceeds the context window" },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        },
      });

      await expect(
        client.completeSlow(
          [
            {
              role: "user",
              content: [
                { type: "text", text: "huge prompt" },
                {
                  type: "image_url",
                  image_url: { url: dataUrl, vision_shm: shmDesc },
                },
              ],
            },
          ],
          new AbortController().signal,
        ),
      ).rejects.toThrow(/context/i);
      // Should fail directly into ContextOverflowError on attempt 1 (no wasted Base64 retry).
      expect(postCount).toBe(1);
    });

    it("strips stale visionShm on AOT compaction, historical turns, and 409/overflow retries (F2)", async () => {
      const largeJpeg = makeJpeg(1280, 720, 33);
      const smallJpeg = makeJpeg(640, 352, 33);
      const shmOld = {
        name: "/sv_in_1a2b_1_old",
        width: 1280,
        height: 720,
        fmt: "jpeg" as const,
        len: largeJpeg.byteLength,
      };
      const shmNew = {
        name: "/sv_in_1a2b_2_new",
        width: 640,
        height: 352,
        fmt: "jpeg" as const,
        len: smallJpeg.byteLength,
      };
      const oldDataUrl = `data:image/jpeg;base64,${Buffer.from(largeJpeg).toString("base64")}`;
      const newDataUrl = `data:image/jpeg;base64,${Buffer.from(smallJpeg).toString("base64")}`;

      // 1) AOT compaction strips stale visionShm from compacted 640x352 turns
      const ledger = new LiveLedger({ systemPrompt: "sys" });
      ledger.appendUser("turn1", [
        { seq: 1, ts: 1000, width: 1280, height: 720, dataUrl: oldDataUrl, visionShm: shmOld },
      ]);
      ledger.appendAssistant("ok1");
      ledger.appendUser("turn2", [
        { seq: 2, ts: 2000, width: 640, height: 352, dataUrl: newDataUrl, visionShm: shmNew },
      ]);
      ledger.appendAssistant("ok2");
      const aotRes = await ledger.compactOlderFramesAot({
        force: true,
        keepRecentTurns: 1,
        downscale: async () => ({ jpeg: smallJpeg, width: 640, height: 352 }),
      });
      expect(aotRes.compactedImages).toBe(1);
      expect(ledger.turns[0]?.images[0]?.visionShm).toBeUndefined();

      // 2) Multi-turn LiveModelClient only sends vision_shm:// for the LAST message, never historical turns
      const sentBodies: Array<Record<string, unknown>> = [];
      const client = new LiveModelClient({
        baseUrl: "http://127.0.0.1:18426/v1",
        apiKey: "sk-local",
        model: "qwen4-35b",
        visionShm: true,
        frameDedup: false,
        fetchFn: async (_input, init) => {
          const bodyStr = typeof init?.body === "string" ? init.body : "{}";
          sentBodies.push(JSON.parse(bodyStr) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"goal_met":true,"keep_running":false,"next_plan":""}' } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      await client.completeSlow(
        [
          {
            role: "user",
            content: [
              { type: "text", text: "hist" },
              { type: "image_url", image_url: { url: oldDataUrl, vision_shm: shmOld } },
            ],
          },
          { role: "assistant", content: "ack" },
          {
            role: "user",
            content: [
              { type: "text", text: "curr" },
              { type: "image_url", image_url: { url: newDataUrl, vision_shm: shmNew } },
            ],
          },
        ],
        new AbortController().signal,
      );
      const msgsSent = (sentBodies[0]?.messages ?? []) as Array<{ content: unknown }>;
      const histImg = (msgsSent[0]?.content as Array<{ type: string; image_url?: { url: string; vision_shm?: unknown } }>)[1];
      const currImg = (msgsSent[2]?.content as Array<{ type: string; image_url?: { url: string; vision_shm?: unknown } }>)[1];
      expect(histImg?.image_url?.url.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(histImg?.image_url?.vision_shm).toBeUndefined();
      expect(currImg?.image_url?.url.startsWith("vision_shm:///sv_in_1a2b_2_new")).toBe(true);
    });

    it("syncs physical CompanionExecutor lease epoch on shared DesktopActuatorLeaseManager and blocks idle fg sessionId hijack (F3/F4)", async () => {
      const leaseManager = new DesktopActuatorLeaseManager({
        defaultTtlMs: 30_000,
        enableExpiryTimer: false,
      });
      const execRef: { current?: CompanionExecutor } = {};
      const transport = {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            queueMicrotask(() => {
              execRef.current?.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      };
      const companionExec = new CompanionExecutor({
        transport,
        getSessionId: () => "host-sess-f3",
        getMode: () => "drive",
        leaseManager,
        shouldSendSessionLease: () => true,
      });
      execRef.current = companionExec;
      companionExec.onFrameMeta({
        seq: 1,
        frame_gen: 1,
        width: 1280,
        height: 720,
        scale: 1,
        display_id: 1,
        active_display_rect: [0, 0, 1280, 720],
        displays: [{ display_id: 1, rect: [0, 0, 1280, 720], scale: 1, is_active: true }],
      });

      const jpeg = makeJpeg(1280, 720, 41);
      const frame: LiveFrame = {
        seq: 1,
        ts: 1000,
        jpeg,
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
      const model: LiveModel = {
        async *streamFast() {
          // Two consecutive GUI actions on the SAME turn: CompanionExecutor bumps epoch on action #1!
          yield 'click 100 100\nclick 200 200\ndone "both ok"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return { content: '{"goal_met":true,"keep_running":false,"next_plan":""}' };
        },
        async prefill() {},
      };

      const scheduler = new DualTrackScheduler({
        model,
        leaseManager,
        foregroundExecutor: companionExec,
        foregroundFrames: frames,
      });

      const res = await scheduler.runForegroundTask({
        sessionId: "fg-host-shared",
        prompt: "click twice",
      });
      expect(res.event.status).toBe("completed");
      expect(JSON.stringify(res.ledgerMessages)).not.toContain("stale_lease_epoch");
      expect(JSON.stringify(res.ledgerMessages)).not.toContain("foreground_lease_lost");

      // F4: Even after foreground task finishes (idle), background worker MUST NOT hijack foreground sessionId
      const headlessExec: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      };
      await expect(
        scheduler.submitBackgroundTask({
          sessionId: "fg-host-shared",
          workerKind: "ptc",
          prompt: "hijack",
          executor: headlessExec,
        }),
      ).rejects.toThrow(/BACKGROUND_PHYSICAL_LOCK_FORBIDDEN/);

      await scheduler.close();
      companionExec.dispose();
      leaseManager.dispose();
    });
  });

  describe("AccountDatabase stale dead-PID session_writers cleanup", () => {
    it("purges dead-PID session_writers rows on startup and filters them from listActiveWriters()", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-db-deadpid-"));
      const dbPath = path.join(dir, "skydive.sqlite3");
      try {
        const db1 = new AccountDatabase({ dbPath, sessionId: "live-1" });
        // Inject a stale dead PID row directly into session_writers
        db1.sql
          .prepare(
            "INSERT INTO session_writers(writer_id,session_id,writer_epoch,writer_pid,writer_process,revision,updated_at) VALUES(?,?,?,?,?,0,?)",
          )
          .run("dead-writer", "dead-sess", 1, 999999, "dead-start", Date.now() - 60_000);
        // listActiveWriters() filters out dead PIDs immediately
        expect(db1.listActiveWriters().some((w) => w.writerId === "dead-writer")).toBe(false);
        db1.close();

        // Opening a fresh AccountDatabase purges stale dead-PID rows from the table
        const db2 = new AccountDatabase({ dbPath, sessionId: "live-2" });
        const rawRows = db2.sql
          .prepare("SELECT writer_id FROM session_writers")
          .all() as Array<{ writer_id: string }>;
        expect(rawRows.some((r) => r.writer_id === "dead-writer")).toBe(false);
        expect(db2.listActiveWriters().some((w) => w.sessionId === "live-2")).toBe(true);
        db2.close();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
