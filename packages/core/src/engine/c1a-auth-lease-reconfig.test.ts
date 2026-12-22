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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  DEFAULT_COMPANION_CAPABILITIES,
  DEFAULT_HOST_CAPABILITIES,
  DesktopActuatorLeaseManager,
  FakeModelAdapter,
  type ComputerCommandsData,
  type HostToCompanionMessage,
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

  it("fences a reserved device even when its lease expires before release", () => {
    let now = 0;
    const manager = new DesktopActuatorLeaseManager({
      now: () => now,
      defaultTtlMs: 500,
    });
    const drive = manager.acquire({ owner: "skydive" });
    if (!drive.ok) throw Error("expected lease");
    const end = manager.reserveInput(drive.lease)!;
    const second = manager.reserveInput(drive.lease)!;
    expect(
      manager.acquire({ owner: "computer-daemon", preempt: true }),
    ).toMatchObject({ ok: false, code: "LEASE_HELD_BY_OTHER" });
    now = 501;
    expect(manager.currentSnapshot()).toBeUndefined();
    expect(manager.reserveInput(drive.lease)).toBeUndefined();
    end();
    end();
    expect(
      manager.acquire({ owner: "computer-daemon", preempt: true }).ok,
    ).toBe(false);
    second();
    expect(
      manager.acquire({ owner: "computer-daemon", preempt: true }).ok,
    ).toBe(true);
  });

  it("rejects queued native and direct requests immediately on shutdown while still draining receipts", async () => {
    const adapter = new FakeModelAdapter({
      scriptedLines: ['say "old reply"', "done"],
    });
    const engine = new SkydiveEngine({
      modelAdapter: adapter,
      dbPath: ":memory:",
      settings: {
        provider: "fake",
        mode: "dry-run",
        instantCommandsEnabled: false,
      },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
      capabilities: DEFAULT_COMPANION_CAPABILITIES,
    });
    const planner = vi.spyOn(engine.planner, "runTurn");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalClose = engine.voice.close.bind(engine.voice);
    const close = vi
      .spyOn(engine.voice, "close")
      .mockImplementationOnce(async (ms) => {
        await gate;
        await originalClose(ms);
      });
    let ending: Promise<void> | undefined;
    try {
      await client.connect(true);
      await vi.waitFor(() =>
        expect(engine.getStatus().companionConnected).toBe(true),
      );
      ending = engine.stop("shutdown");
      await vi.waitFor(() => expect(close).toHaveBeenCalled());
      const receive = vi.fn();
      engine.on("commandResult", receive);
      client.sendJson("input.text", { text: "hi", mode: "dry-run" });
      client.sendJson("computer.command.results", {
        cmd_id: "late",
        ok: false,
        code: "effect_unknown",
      });
      await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(1));
      const result = await engine.runTurn("hi", {
        requiresVision: false,
        mode: "dry-run",
        maxTurns: 1,
      });
      expect(planner).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: false, cancelledReason: "shutdown" });
      expect(engine.memory!.historyPage({ limit: 2 }).items).toHaveLength(0);
    } finally {
      release();
      await ending;
      await client.close();
      if (!ending) await engine.stop();
    }
  });

  it("recovers only a confirmed exited session after a native input-idle check, without resolving lost effects", async () => {
    const manager = new DesktopActuatorLeaseManager();
    const engine = new SkydiveEngine({
      actuatorLeaseManager: manager,
      awaitCommandResults: true,
      commandResultTimeoutMs: 180,
      dbPath: ":memory:",
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["click 210 190", "done"],
      }),
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
      capabilities: DEFAULT_COMPANION_CAPABILITIES,
    });
    const seen: string[] = [];
    let session = "";
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "session.created") session = msg.data.session_id;
      if (msg.type === "computer.commands")
        seen.push(...msg.data.cmds.map((c) => c.line));
    });
    try {
      await client.connect(true);
      await vi.waitFor(() => expect(session).toBeTruthy());
      const task = engine.runTurn("Click", {
        requiresVision: false,
        mode: "drive",
        maxTurns: 1,
      });
      await vi.waitFor(() => expect(seen).toContain("click 210 190"));
      engine.stopSession("shutdown");
      await vi.waitFor(() => expect(seen).toContain("release all"));
      await client.close();
      await task;
      expect(engine.memory!.pendingActions()).toHaveLength(1);
      await engine.stop();
      const contender = () =>
        manager.acquire({ owner: "computer-daemon", preempt: true });
      expect(contender().ok).toBe(false);
      expect(engine.notifyCompanionExited("different-session")).toBeUndefined();
      expect(contender().ok).toBe(false);
      const confirmIdle = engine.notifyCompanionExited(session);
      expect(contender().ok).toBe(false);
      const nextAccount = new SkydiveEngine({
        actuatorLeaseManager: manager,
        settings: {
          provider: "fake",
          mode: "drive",
          instantCommandsEnabled: false,
        },
        modelAdapter: new FakeModelAdapter({ scriptedLines: ["done"] }),
      });
      try {
        const attempt = await nextAccount.runTurn("Click", {
          mode: "drive",
          requiresVision: false,
          maxTurns: 1,
        });
        expect(attempt.cancelledReason).toBe("lease_preempted");
      } finally {
        await nextAccount.stop();
      }
      expect(confirmIdle).toBeTypeOf("function");
      expect(confirmIdle!()).toBe(true);
      const daemon = contender();
      expect(daemon.ok).toBe(true);
      if (!daemon.ok) return;
      const end = manager.reserveInput(daemon.lease)!;
      confirmIdle!();
      expect(manager.acquire({ owner: "skydive", preempt: true }).ok).toBe(
        false,
      );
      end();
      expect(seen.filter((line) => line !== "release all")).toEqual([
        "click 210 190",
      ]);
    } finally {
      await client.close();
      await engine.stop();
      manager.dispose();
    }
  });

  it("cancels opening on real native hide and direct stops, never on hidden handshake", async () => {
    const engine = new SkydiveEngine({
      settings: { provider: "fake", voiceMode: "off" },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
      capabilities: DEFAULT_COMPANION_CAPABILITIES,
    });
    const invalidate = vi.fn();
    engine.on("openCancelled", invalidate);
    const status = (visible: boolean) =>
      client.sendJson("launcher.state", {
        visible,
        working: false,
        settings_ready: true,
        state: "idle",
      });
    try {
      await client.connect(true);
      status(false);
      await vi.waitFor(() =>
        expect(engine.getStatus().settingsReady).toBe(true),
      );
      expect(invalidate).not.toHaveBeenCalled();
      status(true);
      await vi.waitFor(() => expect(engine.getStatus().state).toBe("visible"));
      status(false);
      await vi.waitFor(() => expect(engine.getStatus().state).toBe("closed"));
      expect(invalidate).toHaveBeenCalledTimes(1);
      engine.stopSession("user_stop");
      expect(invalidate).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it.each(["drive", "background"] as const)(
    "blocks CUA preemption until the %s cleanup receipt and ignores stale receipts",
    async (mode) => {
      const manager = new DesktopActuatorLeaseManager();
      const engine = new SkydiveEngine({
        actuatorLeaseManager: manager,
        awaitCommandResults: true,
        commandResultTimeoutMs: 1400,
        modelAdapter: new FakeModelAdapter({
          scriptedLines: ["move 210 190", "done"],
        }),
        settings: { mode, provider: "fake", instantCommandsEnabled: false },
      });
      const client = new SkydiveControlClient({
        socketPath: await engine.start(),
        authToken: engine.authToken,
        capabilities: DEFAULT_COMPANION_CAPABILITIES,
      });
      const batches: ComputerCommandsData[] = [];
      const messages: string[] = [];
      let session: string | undefined;
      let turn: Promise<unknown> | undefined;
      client.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "session.created") session = msg.data.session_id;
        if (msg.type === "session.lease")
          messages.push("lease:" + msg.data.session_id + ":" + msg.data.epoch);
        if (msg.type === "turn.cancel") messages.push("cancel");
        if (msg.type === "computer.commands" && msg.data.cmds.length) {
          batches.push(msg.data);
          messages.push(msg.data.cmds[0]!.line);
        }
      });
      try {
        await client.connect(true);
        await vi.waitFor(() => expect(session).toBeTruthy());
        turn = engine.runTurn("Move pointer", {
          requiresVision: false,
          mode,
          maxTurns: 1,
        });
        await vi.waitFor(() => expect(batches.length).toBe(1));
        const first = batches[0]!;
        expect(session).toBeTruthy();
        expect(messages).toEqual(["lease:" + session + ":1", "move 210 190"]);
        expect(first.mode).toBe(mode);
        expect(first.lease_epoch).toBe(1);
        const seize = () =>
          manager.acquire({ owner: "computer-daemon", preempt: true });
        expect(seize().ok).toBe(false);
        engine.stopSession();
        await vi.waitFor(() => expect(batches.length).toBe(2));
        expect(messages.slice(-2)).toEqual(["cancel", "release all"]);
        const cleanup = batches[1]!;
        expect(cleanup.batch_seq).toBeGreaterThan(first.batch_seq!);
        expect(cleanup).not.toHaveProperty("stream_updates");
        expect(cleanup.mode).toBe(mode);
        expect(seize().ok).toBe(false);
        client.sendJson("computer.command.results", {
          cmd_id: first.cmd_id,
          ok: true,
        });
        await delay(15);
        expect(seize().ok).toBe(false);
        client.sendJson("computer.command.results", {
          cmd_id: cleanup.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          observed: { via: "release_all" },
          held_modifiers: [],
        });
        expect(await turn).toMatchObject({
          ok: false,
          cancelledReason: "user_stop",
        });
        expect(seize().ok).toBe(true);
        expect(batches).toHaveLength(2);
      } finally {
        await client.close();
        await engine.stop();
        manager.dispose();
      }
    },
  );

  it.each(["busy", "uncertain"])(
    "reports one visible error without input when the device is %s",
    async (reason) => {
      const manager = new DesktopActuatorLeaseManager();
      const engine = new SkydiveEngine({
        actuatorLeaseManager: manager,
        commandResultTimeoutMs: 200,
        awaitCommandResults: true,
        settings: { mode: "drive", instantCommandsEnabled: false },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: ["move 210 190", "done"],
        }),
      });
      const client = new SkydiveControlClient({
        socketPath: await engine.start(),
        authToken: engine.authToken,
        capabilities: DEFAULT_COMPANION_CAPABILITIES,
      });
      const labels: string[] = [];
      let actions = 0;
      let release = false;
      let ready = false;
      client.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "session.created") ready = true;
        if (msg.type === "computer.label.updated" && msg.data.state === "error")
          labels.push(msg.data.label);
        if (msg.type !== "computer.commands") return;
        if (msg.data.cmds[0]?.line !== "release all") {
          actions++;
          return;
        }
        client.sendJson("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: release,
          status: release ? "succeeded" : "failed",
          ...(release
            ? { observed: { via: "release_all" }, held_modifiers: [] }
            : {}),
        });
      });
      try {
        await client.connect(true);
        await vi.waitFor(() => expect(ready).toBe(true));
        if (reason === "busy") {
          expect(manager.acquire({ owner: "computer-daemon" }).ok).toBe(true);
        } else {
          const first = engine.runTurn("Move pointer", {
            requiresVision: false,
            maxTurns: 1,
          });
          await vi.waitFor(() => expect(actions).toBe(1));
          engine.stopSession();
          await first;
        }
        const previous = actions;
        const result = await engine.runTurn(
          reason === "busy" ? "Move pointer" : "89+89",
          { fromEditor: true, requiresVision: false },
        );
        expect(result.cancelledReason).toBe(
          reason === "busy" ? "lease_preempted" : "input_release_failed",
        );
        await vi.waitFor(() => expect(labels).toHaveLength(1));
        expect(labels[0]).toMatch(reason === "busy" ? /desktop/i : /release/i);
        expect(actions).toBe(previous);
      } finally {
        release = true;
        await engine.stop();
        await client.close();
        manager.dispose();
      }
    },
  );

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
      preemptActuatorLease: true,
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
            settled_frame_seq: 4,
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

    expect(sessionCreated?.data.exclusion_epoch).toBe(0);

    // Live update of excluded windows (`FloatingPIP` + `VoiceWindow`)
    engine.setExcludedWindowIds([1200, 404]);
    await delay(25);
    const uiExcluded = receivedHostMessages.find(
      (m) => m.type === "ui.excluded_windows",
    );
    expect(uiExcluded?.data.window_ids).toEqual([404, 1200]);

    // Push initial screen frames so planner can observe
    expect(uiExcluded?.data.exclusion_epoch).toBe(1);
    const pushFrame = (seq: number, exclusion_epoch?: number): void => {
      client.sendJson("media.frame.meta", {
        seq,
        exclusion_epoch,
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
    const available: number[] = [];
    engine.on("frame", (frame) => available.push(frame.seq));
    const sendAx = (seq: number): void => {
      client.sendJson("ax.elements", {
        table_id: "ax-" + seq,
        frame_seq: seq,
        target_bundle_id: "com.apple.finder",
        target_pid: 123,
        truncated: false,
        elements: [],
      });
    };
    pushFrame(1, 0);
    pushFrame(2);
    sendAx(1);
    await delay(25);
    expect(engine.frameRing.size).toBe(0);
    expect(available).toEqual([]);
    expect(engine.frameRing.latestAx).toBeUndefined();
    pushFrame(3, 1);
    pushFrame(4, 1);
    sendAx(4);
    pushFrame(5, 0);
    sendAx(5);
    await delay(30);
    expect(available).toEqual([3, 4]);
    expect(engine.frameRing.latestAx?.frame_seq).toBe(4);
    expect(engine.frameRing.latestComplete()?.seq).toBe(4);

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

  it("invalidates requests submitted behind a model swap when Escape cancels the session", async () => {
    let unlock!: () => void;
    let entered!: () => void;
    const old = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const active = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    const model: ModelAdapter = {
      provider: "fake",
      id: "old",
      model: "old",
      supportsVision: false,
      async *planStream() {
        entered();
        await old;
        yield 'done "old"\n';
      },
    };
    const engine = new SkydiveEngine({
      modelAdapter: model,
      settings: { mode: "dry-run", instantCommandsEnabled: false },
    });
    const current = engine.runTurn("First", { requiresVision: false });
    await active;
    const swap = engine.reconfigureModelAdapter({
      ...model,
      id: "second",
      model: "second",
      async *planStream() {
        calls++;
        yield 'done "stale"\n';
      },
    });
    const pending = engine.runTurn("Second", { requiresVision: false });
    engine.stopSession("escape_killswitch");
    unlock();
    const [, , skipped] = await Promise.all([current, swap, pending]);
    expect(calls).toBe(0);
    expect(skipped.ok).toBe(false);
    expect(skipped.records).toHaveLength(0);
    await engine.stop();
  });

  it("honors a synchronous host stop before beginTurn even with a drive lease", async () => {
    const manager = new DesktopActuatorLeaseManager();
    let calls = 0;
    const engine = new SkydiveEngine({
      actuatorLeaseManager: manager,
      settings: { mode: "drive", instantCommandsEnabled: false },
      modelAdapter: {
        provider: "fake",
        id: "test",
        model: "test",
        supportsVision: false,
        async *planStream() {
          calls++;
          yield 'done "not allowed"\n';
        },
      },
    });
    let started = false;
    const off = engine.hostEvents.subscribe((event) => {
      if (event.kind === "turn.started") {
        started = true;
        engine.stopSession("escape_killswitch");
      }
    });
    const skipped = await engine.runTurn("Continue", { requiresVision: false });
    off();
    expect(started).toBe(true);
    expect(calls).toBe(0);
    expect(skipped.ok).toBe(false);
    expect(manager.currentSnapshot()).toBeUndefined();
    await engine.stop();
    manager.dispose();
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
