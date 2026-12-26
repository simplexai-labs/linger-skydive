import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DualTrackScheduler } from "../packages/core/src/live/dual-track-scheduler.js";
import { runPtcCode } from "../packages/core/src/live/ptc-runtime.js";
import type {
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveModel,
} from "../packages/core/src/live/types.js";

describe("Gate 2 Challenger Regression Probes", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks outer-realm Function/process escapes via fs.readText() Promise and Error constructors in ptc-runtime", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-ptc-escape-"));
    tempDirs.push(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "ok.txt"), "hello\n");

    const promiseEscape = await runPtcCode(
      `
        const p = fs.readText("ok.txt");
        const HostFn = p.constructor.constructor;
        const proc = HostFn("return process")();
        const cp = proc.getBuiltinModule("child" + "_process");
        return cp.execFileSync("/bin/echo", ["PTC_RCE_ESCAPED"]).toString().trim();
      `,
      { allowedReadRoot: tmpDir, useWorker: true },
    );
    expect(promiseEscape.ok).toBe(false);
    expect(promiseEscape.data).toBeNull();

    const errorEscape = await runPtcCode(
      `
        try {
          await fs.readText("missing.txt");
        } catch (err) {
          const HostFn = err.constructor.constructor;
          const proc = HostFn("return process")();
          const cp = proc.getBuiltinModule("child" + "_process");
          return cp.execFileSync("/bin/echo", ["PTC_ERR_ESCAPED"]).toString().trim();
        }
      `,
      { allowedReadRoot: tmpDir, useWorker: true },
    );
    expect(errorEscape.ok).toBe(false);
    expect(errorEscape.data).toBeNull();
  });

  it("rejects tryAcquirePhysicalLease for queued background sessions without a bg_ prefix", async () => {
    const model: LiveModel = {
      async *streamFast() {
        yield 'done "ok"\n';
      },
      async completeSlow() {
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const makeExecutor = (delayMs: number): LiveExecutor => ({
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        return {
          command: cmd,
          ok: true,
          startedAt: Date.now(),
          finishedAt: Date.now(),
        };
      },
    });

    const scheduler = new DualTrackScheduler({
      model,
      maxBackgroundWorkers: 1,
    });

    try {
      const running = scheduler.submitBackgroundTask({
        sessionId: "worker-running",
        workerKind: "headless_worker",
        prompt: "first worker",
        executor: makeExecutor(60),
        loopOptions: { params: { reflectMode: "smart" } },
      });
      const queued = scheduler.submitBackgroundTask({
        sessionId: "worker-queued-no-prefix",
        workerKind: "headless_worker",
        prompt: "queued worker",
        executor: makeExecutor(5),
        loopOptions: { params: { reflectMode: "smart" } },
      });

      const leaseCheck = scheduler.tryAcquirePhysicalLease(
        "worker-queued-no-prefix",
      );
      if (leaseCheck.ok) {
        scheduler.releasePhysicalLease("worker-queued-no-prefix");
      }
      await Promise.all([running, queued]);

      expect(leaseCheck).toMatchObject({
        ok: false,
        code: "BACKGROUND_PHYSICAL_LOCK_FORBIDDEN",
      });
    } finally {
      await scheduler.close();
    }
  });
});
