import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  BINARY_KIND_JPEG,
  DEFAULT_COMPANION_CAPABILITIES,
  DEFAULT_HOST_CAPABILITIES,
  DesktopActuatorLeaseManager,
  SOCKET_OWNER_METADATA_FILE,
  SkydiveControlClient,
  SkydiveEngine,
  cleanupStaleSkydiveSocketDirs,
  createSecureSocketDir,
  negotiateSkydiveCapabilities,
  type ModelAdapter,
  type PlannerTurnInput,
} from "../index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const shortPrefix = prefix.replace(/^skydive-c1a-/, "sk1a-");
  const dir = mkdtempSync(path.join("/tmp", shortPrefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("C1A capabilities, socket owner cleanup, actuator lease & serialized reconfig", () => {
  it("promotes auth.fd_token and lease.actuator_epoch in default negotiated capabilities", () => {
    const negotiated = negotiateSkydiveCapabilities(
      DEFAULT_HOST_CAPABILITIES,
      DEFAULT_COMPANION_CAPABILITIES,
    );
    expect(negotiated.supportsFdToken).toBe(true);
    expect(negotiated.supportsActuatorLeaseEpoch).toBe(true);
  });

  it("writes owner.json and cleans up only dead-PID stale socket directories [D4-07]", () => {
    const baseDir = makeTempDir("skydive-c1a-sock-");
    const uid =
      typeof process.getuid === "function" ? String(process.getuid()) : "user";

    // 1. Dead-PID stale directory -> must be cleaned
    const deadDir = path.join(baseDir, `linger-skydive-${uid}-dead0001`);
    mkdirSync(deadDir, { mode: 0o700 });
    writeFileSync(
      path.join(deadDir, SOCKET_OWNER_METADATA_FILE),
      JSON.stringify({
        pid: 999_991,
        startedAtWallMs: 1_700_000_000_000,
        sessionId: "sess-dead",
      }),
    );

    // 2. Live-PID directory -> must NOT be touched
    const liveDir = path.join(baseDir, `linger-skydive-${uid}-live0002`);
    mkdirSync(liveDir, { mode: 0o700 });
    writeFileSync(
      path.join(liveDir, SOCKET_OWNER_METADATA_FILE),
      JSON.stringify({
        pid: 42_424,
        startedAtWallMs: 1_700_000_000_000,
        sessionId: "sess-live",
      }),
    );

    // 3. Symlink masquerading as socket dir -> must NOT be followed/removed
    const targetKeep = makeTempDir("skydive-c1a-keep-");
    const symlinkPath = path.join(baseDir, `linger-skydive-${uid}-sym00003`);
    symlinkSync(targetKeep, symlinkPath);

    const removed = cleanupStaleSkydiveSocketDirs({
      baseDir,
      currentPid: 10_000,
      isProcessAlive: (pid) => pid === 42_424,
    });
    expect(removed).toEqual([deadDir]);
    expect(existsSync(deadDir)).toBe(false);
    expect(existsSync(liveDir)).toBe(true);
    expect(existsSync(targetKeep)).toBe(true);

    const created = createSecureSocketDir({
      baseDir,
      sessionId: "sess-fresh-1",
      cleanupStale: false,
    });
    const ownerRaw = JSON.parse(
      readFileSync(
        path.join(created.dirPath, SOCKET_OWNER_METADATA_FILE),
        "utf8",
      ),
    ) as { pid: number; sessionId: string };
    expect(ownerRaw.pid).toBe(process.pid);
    expect(ownerRaw.sessionId).toBe("sess-fresh-1");
  });

  it("enforces DesktopActuatorLease mutual exclusion, lease_epoch tagging, and mid-turn preemption [D2-02]", async () => {
    const baseDir = makeTempDir("skydive-c1a-lease-");
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 5_000,
    });

    // External CUA initially holds the lease
    const cuaLease = leaseManager.acquire({ owner: "computer-daemon" });
    expect(cuaLease.ok).toBe(true);

    let unblockSecondStep!: () => void;
    const secondStepGate = new Promise<void>((r) => {
      unblockSecondStep = r;
    });

    let callCount = 0;
    const slowDriveAdapter: ModelAdapter = {
      id: "slow-drive-v1",
      provider: "fake",
      model: "slow-drive-v1",
      supportsVision: true,
      async *planStream(_input: PlannerTurnInput): AsyncIterable<string> {
        callCount += 1;
        if (callCount === 1) {
          yield "move 120 140\n";
          return;
        }
        await secondStepGate;
        yield 'done "finished"\n';
      },
    };

    const engine = new SkydiveEngine({
      baseDir,
      actuatorLeaseManager: leaseManager,
      awaitCommandResults: true,
      modelAdapter: slowDriveAdapter,
      excludedWindowIds: [901, 404, 901],
      settings: {
        mode: "drive",
        instantCommandsEnabled: false,
      },
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: DEFAULT_COMPANION_CAPABILITIES,
    });

    const receivedHostMessages: Array<{
      type: string;
      data: Record<string, unknown>;
    }> = [];
    client.on("message", (env) => {
      receivedHostMessages.push({
        type: env.type,
        data: env.data as Record<string, unknown>,
      });
      if (env.type === "computer.commands") {
        const d = env.data as { cmd_id: string };
        client.sendJson("computer.command.results", {
          cmd_id: d.cmd_id,
          ok: true,
          post_state: {
            settled_frame_seq: 2,
            settle_ms: 12,
            settle_reason: "frames_stable",
          },
        });
      }
    });

    await client.connect();
    await delay(40);

    // Verify excluded_window_ids deduplicated & sorted in session.created
    const sessionCreated = receivedHostMessages.find(
      (m) => m.type === "session.created",
    );
    expect(sessionCreated?.data.excluded_window_ids).toEqual([404, 901]);

    // Live update of excluded windows (`FloatingPIP` + `VoiceWindow`)
    engine.setExcludedWindowIds([1200, 404]);
    await delay(25);
    const uiExcluded = receivedHostMessages.find(
      (m) => m.type === "ui.excluded_windows",
    );
    expect(uiExcluded?.data.window_ids).toEqual([404, 1200]);

    // Push initial screen frames so planner can observe
    const pushFrame = (seq: number): void => {
      client.sendJson("media.frame.meta", {
        seq,
        frame_gen: 1,
        display_id: 1,
        width: 1280,
        height: 800,
        scale: 2,
        active_display_rect: [0, 0, 1280, 800],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1280, 800],
            scale: 2,
            is_active: true,
            is_primary: true,
          },
        ],
        frontmost_bundle_id: "com.apple.finder",
        cursor: { x: 100, y: 100 },
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        seq,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
    };
    pushFrame(1);
    pushFrame(2);
    await delay(30);

    // Start Drive turn -> preempts computer-daemon lease -> epoch 2
    const turnPromise = engine.runTurn("Move pointer slightly", {
      maxTurns: 3,
    });
    await delay(80);

    const dispatchedCmd = receivedHostMessages.find(
      (m) => m.type === "computer.commands",
    );
    expect(dispatchedCmd).toBeDefined();
    expect(dispatchedCmd?.data.lease_epoch).toBe(2);
    expect(leaseManager.currentSnapshot()?.owner).toBe("skydive");

    // Preempt Skydive mid-turn from computer-daemon -> epoch 3!
    const preemptBack = leaseManager.acquire({
      owner: "computer-daemon",
      preempt: true,
    });
    expect(preemptBack.ok).toBe(true);
    unblockSecondStep();

    const result = await turnPromise;
    expect(result.ok).toBe(false);
    expect(result.cancelledReason).toBe("lease_preempted");
    expect(leaseManager.currentSnapshot()?.owner).toBe("computer-daemon");
    expect(leaseManager.currentSnapshot()?.epoch).toBe(3);

    await client.close();
    await engine.stop();
  });

  it("serializes mid-turn provider/model reconfiguration without interleaving old and new adapters [D2-07]", async () => {
    const events: string[] = [];
    let releaseFirstTurnBlock!: () => void;
    const firstTurnBlocked = new Promise<void>((r) => {
      releaseFirstTurnBlock = r;
    });

    const adapterA: ModelAdapter = {
      id: "model-A",
      provider: "fake",
      model: "model-A",
      supportsVision: false,
      async *planStream(
        _input: PlannerTurnInput,
        signal?: AbortSignal,
      ): AsyncIterable<string> {
        events.push("A:start");
        await Promise.race([
          firstTurnBlocked,
          new Promise<void>((resolve) => {
            signal?.addEventListener(
              "abort",
              () => {
                // Simulate 35ms async unwind before A truly exits planStream
                setTimeout(resolve, 35);
              },
              { once: true },
            );
          }),
        ]);
        events.push("A:unwind_complete");
        if (!signal?.aborted) {
          yield 'done "A"\n';
        }
      },
      release(task?: AbortSignal) {
        if (!task) events.push("A:released");
      },
    };

    const adapterB: ModelAdapter = {
      id: "model-B",
      provider: "fake",
      model: "model-B",
      supportsVision: false,
      prepare() {
        events.push("B:prepared");
      },
      async *planStream(): AsyncIterable<string> {
        events.push("B:start");
        yield 'done "B"\n';
      },
      release(task?: AbortSignal) {
        if (!task) events.push("B:released");
      },
    };

    const adapterC: ModelAdapter = {
      id: "model-C",
      provider: "fake",
      model: "model-C",
      supportsVision: false,
      prepare() {
        events.push("C:prepared");
      },
      async *planStream(): AsyncIterable<string> {
        events.push("C:start");
        yield 'done "C completed"\n';
      },
      release(task?: AbortSignal) {
        if (!task) events.push("C:released");
      },
    };

    const engine = new SkydiveEngine({
      modelAdapter: adapterA,
      settings: {
        mode: "dry-run",
        instantCommandsEnabled: false,
      },
    });

    const turn1 = engine.runTurn("Turn on A", { requiresVision: false });
    await delay(15);

    // Rapidly reconfigure A -> B -> C while A is still unwinding!
    engine.setModelAdapter(adapterB);
    const swapCPromise = engine.reconfigureModelAdapter(adapterC);

    const res1 = await turn1;
    expect(res1.ok).toBe(false);
    expect(res1.cancelledReason).toBe("provider_reconfigured");
    await swapCPromise;
    releaseFirstTurnBlock();

    const res2 = await engine.runTurn("Turn on C", { requiresVision: false });
    expect(res2.ok).toBe(true);
    expect(res2.doneSummary).toBe("C completed");

    // Verify strict non-interleaving order: A finished unwinding BEFORE A was released
    // or C ran, and intermediate B was skipped & released without ever starting!
    const unwindIdx = events.indexOf("A:unwind_complete");
    const releaseAIdx = events.indexOf("A:released");
    const startCIdx = events.indexOf("C:start");
    expect(unwindIdx).toBeGreaterThanOrEqual(0);
    expect(releaseAIdx).toBeGreaterThan(unwindIdx);
    expect(startCIdx).toBeGreaterThan(releaseAIdx);
    expect(events).toContain("B:released");
    expect(events).not.toContain("B:start");

    await engine.stop();
    expect(events).toContain("C:released");
  });

  it("refuses to install pending model adapter concurrently when hung planStream exceeds drain timeout", async () => {
    const events: string[] = [];
    let releaseHungTurn!: () => void;
    const hungTurnGate = new Promise<void>((r) => {
      releaseHungTurn = r;
    });

    const hungAdapter: ModelAdapter = {
      id: "model-hung",
      provider: "fake",
      model: "model-hung",
      supportsVision: false,
      async *planStream(): AsyncIterable<string> {
        events.push("hung:start");
        // Ignores AbortSignal until releaseHungTurn() is called
        await hungTurnGate;
        events.push("hung:exit");
        yield "";
      },
      release(task?: AbortSignal) {
        if (!task) events.push("hung:released");
      },
    };

    const nextAdapter: ModelAdapter = {
      id: "model-next",
      provider: "fake",
      model: "model-next",
      supportsVision: false,
      prepare() {
        events.push("next:prepared");
      },
      async *planStream(): AsyncIterable<string> {
        events.push("next:start");
        yield 'done "next"\n';
      },
      release(task?: AbortSignal) {
        if (!task) events.push("next:released");
      },
    };

    const engine = new SkydiveEngine({
      modelAdapter: hungAdapter,
      settings: {
        mode: "dry-run",
        instantCommandsEnabled: false,
      },
    });

    const turnPromise = engine.runTurn("Run hung stream", {
      requiresVision: false,
    });
    await delay(15);

    // Drain timeout (40ms) expires while hungAdapter is STILL inside planStream!
    await engine.reconfigureModelAdapter(nextAdapter, 40);

    // Pending adapter must be released & aborted instead of concurrently replacing hungAdapter!
    expect(events).toContain("next:released");
    expect(events).not.toContain("next:prepared");
    expect(events).not.toContain("hung:released");
    expect(engine.getStatus().error).toBe("model_reconfig_drain_timeout");

    releaseHungTurn();
    await turnPromise;
    await engine.stop();
  });
});
